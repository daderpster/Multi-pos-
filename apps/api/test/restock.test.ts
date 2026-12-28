import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { business, makeApp, type App, type Biz } from './helpers.js';

let app: App; let b: Biz; let clerk: Awaited<ReturnType<Biz['staff']>>; let sup: string; const db = new pg.Client(process.env.DATABASE_ADMIN_URL);
beforeAll(async () => { await db.connect(); app = await makeApp(); b = await business(app); clerk = await b.staff('Warehouse Clerk'); sup = (await b.ok('POST', '/suppliers', { name: 'Fast & Co', lead_days: 4 })).id; }); afterAll(async () => { await db.end(); await app.close(); });

/** Moves everything that happened to a product so far into the past. The app itself can never do this. */
const age = (id: string, days: number) => db.query(`update inventory_adjustments set created_at = created_at - make_interval(days => $2) where product_id = $1`, [id, days]);
const sell = (id: string, qty: number, price: number) => b.ok('POST', '/sales', b.sale([{ product_id: id, qty }], [{ method: 'card', amount: Math.round(qty * price * 1.1) }]));
const list = async (x = '', loc = b.loc) => (await b.ok('GET', `/reorder?location_id=${loc}${x}`, undefined, clerk.token)).items as any[]; const find = async (id: string, x = '') => (await list(x)).find((i) => i.product_id === id);
const slow = async (days: number, tk = b.admin) => (await b.ok('GET', `/slow-stock?location_id=${b.loc}&days=${days}`, undefined, tk)); const isSlow = async (id: string, days: number) => (await slow(days)).items.some((i: any) => i.product_id === id);

