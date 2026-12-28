import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { addDays, countedQty, hoursText, instantAt, mailList, payFor, quoteHtml, workedMinutes } from '@pos/shared';
import { withTenant } from '../src/db/client.js';
import * as s from '../src/db/schema.js';
import { setDesktop } from '../src/lib/desktop.js';
import { fixAmount, readInvoice } from '../src/lib/invoiceread.js';
import { dueDay, localNow, summarySweep } from '../src/services/summary.js';
import { approve, business, call, id, makeApp, type App, type Biz } from './helpers.js';

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Curacao' }); const bad = async (p: Promise<unknown>, m: RegExp) => { await expect(p).rejects.toThrow(m); }; const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
let app: App; beforeAll(async () => { app = await makeApp(); }); afterAll(() => app.close());

it('small sums', () => {
  expect(workedMinutes({ clock_in: '2027-01-01T08:00:00Z', clock_out: '2027-01-01T16:55:00Z', break_minutes: 30 })).toBe(505); expect(hoursText(505)).toBe('8:25'); expect(payFor(505, 1250)).toBe(10521); expect(countedQty([{ kind: 'add', qty: 3 }, { kind: 'set', qty: 10 }, { kind: 'add', qty: 0.25 }])).toBe(10.25);
  expect(mailList('a@x.com, b@y.com;a@x.com')).toEqual(['a@x.com', 'b@y.com']); expect(mailList('a@x.com, nope')).toBeNull(); expect(localNow('America/Curacao', new Date('2027-01-01T02:30:00Z'))).toEqual({ day: '2026-12-31', time: '22:30' }); expect(localNow('Europe/Amsterdam', new Date('2027-01-01T23:05:00Z'))).toEqual({ day: '2027-01-02', time: '00:05' });
  for (const [d, t, z, iso] of [['2027-03-14', '12:00', 'America/New_York', '2027-03-14T16:00:00.000Z'], ['2027-01-05', '23:30', 'America/Curacao', '2027-01-06T03:30:00.000Z'], ['2027-10-31', '09:00', 'Europe/Amsterdam', '2027-10-31T08:00:00.000Z']] as const) { expect(instantAt(d, t, z)).toBe(iso); expect(localNow(z, new Date(iso))).toEqual({ day: d, time: t }); }
  const n = (time: string) => ({ day: '2027-01-10', time }); expect([dueDay(n('20:59'), '21:00', null), dueDay(n('21:00'), '21:00', null), dueDay(n('21:05'), '21:00', '2027-01-10'), dueDay(n('09:00'), '21:00', '2027-01-08'), dueDay(n('09:00'), '21:00', '2027-01-09')]).toEqual([null, '2027-01-10', null, '2027-01-09', null]);
});
describe('hours and pay', () => {
  it('clocking, correcting, pay, and who may see it', async () => {
    const b = await business(app, { tax: null }); const w = await b.staff('Cashier'); const q = `/hours?location_id=${b.loc}&from=${addDays(today(), -3)}&to=${today()}`; const mine = async () => (await b.ok('GET', q)).people.find((p: any) => p.user_id === w.id);
    await b.ok('POST', `/hours/rate/${w.id}`, { hourly_rate: 1000 }); expect((await b.ok('POST', `/timeclock/${b.loc}`, {}, w.token)).state).toBe('in'); let m = await mine(); expect(m.shifts).toHaveLength(1); const s1 = m.shifts[0]; await bad(b.ok('POST', '/hours', { location_id: b.loc, user_id: w.id, clock_in: ago(1), clock_out: new Date().toISOString() }), /overlaps/);
    await b.ok('PATCH', `/hours/${s1.id}`, { clock_in: ago(8.5), clock_out: ago(0.5), break_minutes: 30, note: 'Forgot to clock in' }); m = await mine(); expect(m).toMatchObject({ minutes: 450, pay: 7500 });
    await b.ok('POST', `/hours/rate/${w.id}`, { hourly_rate: 2000 }); expect((await mine()).pay).toBe(7500); /* a raise leaves worked hours alone */ await b.ok('POST', '/hours', { location_id: b.loc, user_id: w.id, clock_in: ago(12), clock_out: ago(10) }); m = await mine(); expect(m).toMatchObject({ minutes: 570, pay: 11500, rate: 2000 });
    await bad(b.ok('POST', '/hours', { location_id: b.loc, user_id: w.id, clock_in: ago(1), clock_out: ago(-3) }), /future/); await bad(b.ok('PATCH', `/hours/${s1.id}`, { clock_in: ago(1), clock_out: ago(2) }), /after the start/); await bad(b.ok('PATCH', `/hours/${s1.id}`, { clock_in: ago(1), clock_out: null }), /when the shift ended/);
    await b.ok('POST', `/hours/${s1.id}/remove`); expect((await mine()).minutes).toBe(120); expect((await b.ok('POST', `/timeclock/${b.loc}`, {}, w.token)).state).toBe('in');
    expect((await b.call('GET', q, w.token)).status).toBe(403); expect(JSON.stringify(await b.ok('GET', '/users'))).not.toContain('hourly_rate'); expect(JSON.stringify((await b.call('GET', '/auth/me', w.token)).body)).not.toContain('hourly_rate');
    const other = await business(app); expect((await other.call('POST', `/hours/rate/${w.id}`, other.admin, { hourly_rate: 1 })).status).toBe(404);
  });
});
describe('reservations', () => {
  it('a table is promised once at a time, and the waiting list is separate', async () => {
    const b = await business(app, { mode: 'full_service' }); const T = [id(), id()]; await b.ok('PUT', `/floor/${b.loc}`, { tables: T.map((t, i) => ({ id: t, name: `${i + 1}`, kind: 'table', shape: 'square', seats: 4, x: i * 100, y: 0, width: 80, height: 80 })) }); const w = await b.staff('Cashier');
    const t0 = Date.parse(instantAt(addDays(today(), 1), '12:00', 'America/Curacao')); const at = (h: number) => new Date(t0 + h * 3600_000).toISOString(); const day = new Date(t0).toLocaleDateString('en-CA', { timeZone: 'America/Curacao' }); const add = (x: object) => b.ok('POST', '/reservations', { location_id: b.loc, name: 'Ana', guests: 2, starts_at: at(0), table_id: T[0], ...x }, w.token); const list = () => b.ok('GET', `/reservations?location_id=${b.loc}&day=${day}`);
    const a = await add({}); await bad(add({ name: 'Bo', starts_at: at(1) }), /booked for Ana/); const c = await add({ name: 'Bo', starts_at: at(1), table_id: T[1] }); await add({ name: 'Cy', starts_at: at(1.5) }); await bad(b.ok('PATCH', `/reservations/${c.id}`, { name: 'Bo', guests: 2, starts_at: at(1), table_id: T[0] }), /booked for/); await bad(add({ starts_at: ago(3), table_id: null }), /has passed/);
    const wait = await add({ name: 'Dee', waiting: true, guests: 3 }); let l = await list(); expect(l.booked.map((x: any) => x.name)).toEqual(['Ana', 'Bo', 'Cy']); expect(l.waiting).toMatchObject([{ name: 'Dee', table_id: null, status: 'waiting' }]);
    await b.ok('POST', `/reservations/${wait.id}/status`, { status: 'seated', table_id: T[1] }); await b.ok('POST', `/reservations/${a.id}/status`, { status: 'cancelled' }); const e = await add({ name: 'Eve', starts_at: at(-0.2), minutes: 60 }); await bad(b.ok('POST', `/reservations/${a.id}/status`, { status: 'booked' }), /booked for Eve/); l = await list(); expect(l.waiting).toEqual([]); await b.ok('POST', `/reservations/${e.id}/status`, { status: 'no_show' }); await b.ok('POST', `/reservations/${a.id}/status`, { status: 'booked' });
    const shop = await business(app); expect((await shop.call('POST', `/reservations/${a.id}/status`, shop.admin, { status: 'cancelled' })).status).toBe(404);
  });
});
describe('quotes', () => {
  it('keeps its price, needs no approval up to the quoted quantity, and takes no stock', async () => {
    const b = await business(app); const w = await b.staff('Cashier'); const sup = await b.staff('Supervisor'); const p = await b.product('Table', 10000, 5); const chair = await b.product('Chair', 3000, 0);
    const line = (product_id: string, qty: number, x: object = {}) => ({ id: id(), product_id, qty, ...x }); const body = (lines: object[], x: object = {}) => ({ id: id(), register_id: b.reg, name: 'Hotel Sol', valid_until: addDays(today(), 7), lines, ...x });
    const q1 = body([line(p.id, 3), line(chair.id, 8)], { ticket_discount_pct: 20 }); const no = await b.call('POST', '/quotes', w.token, q1); expect(no.body.error).toBe('APPROVAL_REQUIRED'); const ok = await approve(b, w.token, sup.pin, no.body); const q = await b.ok('POST', '/quotes', { ...q1, approval_ids: [ok] }, w.token); expect(q).toMatchObject({ number: 'Q-000001', total: 47520 }); expect((await b.ok('POST', '/quotes', q1, w.token)).id).toBe(q.id); expect(await b.stock(p.id)).toBe(5);
    const pr = await b.ok('GET', `/quotes/${q.id}/print`, undefined, w.token); expect(pr.html).toContain('Hotel Sol'); expect(pr.text).toContain('Total: USD 475.20');
    await b.ok('PUT', `/products/${p.id}`, { name: 'Table', sku: p.sku, price: 10000, cost: 5000 }).catch(() => {}); const pb = await b.ok('POST', '/price-batches', { location_id: b.loc, name: 'Up', items: [{ product_id: p.id, new_price: 15000 }] }); await b.ok('POST', `/price-batches/${pb.id}/activate`, { force: true });
    const cart = await b.ok('GET', `/quotes/${q.id}/cart`, undefined, w.token); expect(cart).toMatchObject({ expired: false, name: 'Hotel Sol' }); expect(cart.lines[0]).toMatchObject({ qty: 3, price_override: 10000, discount_amount: 6000 }); await b.ok('POST', '/inventory/count', { location_id: b.loc, product_id: chair.id, counted_qty: 20, reason: 'came in' });
    const sell = (lines: any[], total: number, x: object = {}) => b.call('POST', '/sales', w.token, b.sale(lines, [{ method: 'card', amount: total }], { quote_id: q.id, ...x })); const more = await sell([{ ...cart.lines[0], qty: 5, discount_amount: 10000 }], 44000); expect(more.body.error).toBe('APPROVAL_REQUIRED'); const twice = await sell([cart.lines[0], { ...cart.lines[0], qty: 2, discount_amount: 4000 }], 44000); expect(twice.body.error).toBe('APPROVAL_REQUIRED');
    const done = await sell(cart.lines, 47520); expect(done.status, JSON.stringify(done.body)).toBeLessThan(300); expect(done.body.total).toBe(47520); expect(await b.stock(p.id)).toBe(2); expect((await b.ok('GET', `/quotes?location_id=${b.loc}`))[0]).toMatchObject({ state: 'sold', sold_sale_id: done.body.id }); await bad(b.ok('GET', `/quotes/${q.id}/cart`), /already sold/);
    const rep = await b.ok('POST', '/reports/payments', { from: today(), to: today() }); expect(JSON.stringify(rep.rows)).toContain('47520'); expect((await b.ok('GET', `/dashboard?location_id=${b.loc}`)).sales_today).toBe(1);
  });
  it('after its last day the prices are today’s', async () => {
    const b = await business(app, { tax: null }); const p = await b.product('Rug', 5000); const q = await b.ok('POST', '/quotes', { id: id(), register_id: b.reg, name: 'Jo <b>', valid_until: today(), lines: [{ id: id(), product_id: p.id, qty: 1, price_override: 4000 }] }); await withTenant(b.tenant.id, (tx) => tx.update(s.quotes).set({ valid_until: addDays(today(), -1) }).where(eq(s.quotes.id, q.id)));
    const c = await b.ok('GET', `/quotes/${q.id}/cart`); expect(c.expired).toBe(true); expect(c.lines[0].price_override).toBeUndefined(); expect((await b.ok('GET', `/quotes?location_id=${b.loc}`))[0].state).toBe('expired'); const w = await b.staff('Cashier'); expect((await b.call('POST', '/sales', w.token, b.sale([{ product_id: p.id, qty: 1, price_override: 4000 }], [{ method: 'card', amount: 4000 }], { quote_id: q.id }))).body.error).toBe('APPROVAL_REQUIRED');
    await b.ok('POST', `/quotes/${q.id}/cancel`); await bad(b.ok('POST', `/quotes/${q.id}/cancel`), /already closed/); expect((await b.ok('GET', `/quotes/${q.id}/print`)).html).not.toContain('Jo <b>'); expect(quoteHtml).toBeTypeOf('function');
  });
});
describe('counting with a phone', () => {
  it('a phone adds, a sale in between is not lost, and a repeat changes nothing', async () => {
    const b = await business(app, { tax: null }); const p = await b.product('Soap', 500, 10); const milk = await b.product('Milk', 300, 6); const x = await b.ok('POST', '/stock-counts', { location_id: b.loc, name: 'Front shelf' }); const { link } = await b.ok('GET', `/stock-counts/${x.id}`); const get = () => call(app, 'GET', `/public/count/${link}`); const send = (product_id: string, kind: string, qty: number, k = id()) => call(app, 'POST', `/public/count/${link}`, undefined, { id: k, product_id, kind, qty, by: 'Ana' });
    const first = await get(); expect(first.body).toMatchObject({ name: 'Front shelf', location: 'Shop', counted: [] }); expect(JSON.stringify(first.body)).not.toMatch(/qty_on_hand|"cost"|"price"/); const k = id(); expect((await send(p.id, 'add', 1, k)).body.qty).toBe(1); expect((await send(p.id, 'add', 1, k)).body.qty).toBe(1); await send(p.id, 'set', 7); expect((await send(p.id, 'add', 1)).body.qty).toBe(8); await send(milk.id, 'set', 6); expect((await send(p.id, 'add', 0.5)).body.message).toMatch(/whole pieces/);
    await b.ok('POST', '/sales', b.sale([{ product_id: p.id, qty: 3 }], [{ method: 'card', amount: 1500 }])); const d = await b.ok('GET', `/stock-counts/${x.id}`); expect(d.lines.map((l: any) => [l.name, l.counted, l.expected, l.diff, l.by])).toEqual([['Milk', 6, 6, 0, 'Ana'], ['Soap', 8, 10, -2, 'Ana']]);
    const w = await b.staff('Cashier'); expect((await b.call('POST', `/stock-counts/${x.id}/use`, w.token)).status).toBe(403); expect(await b.ok('POST', `/stock-counts/${x.id}/use`)).toMatchObject({ products: 2, changed: 1, skipped: [] }); expect(await b.stock(p.id)).toBe(5); expect((await get()).body.error).toBe('COUNT_CLOSED'); expect((await send(p.id, 'add', 1)).status).toBe(409);
    const y = await b.ok('POST', '/stock-counts', { location_id: b.loc, name: 'Again' }); await b.ok('POST', `/stock-counts/${y.id}/entry`, { id: id(), product_id: p.id, kind: 'set', qty: 50 }); expect(await b.ok('POST', `/stock-counts/${y.id}/use`)).toMatchObject({ products: 0, skipped: [{ name: 'Soap', counted: 50 }] }); expect(await b.stock(p.id)).toBe(5);
  });
  it('a code opens one count of one business, for a day', async () => {
    const b = await business(app); const o = await business(app); const p = await o.product('Other', 100); const x = await b.ok('POST', '/stock-counts', { location_id: b.loc, name: 'A' }); const { link } = await b.ok('GET', `/stock-counts/${x.id}`); expect((await call(app, 'POST', `/public/count/${link}`, undefined, { id: id(), product_id: p.id, kind: 'add', qty: 1 })).status).toBe(400); expect((await call(app, 'GET', `/public/count/${o.tenant.id}.${link.split('.')[1]}`)).status).toBe(404);
    await withTenant(b.tenant.id, (tx) => tx.update(s.stock_counts).set({ created_at: new Date(Date.now() - 25 * 3600_000) }).where(eq(s.stock_counts.id, x.id))); expect((await call(app, 'GET', `/public/count/${link}`)).status).toBe(409); expect((await b.ok('GET', `/stock-counts/${x.id}`)).link).toBeNull();
  });
});
describe('daily summary', () => {
  it('is sent once a day, tried again after a failure, and says what needs attention', async () => {
    setDesktop({} as never); const mails: string[] = []; const smtp = createServer((k) => { let data = false; let got = ''; k.write('220 test\r\n'); k.on('error', () => {}); k.on('data', (d) => { const t = String(d); if (data) { got += t; if (got.includes('\r\n.\r\n')) { data = false; mails.push(got); k.write('250 ok\r\n'); } return; } if (/^EHLO/i.test(t)) k.write('250 test\r\n'); else if (/^DATA/i.test(t)) { data = true; k.write('354 go\r\n'); } else if (/^QUIT/i.test(t)) k.end('221 bye\r\n'); else k.write('250 ok\r\n'); }); }); const listen = () => new Promise<void>((ok) => smtp.listen(587, '127.0.0.1', ok));
    const b = await business(app, { tax: null, settings: { summary_on: true, summary_to: 'boss@example.test', summary_at: '00:00' } }); const p = await b.product('Vase', 5000, 2); await b.ok('POST', '/sales', b.sale([{ product_id: p.id, qty: 2 }], [{ method: 'cash', amount: 10000 }])); const state = () => b.ok('GET', `/summary/${b.loc}`); const mineOnly = () => mails.filter((m) => m.includes('boss@example.test'));
    await summarySweep(); expect(await state()).toEqual([]); /* no mail account yet */ await b.ok('PUT', '/mail', { host: '127.0.0.1', port: 587, from: 'shop@example.test', from_name: 'Shop' }); await summarySweep(); expect(await state()).toMatchObject([{ day: today(), status: 'failed' }]);
    await listen(); try {
      await summarySweep(); expect(mineOnly()).toHaveLength(0); /* waits before the next try */ await withTenant(b.tenant.id, (tx) => tx.update(s.daily_summaries).set({ updated_at: new Date(Date.now() - 11 * 60_000) })); await Promise.all([summarySweep(), summarySweep()]); expect(mineOnly()).toHaveLength(1); expect((await state())[0]).toMatchObject({ status: 'sent', error: null }); await summarySweep(); expect(mineOnly()).toHaveLength(1);
      const text = mineOnly()[0].replace(/=\r\n/g, ''); expect(text).toMatch(/USD 100\.00 in 1 sale/); expect(text).toContain('Vase'); expect(text).toContain('None left'); expect(text).toContain('not closed yet'); expect((await b.call('POST', `/summary/${b.loc}/test`, b.admin, { to: 'me@example.test' })).status).toBe(200); expect((await b.call('POST', `/summary/${b.loc}/test`, b.admin, { to: 'nope' })).body.error).toBe('BAD_EMAIL');
    } finally { smtp.close(); }
  });
});
describe('words from a scan', () => {
  it('become the same lines as a PDF, with a warning', async () => {
    const w = (text: string, x: number, y: number) => ({ text, x0: x, x1: x + text.length * 11, y0: y + (x % 3), y1: y + 20 + (x % 2) }); const words = [...'INVOICE # S-77'.split(' ').map((t, i) => w(t, 60 + i * 95, 40)), w('Qty', 60, 200), w('Item', 200, 201), w('Description', 420, 199), w('Price', 900, 200), w('Amount', 1100, 202), w('|', 40, 250), w('12', 60, 260), w('SOAP-1', 200, 261), w('Bath', 420, 259), w('soap', 475, 260), w('1.25', 900, 260), w('15.00', 1100, 262), w('4', 60, 300), w('TW-2', 200, 301), w('Towel', 420, 299), w('6:0O', 900, 300), w('24.00', 1100, 302), w('Subtotal', 900, 360), w('39.00', 1100, 360)];
    const r = await readInvoice(Buffer.alloc(0), 'photo.jpg', {}, [words]); expect(r.lines.map((l) => [l.qty, l.code, l.description, l.unit_cost, l.total])).toEqual([[12, 'SOAP-1', 'Bath soap', 1.25, 15], [4, 'TW-2', 'Towel', 6, 24]]); expect(r).toMatchObject({ number: 'S-77', subtotal: 39 }); expect(r.notes[0]).toMatch(/Read from a picture/); await expect(readInvoice(Buffer.alloc(0), 'x.jpg', {}, [[w('a', 1, 1)]])).rejects.toThrow(/Take the photo again/);
    expect(['5:75', '1O.5O', '$1,2l0;99', '12,50', '1.25', '12/18/2026', 'OIL', '10:3', 'CN-204', '24'].map(fixAmount)).toEqual(['5.75', '10.50', '$1,210.99', '12.50', '1.25', '12/18/2026', 'OIL', '10:3', 'CN-204', '24']);
    const b = await business(app); const out = await b.ok('POST', '/supplier-invoices/read', { location_id: b.loc, file_name: 'photo.jpg', words: [words] }); expect(out.lines).toHaveLength(2);
  });
});
