import { z } from 'zod';
import { zCurrencyCode, zId } from './schemas.js';
import type { Unit } from './weight.js';

/* ---- bills and expenses ---- */
export const PAY_METHODS = { bank: 'Bank transfer', cash: 'Cash', card: 'Card', cheque: 'Cheque', credit: 'Supplier credit', other: 'Other' } as const;
export type PayMethod = keyof typeof PAY_METHODS;
const zPay = z.enum(Object.keys(PAY_METHODS) as [PayMethod, ...PayMethod[]]); const zSpend = zPay.exclude(['credit']);
export const EXPENSE_CATEGORIES = ['Rent', 'Wages', 'Electricity', 'Water', 'Internet and phone', 'Insurance', 'Repairs', 'Cleaning', 'Marketing', 'Transport', 'Bank and card fees', 'Taxes and licences', 'Supplies', 'Other'];
export const EVERY = { week: 'Every week', month: 'Every month', year: 'Every year' } as const;
export type Every = keyof typeof EVERY;
const money = z.number().int().min(1, 'Enter an amount above zero').max(1_000_000_000); const day = z.iso.date(); const note = z.string().trim().max(500).default('');
export const billSchema = z.object({ location_id: zId, supplier_id: zId, number: z.string().trim().max(60).default(''), bill_date: day, due_on: day.nullable().default(null), currency: zCurrencyCode.optional(), amount: money, notes: note });
export const billEditSchema = billSchema.pick({ number: true, bill_date: true, due_on: true, amount: true, notes: true });
export const billPaySchema = z.object({ id: zId, amount: money, method: zPay, paid_on: day, reference: z.string().trim().max(100).default('') });
export const expenseSchema = z.object({ location_id: zId, category: z.string().trim().min(1).max(60), name: z.string().trim().min(1).max(200), amount: money, method: zSpend.default('bank'), spent_on: day, notes: note });
export const scheduleSchema = z.object({ location_id: zId, category: z.string().trim().min(1).max(60), name: z.string().trim().min(1).max(200), amount: money, method: zSpend.default('bank'), every: z.enum(['week', 'month', 'year']).default('month'), starts_on: day });

const iso = (d: Date) => d.toISOString().slice(0, 10); const at = (s: string) => new Date(`${s}T00:00:00Z`);
export const addDays = (d: string, n: number): string => { const x = at(d); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
/** Whole days from a to b. */
export const daysBetween = (a: string, b: string): number => Math.round((at(b).getTime() - at(a).getTime()) / 864e5);
/** The next time something is due. The 31st becomes the last day of a shorter month and goes back to the 31st after it. */
export function nextDue(from: string, every: Every, start: string): string {
  if (every === 'week') return addDays(from, 7); const [y, m] = from.split('-').map(Number); const d = Number(start.slice(8)); const [yy, mm] = every === 'year' ? [y + 1, m] : m === 12 ? [y + 1, 1] : [y, m + 1];
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, new Date(Date.UTC(yy, mm, 0)).getUTCDate())).padStart(2, '0')}`;
}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** Reads the date printed on an invoice. 03/04/2026 can mean two days, so the one closest before today is taken. Null when it is no date. */
export function readDay(text: string, today: string): string | null {
  const ok = (y: number, m: number, d: number) => { if (y < 100) y += 2000; const x = new Date(Date.UTC(y, m - 1, d)); return y > 1999 && y < 2100 && x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? iso(x) : null; };
  const t = text.trim().toLowerCase(); let m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t); if (m) return ok(+m[1], +m[2], +m[3]);
  m = /(\d{1,2})[-/. ]+([a-z]{3})[a-z]*[-/., ]+(\d{4}|\d{2})\b/.exec(t); if (m && MONTHS.includes(m[2])) return ok(+m[3], MONTHS.indexOf(m[2]) + 1, +m[1]);
  m = /([a-z]{3})[a-z]*\.? +(\d{1,2})(?:st|nd|rd|th)?,? +(\d{4}|\d{2})\b/.exec(t); if (m && MONTHS.includes(m[1])) return ok(+m[3], MONTHS.indexOf(m[1]) + 1, +m[2]);
  m = /(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/.exec(t); if (!m) return null;
  const two = [ok(+m[3], +m[1], +m[2]), ok(+m[3], +m[2], +m[1])].filter((x) => x !== null).sort(); const past = two.filter((x) => x <= today); return past.at(-1) ?? two[0] ?? null;
}

/* ---- recipes ---- */
/** How an amount can be typed for an ingredient, by the unit it is stocked in. `share`: one piece gives this many servings. */
export const RECIPE_UNITS = { each: [['each', 'whole'], ['share', 'servings from one']], kg: [['g', 'g'], ['kg', 'kg']], lb: [['oz', 'oz'], ['lb', 'lb']] } as const satisfies Record<Unit, readonly (readonly [string, string])[]>;
export type RecipeUnit = 'each' | 'share' | 'g' | 'kg' | 'oz' | 'lb';
/** The typed amount in the ingredient's own stock unit: 150 g is 0.15 kg, and 20 servings from one is 0.05. */
export const recipeQty = (amount: number, unit: RecipeUnit): number => Math.round((unit === 'share' ? 1 / amount : unit === 'g' ? amount / 1000 : unit === 'oz' ? amount / 16 : amount) * 1e6) / 1e6;
export const recipeSchema = z.object({ items: z.array(z.object({ ingredient_id: zId, amount: z.number().positive().max(100_000), unit: z.enum(['each', 'share', 'g', 'kg', 'oz', 'lb']), option: z.string().trim().min(1).max(200).nullable().default(null) })).max(60) });