describe('what to order', () => {
  it('works out the order from sales, then counts it as on its way', async () => {
    const p = await b.product('Runner', 100, 64, { supplier_id: sup }); await age(p.id, 100); await sell(p.id, 60, 100); // 60 in 60 days, 4 left, delivery in 4 days
    const x = await find(p.id); expect(x).toMatchObject({ supplier: 'Fast & Co', lead_days: 4, on_hand: 4, on_order: 0, per_day: 1, days_left: 4, qty: 30, reason: 'sales' }); expect((await find(p.id, '&cover=7')).qty).toBe(7); expect((await find(p.id, '&window=30')).per_day).toBe(2);
    const po = await b.ok('POST', '/purchase-orders', { supplier_id: sup, location_id: b.loc, items: [{ product_id: p.id, qty_ordered: x.qty, unit_cost: 50 }] }, clerk.token); expect(await find(p.id)).toBeUndefined();
    await b.ok('POST', `/purchase-orders/${po.id}/receive`, { close_backorders: true, items: [{ po_item_id: po.items[0].id, qty: 1, unit_cost: 50 }] }, clerk.token); expect(await find(p.id)).toMatchObject({ on_hand: 5, on_order: 0 });
  });
  it('leaves out the days an item was sold out', async () => {
    const p = await b.product('Gone', 100, 30); await age(p.id, 10); await sell(p.id, 30, 100); await age(p.id, 30); // in stock 40 days ago, sold out 30 days ago
    expect(await find(p.id)).toMatchObject({ on_hand: 0, per_day: 2.14, days_left: 0 }); // 30 in 14 days, not 30 in 40
  });
  it('does not take returned goods or a write-off for sales', async () => {
    const p = await b.product('Back', 100, 20); await age(p.id, 100); const s = await sell(p.id, 10, 100); await b.ok('POST', '/returns', { id: crypto.randomUUID(), register_id: b.reg, original_sale_id: s.id, method: 'card', reason: 'changed mind', lines: [{ sale_line_id: s.lines[0].id, qty: 10 }] }); await b.ok('POST', '/inventory/write-off', { location_id: b.loc, product_id: p.id, qty: 19, type: 'damage', reason: 'dropped' }); expect(await find(p.id)).toBeUndefined();
  });
  it('keeps to the minimum and maximum, and drops archived products and suppliers', async () => {
    const p = await b.product('Shelf', 100, 2, { supplier_id: sup }); await b.ok('PUT', `/products/${p.id}/location/${b.loc}`, { min_qty: 5, max_qty: 20 }); expect(await find(p.id)).toMatchObject({ qty: 18, reason: 'minimum', days_left: null });
    const old = (await b.ok('POST', '/suppliers', { name: 'Closed' })).id; await b.ok('PATCH', `/products/${p.id}`, { supplier_id: old }); await b.ok('POST', `/suppliers/${old}/archive`); expect(await find(p.id)).toMatchObject({ supplier: null, supplier_id: null }); await b.ok('POST', `/products/${p.id}/archive`); expect(await find(p.id)).toBeUndefined();
  });
  it('counts a transfer as on its way to the shop and as used by the warehouse', async () => {
    const wh = (await b.ok('POST', '/locations', { name: 'Depot', operating_mode: 'retail', primary_currency: 'USD', is_warehouse: true })).id; const p = await b.product('Boxed', 100, 0); await b.ok('POST', '/inventory/count', { location_id: wh, product_id: p.id, counted_qty: 70, reason: 'first count' }); await age(p.id, 100);
    await b.ok('PUT', `/products/${p.id}/location/${b.loc}`, { min_qty: 5, max_qty: 20 }); expect((await find(p.id)).qty).toBe(20); await b.ok('POST', '/transfers', { from_location_id: wh, to_location_id: b.loc, items: [{ product_id: p.id, qty: 60 }] }, clerk.token); expect(await find(p.id)).toBeUndefined(); expect((await list('', wh)).find((i) => i.product_id === p.id)).toMatchObject({ per_day: 1, on_hand: 10 });
  });
  it('is only for people who order, and never shows another business', async () => { const c = await b.staff('Cashier'); expect((await b.call('GET', `/reorder?location_id=${b.loc}`, c.token)).status).toBe(403); const other = await business(app); expect((await other.call('GET', `/reorder?location_id=${b.loc}`, other.admin)).status).toBe(404); expect((await other.call('GET', `/slow-stock?location_id=${b.loc}`, other.admin)).status).toBe(404); });
  it('writes the order for the supplier, and says when email is off', async () => {
    const p = await b.product('Lamp <b>', 1000, 1); const po = await b.ok('POST', '/purchase-orders', { supplier_id: sup, location_id: b.loc, expected_at: '2027-01-15', items: [{ product_id: p.id, qty_ordered: 3, unit_cost: 250 }] }, clerk.token); const d = await b.ok('GET', `/purchase-orders/${po.id}/print`, undefined, clerk.token); expect(d.text).toContain('Wanted by: 2027-01-15'); expect(d.text).toContain('3 x Lamp <b>'); expect(d.html).not.toContain('Lamp <b>'); expect(d.html).toContain('USD 7.50');
    expect((await b.call('POST', `/purchase-orders/${po.id}/email`, clerk.token, { to: 'x@example.test' })).body.error).toBe('MAIL_OFF'); expect((await b.call('POST', `/purchase-orders/${po.id}/email`, (await b.staff('Cashier')).token, { to: 'x@example.test' })).status).toBe(403);
  });
});
describe('slow stock', () => {
  it('lists what nobody bought, with the money in it, and not what just arrived', async () => {
    const dead = await b.product('Dusty', 1000, 4); const fresh = await b.product('Fresh', 1000, 4); const sold = await b.product('Seller', 1000, 4); const once = await b.product('Once', 1000, 4); const none = await b.product('Empty', 1000, 1);
    await sell(once.id, 1, 1000); await sell(none.id, 1, 1000); for (const p of [dead, once, none]) await age(p.id, 100); await age(sold.id, 100); await sell(sold.id, 1, 1000);
    const r = await slow(90); const by = (id: string) => r.items.find((i: any) => i.product_id === id); expect(by(dead.id)).toMatchObject({ days: 100, last_sold: null, on_hand: 4, value: 2000, offer: null }); expect(by(once.id)).toMatchObject({ days: 100, on_hand: 3, value: 1500 }); expect(by(once.id).last_sold).toBeTruthy(); for (const p of [fresh, sold, none]) expect(by(p.id)).toBeUndefined(); expect(await isSlow(dead.id, 120)).toBe(false); expect(r.stock_value).toBeGreaterThanOrEqual(3500);
    await b.ok('POST', '/promotions', { name: 'Clearance', kind: 'percent', value: 30, applies_to: 'products', target_ids: [dead.id], starts_on: r.today, ends_on: r.today, location_ids: [b.loc] }); const again = (await slow(90)).items; expect(again.find((i: any) => i.product_id === dead.id).offer).toBe('Clearance'); expect(again.find((i: any) => i.product_id === once.id).offer).toBeNull();
    const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10); const rep = await b.ok('POST', '/reports/slow_stock', { from: day(90), to: day(0), location_id: b.loc }); const names = rep.rows.map((x: any) => x.name); expect(names).toEqual(expect.arrayContaining(['Dusty', 'Once'])); for (const n of ['Fresh', 'Seller', 'Empty']) expect(names).not.toContain(n);
  });
  it('hides cost from people who may not see it', async () => { const c = await b.custom({ can_view_reports: true }); const r = await slow(90, c.token); expect(r.stock_value).toBeNull(); expect(r.items.length).toBeGreaterThan(0); expect(r.items.every((i: any) => i.value === null && i.cost === null)).toBe(true); expect((await b.call('GET', `/slow-stock?location_id=${b.loc}`, (await b.staff('Cashier')).token)).status).toBe(403); });
});
