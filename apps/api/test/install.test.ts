import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readLink } from '@pos/shared';
import type { App, Biz } from './helpers.js';

/* Restoring replaces a whole database, so this file has its own. The addresses are set before anything reads them, hence the late imports. */
const main = process.env.DATABASE_ADMIN_URL!; const dir = mkdtempSync(join(tmpdir(), 'pos-bk-')); const K = 'ab'.repeat(32);
Object.assign(process.env, { DATABASE_ADMIN_URL: main.replace(/\/[^/]+$/, '/pos_install'), POS_BACKUP_DIR: dir, POS_BACKUP_KEY: K });
let app: App; let a: Biz; let H: typeof import('./helpers.js'); let bk: typeof import('../src/services/backup.js'); let inst: typeof import('../src/services/install.js'); let link: typeof import('../src/services/link.js'); let file: string | null = null; let after: any; let port = 0;
beforeAll(async () => {
  const c = new pg.Client({ connectionString: main }); await c.connect(); await c.query('create database pos_install'); await c.end();
  await (await import('../src/db/migrate.js')).runMigrations(); await (await import('../src/db/seed.js')).seed({ history: false, only: 'retail' });
  H = await import('./helpers.js'); bk = await import('../src/services/backup.js'); inst = await import('../src/services/install.js'); link = await import('../src/services/link.js');
  app = await (await import('../src/app.js')).buildApp({ rateLimit: false, desktop: true }); await app.listen({ port: 0, host: '127.0.0.1' }); port = (app.server.address() as { port: number }).port;
  (await import('../src/lib/desktop.js')).setDesktop({ pickFolder: async () => dir, pickFile: async () => file, openFolder: async () => {}, info: async () => ({ lan: true, addresses: ['127.0.0.1'], port, version: '9.9.9' }), allowLan: async () => true, update: async () => upd, checkUpdate: async () => upd, installUpdate: async () => { installed++; return true; }, restored: async (x) => { after = x; } });
}, 90_000);
afterAll(async () => { await app.close(); await (await import('../src/db/client.js')).closeDb(); rmSync(dir, { recursive: true, force: true }); });
const local = { host: 'localhost:4780' }; let code = ''; const upd = { version: '9.9.9', ready: '', checking: false, percent: null, last: null }; let installed = 0;

