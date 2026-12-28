/** All money is integer minor units (cents). Rates are "secondary units per 1 primary unit". */
export const roundHalfUp = (n: number): number => { const s = n < 0 ? -1 : 1; return s * Math.round(Math.abs(n) + 1e-9) || 0; };
export const roundToStep = (cents: number, step: number): number => (step <= 1 ? roundHalfUp(cents) : roundHalfUp(cents / step) * step);
export const ROUNDING_STEPS = { exact: 1, nickel: 5, quarter: 25, whole: 100 } as const;
export type RoundingRule = keyof typeof ROUNDING_STEPS;
export interface Currency { code: string; rate: number; rounding: RoundingRule; rate_mode?: 'manual' | 'live' }
export const toPrimary = (cents: number, rate: number): number => { if (!(rate > 0)) throw new Error('Exchange rate must be positive'); return roundHalfUp(cents / rate); };
export const fromPrimary = (cents: number, rate: number): number => roundHalfUp(cents * rate);
export function formatMoney(cents: number, code = 'USD'): string {
  const v = (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${cents < 0 ? '-' : ''}${code} ${v}`;
}
/** Splits an amount by weight; parts always sum exactly to the total (largest remainder). */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!weights.length || sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map((x) => Math.trunc(x));
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => ({ i, r: Math.abs(x - Math.trunc(x)) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; left !== 0; k = (k + 1) % order.length) { out[order[k].i] += Math.sign(left); left -= Math.sign(left); }
  return out;
}
export const DENOMINATIONS: Record<string, number[]> = {
  USD: [10000, 5000, 2000, 1000, 500, 200, 100, 25, 10, 5, 1],
  XCG: [20000, 10000, 5000, 2000, 1000, 500, 100, 50, 25, 10, 5, 1],
  EUR: [50000, 20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5, 2, 1],
  DEFAULT: [10000, 5000, 2000, 1000, 500, 100, 50, 25, 10, 5, 1],
};
export const countDrawer = (counts: Record<string, number>): number => Object.entries(counts).reduce((s, [d, n]) => s + Number(d) * n, 0);
/** Flags a drawer count that looks like a typing slip rather than a real shortage. */
export function fatFinger(expected: number, counted: number, counts: Record<string, number> = {}): string | null {
  const diff = Math.abs(counted - expected);
  const limit = Math.max(5000, Math.abs(expected) * 0.2);
  if (diff > limit) {
    for (const [d, n] of Object.entries(counts)) {
      const without = counted - Number(d) * n;
      for (const alt of [Math.trunc(n / 10), n * 10]) if (n > 0 && Math.abs(without + Number(d) * alt - expected) <= Math.max(500, Math.abs(expected) * 0.02))
        return `Count is off by ${(diff / 100).toFixed(2)}. Did you mean ${alt} × ${(Number(d) / 100).toFixed(2)} instead of ${n}?`;
    }
    return `Count is off by ${(diff / 100).toFixed(2)}, which is more than 20% of the expected drawer. Recheck before closing.`;
  }
  return null;
}
