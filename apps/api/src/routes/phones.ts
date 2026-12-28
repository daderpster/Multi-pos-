import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { phoneProof, zId } from '@pos/shared';
import { vendorDb, withTenant } from '../db/client.js';
import * as s from '../db/schema.js';
import { env } from '../lib/env.js';
import { signAccess } from '../lib/crypto.js';
import { AppError, forbidden, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { authenticate, publicProfile } from '../services/auth.js';
import { assertGrantable } from './admin.js';

/*
 * The phone app. The office shows a code, a phone scans it, and that phone then works as one member of staff until it is removed.
 * The phone's key is in the code and nowhere else: the store works it out again from the phone's id, and only answers made with it travel over the Wi-Fi.
 */
const CODE_MINUTES = 15; const mac = (key: string, text: string) => createHmac('sha256', key).update(text).digest('base64url');
/** `n` changes with every new code, so a code that was shown before stops working. */
const keyOf = (id: string, n: number) => mac(env.JWT_SECRET, `phone:${id}:${n}`); const same = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const nonceOf = (id: string, at: number) => `${at}.${mac(env.JWT_SECRET, `phone-nonce:${id}:${at}`)}`;
const fresh = (id: string, nonce: string) => { const at = Number(nonce.split('.')[0]); return Number.isSafeInteger(at) && Math.abs(Date.now() - at) < 60_000 && same(nonce, nonceOf(id, at)); };
const gone = () => new AppError(401, 'PHONE_REMOVED', 'This phone is not connected to the store any more. Scan a new code.');

export async function phoneRoutes(app: FastifyInstance) {
  const shown = (x: typeof s.phones.$inferSelect) => ({ id: x.id, name: x.name, key: keyOf(x.id, x.codes) });
  /** Your own phone, or a phone for someone who may not do more than you. */
  const may = async (c: Ctx, user_id: string) => {
    const [u] = await c.tx.select({ u: s.users, role: s.roles }).from(s.users).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(and(eq(s.users.id, user_id), eq(s.users.is_active, true))); if (!u) throw notFound('User'); if (user_id === c.user.id) return u.u;
    if (!c.has('can_manage_users')) throw forbidden('FORBIDDEN', 'You can only connect your own phone.'); if (u.role.is_super_admin && !c.auth.role.is_super_admin) throw forbidden('ESCALATION', 'Only a Super Admin can connect a phone for a Super Admin.'); assertGrantable(c, u.role.is_super_admin ? {} : u.role.permissions); return u.u;
  };
  const mine = async (c: Ctx, id: string) => { const [x] = await c.tx.select().from(s.phones).where(and(eq(s.phones.id, id), isNull(s.phones.removed_at))).for('update'); if (!x || (x.user_id !== c.user.id && !c.has('can_manage_users'))) throw notFound('Phone'); return x; };
  tenantRoute(app, 'GET', '/phones', {}, (c) => c.tx.select({ id: s.phones.id, name: s.phones.name, user_id: s.phones.user_id, user: s.users.name, paired_at: s.phones.paired_at, last_seen_at: s.phones.last_seen_at, created_at: s.phones.created_at }).from(s.phones).innerJoin(s.users, eq(s.users.id, s.phones.user_id)).where(and(isNull(s.phones.removed_at), c.has('can_manage_users') ? undefined : eq(s.phones.user_id, c.user.id))).orderBy(desc(s.phones.created_at)).limit(200));
  tenantRoute(app, 'POST', '/phones', { body: z.object({ user_id: zId, name: z.string().trim().min(1).max(60) }) }, async (c, r) => { await may(c, r.body.user_id); const [x] = await c.tx.insert(s.phones).values({ ...r.body, tenant_id: c.tenantId, created_by: c.user.id }).returning(); return shown(x); });
  /** A new code for the same phone, for example after the store PC got another address. The phone stops working until it has scanned it. */
  tenantRoute(app, 'POST', '/phones/:id/code', {}, async (c, r) => { const old = await mine(c, r.params.id); await may(c, old.user_id); const [x] = await c.tx.update(s.phones).set({ codes: old.codes + 1, code_at: new Date(), device: null, paired_at: null }).where(eq(s.phones.id, old.id)).returning(); return shown(x); });
  tenantRoute(app, 'POST', '/phones/:id/remove', {}, async (c, r) => { const x = await mine(c, r.params.id); await c.tx.update(s.phones).set({ removed_at: new Date() }).where(eq(s.phones.id, x.id)); await audit(c, 'phone_removed', { entity: 'phone', entity_id: x.id, detail: { name: x.name } }); c.after(() => emitTenant(c.tenantId, 'phone', { id: x.id })); });

  /* ---- what the app itself calls, without being signed in ---- */
  const rl = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  app.post('/api/public/phone/hello', rl, async (req) => { const { id } = z.object({ id: zId }).parse(req.body); return { nonce: nonceOf(id, Date.now()) }; });
  app.post('/api/public/phone/session', rl, async (req) => {
    const b = z.object({ id: zId, device: z.string().regex(/^[\w-]{20,64}$/), nonce: z.string().max(100), proof: z.string().max(100) }).parse(req.body); if (!fresh(b.id, b.nonce)) throw new AppError(409, 'NONCE', 'That took too long. Try again.');
    const [at] = await vendorDb.select({ tenant_id: s.phones.tenant_id }).from(s.phones).where(eq(s.phones.id, b.id)); if (!at) throw gone(); // which business; the rest is read under its own rules
    const [x] = await withTenant(at.tenant_id, (tx) => tx.select().from(s.phones).where(eq(s.phones.id, b.id))); if (!x || x.removed_at || !same(b.proof, mac(keyOf(x.id, x.codes), phoneProof(b.nonce, b.id, b.device)))) throw gone();
    if (x.device && x.device !== b.device) throw new AppError(401, 'CODE_USED', 'This code was already used by another phone. Ask for a new code.');
    if (!x.device && Date.now() - x.code_at.getTime() > CODE_MINUTES * 60_000) throw new AppError(401, 'CODE_OLD', 'This code is too old. Ask for a new code.');
    const token = await signAccess({ sub: x.user_id, tid: x.tenant_id, via: 'password' }, '5m'); const auth = await authenticate(token); if (auth.kind !== 'tenant') throw gone();
    const now = new Date(); const taken = await withTenant(x.tenant_id, async (tx) => {
      const [u] = await tx.update(s.phones).set({ last_seen_at: now, ...(x.device ? {} : { device: b.device, paired_at: now }) }).where(and(eq(s.phones.id, x.id), eq(s.phones.codes, x.codes), isNull(s.phones.removed_at), x.device ? eq(s.phones.device, b.device) : isNull(s.phones.device))).returning(); // two phones scanning at once: only one gets it
      if (u && !x.device) await tx.insert(s.security_audit_logs).values({ tenant_id: x.tenant_id, user_id: x.user_id, user_name: auth.user.name, action: 'phone_connected', severity: 'warning', detail: { name: x.name }, ip: req.ip }); return !!u;
    });
    if (!taken) throw new AppError(401, 'CODE_USED', 'This code was already used by another phone. Ask for a new code.'); if (!x.device) emitTenant(x.tenant_id, 'phone', { id: x.id }); return { access_token: token, profile: publicProfile(auth) };
  });
}
