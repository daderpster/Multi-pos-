import { describe, expect, it } from 'vitest';
import { allocate, computeCart, computeLine, createScanDebounce, detectCombos, effectivePermissions, fatFinger, roundToStep, searchRules, splitBill, toPrimary, uuidv7, uuidv7Time, zplLabel, ageOn, vipTier, DEFAULT_LOYALTY, type TaxRule } from './index.js';

const rule = (o: Partial<TaxRule>): TaxRule => ({ id: 'x', name: 'Tax', rate: 10, mode: 'exclusive', is_compound: false, tax_class: 'standard', ...o });
describe('uuidv7', () => {
  it('is valid, unique and time ordered', () => {
    const ids = Array.from({ length: 20000 }, () => uuidv7());
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Math.abs(uuidv7Time(ids[0]) - Date.now())).toBeLessThan(5000);
  });
});
describe('money and tax', () => {
  it('rounds and allocates exactly', () => {
    expect(roundToStep(1023, 5)).toBe(1025); expect(roundToStep(-1023, 5)).toBe(-1025); expect(roundToStep(1012, 25)).toBe(1000);
    expect(allocate(1000, [1, 1, 1])).toEqual([334, 333, 333]); expect(allocate(-1000, [1, 1, 1]).reduce((a, b) => a + b)).toBe(-1000);
    expect(toPrimary(17900, 1.79)).toBe(10000); expect(() => toPrimary(1, 0)).toThrow();
  });
  it('handles exclusive, compound, inclusive and exempt', () => {
    expect(computeLine({ id: '1', qty: 1, unit_price: 10000 }, [rule({ rate: 5 }), rule({ id: 'c', name: 'C', rate: 10, is_compound: true })])).toMatchObject({ net: 10000, tax: 1550, total: 11550 });
    expect(computeLine({ id: '1', qty: 1, unit_price: 10900 }, [rule({ rate: 9, mode: 'inclusive' })])).toMatchObject({ net: 10000, tax: 900, total: 10900 });
    expect(computeLine({ id: '1', qty: 1, unit_price: 100, tax_exempt: true }, [rule({})]).tax).toBe(0);
    expect(computeLine({ id: '1', qty: 1, unit_price: 100, tax_class: 'zero' }, [rule({})]).tax).toBe(0);
  });
  it('mirrors a sale exactly on return and never discounts below zero', () => {
    const s = computeLine({ id: '1', qty: 3, unit_price: 333, discount_pct: 10 }, [rule({ rate: 7 })]); const r = computeLine({ id: '1', qty: -3, unit_price: 333, discount_pct: 10 }, [rule({ rate: 7 })]);
    expect(r.total).toBe(-s.total); expect(computeLine({ id: '1', qty: 1, unit_price: 100, discount_amount: 500 }, []).total).toBe(0);
  });
  it('spreads ticket discounts to the cent', () => {
    const c = computeCart([{ id: 'a', qty: 1, unit_price: 333 }, { id: 'b', qty: 1, unit_price: 667 }], [], { ticket_discount_pct: 10 });
    expect(c.discount).toBe(100); expect(c.total).toBe(900);
  });
});
describe('4-way split', () => {
  const lines = [{ id: 'a', total: 1001, seat: 1 }, { id: 'b', total: 2000, seat: 2 }, { id: 'c', total: 500, seat: null }];
  const sum = (c: { total: number }[]) => c.reduce((s, x) => s + x.total, 0);
  it('always adds up', () => {
    for (const r of [{ mode: 'seat' }, { mode: 'even', ways: 3 }, { mode: 'item', assignments: { a: 'X', b: 'Y' } }, { mode: 'fraction', shares: { a: ['X', 'Y', 'Z'], b: ['X', 'Y'], c: ['X', 'Y', 'Z', 'W'] } }] as const) expect(sum(splitBill(lines, r as never, 333))).toBe(3834);
    expect(splitBill([{ id: 'a', total: 1000 }], { mode: 'even', ways: 3 }).map((c) => c.total)).toEqual([334, 333, 333]);
    expect(splitBill(lines, { mode: 'seat' }).map((c) => c.total)).toEqual([1251, 2250]);
  });
});
describe('safeguards', () => {
  it('debounces double scans', () => { const d = createScanDebounce(); expect([d('A', 0), d('A', 200), d('B', 210), d('A', 220), d('A', 600)]).toEqual([true, false, true, true, true]); });
  it('catches a typing slip in the drawer', () => { expect(fatFinger(30000, 210000, { '2000': 100, '1000': 1 })).toMatch(/Did you mean 10/); expect(fatFinger(30000, 30100)).toBeNull(); });
  it('never lets a role carry permanent delete', () => { const p = { can_permanent_delete: true, can_sell: true }; expect(effectivePermissions({ is_super_admin: false, permissions: p }, false).can_permanent_delete).toBe(false); expect(effectivePermissions({ is_super_admin: false, permissions: p }, true).can_permanent_delete).toBe(true); });
  it('detects combos once per unit', () => { const r = detectCombos([{ product_id: 'b', qty: 2, unit_price: 800 }, { product_id: 'f', qty: 1, unit_price: 400 }], [{ id: '1', name: 'Meal', price: 1000, product_ids: ['b', 'f'] }]); expect(r).toMatchObject([{ count: 1, saving: 200 }]); });
  it('computes age and tiers', () => { expect(ageOn('2008-06-02', new Date('2026-06-01T12:00:00'))).toBe(17); expect(ageOn('2008-06-01', new Date('2026-06-01T12:00:00'))).toBe(18); expect(vipTier({ ...DEFAULT_LOYALTY, mode: 'vip_discount' }, 60000)?.name).toBe('Silver'); });
  it('escapes ZPL control characters', () => { const z = zplLabel({ name: 'Rum^XZ~JA', barcode: '012345678905', sku: 'R1', prices: [{ code: 'USD', cents: 1999 }] }, 2); expect(z.match(/\^XZ/g)).toHaveLength(1); expect(z).not.toContain('~'); expect(z).toContain('^PQ2'); });
});
describe('rulebook search', () => {
  it.each([['What happens if I sell an item with zero stock?', 'zero-stock-freeze'], ['can a manager delete a product', 'zero-delete'], ['internet goes down', 'offline'], ['count an item twice in one day', 'recount-guard'], ['customer wants a refund', 'returns'], ['rang cash but they paid card', 'wrong-tender'], ['split the bill between guests', 'bill-split']])('%s', (q, id) => { expect(searchRules(q, 2).map((r) => r.rule.id)).toContain(id); });
  it('returns nothing for unrelated text', () => { expect(searchRules('quantum chromodynamics lecture')).toEqual([]); });
});

