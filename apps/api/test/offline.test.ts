import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { business, call, id, makeApp, type App, type Biz } from './helpers.js';

let app: App; let b: Biz; let cashier: Awaited<ReturnType<Biz['staff']>>; let dev: Record<string, string>; let seq = 0;
beforeAll(async () => { app = await makeApp(); b = await business(app); cashier = await b.staff('Cashier'); dev = { 'x-device-token': (await b.ok('POST', `/registers/${b.reg}/pair`)).device_token }; }); afterAll(() => app.close());
const offline = (p: any, qty: number, unit = p.price) => { const s = b.sale([{ product_id: p.id, qty }], [{ method: 'cash', amount: Math.round(unit * qty * 1.1) }]); return { id: id(), seq: ++seq, kind: 'sale', user_id: cashier.id, occurred_at: new Date(Date.now() - 3600_000).toISOString(), payload: { ...s, charged: s.lines.map((l) => ({ line_id: l.id, unit_price: unit })) } }; };
const push = (mutations: unknown[]) => call(app, 'POST', '/sync/mutations', undefined, { mutations }, dev);

describe('offline sync', () => {
  it('gives a paired agent what it needs, and nobody else', async () => { const r = await call(app, 'GET', '/sync/snapshot', undefined, undefined, dev); expect(r.status).toBe(200); expect(r.body.users.some((u: any) => u.id === cashier.id && u.pin_hash)).toBe(true); expect(JSON.stringify(r.body)).not.toMatch(/password_hash|"cost"/); expect((await call(app, 'GET', '/sync/snapshot')).status).toBe(401); expect((await call(app, 'GET', '/sync/snapshot', undefined, undefined, { 'x-device-token': `${dev['x-device-token']}x` })).status).toBe(401); });
  it('applies each record once, however often it is sent', async () => { const p = await b.product('Off', 1000, 10); const m = offline(p, 2); expect((await push([m])).body.results[0].status).toBe('applied'); expect((await push([m])).body.results[0].status).toBe('duplicate'); expect(await b.stock(p.id)).toBe(8); const s = await b.ok('GET', `/sales/${m.payload.id}`); expect(s).toMatchObject({ is_offline: true, total: 2200 }); expect(Date.parse(s.completed_at)).toBeLessThan(Date.now() - 3000_000); });
  it('accepts an oversell, goes negative, warns a manager, and clears when recounted', async () => {
    const p = await b.product('Over', 1000, 1); expect((await push([offline(p, 1), offline(p, 1)])).body.results.map((r: any) => r.status)).toEqual(['applied', 'applied']); expect(await b.stock(p.id)).toBe(-1); const mine = async () => (await b.ok('GET', '/alerts')).filter((a: any) => a.kind === 'offline_oversell' && a.detail.product_id === p.id); expect(await mine()).toHaveLength(1);
    expect((await b.call('POST', '/sales', cashier.token, b.sale([{ product_id: p.id, qty: 1 }], [{ method: 'card', amount: 1100 }]))).body.error).toBe('ZERO_STOCK_FREEZE'); await b.ok('POST', '/inventory/count', { location_id: b.loc, product_id: p.id, counted_qty: 4, reason: 'recount' }); expect(await mine()).toHaveLength(0);
  });
  it('keeps the price the customer really paid', async () => { const p = await b.product('Old', 1000, 10); const m = offline(p, 1, 900); expect((await push([m])).body.results[0].status).toBe('applied'); expect((await b.ok('GET', `/sales/${m.payload.id}`)).total).toBe(990); expect((await b.ok('GET', '/audit-log')).some((a: any) => a.action === 'offline_price_difference' && a.entity_id === m.payload.id)).toBe(true); });
  it('one bad record does not block the rest, and is kept for a manager', async () => { const p = await b.product('Mix', 1000, 10); const bad = offline({ id: id(), price: 100 }, 1); const r = (await push([bad, offline(p, 1)])).body.results; expect(r.map((x: any) => x.status)).toEqual(['failed', 'applied']); expect((await b.ok('GET', '/alerts')).some((a: any) => a.kind === 'sync_failed' && a.detail.mutation_id === bad.id)).toBe(true); });
  it('ends an old pairing when the register is paired again', async () => { const t = await b.ok('POST', '/registers', { location_id: b.loc, name: 'R9' }); const one = (await b.ok('POST', `/registers/${t.id}/pair`)).device_token; await b.ok('POST', `/registers/${t.id}/pair`); expect((await call(app, 'GET', '/sync/lease', undefined, undefined, { 'x-device-token': one })).status).toBe(401); });
});

describe('stores without PINs', () => {
  it('the agent also gets people who have no PIN, and a custom amount uploads with its name', async () => {
    const snap = async () => (await call(app, 'GET', '/sync/snapshot', undefined, undefined, dev)).body; const one = await snap(); expect(one.users.some((u: any) => u.pin_hash === '')).toBe(true); const x = one.products.find((p: any) => p.is_open_price); const m = offline(x, 1, 700); Object.assign(m.payload.lines[0], { name: 'Key copy', price_override: 700 }); expect((await push([m])).body.results[0].status).toBe('applied');
    const d = await b.ok('GET', `/sales/${m.payload.id}`); expect(d.total).toBe(770); expect(d.lines[0]).toMatchObject({ name: 'Key copy', original_price: 700 });
    await b.ok('PUT', `/locations/${b.loc}`, { name: 'Shop', operating_mode: 'retail', primary_currency: 'USD', settings: { accountability: 'shared_pin' } }); expect((await snap()).users.every((u: any) => u.pin_hash)).toBe(true);
  });
});
