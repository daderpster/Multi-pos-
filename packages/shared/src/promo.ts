import { allocate, roundHalfUp } from './money.js';

export const PROMO_KINDS = ['percent', 'amount', 'price', 'buy_get', 'ticket'] as const;
/** `value` is a percentage for percent and buy_get (100 = free), and cents for the others. */
export interface Promotion {
  id: string; name: string; kind: (typeof PROMO_KINDS)[number]; value: number; buy_qty: number; get_qty: number; applies_to: 'all' | 'categories' | 'products'; target_ids: string[];
  code: string | null; starts_on: string | null; ends_on: string | null; days: number[]; time_from: string | null; time_to: string | null; min_spend: number; max_uses: number | null; uses: number; location_ids: string[];
}
export interface PromoLine { id: string; product_id: string; category_id?: string | null; qty: number; unit_price: number; unit?: string; /** a price or discount chosen by hand is never lowered further */ manual?: boolean }
export interface PromoResult { line: number[]; applied: { id: string; name: string; saving: number }[]; total: number }

const HOURS = 3600_000; const clocks = new Map<string, Intl.DateTimeFormat>();
function local(at: Date, tz: string) {
  let f = clocks.get(tz); if (!f) clocks.set(tz, (f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })));
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value])); return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
/** When an item was rung up. Its id holds the time, so a drink ordered during happy hour keeps that price when the bill is paid later. */
export function orderedAt(line_id: string, now = Date.now()): Date {
  const h = line_id.replace(/-/g, ''); const t = h[12] === '7' ? parseInt(h.slice(0, 12), 16) : NaN; return new Date(t <= now + HOURS / 12 && t >= now - 12 * HOURS ? t : now);
}
export function promoRuns(p: Promotion, at: Date, tz: string): boolean {
  const n = local(at, tz); let day = n.day;
  if (p.time_from && p.time_to) {
    if (p.time_from <= p.time_to) { if (n.time < p.time_from || n.time >= p.time_to) return false; }
    else if (n.time < p.time_to) { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); day = d.toISOString().slice(0, 10); } // past midnight it is still last night's offer
    else if (n.time < p.time_from) return false;
  }
  if ((p.starts_on && day < p.starts_on) || (p.ends_on && day > p.ends_on)) return false;
  return !p.days.length || p.days.includes(new Date(`${day}T12:00:00Z`).getUTCDay());
}
export const promoCode = (s: string) => s.trim().toUpperCase().replace(/\s+/g, '');

/** Every unit gets at most one offer, and always the one that saves the customer the most. The saving stays on the lines it belongs to, so a return refunds the right amount. */
export function applyPromotions(lines: PromoLine[], promos: Promotion[], o: { coupons?: string[]; location_id: string; timezone: string; /** units already sold as part of a combo */ used?: Map<string, number>; now?: number }): PromoResult {
  const out = lines.map(() => 0); const applied: PromoResult['applied'] = []; const codes = new Set((o.coupons ?? []).map(promoCode)); const used = new Map(o.used); const at = lines.map((l) => orderedAt(l.id, o.now));
  const left = lines.map((l) => { if (l.manual || l.qty <= 0 || l.unit_price <= 0) return 0; const u = Math.min(l.qty, used.get(l.product_id) ?? 0); used.set(l.product_id, (used.get(l.product_id) ?? 0) - u); return l.qty - u; });
  const open = promos.filter((p) => (!p.code || codes.has(promoCode(p.code))) && (p.max_uses === null || p.uses < p.max_uses) && (!p.location_ids.length || p.location_ids.includes(o.location_id)));
  const fits = new Map(open.map((p) => [p.id, lines.map((l, i) => i).filter((i) => left[i] > 0 && (p.applies_to === 'all' || p.target_ids.includes(p.applies_to === 'products' ? lines[i].product_id : (lines[i].category_id ?? ''))) && promoRuns(p, at[i], o.timezone))]));
  const spend = (p: Promotion) => fits.get(p.id)!.reduce((t, i) => t + roundHalfUp(lines[i].unit_price * lines[i].qty), 0);
  const ready = open.filter((p) => fits.get(p.id)!.length && spend(p) >= p.min_spend);
  const work = (p: Promotion): { saving: number; line: Map<number, number>; take: Map<number, number> } => {
    const line = new Map<number, number>(); const take = new Map<number, number>(); const mine = fits.get(p.id)!.filter((i) => left[i] > 0);
    if (p.kind === 'buy_get') {
      const whole = mine.filter((i) => (lines[i].unit ?? 'each') === 'each' && left[i] >= 1).sort((a, b) => lines[a].unit_price - lines[b].unit_price); const n = p.buy_qty + p.get_qty; const groups = n > 0 ? Math.floor(whole.reduce((t, i) => t + Math.floor(left[i]), 0) / n) : 0; let free = groups * p.get_qty; let paid = groups * p.buy_qty; let saving = 0;
      for (const i of whole) { const k = Math.min(free, Math.floor(left[i])); if (k) { saving += roundHalfUp((lines[i].unit_price * k * p.value) / 100); take.set(i, k); free -= k; } }
      for (const i of [...whole].reverse()) { const k = Math.min(paid, Math.floor(left[i]) - (take.get(i) ?? 0)); if (k) { take.set(i, (take.get(i) ?? 0) + k); paid -= k; } }
      const ids = [...take.keys()]; if (saving) allocate(saving, ids.map((i) => lines[i].unit_price * take.get(i)!)).forEach((a, x) => line.set(ids[x], a)); return { saving, line, take };
    }
    let saving = 0; for (const i of mine) { const u = lines[i].unit_price; const s = roundHalfUp(left[i] * (p.kind === 'percent' ? (u * p.value) / 100 : p.kind === 'amount' ? Math.min(u, p.value) : Math.max(0, u - p.value))); if (s > 0) { line.set(i, s); take.set(i, left[i]); saving += s; } } return { saving, line, take };
  };
  let rest = ready.filter((p) => p.kind !== 'ticket');
  while (rest.length) {
    const best = rest.map((p) => ({ p, w: work(p) })).filter((x) => x.w.saving > 0).sort((a, b) => b.w.saving - a.w.saving || a.p.id.localeCompare(b.p.id))[0]; if (!best) break;
    for (const [i, a] of best.w.line) out[i] += a; for (const [i, q] of best.w.take) left[i] -= q; applied.push({ id: best.p.id, name: best.p.name, saving: best.w.saving }); rest = rest.filter((p) => p !== best.p);
  }
  const ticket = ready.filter((p) => p.kind === 'ticket').sort((a, b) => b.value - a.value || a.id.localeCompare(b.id))[0]; // one amount off the whole sale, on top
  if (ticket) { const ids = fits.get(ticket.id)!; const worth = ids.map((i) => Math.max(0, roundHalfUp(lines[i].unit_price * lines[i].qty) - out[i])); const saving = Math.min(ticket.value, worth.reduce((a, b) => a + b, 0)); if (saving > 0) { allocate(saving, worth).forEach((a, x) => { out[ids[x]] += a; }); applied.push({ id: ticket.id, name: ticket.name, saving }); } }
  return { line: out, applied, total: out.reduce((a, b) => a + b, 0) };
}
