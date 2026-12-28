import { describe, expect, it } from 'vitest';
import { orderHtml, orderText, suggestOrder, type OrderDoc, type StockUse } from './reorder.js';

const x = (o: Partial<StockUse> = {}): StockUse => ({ used: 60, days_known: 60, days_out: 0, on_hand: 5, on_order: 0, min_qty: 0, max_qty: 0, lead_days: 7, unit: 'each', ...o });
describe('what to order', () => {
  it('covers the delivery time and the days asked for', () => { expect(suggestOrder(x(), 30)).toEqual({ qty: 32, per_day: 1, days_left: 5, reason: 'sales', capped: false }); expect(suggestOrder(x({ lead_days: null }), 30)?.qty).toBe(32); expect(suggestOrder(x({ lead_days: 21 }), 30)?.qty).toBe(46); });
  it('waits while there is enough, counting what is on its way', () => { expect(suggestOrder(x({ on_hand: 11 }), 30)).toBeNull(); expect(suggestOrder(x({ on_hand: 10 }), 30)?.qty).toBe(27); expect(suggestOrder(x({ on_order: 32 }), 30)).toBeNull(); expect(suggestOrder(x({ on_order: 4 }), 30)?.qty).toBe(28); });
  it('does not call an item slow because it was sold out', () => { expect(suggestOrder(x({ used: 30, days_out: 30, on_hand: 0 }), 30)).toMatchObject({ per_day: 1, qty: 37, days_left: 0 }); });
  it('is careful with one good day', () => { expect(suggestOrder(x({ used: 14, days_out: 59, on_hand: 0 }), 30)?.per_day).toBe(1); expect(suggestOrder(x({ used: 14, days_known: 1, on_hand: 0 }), 30)?.per_day).toBe(2); expect(suggestOrder(x({ used: 10, days_known: 10, on_hand: 0 }), 30)?.per_day).toBe(1); });
  it('keeps to the minimum and maximum', () => {
    expect(suggestOrder(x({ used: 0, on_hand: 2, min_qty: 5, max_qty: 20 }), 30)).toEqual({ qty: 18, per_day: 0, days_left: null, reason: 'minimum', capped: false }); expect(suggestOrder(x({ used: 0, on_hand: 2, min_qty: 5 }), 30)?.qty).toBe(3); expect(suggestOrder(x({ used: 0, on_hand: 5, min_qty: 5, max_qty: 20 }), 30)).toBeNull();
    expect(suggestOrder(x({ max_qty: 20 }), 30)).toMatchObject({ qty: 15, capped: true }); expect(suggestOrder(x({ on_hand: 8, max_qty: 6 }), 30)).toBeNull();
  });
  it('says nothing about an item that does not sell, or came back more than it sold', () => { expect(suggestOrder(x({ used: 0, on_hand: 0 }), 30)).toBeNull(); expect(suggestOrder(x({ used: -3, on_hand: 0 }), 30)).toBeNull(); });
  it('counts oversold stock as empty, and orders weights in tenths', () => { expect(suggestOrder(x({ on_hand: -4 }), 30)?.qty).toBe(37); expect(suggestOrder(x({ used: 20, on_hand: 0, unit: 'kg' }), 30)?.qty).toBe(12.4); });
});
it('writes the order without letting a name break the page', () => {
  const o: OrderDoc = { business: 'Shop', address: 'Main St 1', location: 'Store', number: 'PO-000001', date: '2026-12-28', expected: '', supplier: 'A <b>& Sons', currency: 'USD', notes: '', lines: [{ name: '<script>x</script>', sku: 'S1', barcode: '123', qty: 3, unit: 'each', unit_cost: 250 }, { name: 'Cheese', sku: 'S2', barcode: '', qty: 1.5, unit: 'kg', unit_cost: 1000 }] };
  expect(orderHtml(o)).not.toMatch(/<script|<b>&/); expect(orderHtml(o)).toContain('USD 22.50'); expect(orderText(o)).toContain('1.5 kg x Cheese (S2)'); expect(orderText(o)).toContain('3 x <script>x</script> (123)');
});