describe('one version per PC', () => {
  it('seeds and offers only the samples that fit, and asks when nothing was chosen', async () => {
    expect(await inst.loadEdition()).toBeNull(); expect((await H.call(app, 'GET', '/start', undefined, undefined, local)).body).toMatchObject({ has_store: false, edition: null, can_restore: true, samples: [{ name: 'Sample shop' }] });
    expect((await H.call(app, 'POST', '/start', undefined, { business: 'X', name: 'Y', email: 'x@y.test', password: 'Password123!' }, local)).body.error).toBe('EDITION_NEEDED'); expect((await H.call(app, 'GET', '/start', undefined, undefined, { host: 'evil.test' })).status).toBe(403);
    expect(await inst.loadEdition('restaurant')).toBe('restaurant'); expect((await H.call(app, 'GET', '/start', undefined, undefined, local)).body.samples).toEqual([]); await inst.setEdition('retail');
  });
  it('a retail PC has no restaurant parts and refuses a restaurant location', async () => {
    a = await H.business(app); const me = await a.ok('GET', '/auth/me'); expect(me.edition).toBe('retail'); expect(me.tenant.modules).toMatchObject({ restaurant: false, kiosk_qr: false, layaway: true });
    expect((await a.call('POST', '/locations', a.admin, { name: 'Bar', operating_mode: 'full_service', primary_currency: 'USD' })).body.error).toBe('OTHER_EDITION');
  });
  it('offers an update on this PC only, and installs it only when it is there', async () => {
    const c = (m: any, p: string, h?: Record<string, string>) => H.call(app, m, p, a.admin, m === 'POST' ? {} : undefined, h); expect((await c('GET', '/pc/update', local)).body.update.version).toBe('9.9.9'); expect((await c('GET', '/pc/update', { host: '192.168.1.5:4780' })).body.update).toBeNull();
    expect((await c('POST', '/pc/update/install', local)).body.error).toBe('NO_UPDATE'); upd.ready = '10.0.0'; expect((await c('POST', '/pc/update/install', { host: '192.168.1.5:4780' })).body.error).toBe('THIS_PC_ONLY'); expect(installed).toBe(0); expect((await c('POST', '/pc/update/install', local)).status).toBe(200); expect(installed).toBe(1);
  });
});
describe('platform owner', () => {
  it('signs in at this PC, not from the network', async () => {
    const who = { email: 'vendor@posplatform.local', password: 'VendorAdmin123!' }; const far = await H.call(app, 'POST', '/auth/login', undefined, who, { host: '192.168.1.5:4780' });
    expect([far.status, far.body.error, far.headers['set-cookie']]).toEqual([403, 'THIS_PC_ONLY', undefined]); expect((await H.call(app, 'POST', '/auth/login', undefined, who, local)).status).toBe(200);
  });
});
describe('recovery code', () => {
  it('is made by the owner, sets a new password, and ends old sessions', async () => {
    const m = await a.staff('Store Manager'); expect((await a.call('POST', '/recovery-code', m.token, {})).status).toBe(403); code = (await a.ok('POST', '/recovery-code', {})).code; expect(code).toMatch(/^([2-9A-HJ-NP-Z]{5}-){3}[2-9A-HJ-NP-Z]{5}$/);
    expect((await a.call('POST', '/recovery-code', a.admin, { password: 'wrong' })).body.error).toBe('WRONG_PASSWORD'); const email = `admin@${a.slug}.test`; const go = (e: string, c: string) => H.call(app, 'POST', '/auth/recover', undefined, { email: e, code: c, password: 'BrandNew1234' });
    expect((await go(email, 'AAAAA-AAAAA-AAAAA-AAAAA')).status).toBe(401); expect((await go(m.email, code)).status).toBe(401); expect((await go(email, code.toLowerCase().replace(/-/g, ' '))).status).toBe(200);
    await expect(H.signIn(app, email, 'Password123!')).rejects.toThrow(); a.admin = await H.signIn(app, email, 'BrandNew1234');
  });
});
describe('backup and restore', () => {
  it('brings everything back, also on a PC with another key', async () => {
    const p = await a.product('Before "quotes" é 漢', 1234, 7); await a.ok('POST', '/sales', a.sale([{ product_id: p.id, qty: 2 }], [{ method: 'card', amount: 2715 }]));
    const st = await bk.backupNow(); expect(st.error).toBeNull(); const text = readFileSync(st.file!).toString('latin1'); expect(text).not.toContain('quotes'); expect(text).not.toContain(process.env.JWT_SECRET!); file = st.file!;
    await a.product('Added later', 100, 0); process.env.POS_BACKUP_KEY = 'cd'.repeat(32); const post = (u: string, b?: object) => H.call(app, 'POST', u, a.admin, b ?? {}, local);
    expect((await post('/backup/pick')).body.file).toMatchObject({ needs_code: true, has_code: true, edition: 'retail' }); expect((await post('/backup/restore')).body.error).toBe('CODE_NEEDED'); expect((await post('/backup/restore', { code: 'AAAAA-AAAAA-AAAAA-AAAAA' })).body.error).toBe('WRONG_CODE');
    const r = await post('/backup/restore', { code }); expect(r.body).toMatchObject({ ok: true }); expect(after).toMatchObject({ jwt: process.env.JWT_SECRET, backup_key: K }); process.env.POS_BACKUP_KEY = K;
    const list = await a.ok('GET', `/products?location_id=${a.loc}`); expect(list.map((x: any) => [x.name, x.price, x.qty])).toEqual([['Before "quotes" é 漢', 1234, 5]]); expect(await a.stock(p.id)).toBe(5);
  });
  it('keeps every row of every table exactly, for shops and restaurants', async () => {
    await (await import('../src/db/seed.js')).seed({ history: false, only: 'restaurant' }); const c = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL }); await c.connect();
    const print = async () => { const out: Record<string, string> = {}; for (const { t } of (await c.query(`select tablename::text as t from pg_tables where schemaname = 'public'`)).rows) if (!['refresh_tokens', 'app_settings'].includes(t)) out[t] = (await c.query(`select count(*) || ':' || coalesce(md5(string_agg(whole_row_::text, '|' order by whole_row_::text)), '') as h from "${t}" whole_row_`)).rows[0].h; return out; };
    const pr = await a.product('Counted', 100, 1); const count = await a.ok('POST', '/stock-counts', { location_id: a.loc, name: 'Half done' }); const add = (qty: number, kind = 'add') => a.ok('POST', `/stock-counts/${count.id}/entry`, { id: H.id(), product_id: pr.id, kind, qty }); for (let i = 0; i < 4; i++) await add(1);
    const before = await print(); expect(Number(before.restaurant_floor_tables.split(':')[0])).toBeGreaterThan(5); const st = await bk.backupNow(); expect(st.error).toBeNull(); await a.product('Extra', 100, 1); expect(await print()).not.toEqual(before); await bk.restore(st.file!); expect(await print()).toEqual(before);
    await c.query(`select setval('stock_count_entries_seq_seq', 1, false)`); await bk.restore(st.file!); expect((await add(9, 'set')).qty).toBe(9); expect((await add(1)).qty).toBe(10); await c.end(); // a count goes on where it was
  });
  it('refuses a damaged or cut-off file and changes nothing', async () => {
    const good = readFileSync(file!); const bad = Buffer.from(good); bad[bad.length - 60] ^= 1; const f = join(dir, 'bad.posbackup'); const n = (await a.ok('GET', '/products')).length;
    for (const b of [bad, good.subarray(0, good.length - 40)]) { writeFileSync(f, b); await expect(bk.restore(f)).rejects.toThrow(/damaged|incomplete/); } writeFileSync(f, 'hello\n'); await expect(bk.restore(f)).rejects.toThrow(/not a POS backup/); expect((await a.ok('GET', '/products')).length).toBe(n);
  });
  it('is only for the owner, at this PC', async () => { const m = await a.staff('Store Manager'); expect((await H.call(app, 'POST', '/backup/pick', m.token, {}, local)).status).toBe(403); expect((await H.call(app, 'POST', '/backup/pick', undefined, {}, local)).status).toBe(401); expect((await H.call(app, 'POST', '/backup/now', a.admin, {}, { host: '192.168.1.5:4780' })).body.error).toBe('THIS_PC_ONLY'); });
});
const sum = async (c: pg.Client, t: string, where = 'true') => (await c.query(`select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as h from "${t}" x where ${where}`)).rows[0].h as string;
const go = (b: Biz, body: object, headers: Record<string, string> = local, token = b.admin) => H.call(app, 'POST', '/start-for-real', token, body, headers);
/** A store that tried everything out. */
const practise = async () => {
  const b = await H.business(app, { tax: null }); const p = await b.product('Candle', 1000, 20); const sup = await b.ok('POST', '/suppliers', { name: 'Coastal' }); const cust = await b.ok('POST', '/customers', { name: 'Ana', house_credit_limit: 50000 });
  const s1 = b.sale([{ product_id: p.id, qty: 2 }], [{ method: 'cash', amount: 2000 }], { customer_id: cust.id }); await b.ok('POST', '/sales', s1); await b.ok('POST', '/sales', b.sale([{ product_id: p.id, qty: 1 }], [{ method: 'card', amount: 1000 }]));
  await b.ok('POST', '/quotes', { ...b.sale([{ product_id: p.id, qty: 1 }], []), name: 'Hotel', valid_until: '2099-01-01' }); const n = await b.ok('POST', '/stock-counts', { location_id: b.loc, name: 'Try' }); await b.ok('POST', `/stock-counts/${n.id}/entry`, { id: H.id(), product_id: p.id, kind: 'add', qty: 1 });
  await b.ok('POST', '/expenses', { location_id: b.loc, category: 'rent', name: 'Rent', amount: 5000, method: 'bank', spent_on: '2026-12-01' }); return { b, p, sup, cust };
};
describe('start for real', () => {
  it('knows what to do with every table, in an order the database accepts', async () => {
    const st = await import('../src/services/start.js'); const c = await bk.connect(); const all = (await c.query(`select tablename::text as t from pg_tables where schemaname = 'public'`)).rows.map((r) => r.t).sort(); expect([...st.PRACTICE, ...st.DELIVERIES, ...st.RESET, ...st.KEPT].sort()).toEqual(all);
    const fks = (await c.query(`select conrelid::regclass::text as child, confrelid::regclass::text as parent, confdeltype as how from pg_constraint where contype = 'f' and conrelid <> confrelid`)).rows; await c.end();
    for (const order of [st.PRACTICE, [...st.PRACTICE, ...st.DELIVERIES]]) for (const f of fks) { const p = order.indexOf(f.parent); if (p < 0) continue; const at = order.indexOf(f.child); expect(at >= 0 && at < p, `${f.child} points at ${f.parent}`).toBe(true); }
  });
  it('is only for the owner, at this PC, with the right name, and never without a backup', async () => {
    const { b } = await practise(); const m = await b.staff('Store Manager'); const good = { name: b.tenant.name, stock: 'keep' }; const n = async () => (await H.call(app, 'GET', '/start-for-real', b.admin, undefined, local)).body; expect(await n()).toMatchObject({ sales: 2, cards: 0, started_at: null, this_pc: true });
    expect((await go(b, good, local, m.token)).status).toBe(403); expect((await go(b, good, { host: '192.168.1.5:4780' })).body.error).toBe('THIS_PC_ONLY'); expect((await go(b, { ...good, name: 'Other' })).body.error).toBe('WRONG_NAME');
    const real = process.env.POS_BACKUP_DIR; writeFileSync(join(dir, 'not-a-folder'), 'x'); process.env.POS_BACKUP_DIR = join(dir, 'not-a-folder'); expect((await go(b, good)).status).toBe(500); process.env.POS_BACKUP_DIR = real; expect(await n()).toMatchObject({ sales: 2, started_at: null });
  });
  it('clears the practice, keeps the store and everyone else, and works once', async () => {
    const { b, p, cust } = await practise(); const st = await import('../src/services/start.js'); const c = await bk.connect(); const mine = `tenant_id = '${b.tenant.id}'`; const others = `tenant_id <> '${b.tenant.id}'`; const lists = [...st.PRACTICE, ...st.DELIVERIES, ...st.RESET]; const keep = ['users', 'roles', 'locations', 'registers', 'products', 'product_barcodes', 'categories', 'tax_rules', 'suppliers', 'inventory_cost_layers'];
    const snap = async (ts: string[], w: string) => Object.fromEntries(await Promise.all(ts.map(async (t) => [t, await sum(c, t, w)]))); const rest = await snap(lists, others); const kept = await snap(keep, mine); const log = Number((await c.query(`select count(*) as n from security_audit_logs where ${mine}`)).rows[0].n);
    const r = await go(b, { name: `  ${b.tenant.name.toUpperCase()} `, stock: 'keep' }); expect(r.body).toMatchObject({ ok: true }); expect(await snap(lists, others)).toEqual(rest); expect(await snap(keep, mine)).toEqual(kept);
    for (const t of st.PRACTICE.filter((x) => x !== 'inventory_adjustments')) expect(await sum(c, t, mine), t).toBe('0:'); expect((await c.query(`select type, qty_after::int as q from inventory_adjustments where ${mine}`)).rows).toEqual([{ type: 'opening', q: '17' }]); expect(await b.stock(p.id)).toBe(17);
    expect(Number((await c.query(`select count(*) as n from security_audit_logs where ${mine}`)).rows[0].n)).toBe(log + 1); expect((await c.query('select points::int, lifetime_spend::int as spent, house_credit_limit::int as lim from customers where id = $1', [cust.id])).rows[0]).toEqual({ points: '0', spent: '0', lim: '50000' });
    const sold = b.sale([{ product_id: p.id, qty: 1 }], [{ method: 'cash', amount: 1000 }]); await b.ok('POST', '/sales', sold); expect((await c.query(`select receipt_no from sales_transactions where ${mine}`)).rows).toEqual([{ receipt_no: 'R-000001' }]); expect(await b.stock(p.id)).toBe(16);
    expect((await go(b, { name: b.tenant.name, stock: 'zero' })).body.error).toBe('ALREADY_STARTED'); expect((await c.query(`select count(*) as n from sales_transactions where ${mine}`)).rows[0].n).toBe('1');
    const now = new Date().toISOString(); expect([st.wasPractice(now, new Date(Date.now() - 3600_000).toISOString()), st.wasPractice(now, new Date(Date.now() - 60_000).toISOString()), st.wasPractice(null, now), st.wasPractice(now, undefined)]).toEqual([true, false, false, false]);
    const f = readdirSync(join(dir, 'daily')).filter((x) => x.includes('-before-start')).sort().at(-1)!; await c.end(); await bk.restore(join(dir, 'daily', f)); expect((await H.call(app, 'GET', '/start-for-real', b.admin, undefined, local)).body).toMatchObject({ sales: 2, started_at: null }); expect(await b.stock(p.id)).toBe(17); // undone
  });
  it('can start the stock at zero', async () => {
    const { b, p } = await practise(); expect((await go(b, { name: b.tenant.name, stock: 'zero' })).body).toMatchObject({ ok: true }); expect(await b.stock(p.id)).toBe(0); const c = await bk.connect(); const st = await import('../src/services/start.js'); for (const t of [...st.PRACTICE, ...st.DELIVERIES]) expect(await sum(c, t, `tenant_id = '${b.tenant.id}'`), t).toBe('0:'); await c.end();
    await b.ok('POST', '/inventory/count', { location_id: b.loc, product_id: p.id, counted_qty: 12, reason: 'First count' }); expect(await b.stock(p.id)).toBe(12);
  });
});
describe('start for real, with other PCs', () => {
  it('sets aside practice sales that an offline register uploads later, and takes in real ones', async () => {
    const { b, p } = await practise(); const dev = { 'x-device-token': (await b.ok('POST', `/registers/${b.reg}/pair`)).device_token }; expect((await go(b, { name: b.tenant.name, stock: 'keep' })).body.ok).toBe(true); const c = await bk.connect(); const n = async () => Number((await c.query(`select count(*) as n from sales_transactions where tenant_id = $1`, [b.tenant.id])).rows[0].n);
    const old = { id: H.id(), seq: 1, user_id: (await b.ok('GET', '/auth/me')).user.id, kind: 'cash_movement', occurred_at: new Date(Date.now() - 3 * 3600_000).toISOString(), payload: b.sale([{ product_id: p.id, qty: 1 }], []) }; const up = () => H.call(app, 'POST', '/sync/mutations', undefined, { mutations: [old] }, dev);
    expect((await up()).body.results).toEqual([{ id: old.id, status: 'applied' }]); expect((await up()).body.results).toEqual([{ id: old.id, status: 'duplicate' }]); expect(await n()).toBe(0); expect((await c.query('select status, error from sync_mutations where id = $1', [old.id])).rows[0]).toMatchObject({ status: 'applied', error: expect.stringMatching(/practising/) }); await c.end();
  });
  it('clears the practice days at the main PC too, also old ones', async () => {
    const owner = await H.business(app); const { b } = await practise(); const l = await owner.ok('POST', '/linked-stores', { name: 'Branch' }); await b.ok('POST', '/uplink', { code: l.code }); const c = await bk.connect(); await c.query(`update sales_transactions set completed_at = now() - interval '100 days' where tenant_id = $1 and receipt_no = 'R-000001'`, [b.tenant.id]); await c.end();
    const d = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10); const sales = async () => (await owner.ok('GET', `/stores/report?from=${d(-120)}&to=${d(1)}`)).stores.filter((x: any) => x.linked).flatMap((x: any) => x.days).reduce((a: number, x: any) => a + x.sales, 0); expect(await link.pushStore(b.tenant.id, true)).toEqual({ ok: true }); expect(await sales()).toBe(2);
    expect((await go(b, { name: b.tenant.name, stock: 'keep' })).body.ok).toBe(true); for (let i = 0; i < 50 && (await sales()); i++) await new Promise((r) => setTimeout(r, 100)); expect(await sales()).toBe(0);
  });
});
describe('linked stores', () => {
  it('sends sales from one store to the owner’s reports, and stops when removed', async () => {
    const owner = await H.business(app); const other = await H.business(app); const l = await owner.ok('POST', '/linked-stores', { name: 'Harbour branch' }); expect(readLink(l.code)?.urls).toEqual([`http://127.0.0.1:${port}`]); expect(JSON.stringify(await owner.ok('GET', '/linked-stores'))).not.toContain(readLink(l.code)!.key);
    expect((await owner.call('POST', '/uplink', owner.admin, { code: l.code })).body.error).toBe('LINK_TO_SELF'); expect((await other.call('POST', '/uplink', other.admin, { code: l.code.slice(0, -9) })).status).toBe(400); await other.ok('POST', '/uplink', { code: l.code });
    const p = await other.product('Fish', 1000); const x = other.sale([{ product_id: p.id, qty: 3 }], [{ method: 'cash', amount: 3300 }]); await other.ok("POST", "/sales", x);
    expect(await link.pushStore(other.tenant.id, true)).toEqual({ ok: true }); expect((await link.pushStore(other.tenant.id)).ok).toBe(true); const d = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10); const get = async () => (await owner.ok('GET', `/stores/report?from=${d(-2)}&to=${d(1)}`)).stores; const s = (await get()).find((y: any) => y.linked);
    expect(s).toMatchObject({ store: 'Harbour branch', location: 'Shop', currency: 'USD' }); expect(s.days.filter((y: any) => y.sales)).toMatchObject([{ sales: 1, net: 3000, tax: 300, total: 3300, payments: { cash: 3300 }, products: [{ name: 'Fish', qty: 3, net: 3000 }] }]);
    expect((await other.ok('GET', `/stores/report?from=${d(-2)}&to=${d(1)}`)).stores.every((y: any) => !y.linked)).toBe(true);
    const k = readLink(l.code)!; expect((await H.call(app, 'POST', `/link/${k.target}`, undefined, { data: await link.seal(k.key, k.target, { sent: 1 }) })).status).toBe(400); expect((await H.call(app, 'POST', `/link/${k.target}`, undefined, { data: await link.seal(link.linkKey(), k.target, {}) })).status).toBe(401);
    await owner.ok('POST', `/linked-stores/${l.id}/archive`); expect(await link.pushStore(other.tenant.id)).toMatchObject({ ok: false, error: expect.stringMatching(/no longer accepts/) }); expect((await get()).some((y: any) => y.linked)).toBe(false);
  });
});
