import { ROUNDING_STEPS, fromPrimary, roundToStep, toPrimary, type RoundingRule } from './money.js';

export interface TillCurrency { code: string; rate: number; rounding: RoundingRule }
/** Primary currency first, then the enabled secondary ones. */
export const tillCurrencies = (l: { primary_currency: string; primary_rounding: string; secondary_currencies: { code: string; rate: number; rounding: string }[] }): TillCurrency[] => [{ code: l.primary_currency, rate: 1, rounding: l.primary_rounding as RoundingRule }, ...l.secondary_currencies.map((c) => ({ code: c.code, rate: c.rate, rounding: c.rounding as RoundingRule }))];
/** Paying the exact converted balance can be a cent off after division; that counts as the exact balance. */
export const tenderValue = (amount: number, rate: number, remaining: number): number => (amount === fromPrimary(remaining, rate) ? remaining : toPrimary(amount, rate));
/** What a balance comes to in the coins that exist for a currency. */
export const cashDue = (remaining: number, c: TillCurrency): number => roundToStep(fromPrimary(remaining, c.rate), ROUNDING_STEPS[c.rounding]);
export interface Settlement { remaining: number; rounding: number; change: { currency: string; amount: number; primary: number } | null }
/**
 * Works out change and coin rounding. The server, the offline agent and the register screen all use this one function.
 * `cash` lists the currency of each cash payment, oldest first.
 */
export function settle(o: { due: number; paid: number; cash: string[]; currencies: TillCurrency[]; change_currency?: string }): Settlement {
  const find = (code: string) => o.currencies.find((c) => c.code === code); const half = (code: string) => { const c = find(code); const step = c ? ROUNDING_STEPS[c.rounding] : 1; return c && step > 1 ? toPrimary(step / 2, c.rate) : 0; };
  const remaining = o.due - o.paid; if (remaining === 0) return { remaining: 0, rounding: 0, change: null };
  // Coins smaller than the rounding step do not exist, so a cash balance within half a step counts as settled.
  if (remaining > 0) return o.cash.length && remaining <= Math.max(...o.cash.map(half)) ? { remaining: 0, rounding: -remaining, change: null } : { remaining, rounding: 0, change: null };
  const over = -remaining; const last = o.cash.at(-1);
  // And the other way round: XCG 19.70 for a balance of 19.69 is the exact price in coins, not an overpayment.
  if (last && over <= half(last)) return { remaining: 0, rounding: over, change: null };
  const c = find(o.change_currency ?? o.currencies[0].code); if (!c) throw new Error(`Currency ${o.change_currency} is not enabled`);
  const exact = fromPrimary(over, c.rate); const amount = roundToStep(exact, ROUNDING_STEPS[c.rounding]); const primary = amount === exact ? over : toPrimary(amount, c.rate);
  return { remaining: 0, rounding: over - primary, change: amount > 0 ? { currency: c.code, amount, primary } : null };
}
