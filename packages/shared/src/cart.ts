import { allocate, roundHalfUp } from './money.js';

export type TaxMode = 'inclusive' | 'exclusive' | 'exempt';
export interface TaxRule { id: string; name: string; rate: number; mode: TaxMode; is_compound: boolean; tax_class: string; priority?: number }
export interface CartModifier { group?: string; name: string; price: number }
export interface CartLine {
  id: string; qty: number; unit_price: number; tax_class?: string; tax_exempt?: boolean;
  discount_pct?: number; discount_amount?: number; modifiers?: CartModifier[];
}
export interface LineTotals { id: string; gross: number; discount: number; net: number; tax: number; total: number; taxes: { id: string; name: string; amount: number }[] }
export interface CartTotals { lines: LineTotals[]; subtotal: number; discount: number; net: number; tax: number; gratuity: number; total: number; taxes: Record<string, number> }

/** `net` never includes tax. With inclusive rules the shelf price already contains the tax, so it is carved out instead of added. */
export function computeLine(line: CartLine, rules: TaxRule[], extraDiscount = 0): LineTotals {
  const mods = (line.modifiers ?? []).reduce((s, m) => s + m.price, 0);
  const gross = roundHalfUp((line.unit_price + mods) * line.qty);
  const pct = roundHalfUp((gross * (line.discount_pct ?? 0)) / 100);
  const wanted = pct + (line.discount_amount ?? 0) + extraDiscount;
  const discount = gross >= 0 ? Math.min(gross, Math.max(0, wanted)) : Math.max(gross, Math.min(0, wanted));
  const base = gross - discount;
  const active = line.tax_exempt ? [] : rules.filter((r) => r.mode !== 'exempt' && r.tax_class === (line.tax_class ?? 'standard'))
    .sort((a, b) => Number(a.is_compound) - Number(b.is_compound) || (a.priority ?? 0) - (b.priority ?? 0));
  const stack = (rs: TaxRule[], from: number) => {
    let simple = 0; let comp = 0;
    return rs.map((r) => { const t = ((r.is_compound ? from + simple + comp : from) * r.rate) / 100; if (r.is_compound) comp += t; else simple += t; return t; });
  };
  const inc = active.filter((r) => r.mode === 'inclusive');
  const exc = active.filter((r) => r.mode === 'exclusive');
  const factor = 1 + stack(inc, 1).reduce((a, b) => a + b, 0);
  const netRaw = base / factor;
  const net = inc.length ? roundHalfUp(netRaw) : base;
  const incAmounts = inc.length ? allocate(base - net, stack(inc, 1).map((x) => x + 1e-12)) : [];
  const taxes = [
    ...inc.map((r, i) => ({ id: r.id, name: r.name, amount: incAmounts[i] })),
    ...(() => { const a = stack(exc, net); return exc.map((r, i) => ({ id: r.id, name: r.name, amount: roundHalfUp(a[i]) })); })(),
  ];
  const tax = taxes.reduce((s, t) => s + t.amount, 0);
  return { id: line.id, gross, discount, net, tax, total: net + tax, taxes };
}

export function computeCart(lines: CartLine[], rules: TaxRule[], opts: { ticket_discount_pct?: number; ticket_discount_amount?: number; gratuity_pct?: number; /** offers that belong to one line */ line_discounts?: number[] } = {}): CartTotals {
  const own = (i: number) => opts.line_discounts?.[i] ?? 0; const first = lines.map((l, i) => computeLine(l, rules, own(i)));
  const positive = first.map((l) => Math.max(0, l.gross - l.discount));
  const base = positive.reduce((a, b) => a + b, 0);
  const extra = Math.min(base, roundHalfUp((base * (opts.ticket_discount_pct ?? 0)) / 100) + (opts.ticket_discount_amount ?? 0));
  const shares = extra > 0 ? allocate(extra, positive) : lines.map(() => 0);
  const out = lines.map((l, i) => (shares[i] ? computeLine(l, rules, own(i) + shares[i]) : first[i]));
  const sum = (k: 'gross' | 'discount' | 'net' | 'tax') => out.reduce((s, l) => s + l[k], 0);
  const taxes: Record<string, number> = {};
  for (const l of out) for (const t of l.taxes) taxes[t.name] = (taxes[t.name] ?? 0) + t.amount;
  const net = sum('net'); const tax = sum('tax');
  const gratuity = roundHalfUp((Math.max(0, net) * (opts.gratuity_pct ?? 0)) / 100);
  return { lines: out, subtotal: sum('gross'), discount: sum('discount'), net, tax, gratuity, total: net + tax + gratuity, taxes };
}

/* ---- 4-way bill splitting ---- */
export interface SplitLine { id: string; total: number; seat?: number | null }
export interface Check { label: string; items: { line_id: string; fraction: string; amount: number }[]; total: number }
export type SplitRequest =
  | { mode: 'seat' }
  | { mode: 'item'; assignments: Record<string, string> }
  | { mode: 'fraction'; shares: Record<string, string[]> }
  | { mode: 'even'; ways: number };
