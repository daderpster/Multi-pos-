import { startedAt, wasPractice } from '../services/start.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { adjustSchema, cashMovementSchema, effectivePermissions, mutationSchema, offlineSaleSchema, zId } from '@pos/shared';
import { vendorDb, withTenant } from '../db/client.js';
import * as s from '../db/schema.js';
import { leasePublicKey, lanKey, pinKey, sha256, signLease } from '../lib/crypto.js';
import { AppError, pgError } from '../lib/errors.js';
import { runAs, type Ctx } from '../lib/http.js';
import { assertTenantOpen, offlineActor } from '../services/auth.js';
import { alert, openDrawer } from '../services/common.js';
import { checkout } from '../services/sales.js';
import { bootstrap } from './pos.js';
import { countStock } from './inventory.js';

/** Tray Agents identify themselves with the pairing token of one register, never with a person's login. */
async function device(req: FastifyRequest) {
  const [tid, rid, token] = String(req.headers['x-device-token'] ?? '').split('.'); const bad = new AppError(401, 'DEVICE_UNPAIRED', 'This register is not paired. Pair it again from Settings.');
  if (!token || !z.uuid().safeParse(tid).success || !z.uuid().safeParse(rid).success) throw bad;
  const [r] = await vendorDb.select({ register: s.registers, tenant: s.tenants }).from(s.registers).innerJoin(s.tenants, eq(s.tenants.id, s.registers.tenant_id)).where(and(eq(s.registers.id, rid), eq(s.registers.tenant_id, tid), eq(s.registers.device_token_hash, sha256(token)), isNull(s.registers.archived_at))); if (!r) throw bad; return r;
}
async function apply(c: Ctx, m: z.output<typeof mutationSchema>) {
  if (m.kind === 'sale') { const o = offlineSaleSchema.parse({ ...m.payload, register_id: m.register_id, occurred_at: m.occurred_at, cashier_id: c.user.id }); await checkout(c, o, o); }
  else if (m.kind === 'adjustment') await countStock(c, adjustSchema.parse(m.payload), { offline: true, at: new Date(m.occurred_at) });
  else { const b = cashMovementSchema.parse({ ...m.payload, register_id: m.register_id }); const [g] = await c.tx.select().from(s.registers).where(eq(s.registers.id, m.register_id)); const d = await openDrawer(c, g); const { approval_id: _a, ...v } = b; await c.tx.insert(s.cash_movements).values({ ...v, tenant_id: c.tenantId, location_id: g.location_id, closure_id: d.id, user_id: c.user.id, created_at: new Date(m.occurred_at) }); }
}
export async function syncRoutes(app: FastifyInstance) {
  /** Answers even for a suspended account, because that is how the agent learns it must lock. */
  app.get('/api/sync/lease', async (req) => { const d = await device(req); await vendorDb.update(s.registers).set({ last_seen_at: new Date() }).where(eq(s.registers.id, d.register.id)); return { lease: await signLease(d.tenant, d.register.id), public_key: leasePublicKey }; });
  app.get('/api/sync/snapshot', async (req) => {
    const d = await device(req); assertTenantOpen(d.tenant);
    const staff = await vendorDb.select({ u: s.users, r: s.roles }).from(s.users).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(and(eq(s.users.tenant_id, d.tenant.id), eq(s.users.is_active, true))).orderBy(asc(s.users.name)); const owner = staff.find((x) => x.r.is_super_admin); if (!owner) throw new AppError(409, 'NO_OWNER', 'This business has no active Super Admin.');
    const data = await runAs(await offlineActor(d.tenant.id, owner.u.id), req.ip, (c) => bootstrap(c, d.register.location_id));
    return { ...data, register: { id: d.register.id, name: d.register.name, is_lan_hub: d.register.is_lan_hub }, pin_key: pinKey(d.tenant.id), lan_key: lanKey(d.tenant.id, d.register.location_id), users: staff.filter((x) => (x.u.pin_hash || data.location.settings.accountability === 'no_pin') && (x.r.is_super_admin || !x.u.location_ids.length || x.u.location_ids.includes(d.register.location_id))).map(({ u, r }) => ({ id: u.id, name: u.name, pin_hash: u.pin_hash ?? '', role: r.name, language: u.language, permissions: effectivePermissions(r, u.can_permanent_delete) })), lease: await signLease(d.tenant, d.register.id), public_key: leasePublicKey };
  });
  app.post('/api/sync/mutations', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const d = await device(req); assertTenantOpen(d.tenant); const list = z.object({ mutations: z.array(z.object({ id: zId, seq: z.number(), user_id: zId }).loose()).max(200) }).parse(req.body).mutations.sort((a, b) => a.seq - b.seq); const results: { id: string; status: 'applied' | 'duplicate' | 'failed'; error?: string }[] = [];
    const started = list.length ? await startedAt(d.tenant.id) : null;
    for (const raw of list) {
      const [seen] = await withTenant(d.tenant.id, (tx) => tx.select({ status: s.sync_mutations.status, error: s.sync_mutations.error }).from(s.sync_mutations).where(eq(s.sync_mutations.id, raw.id))); if (seen) { results.push(seen.status === 'failed' ? { id: raw.id, status: 'failed', error: seen.error ?? '' } : { id: raw.id, status: 'duplicate' }); continue; }
      if (wasPractice(started, raw.occurred_at)) { await withTenant(d.tenant.id, (tx) => tx.insert(s.sync_mutations).values({ id: raw.id, tenant_id: d.tenant.id, register_id: d.register.id, seq: raw.seq, kind: String(raw.kind ?? 'unknown'), status: 'applied', error: 'Made while practising, before the real start', payload: raw, occurred_at: new Date(raw.occurred_at as string) }).onConflictDoNothing()); results.push({ id: raw.id, status: 'applied' }); continue; }
      try {
        const m = mutationSchema.parse({ ...raw, register_id: d.register.id }); const actor = await offlineActor(d.tenant.id, raw.user_id);
        await runAs(actor, req.ip, async (c) => { await c.tx.insert(s.sync_mutations).values({ id: m.id, tenant_id: c.tenantId, register_id: d.register.id, seq: m.seq, kind: m.kind, status: 'applied', occurred_at: new Date(m.occurred_at) }); await apply(c, m); }); results.push({ id: raw.id, status: 'applied' });
      } catch (e) {
        // Only a rule the server understands is final. Anything else (database down, bug) must be retried, so let the batch fail.
        const pg = pgError(e); const final = e instanceof AppError || e instanceof z.ZodError || pg?.code.startsWith('23'); if (!final) throw e; const error = e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : pg ? 'It refers to something that no longer exists.' : (e as Error).message;
        // The money already changed hands, so a rejected record is kept in full and a manager is told.
        const owner = await vendorDb.select({ id: s.users.id }).from(s.users).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(and(eq(s.users.tenant_id, d.tenant.id), eq(s.roles.is_super_admin, true))).limit(1);
        await runAs(await offlineActor(d.tenant.id, owner[0].id), req.ip, async (c) => { await c.tx.insert(s.sync_mutations).values({ id: raw.id, tenant_id: c.tenantId, register_id: d.register.id, seq: raw.seq, kind: String(raw.kind ?? 'unknown'), status: 'failed', error, payload: raw, occurred_at: new Date() }).onConflictDoNothing(); await alert(c, 'sync_failed', `An offline ${String(raw.kind ?? 'record')} from ${d.register.name} could not be applied`, { mutation_id: raw.id, error }, d.register.location_id); }); results.push({ id: raw.id, status: 'failed', error });
      }
    }
    await vendorDb.update(s.registers).set({ last_seen_at: new Date(), last_seq: Math.max(d.register.last_seq, ...list.map((x) => x.seq)) }).where(eq(s.registers.id, d.register.id)); return { results };
  });
  app.post('/api/sync/hardware', async (req) => { const d = await device(req); const b = z.object({ hub_url: z.string().regex(/^http:\/\/[\w.-]+:\d{2,5}$/).nullish(), hardware: z.record(z.string(), z.unknown()) }).parse(req.body); await vendorDb.update(s.registers).set({ hardware: b.hardware, ...(d.register.is_lan_hub && b.hub_url ? { hub_url: b.hub_url } : {}), last_seen_at: new Date() }).where(eq(s.registers.id, d.register.id)); return { ok: true }; });
}
