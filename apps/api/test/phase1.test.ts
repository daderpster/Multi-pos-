import { buildApp } from '../src/app.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createPublicKey, verify } from 'node:crypto';
import Stripe from 'stripe';
import { rows, vendorDb, withTenant } from '../src/db/client.js';
import * as s from '../src/db/schema.js';
import { billingSweep } from '../src/services/billing.js';
import { business, call, id, makeApp, signIn, vendorToken, type App, type Biz } from './helpers.js';

let app: App; let a: Biz; let b: Biz; let vendor: string; let manager: string; let pa: any; let pb: any;
beforeAll(async () => { app = await makeApp(); [a, b] = [await business(app), await business(app)]; vendor = await vendorToken(app); manager = (await a.staff('Store Manager')).token; pa = await a.product('Alpha', 1000); pb = await b.product('Beta', 2000); });
afterAll(() => app.close());

describe('tenant isolation', () => {
  it('hides other tenants at the API', async () => {
    expect((await a.ok('GET', '/products')).map((p: any) => p.id)).toEqual([pa.id]);
    expect((await a.call('PATCH', `/products/${pb.id}`, a.admin, { name: 'hacked' })).status).toBe(404);
    expect((await a.call('GET', `/pos/bootstrap?location_id=${b.loc}`, a.admin)).status).toBe(404);
    expect((await a.call('POST', '/users', a.admin, { name: 'x', email: 'x@y.test', role_id: b.roles[1].id })).status).toBe(404);
  });
  it('is enforced by PostgreSQL itself, with no WHERE clause', async () => {
    const seen = await withTenant(a.tenant.id, (tx) => tx.select().from(s.products)); expect(seen.map((p) => p.id)).toEqual([pa.id]);
    expect(await withTenant(a.tenant.id, (tx) => tx.select().from(s.products).where(eq(s.products.id, pb.id)))).toEqual([]);
    expect(await withTenant(a.tenant.id, (tx) => tx.update(s.products).set({ name: 'x' }).where(eq(s.products.id, pb.id)).returning())).toEqual([]);
    await expect(withTenant(a.tenant.id, (tx) => tx.insert(s.categories).values({ tenant_id: b.tenant.id, name: 'planted' }))).rejects.toThrow();
    expect((await withTenant(a.tenant.id, (tx) => tx.select().from(s.tenants))).map((t) => t.id)).toEqual([a.tenant.id]);
  });
  it('refuses a foreign key pointing into another tenant', async () => { await expect(withTenant(a.tenant.id, (tx) => tx.insert(s.product_barcodes).values({ tenant_id: a.tenant.id, product_id: pb.id, barcode: 'x' }))).rejects.toThrow(); });
  it('covers every table that has a tenant_id', async () => {
    const bad = await withTenant(a.tenant.id, (tx) => rows(tx, sql`select c.relname from pg_class c join pg_attribute t on t.attrelid = c.oid and t.attname = 'tenant_id' where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace and not (c.relrowsecurity and c.relforcerowsecurity)`)); expect(bad).toEqual([]);
    const [r] = await withTenant(a.tenant.id, (tx) => rows(tx, sql`select rolsuper, rolbypassrls, current_user as u from pg_roles where rolname = current_user`)); expect(r).toEqual({ rolsuper: false, rolbypassrls: false, u: 'pos_app' });
  });
  it('gives the vendor role no access to business data', async () => { await expect(vendorDb.select().from(s.products)).rejects.toThrow(); await expect(vendorDb.select().from(s.sales_transactions)).rejects.toThrow(); });
  it('keeps vendor and tenant APIs apart', async () => { expect((await call(app, 'GET', '/vendor/tenants', a.admin)).status).toBe(403); expect((await call(app, 'GET', '/products', vendor)).status).toBe(403); expect((await call(app, 'GET', '/products')).status).toBe(401); expect((await call(app, 'GET', '/products', 'junk')).status).toBe(401); });
});
describe('zero-delete rule', () => {
  it('refuses a manager with 403, logs it, and lets the Super Admin delete', async () => {
    const p = await a.product('Doomed', 100, 0); const r = await a.call('DELETE', `/products/${p.id}`, manager); expect(r.status).toBe(403); expect(r.body.error).toBe('ZERO_DELETE');
    expect((await a.ok('GET', '/audit-log')).some((l: any) => l.action === 'permanent_delete_denied' && l.detail.url.includes(p.id))).toBe(true);
    expect((await a.call('DELETE', `/products/${p.id}`, a.admin)).status).toBe(200); expect((await a.ok('GET', '/products')).some((x: any) => x.id === p.id)).toBe(false);
  });
  it('can be granted per user, only by the Super Admin, and revoked at once', async () => {
    const m = await a.staff('Store Manager'); expect((await a.call('POST', `/users/${m.id}/permanent-delete`, manager, { allow: true })).status).toBe(403); await a.ok('POST', `/users/${m.id}/permanent-delete`, { allow: true });
    const p = await a.product('Doomed2', 100, 0); expect((await a.call('DELETE', `/products/${p.id}`, m.token)).status).toBe(200); await a.ok('POST', `/users/${m.id}/permanent-delete`, { allow: false }); const q = await a.product('Kept', 100, 0); expect((await a.call('DELETE', `/products/${q.id}`, m.token)).status).toBe(403);
  });
  it('cannot be smuggled in through a role', async () => { expect((await a.call('POST', '/roles', a.admin, { name: 'Sneaky', permissions: { can_permanent_delete: true } })).body.error).toBe('DELETE_IS_PER_USER'); });
  it('refuses to delete anything with history', async () => { const r = await a.call('DELETE', `/products/${pa.id}`, a.admin); expect(r.status).toBe(409); expect(r.body.error).toBe('HAS_HISTORY'); });
  it('keeps audit and stock ledgers append-only in the database', async () => { await expect(withTenant(a.tenant.id, (tx) => tx.delete(s.security_audit_logs))).rejects.toThrow(); await expect(withTenant(a.tenant.id, (tx) => tx.update(s.inventory_adjustments).set({ reason: 'x' }))).rejects.toThrow(); });
});
describe('roles', () => {
  it('blocks privilege escalation', async () => {
    const m = await a.custom({ can_manage_users: true, can_sell: true }); expect((await a.call('POST', '/roles', m.token, { name: 'Boss', permissions: { can_close_z_report: true } })).body.error).toBe('ESCALATION');
    expect((await a.call('POST', '/users', m.token, { name: 'z', email: 'z@z.test', role_id: a.roles.find((r) => r.is_super_admin)!.id })).status).toBe(403); expect((await a.call('PATCH', `/users/not-an-id`, m.token, {})).status).toBe(400);
    expect((await a.call('PATCH', `/users/${(await vendorDb.select().from(s.users).where(eq(s.users.email, `admin@${a.slug}.test`)))[0].id}`, m.token, { password: 'NewPassword1!' })).status).toBe(403);
  });
  it('applies permission changes without a new login', async () => { const m = await a.custom({ can_manage_catalog: true }); expect((await a.call('POST', '/categories', m.token, { name: 'One' })).status).toBe(200); const role = a.roles.at(-1)!; await a.ok('PUT', `/roles/${role.id}`, { name: role.name, permissions: {} }); expect((await a.call('POST', '/categories', m.token, { name: 'Two' })).status).toBe(403); });
  it('protects the last Super Admin', async () => { const [u] = await vendorDb.select().from(s.users).where(eq(s.users.email, `admin@${b.slug}.test`)); expect((await b.call('PATCH', `/users/${u.id}`, b.admin, { is_active: false })).body.error).toBe('LAST_SUPER_ADMIN'); });
  it('never returns password or PIN hashes, and hides cost without permission', async () => { const c = await a.staff('Cashier'); expect(JSON.stringify(await a.ok('GET', '/users'))).not.toMatch(/scrypt|pin_hash|password_hash/); expect(JSON.stringify((await a.call('GET', '/products', c.token)).body)).not.toContain('"cost"'); });
});
describe('sign-in', () => {
  it('rotates refresh tokens and ends the family when one is replayed', async () => {
    const l = await call(app, 'POST', '/auth/login', undefined, { email: `admin@${a.slug}.test`, password: 'Password123!' }); const cookie = String(l.headers['set-cookie']).split(';')[0]; expect(String(l.headers['set-cookie'])).toMatch(/HttpOnly.*SameSite=Strict/); expect(JSON.stringify(l.body)).not.toContain('refresh');
    const r = await call(app, 'POST', '/auth/refresh', undefined, {}, { cookie }); expect(r.status).toBe(200); const next = String(r.headers['set-cookie']).split(';')[0]; await vendorDb.update(s.refresh_tokens).set({ used_at: new Date(Date.now() - 60_000) }).where(sql`used_at is not null and user_id = (select id from users where email = ${`admin@${a.slug}.test`})`);
    expect((await call(app, 'POST', '/auth/refresh', undefined, {}, { cookie })).status).toBe(401); expect((await call(app, 'POST', '/auth/refresh', undefined, {}, { cookie: next })).status).toBe(401);
  });
  it('switches cashier by PIN, and locks after repeated wrong PINs', async () => {
    const c = await b.staff('Cashier'); const ok = await b.call('POST', '/auth/pin', b.admin, { pin: c.pin }); expect(ok.body.profile.user.id).toBe(c.id); expect((await call(app, 'POST', '/auth/pin', undefined, { pin: c.pin })).status).toBe(401);
    for (let i = 0; i < 5; i++) expect((await b.call('POST', '/auth/pin', b.admin, { pin: '0000' })).status).toBe(401); expect((await b.call('POST', '/auth/pin', b.admin, { pin: '0000' })).status).toBe(429);
  });
  it('locks an account after eight wrong passwords', async () => { const c = await b.staff('Cashier'); for (let i = 0; i < 8; i++) await call(app, 'POST', '/auth/login', undefined, { email: c.email, password: 'wrong' }); expect((await call(app, 'POST', '/auth/login', undefined, { email: c.email, password: 'Password123!' })).status).toBe(429); });
});
describe('first run on a Windows PC', () => {
  it('exists only in the desktop app, only for this PC, and only until there is a store', async () => {
    expect((await call(app, 'GET', '/start')).status).toBe(404); const d = await buildApp({ rateLimit: false, desktop: true }); const b = { business: 'Mine', name: 'Me', email: 'me@mine.test', password: 'Password123!' }; const send = (host: string, remoteAddress: string, method: 'GET' | 'POST' = 'POST') => d.inject({ method, url: '/api/start', headers: { host }, remoteAddress, ...(method === 'POST' ? { payload: b } : {}) });
    expect((await send('localhost:4780', '127.0.0.1', 'GET')).json().has_store).toBe(true); expect((await send('localhost:4780', '127.0.0.1')).statusCode).toBe(409); expect((await send('localhost:4780', '192.168.1.20')).statusCode).toBe(403); expect((await send('evil.example', '127.0.0.1')).statusCode).toBe(403); await d.close();
  });
});
describe('vendor portal', () => {
  it('suspending a tenant blocks its API at once and ends its offline lease; activating restores both', async () => {
    const t = await business(app); const pair = await t.ok('POST', `/registers/${t.reg}/pair`); const dev = { 'x-device-token': pair.device_token }; expect((await t.call('GET', '/products', t.admin)).status).toBe(200); const before = (await call(app, 'GET', '/sync/lease', undefined, undefined, dev)).body;
    const [h, p, sig] = before.lease.split('.'); expect(verify(null, Buffer.from(`${h}.${p}`), createPublicKey(before.public_key), Buffer.from(sig, 'base64url'))).toBe(true); expect(JSON.parse(Buffer.from(p, 'base64url').toString()).status).toBe('active');
    const sus = await call(app, 'POST', `/vendor/tenants/${t.tenant.id}/status`, vendor, { status: 'suspended', reason: 'test' }); expect(new Date(sus.body.offline_lease_expires_at).getTime()).toBeLessThanOrEqual(Date.now());
    const r = await t.call('GET', '/products', t.admin); expect(r.status).toBe(402); expect(r.body.error).toBe('TENANT_SUSPENDED'); await expect(signIn(app, `admin@${t.slug}.test`, 'Password123!')).rejects.toThrow(/402/); expect((await call(app, 'GET', '/sync/snapshot', undefined, undefined, dev)).status).toBe(402);
    const claims = JSON.parse(Buffer.from((await call(app, 'GET', '/sync/lease', undefined, undefined, dev)).body.lease.split('.')[1], 'base64url').toString()); expect(claims.status).toBe('suspended'); expect(Date.parse(claims.lease_expires_at)).toBeLessThanOrEqual(Date.now());
    await call(app, 'POST', `/vendor/tenants/${t.tenant.id}/status`, vendor, { status: 'active' }); expect((await t.call('GET', '/products', t.admin)).status).toBe(200);
  });
  it('switches modules off per tenant', async () => { await call(app, 'PATCH', `/vendor/tenants/${b.tenant.id}`, vendor, { modules: { warehouse: false } }); expect((await b.call('GET', '/purchase-orders', b.admin)).body.error).toBe('MODULE_DISABLED'); await call(app, 'PATCH', `/vendor/tenants/${b.tenant.id}`, vendor, { modules: { warehouse: true } }); expect((await b.call('GET', '/purchase-orders', b.admin)).status).toBe(200); });
  it('invoices per location and register once per period, and paying extends the lease', async () => {
    const inv = (await call(app, 'POST', `/vendor/tenants/${a.tenant.id}/invoice`, vendor)).body; expect(inv.amount).toBe(29900 + 7900 + 2900); expect((await call(app, 'POST', `/vendor/tenants/${a.tenant.id}/invoice`, vendor)).body.id).toBe(inv.id); const paid = (await call(app, 'POST', `/vendor/invoices/${inv.id}/paid`, vendor, { reference: 'wire 1' })).body; expect(paid.status).toBe('paid');
    const [t] = await vendorDb.select().from(s.tenants).where(eq(s.tenants.id, a.tenant.id)); expect(t.subscription_ends_at.toISOString()).toBe(new Date(inv.period_end).toISOString()); expect(t.offline_lease_expires_at.getTime()).toBeGreaterThan(t.subscription_ends_at.getTime());
  });
  it('accepts a signed Stripe payment and rejects a forged one', async () => {
    const inv = (await call(app, 'POST', `/vendor/tenants/${b.tenant.id}/invoice`, vendor)).body; const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'checkout.session.completed', data: { object: { id: 'cs_1', payment_status: 'paid', client_reference_id: inv.id, payment_intent: 'pi_1' } } }); const sig = new Stripe('sk_test_x').webhooks.generateTestHeaderString({ payload, secret: 'whsec_test_secret' });
    const post = (x: string) => app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'stripe-signature': x, 'content-type': 'application/json' }, payload }); expect((await post('t=1,v1=bad')).statusCode).toBe(400); expect((await post(sig)).statusCode).toBe(200); expect((await call(app, 'GET', '/vendor/invoices', vendor)).body.find((i: any) => i.id === inv.id)).toMatchObject({ status: 'paid', paid_via: 'stripe' });
  });
  it('moves an unpaid tenant through grace to suspension', async () => { const t = await business(app); const [x] = await vendorDb.select().from(s.tenants).where(eq(s.tenants.id, t.tenant.id)); const st = async () => (await vendorDb.select().from(s.tenants).where(eq(s.tenants.id, t.tenant.id)))[0].account_status; const at = async (days: number) => { await vendorDb.update(s.tenants).set({ subscription_ends_at: new Date(Date.now() - days * 864e5) }).where(eq(s.tenants.id, x.id)); await billingSweep(); }; await at(1); expect(await st()).toBe('grace_period'); expect((await t.call('GET', '/products', t.admin)).status).toBe(200); await at(8); expect(await st()).toBe('suspended'); expect((await t.call('GET', '/products', t.admin)).status).toBe(402); });
  it('carries support tickets both ways', async () => { const t = await a.ok('POST', '/support', { subject: 'Printer', body: 'It is jammed', diagnostics: { os: 'win' } }); expect((await b.ok('GET', '/support')).some((x: any) => x.id === t.id)).toBe(false); await call(app, 'POST', `/vendor/tickets/${t.id}/reply`, vendor, { body: 'Try again', status: 'in_progress' }); expect((await a.ok('GET', '/support')).find((x: any) => x.id === t.id)).toMatchObject({ status: 'in_progress', replies: [{ body: 'Try again' }] }); });
  it('manages plans', async () => { const p = (await call(app, 'POST', '/vendor/plans', vendor, { name: `Plan ${id()}`, base_price: 100, price_per_location: 0, price_per_register: 0, billing_cycle: 'yearly' })).body; expect((await call(app, 'DELETE', `/vendor/plans/${p.id}`, vendor)).status).toBe(200); expect((await call(app, 'DELETE', `/vendor/plans/${a.tenant.plan_id}`, vendor)).body.error).toBe('PLAN_IN_USE'); expect((await call(app, 'GET', '/vendor/overview', vendor)).body.tenants.total).toBeGreaterThan(3); });
});