/** Every mode guarantees that the checks add up to the ticket total to the cent. `extra` (gratuity) follows each check's share. */
export function splitBill(lines: SplitLine[], req: SplitRequest, extra = 0): Check[] {
  const checks = new Map<string, Check>();
  const add = (label: string, line_id: string, fraction: string, amount: number) => {
    const c = checks.get(label) ?? { label, items: [], total: 0 };
    c.items.push({ line_id, fraction, amount }); c.total += amount; checks.set(label, c);
  };
  if (req.mode === 'even') {
    const n = Math.max(1, Math.floor(req.ways));
    const parts = allocate(lines.reduce((s, l) => s + l.total, 0) + extra, Array(n).fill(1));
    return parts.map((total, i) => ({ label: `Guest ${i + 1}`, items: lines.map((l) => ({ line_id: l.id, fraction: `1/${n}`, amount: allocate(l.total, Array(n).fill(1))[i] })), total }));
  }
  for (const l of lines) {
    if (req.mode === 'seat') add(l.seat ? `Seat ${l.seat}` : 'Shared', l.id, '1/1', l.total);
    else if (req.mode === 'item') add(req.assignments[l.id] ?? 'Unassigned', l.id, '1/1', l.total);
    else {
      const who = req.shares[l.id]?.length ? req.shares[l.id] : ['Unassigned'];
      allocate(l.total, who.map(() => 1)).forEach((a, i) => add(who[i], l.id, `1/${who.length}`, a));
    }
  }
  const list = [...checks.values()];
  if (req.mode === 'seat' && list.length > 1) {
    const shared = checks.get('Shared');
    if (shared) {
      const seats = list.filter((c) => c !== shared);
      for (const it of shared.items) allocate(it.amount, seats.map(() => 1)).forEach((a, i) => { seats[i].items.push({ line_id: it.line_id, fraction: `1/${seats.length}`, amount: a }); seats[i].total += a; });
      list.splice(list.indexOf(shared), 1);
    }
  }
  if (extra) allocate(extra, list.map((c) => Math.max(0, c.total))).forEach((a, i) => { list[i].total += a; });
  return list.sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
}

/* ---- combos ---- */
export interface Combo { id: string; name: string; price: number; product_ids: string[] }
/** Finds complete combos in a cart; returns how many of each apply and the saving. A unit is never used twice. */
export function detectCombos(lines: { product_id: string; qty: number; unit_price: number; discount_amount?: number }[], combos: Combo[]): { combo: Combo; count: number; saving: number }[] {
  const have = new Map<string, number>(); const price = new Map<string, number>();
  // An amount already taken off a line (a quote) has its combo in it, so it does not count again.
  for (const l of lines) { if ((l.discount_amount ?? 0) > 0) continue; have.set(l.product_id, (have.get(l.product_id) ?? 0) + l.qty); price.set(l.product_id, l.unit_price); }
  const scored = combos.map((c) => ({ c, save: c.product_ids.reduce((s, p) => s + (price.get(p) ?? 0), 0) - c.price })).filter((x) => x.save > 0 && x.c.product_ids.length > 0).sort((a, b) => b.save - a.save);
  const out: { combo: Combo; count: number; saving: number }[] = [];
  for (const { c, save } of scored) {
    const need = new Map<string, number>(); for (const p of c.product_ids) need.set(p, (need.get(p) ?? 0) + 1);
    const n = Math.min(...[...need].map(([p, q]) => Math.floor((have.get(p) ?? 0) / q)));
    if (n > 0) { for (const [p, q] of need) have.set(p, have.get(p)! - q * n); out.push({ combo: c, count: n, saving: save * n }); }
  }
  return out;
}

/** How many units of each product were used up by combos. */
export const comboUnits = (found: { combo: Combo; count: number }[]) => { const m = new Map<string, number>(); for (const f of found) for (const p of f.combo.product_ids) m.set(p, (m.get(p) ?? 0) + f.count); return m; };

/* ---- loyalty ---- */
export interface LoyaltyConfig {
  mode: 'off' | 'points' | 'vip_discount' | 'punch_card';
  points_per_unit: number; point_value: number;
  vip_tiers: { name: string; min_spend: number; discount_pct: number }[];
  punches_required: number; punch_category_id?: string | null;
}
export const DEFAULT_LOYALTY: LoyaltyConfig = { mode: 'points', points_per_unit: 1, point_value: 1, vip_tiers: [{ name: 'Silver', min_spend: 50000, discount_pct: 5 }, { name: 'Gold', min_spend: 200000, discount_pct: 10 }], punches_required: 10, punch_category_id: null };
export function vipTier(cfg: LoyaltyConfig, lifetimeSpend: number) {
  if (cfg.mode !== 'vip_discount') return null;
  return [...cfg.vip_tiers].sort((a, b) => b.min_spend - a.min_spend).find((t) => lifetimeSpend >= t.min_spend) ?? null;
}
export const pointsEarned = (cfg: LoyaltyConfig, net: number): number => (cfg.mode === 'points' ? Math.trunc((net / 100) * cfg.points_per_unit) : 0);

/** Hardware scanners sometimes fire twice; the same code within 300 ms is dropped. */
export function createScanDebounce(windowMs = 300) {
  let last = ''; let at = -Infinity;
  return (code: string, now = Date.now()): boolean => { const dup = code === last && now - at < windowMs; last = code; at = now; return !dup; };
}
export function ageOn(dob: string, today = new Date()): number {
  const d = new Date(`${dob}T00:00:00`); let a = today.getFullYear() - d.getFullYear();
  if (today.getMonth() < d.getMonth() || (today.getMonth() === d.getMonth() && today.getDate() < d.getDate())) a--;
  return a;
}