describe('settle', async () => {
  const { settle, tenderValue } = await import('./settle.js'); const usd = { code: 'USD', rate: 1, rounding: 'exact' as const }; const xcg = { code: 'XCG', rate: 1.79, rounding: 'nickel' as const };
  it('gives change in either currency', () => { expect(settle({ due: 1100, paid: 2000, cash: ['USD'], currencies: [usd, xcg] }).change).toEqual({ currency: 'USD', amount: 900, primary: 900 }); expect(settle({ due: 1100, paid: 2000, cash: ['USD'], currencies: [usd, xcg], change_currency: 'XCG' }).change).toEqual({ currency: 'XCG', amount: 1610, primary: 899 }); });
  it('treats coin rounding as exact, both ways, and never lets money vanish', () => { const paid = tenderValue(1970, 1.79, 1100); expect(settle({ due: 1100, paid, cash: ['XCG'], currencies: [usd, xcg] })).toEqual({ remaining: 0, rounding: 1, change: null }); expect(settle({ due: 1100, paid: 1099, cash: ['USD'], currencies: [usd, xcg] }).remaining).toBe(1); for (let p = 1100; p < 1400; p++) for (const code of ['USD', 'XCG']) { const r = settle({ due: 1100, paid: p, cash: ['USD', 'XCG'], currencies: [usd, xcg], change_currency: code }); expect(p - (r.change?.primary ?? 0) - r.rounding).toBe(1100); } });
});
