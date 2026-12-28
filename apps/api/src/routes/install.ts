import type { FastifyInstance, FastifyRequest } from 'fastify';
import { eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { readLink, writeLink } from '@pos/shared';
import * as s from '../db/schema.js';
import { verifyPassword } from '../lib/crypto.js';
import { desktop, isThisPc, onThisPc } from '../lib/desktop.js';
import { AppError, badRequest, forbidden, notFound } from '../lib/errors.js';
import { audit, bearer, tenantRoute, type Ctx } from '../lib/http.js';
import { authenticate } from '../services/auth.js';
import { backupNow, backupsReady, backupStatus, describeBackup, restore, safetyCopy } from '../services/backup.js';
import { ownStore, setSetting } from '../services/install.js';
import { dayFigures, linkKey, pushStore, receive } from '../services/link.js';
import { startForReal, startPreview } from '../services/start.js';
import { emitTenant } from '../lib/realtime.js';
import { hasRecovery, makeRecoveryCode, resetWithCode } from '../services/recovery.js';

const ownerOnly = (c: Ctx) => { if (!c.auth.role.is_super_admin) throw forbidden('SUPER_ADMIN_ONLY', 'Only the owner of the store can do this.'); };
const day = z.string().regex(/^\d{4}-\d\d-\d\d$/);
/** Recovery codes and linked stores: the same on a PC and on a hosted server. */
export async function installRoutes(app: FastifyInstance) {
  app.post('/api/auth/recover', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req) => { const b = z.object({ email: z.email(), code: z.string().min(10).max(60), password: z.string().min(10, 'Use at least 10 characters').max(200) }).parse(req.body); await resetWithCode(b.email, b.code, b.password, req.ip); return { ok: true }; });
  tenantRoute(app, 'GET', '/recovery-code', {}, async (c) => { ownerOnly(c); return { exists: await hasRecovery(c.tenantId) }; });
  tenantRoute(app, 'POST', '/recovery-code', { body: z.object({ password: z.string().max(200).default('') }) }, async (c, r) => {
    ownerOnly(c); // The first code may be made right after signing up. Replacing one needs the password, so an unlocked screen is not enough to take over the store.
    if ((await hasRecovery(c.tenantId)) && !(await verifyPassword(r.body.password, c.user.password_hash))) throw new AppError(403, 'WRONG_PASSWORD', 'That is not your password.');
    const code = await makeRecoveryCode(c.tenantId); await audit(c, 'recovery_code_created', { severity: 'critical' }); return { code };
  });

  tenantRoute(app, 'GET', '/pc', {}, async () => ({ pc: (await desktop()?.info()) ?? null }));
  tenantRoute(app, 'POST', '/pc/allow-lan', { perm: 'can_manage_settings' }, async (_c, r) => ({ lan: await onThisPc(r.req).allowLan() }));

  /* Updates: shown on the PC itself only, to anyone who works there. A phone or tablet gets null. */
  tenantRoute(app, 'GET', '/pc/update', {}, async (_c, r) => ({ update: isThisPc(r.req) ? ((await desktop()?.update()) ?? null) : null }));
  tenantRoute(app, 'POST', '/pc/update/check', {}, async (_c, r) => ({ update: await onThisPc(r.req).checkUpdate() }));
  tenantRoute(app, 'POST', '/pc/update/install', {}, async (c, r) => { const pc = onThisPc(r.req); const u = await pc.update(); if (!u.ready) throw badRequest('NO_UPDATE', 'There is no update to install yet.'); await audit(c, 'update_started', { detail: { from: u.version, to: u.ready } }); if (!(await pc.installUpdate())) throw badRequest('NO_UPDATE', 'The update cannot start right now.'); return { ok: true }; });

  /* main PC */
  app.post('/api/link/:target', { bodyLimit: 16 * 1024 * 1024, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => receive((req.params as { target: string }).target, z.object({ data: z.string() }).parse(req.body).data));
  const code = async (c: Ctx, id: string, key: string, address?: string) => { const i = await desktop()?.info(); const urls = address ? [address.replace(/\/+$/, '')] : i ? i.addresses.map((a) => `http://${a}:${i.port}`) : []; if (!urls.length) throw badRequest('ADDRESS_NEEDED', 'Type the web address where the other store can reach this one.'); return writeLink({ target: `${c.tenantId}.${id}`, key, urls: urls.slice(0, 6), owner: c.auth.tenant.name }); };
  const address = z.string().trim().regex(/^https?:\/\/[^\s/]+\/?$/, 'Start with http:// or https:// and leave out anything after the address').optional();
  tenantRoute(app, 'GET', '/linked-stores', { perm: 'can_view_reports' }, async (c) => ({ pc: (await desktop()?.info()) ?? null, stores: (await c.tx.select().from(s.linked_stores).where(isNull(s.linked_stores.archived_at)).orderBy(s.linked_stores.name)).map(({ key: _, ...x }) => x) }));
  tenantRoute(app, 'POST', '/linked-stores', { perm: 'can_manage_settings', body: z.object({ name: z.string().trim().min(1).max(100), address }) }, async (c, r) => { ownerOnly(c); const key = linkKey(); const [x] = await c.tx.insert(s.linked_stores).values({ tenant_id: c.tenantId, name: r.body.name, key }).returning(); await audit(c, 'store_link_created', { entity: 'linked_store', entity_id: x.id, severity: 'warning', detail: { name: x.name } }); return { id: x.id, name: x.name, code: await code(c, x.id, key, r.body.address) }; });
  tenantRoute(app, 'POST', '/linked-stores/:id/code', { perm: 'can_manage_settings', body: z.object({ address }) }, async (c, r) => { ownerOnly(c); const [x] = await c.tx.select().from(s.linked_stores).where(eq(s.linked_stores.id, r.params.id)); if (!x || x.archived_at) throw notFound('Linked store'); await audit(c, 'store_link_shown', { entity: 'linked_store', entity_id: x.id, severity: 'warning' }); return { name: x.name, code: await code(c, x.id, x.key, r.body.address) }; });
  tenantRoute(app, 'POST', '/linked-stores/:id/archive', { perm: 'can_manage_settings' }, async (c, r) => { ownerOnly(c); const [x] = await c.tx.update(s.linked_stores).set({ archived_at: new Date() }).where(eq(s.linked_stores.id, r.params.id)).returning(); if (!x) throw notFound('Linked store'); await audit(c, 'store_link_removed', { entity: 'linked_store', entity_id: x.id, severity: 'warning', detail: { name: x.name } }); return { ok: true }; });
  /** Every store of this owner side by side: the locations in this database and the linked ones. */
  tenantRoute(app, 'GET', '/stores/report', { perm: 'can_view_reports', query: z.object({ from: day, to: day }) }, async (c, r) => {
    const { from, to } = r.query; if (from > to || Date.parse(to) - Date.parse(from) > 800 * 864e5) throw badRequest('BAD_PERIOD', 'Choose a period of at most two years.'); const mine = c.auth.role.is_super_admin ? [] : c.user.location_ids;
    const list = (await c.tx.select().from(s.locations).where(isNull(s.locations.archived_at)).orderBy(s.locations.name)).filter((l) => !l.is_warehouse && (!mine.length || mine.includes(l.id))); const here = await dayFigures(c.tx, from, to, list.map((l) => l.id));
    const stores = list.map((l) => ({ id: l.id, store: c.auth.tenant.name, location: l.name, currency: l.primary_currency, linked: false, last_seen_at: null as Date | null, days: here.filter((d) => d.location === l.id).map((d) => ({ day: d.day, ...d.data })) }));
    if (!mine.length) { const all = await c.tx.select().from(s.linked_stores).where(isNull(s.linked_stores.archived_at)).orderBy(s.linked_stores.name); const days = await c.tx.select().from(s.linked_days); for (const l of all) { const m = days.filter((d) => d.store_id === l.id); for (const loc of [...new Set(m.map((d) => d.location))]) { const x = m.filter((d) => d.location === loc); stores.push({ id: `${l.id}.${loc}`, store: l.name, location: x[0].location_name, currency: x[0].currency, linked: true, last_seen_at: l.last_seen_at, days: x.filter((d) => d.day >= from && d.day <= to).map((d) => ({ day: d.day, ...d.data })) }); } if (!m.length) stores.push({ id: l.id, store: l.name, location: '', currency: '', linked: true, last_seen_at: l.last_seen_at, days: [] }); } }
    if (!c.has('can_view_cost_margin')) for (const x of stores) for (const d of x.days) d.profit = 0; return { stores, profit: c.has('can_view_cost_margin') };
  });

  /* other store */
  tenantRoute(app, 'GET', '/uplink', { perm: 'can_manage_settings' }, async (c) => { const [u] = await c.tx.select().from(s.store_uplinks); return u ? { linked: true, owner: u.owner, urls: u.urls, last_ok_at: u.last_ok_at, last_error: u.last_error } : { linked: false }; });
  // Written and sent outside the request's own transaction: the sender opens its own, and has to see the new link.
  const owner = async (req: FastifyRequest) => { const a = await authenticate(bearer(req)); if (a.kind !== 'tenant' || !a.role.is_super_admin) throw forbidden('SUPER_ADMIN_ONLY', 'Only the owner of the store can do this.'); return a; };
  tenantRoute(app, 'POST', '/uplink', { perm: 'can_manage_settings', body: z.object({ code: z.string().max(4000) }) }, async (c, r) => {
    ownerOnly(c); const l = readLink(r.body.code); if (!l) throw badRequest('BAD_LINK_CODE', 'That is not a complete link code. Copy all of it, from POSLINK- to the end.'); if (l.target.startsWith(c.tenantId)) throw badRequest('LINK_TO_SELF', 'This code was made by this same store. Use it on the other store’s PC.');
    await c.tx.delete(s.store_uplinks); await c.tx.insert(s.store_uplinks).values({ ...l, tenant_id: c.tenantId }); await audit(c, 'uplink_created', { severity: 'warning', detail: { owner: l.owner, urls: l.urls } }); return { ok: true, owner: l.owner };
  });
  app.post('/api/uplink/send', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => pushStore((await owner(req)).tenant.id, true));
  tenantRoute(app, 'POST', '/uplink/remove', { perm: 'can_manage_settings' }, async (c) => { ownerOnly(c); await c.tx.delete(s.store_uplinks); await audit(c, 'uplink_removed', { severity: 'warning' }); return { ok: true }; });

  /* backups: only in the Windows app */
  app.get('/api/backup', async (req) => { await owner(req); return backupsReady() && desktop() ? { ...(await backupStatus()), this_pc: isThisPc(req) } : null; });
  app.post('/api/backup/now', async (req) => { await owner(req); onThisPc(req); const st = await backupNow(); if (st.error) throw new AppError(500, 'BACKUP_FAILED', `The backup did not work: ${st.error}`); return st; });
  app.post('/api/backup/folder', async (req) => { await owner(req); const d = onThisPc(req); const { clear } = z.object({ clear: z.boolean().default(false) }).parse(req.body ?? {}); if (clear) { await setSetting('pc.backup_folder', null); return { folder: null }; } const f = await d.pickFolder(); if (!f) return { folder: undefined }; await setSetting('pc.backup_folder', f); return { folder: f, ...(await backupNow()) }; });
  app.post('/api/backup/open', async (req) => { await owner(req); await onThisPc(req).openFolder((await backupStatus()).folder); return { ok: true }; });
  /* Restoring. On a new PC nobody can sign in yet, so without a store of its own this is open to whoever sits at it; with one, only to its owner. */
  let picked: string | null = null; const may = async (req: FastifyRequest) => { const d = onThisPc(req); const own = await ownStore(); if (own && (await owner(req)).tenant.id !== own.id) throw forbidden('SUPER_ADMIN_ONLY', 'Only the owner of the store on this PC can do this.'); return d; };
  app.post('/api/backup/pick', async (req) => { const f = await (await may(req)).pickFile(); if (!f) return { file: null }; const file = await describeBackup(f); picked = f; return { file }; });
  let busy = false;
  app.post('/api/backup/restore', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req) => {
    const d = await may(req); const b = z.object({ code: z.string().max(60).optional() }).parse(req.body ?? {}); if (!picked) throw badRequest('NO_FILE', 'Choose the backup file first.'); if (busy) throw new AppError(409, 'BUSY', 'A backup is already being put back.'); busy = true;
    try { if (await ownStore()) await safetyCopy(); const r = await restore(picked, b.code); picked = null; await d.restored({ jwt: r.jwt, lease: r.lease, backup_key: r.backup_key }); return { ok: true, business: r.business, at: r.at }; } finally { busy = false; }
  });
  /* From practising to real work, once. Only in the Windows app, because it starts with a backup. */
  app.get('/api/start-for-real', async (req) => { const a = await owner(req); return backupsReady() && desktop() ? { ...(await startPreview(a.tenant.id)), this_pc: isThisPc(req) } : null; });
  app.post('/api/start-for-real', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req) => {
    const a = await owner(req); onThisPc(req); const b = z.object({ name: z.string().max(200), stock: z.enum(['keep', 'zero']) }).parse(req.body); if (busy) throw new AppError(409, 'BUSY', 'A backup is being put back or made. Try again in a moment.'); busy = true;
    try { const r = await startForReal(a, req.ip, b); emitTenant(a.tenant.id, 'fresh', {}); void pushStore(a.tenant.id, true).catch((e) => console.error('sending figures failed', e)); return r; } finally { busy = false; }
  });
}
