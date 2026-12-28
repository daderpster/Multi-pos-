import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DEFAULT_LOYALTY, ROUNDING_STEPS, ageOn, applyPromotions, comboUnits, computeCart, detectCombos, findOwn, isOwn, methodName, promoCode, pointsEarned, roundHalfUp, roundToStep, settle, tenderValue, tillCurrencies, uuidv7, vipTier, type ModifierGroup, type RoundingRule, type TaxRule, type offlineSaleSchema, type paymentSchema, type returnSchema, type saleLineSchema, type saleSchema } from '@pos/shared';
import * as s from '../db/schema.js';
import { audit, requireModule, type Ctx } from '../lib/http.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { voucherCode } from '../lib/crypto.js';
import { emitTenant } from '../lib/realtime.js';
import { alert, docNumber, getLocation, getRegister, nextCounter, openDrawer, requireApproval, type Location } from './common.js';
import { loadRecipes } from './recipes.js';
import { lockBalances, moveSerials, moveStock } from './stock.js';

export type Sale = typeof s.sales_transactions.$inferSelect;
export type Line = typeof s.sale_line_items.$inferSelect;
type LineIn = z.output<typeof saleLineSchema>; type PayIn = z.output<typeof paymentSchema>; type SaleIn = z.output<typeof saleSchema>; type OfflineIn = z.output<typeof offlineSaleSchema>;

export async function taxRules(c: Ctx, location_id: string): Promise<TaxRule[]> {
  return (await c.tx.select().from(s.tax_rules).where(and(eq(s.tax_rules.location_id, location_id), isNull(s.tax_rules.archived_at)))).map((t) => ({ id: t.id, name: t.name, rate: t.rate, mode: t.mode as TaxRule['mode'], is_compound: t.is_compound, tax_class: t.tax_class, priority: t.priority }));
}
export async function getSale(c: Ctx, id: string, lock = false): Promise<Sale> {
  const q = c.tx.select().from(s.sales_transactions).where(eq(s.sales_transactions.id, id));
  const [x] = lock ? await q.for('update') : await q; if (!x) throw notFound('Sale'); return x;
}
export const getLines = (c: Ctx, sale_id: string) => c.tx.select().from(s.sale_line_items).where(eq(s.sale_line_items.sale_id, sale_id)).orderBy(asc(s.sale_line_items.sort), asc(s.sale_line_items.id));
export const getPayments = (c: Ctx, sale_id: string) => c.tx.select().from(s.sale_payments).where(eq(s.sale_payments.sale_id, sale_id)).orderBy(asc(s.sale_payments.id));
export async function saleDetail(c: Ctx, id: string) {
  const sale = await getSale(c, id); const [lines, payments] = [await getLines(c, id), await getPayments(c, id)];
  const [cashier] = await c.tx.select({ name: s.users.name }).from(s.users).where(eq(s.users.id, sale.cashier_id));
  const [customer] = sale.customer_id ? await c.tx.select().from(s.customers).where(eq(s.customers.id, sale.customer_id)) : [];
  const [table] = sale.table_id ? await c.tx.select({ name: s.restaurant_floor_tables.name }).from(s.restaurant_floor_tables).where(eq(s.restaurant_floor_tables.id, sale.table_id)) : [];
  const hide = !c.has('can_view_cost_margin');
  return { ...sale, cashier_name: cashier?.name ?? '', customer: customer ?? null, table_name: table?.name ?? null, lines: hide ? lines.map(({ cogs: _a, cogs_avg: _b, ingredients: _c, ...l }) => l) : lines, payments, paid: payments.reduce((t, p) => t + p.amount_primary, 0) };
}

/** Rejects a line whose modifiers do not match the menu, so a tampered client cannot invent a cheap option. */
export function checkModifiers(groups: ModifierGroup[], chosen: { group?: string; name: string; price: number }[], name: string): void {
  const left = [...chosen];
  const walk = (gs: ModifierGroup[]) => { for (const g of gs) {
    const picked = g.options.map((o) => ({ o, n: left.filter((m) => m.name === o.name && (m.group === undefined || m.group === g.name)).length })).filter((x) => x.n);
    const count = picked.reduce((a, x) => a + x.n, 0);
    if ((g.required && count < Math.max(1, g.min)) || (!g.required && count > 0 && count < g.min)) throw badRequest('MODIFIER_REQUIRED', `${name}: choose ${g.name}.`, { group: g.name });
    if (count > g.max) throw badRequest('MODIFIER_LIMIT', `${name}: at most ${g.max} for ${g.name}.`);
    for (const { o } of picked) {
      for (let i = left.length - 1; i >= 0; i--) if (left[i].name === o.name && (left[i].group === undefined || left[i].group === g.name)) { if (left[i].price !== o.price) throw badRequest('MODIFIER_PRICE', `${name}: the price of ${o.name} has changed. Add the item again.`); left.splice(i, 1); }
      if (o.groups) walk(o.groups);
    }
  } };
  walk(groups);
  if (left.length) throw badRequest('MODIFIER_UNKNOWN', `${name}: ${left[0].name} is not an option.`);
}

export async function loadPriced(c: Ctx, location_id: string, ids: string[]) {
  const list = await c.tx.select({ p: s.products, l: s.location_product_settings }).from(s.products).leftJoin(s.location_product_settings, and(eq(s.location_product_settings.product_id, s.products.id), eq(s.location_product_settings.location_id, location_id))).where(inArray(s.products.id, [...new Set(ids)]));
  return new Map(list.map(({ p, l }) => [p.id, { ...p, price: l?.price_override ?? p.price, sold_here: l?.is_active ?? true }]));
}

export interface Quoted { product_id: string; unit_price: number; qty: number; /** off each unit */ off: number }
/** Turns requested lines into rows. Prices always come from the database; the client only names products. */
export async function addLines(c: Ctx, sale: Sale, input: LineIn[], o: { approval_ids?: string[]; ticket_discount_pct?: number; dob?: string; age_verified?: boolean; offline?: OfflineIn; defer_stock_check?: boolean; /** only a price: no stock, age or serial number is needed yet */ quote?: boolean; /** prices already promised to this customer */ quoted?: Quoted[] }): Promise<Line[]> {
  const products = await loadPriced(c, sale.location_id, input.map((l) => l.product_id));
  const max = c.auth.permissions.max_discount_pct ?? 0;
  if (!o.offline && input.some((l) => products.get(l.product_id)?.is_open_price)) {
    if (!(await getLocation(c, sale.location_id)).settings.custom_amount) throw badRequest('CUSTOM_AMOUNT_OFF', 'Custom amounts are turned off for this location.');
    if (input.some((l) => products.get(l.product_id)?.is_open_price && !l.price_override)) throw badRequest('AMOUNT_REQUIRED', 'Enter an amount for the custom item.');
  }
  const promised = (o.quoted ?? []).map((q) => ({ ...q })); // used up line by line, so a quote for 5 does not price 50
  const agreed = new Set(input.filter((l) => { const unit = l.price_override ?? products.get(l.product_id)?.price; const q = promised.find((x) => x.product_id === l.product_id && x.unit_price === unit && x.qty >= l.qty && !l.discount_pct && (l.discount_amount ?? 0) <= x.off * l.qty + 1); if (q) q.qty -= l.qty; return !!q; }).map((l) => l.id));
  const over = input.map((l) => { const p = products.get(l.product_id); const unit = l.price_override ?? p?.price ?? 0; const gross = Math.abs(unit * l.qty); const line = agreed.has(l.id) ? 0 : (l.discount_pct ?? 0) + (gross ? ((l.discount_amount ?? 0) / gross) * 100 : 0); return 100 - (100 - Math.min(100, line)) * (1 - (o.ticket_discount_pct ?? 0) / 100); });
  const worst = Math.max(0, ...over);
  let approver: string | null = o.offline?.approver_id ?? null;
  if (!o.offline) {
    if (worst > max + 0.005) approver = await requireApproval(c, 'discount_over_limit', { force: true, approval_ids: o.approval_ids, subject_id: sale.id, location_id: sale.location_id, context: { discount_pct: Math.ceil(worst * 100) / 100 }, matches: (x) => Number(x.discount_pct) + 0.005 >= worst, message: `${worst.toFixed(1)}% off is above your ${max}% limit. A supervisor must approve.` });
    const priced = Object.fromEntries(input.filter((l) => l.price_override !== undefined && !agreed.has(l.id) && !products.get(l.product_id)?.is_open_price && l.price_override !== products.get(l.product_id)?.price).map((l) => [l.id, l.price_override]));
    if (Object.keys(priced).length) approver = (await requireApproval(c, 'price_override', { approval_ids: o.approval_ids, subject_id: sale.id, location_id: sale.location_id, context: { prices: priced }, matches: (x) => Object.entries(priced).every(([k, v]) => x.prices?.[k] === v) })) ?? approver;
  }
  const minAge = Math.max(0, ...input.map((l) => products.get(l.product_id)?.min_age ?? 0));
  if (minAge > 0 && !o.offline && !o.age_verified && !o.quote) {
    if (!o.dob) throw badRequest('AGE_CHECK_REQUIRED', `Check ID: the customer must be ${minAge} or older.`, { min_age: minAge });
    if (ageOn(o.dob) < minAge) throw forbidden('UNDER_AGE', `The customer is under ${minAge}. Remove the restricted item.`, { min_age: minAge });
  }
  if (!sale.is_training && !o.offline && !o.quote) {
    const want = new Map<string, number>();
    for (const l of input) { const p = products.get(l.product_id); if (p?.track_inventory) want.set(p.id, (want.get(p.id) ?? 0) + l.qty); }
    const recipes = await loadRecipes(c, input.filter((l) => !products.get(l.product_id)?.track_inventory).map((l) => l.product_id)); // ingredients are locked together with the rest, so two tickets never wait for each other
    const balances = await lockBalances(c, sale.location_id, [...want.keys(), ...input.flatMap((l) => recipes.expand(l.product_id, l.qty, l.modifiers ?? []).filter((x) => x.tracked).map((x) => x.product_id))]);
    for (const [id, q] of want) {
      const on = balances.get(id)!.qty_on_hand; const p = products.get(id)!;
      if (on <= 0) throw conflict('ZERO_STOCK_FREEZE', `${p.name} is at ${on} in stock and is frozen until it is recounted.`, { product_id: id, on_hand: on });
      if (q > on) throw conflict('INSUFFICIENT_STOCK', `Only ${on} of ${p.name} on hand.`, { product_id: id, on_hand: on });
    }
  }
  const [{ n }] = await c.tx.select({ n: sql<number>`coalesce(max(${s.sale_line_items.sort}), 0)::int` }).from(s.sale_line_items).where(eq(s.sale_line_items.sale_id, sale.id));
  const values = input.map((l, i) => {
    const p = products.get(l.product_id); if (!p || (!o.offline && (p.archived_at || p.is_ingredient || !p.sold_here || !p.is_available))) throw badRequest('PRODUCT_UNAVAILABLE', `${p?.name ?? 'That product'} is not for sale here.`, { product_id: l.product_id });
    if (l.qty < 0) throw badRequest('NEGATIVE_QTY', 'Use Returns to refund an item.');
    if (p.unit === 'each' && l.qty % 1) throw badRequest('WHOLE_ONLY', `${p.name} is sold by the piece.`);
    if (p.is_serialized && (l.qty !== 1 || !l.serial_number) && !sale.is_training && !o.quote) throw badRequest('SERIALS_REQUIRED', `Scan the serial number for ${p.name}.`, { product_id: p.id });
    if (!o.offline) checkModifiers(p.modifier_groups, l.modifiers ?? [], p.name);
    const charged = o.offline?.charged.find((x) => x.line_id === l.id)?.unit_price;
    const unit = charged ?? l.price_override ?? p.price;
    return { id: l.id, tenant_id: c.tenantId, sale_id: sale.id, product_id: p.id, name: (p.is_open_price && l.name) || p.name, sku: p.sku, sort: n + i + 1, qty: l.qty, unit: p.unit, original_price: p.is_open_price ? unit : p.price, unit_price: unit, tax_class: p.tax_class, modifiers: l.modifiers ?? [], discount_pct: l.discount_pct ?? 0, discount_amount: l.discount_amount ?? 0, seat: l.seat, course: l.course, notes: l.notes, serial_number: l.serial_number?.trim() || null, is_final_sale: p.is_final_sale };
  });
  const made = await c.tx.insert(s.sale_line_items).values(values).returning();
  if (approver) await c.tx.update(s.sales_transactions).set({ approved_by: approver }).where(eq(s.sales_transactions.id, sale.id));
  if (worst > 0 && !sale.is_training) await audit(c, 'discount_applied', { entity: 'sale', entity_id: sale.id, location_id: sale.location_id, register_id: sale.register_id, approved_by: approver, detail: { pct: Math.round(worst * 100) / 100, offline: !!o.offline } });
  for (const l of made) if (l.unit_price !== l.original_price && !sale.is_training) await audit(c, o.offline ? 'offline_price_difference' : 'price_override', { entity: 'sale', entity_id: sale.id, location_id: sale.location_id, register_id: sale.register_id, approved_by: approver, severity: 'warning', detail: { item: l.name, from: l.original_price, to: l.unit_price } });
  return made;
}

/** Automatic price reductions that no cashier chose: combos, VIP tier, punch card and staff discount. */
async function autoDiscount(c: Ctx, sale: Sale, lines: Line[], loc: Location, offline?: OfflineIn): Promise<{ amount: number; note: string | null; punched: boolean; line: number[]; offers: Sale['offers'] }> {
  const notes: string[] = []; let amount = 0; let punched = false;
  const combos = await c.tx.select().from(s.combos).where(isNull(s.combos.archived_at));
  const found = detectCombos(lines, combos); for (const x of found) { amount += x.saving; notes.push(`${x.combo.name} ×${x.count}`); }
  let offer = { line: lines.map(() => 0), applied: [] as Sale['offers'], total: 0 };
  if (offline?.offers) offer = { line: lines.map((l) => offline.charged.find((x) => x.line_id === l.id)?.offer ?? 0), applied: offline.offers, total: offline.charged.reduce((t, x) => t + (x.offer ?? 0), 0) }; // the customer already paid this price
  else {
    const promos = await c.tx.select().from(s.promotions).where(and(isNull(s.promotions.archived_at), eq(s.promotions.is_active, true)));
    if (promos.length) { const cats = new Map((await c.tx.select({ id: s.products.id, cat: s.products.category_id }).from(s.products).where(inArray(s.products.id, lines.map((l) => l.product_id)))).map((p) => [p.id, p.cat])); offer = applyPromotions(lines.map((l) => ({ ...l, category_id: cats.get(l.product_id), manual: l.unit_price !== l.original_price || l.discount_pct > 0 || l.discount_amount > 0 })), promos, { coupons: sale.coupons, location_id: loc.id, timezone: loc.timezone, used: comboUnits(found) }); }
  }
  for (const x of offer.applied) notes.push(x.name);
  const base = Math.max(0, lines.reduce((t, l) => t + l.unit_price * l.qty, 0) - amount - offer.total);
  const pct = async (p: number, label: string) => { if (p > 0) { amount += roundHalfUp((base * p) / 100); notes.push(`${label} ${p}%`); } };
  if (sale.employee_buyer_id) { const [u] = await c.tx.select().from(s.users).where(eq(s.users.id, sale.employee_buyer_id)); if (u) await pct(u.employee_discount_pct, 'Staff'); }
  const cfg = c.auth.tenant.loyalty ?? DEFAULT_LOYALTY;
  if (sale.customer_id && c.auth.tenant.modules.loyalty && !sale.is_offline) {
    const [cu] = await c.tx.select().from(s.customers).where(eq(s.customers.id, sale.customer_id));
    const tier = cu && vipTier(cfg, cu.lifetime_spend); if (tier && !sale.employee_buyer_id) await pct(tier.discount_pct, tier.name);
    if (cu && cfg.mode === 'punch_card' && cu.punches >= cfg.punches_required) {
      const ok = await punchable(c, lines, cfg.punch_category_id); const free = Math.max(0, ...ok.map((l) => l.unit_price));
      if (free > 0) { amount += free; notes.push('Punch card reward'); punched = true; }
    }
  }
  return { amount, note: notes.join(', ') || null, punched, line: offer.line, offers: offer.applied };
}
async function punchable(c: Ctx, lines: Line[], cat?: string | null) {
  if (!cat || !lines.length) return lines;
  const ids = new Set((await c.tx.select({ id: s.products.id }).from(s.products).where(and(eq(s.products.category_id, cat), inArray(s.products.id, lines.map((l) => l.product_id))))).map((x) => x.id));
  return lines.filter((l) => ids.has(l.product_id));
}

/** Recalculates and stores every total from the active lines. */
export async function recompute(c: Ctx, id: string, loc: Location, offline?: OfflineIn): Promise<Sale> {
  const sale = await getSale(c, id); const lines = (await getLines(c, id)).filter((l) => l.status === 'active');
  const auto = await autoDiscount(c, sale, lines, loc, offline);
  const grat = loc.settings.auto_gratuity_pct > 0 && loc.operating_mode === 'full_service' && sale.order_type === 'dine_in' && sale.guests >= loc.settings.auto_gratuity_min_guests ? loc.settings.auto_gratuity_pct : 0;
  const t = computeCart(lines.map((l) => ({ ...l, tax_exempt: sale.tax_exempt })), await taxRules(c, sale.location_id), { ticket_discount_pct: sale.ticket_discount_pct, ticket_discount_amount: auto.amount, gratuity_pct: grat, line_discounts: auto.line });
  for (const [i, l] of lines.entries()) { const x = t.lines[i]; if (x.total !== l.total || x.net !== l.net || x.discount !== l.discount || x.gross !== l.gross) await c.tx.update(s.sale_line_items).set({ gross: x.gross, discount: x.discount, net: x.net, tax: x.tax, taxes: x.taxes, total: x.total }).where(eq(s.sale_line_items.id, l.id)); }
  const [out] = await c.tx.update(s.sales_transactions).set({ subtotal: t.subtotal, discount: t.discount, net: t.net, tax: t.tax, taxes: t.taxes, gratuity: t.gratuity, total: t.total, extra_discount: auto.amount + auto.line.reduce((a, b) => a + b, 0), discount_note: auto.note, offers: auto.offers }).where(eq(s.sales_transactions.id, id)).returning();
  return out;
}

/** Refuses a code that does not exist, and says so, rather than silently charging the full price. */
export async function checkCoupons(c: Ctx, codes: string[]): Promise<string[]> {
  const list = [...new Set(codes.map(promoCode).filter(Boolean))]; if (!list.length) return [];
  const live = await c.tx.select().from(s.promotions).where(and(inArray(s.promotions.code, list), isNull(s.promotions.archived_at), eq(s.promotions.is_active, true)));
  for (const k of list) { const p = live.find((x) => x.code === k); if (!p) throw badRequest('COUPON_INVALID', `The code ${k} is not valid.`); if (p.max_uses !== null && p.uses >= p.max_uses) throw badRequest('COUPON_USED', `The code ${k} has been used up.`); } return list;
}
const ratesOf = (loc: Location) => ({ [loc.primary_currency]: 1, ...Object.fromEntries(loc.secondary_currencies.map((x) => [x.code, x.rate])) });
export async function createDraft(c: Ctx, register: { id: string }, loc: Location, o: Partial<typeof s.sales_transactions.$inferInsert> & { id: string }): Promise<Sale> {
  if (o.customer_id) { const [cu] = await c.tx.select().from(s.customers).where(eq(s.customers.id, o.customer_id)); if (!cu) throw notFound('Customer'); if (cu.tax_exempt) o.tax_exempt = true; }
  const [x] = await c.tx.insert(s.sales_transactions).values({ ...o, tenant_id: c.tenantId, location_id: loc.id, register_id: register.id, cashier_id: c.user.id, currency: loc.primary_currency, rates: ratesOf(loc), status: o.status ?? 'open' }).returning();
  return x;
}

/** One of the store's own payment methods, as it is set up now. */
export function ownMethod(loc: Location, method: string) { const m = findOwn(loc.settings.payment_methods, method); if (!m) throw badRequest('METHOD_OFF', `${methodName(method)} is not a payment method here any more. Choose another.`); return m; }
/** Records tenders against a ticket. Only cash may exceed the balance. */
export async function takePayments(c: Ctx, sale: Sale, loc: Location, payments: PayIn[]): Promise<{ paid: number; remaining: number }> {
  const drawer = sale.is_training ? null : await openDrawer(c, { id: sale.register_id, location_id: loc.id });
  const existing = await getPayments(c, sale.id); const seen = new Set(existing.map((p) => p.id));
  let paid = existing.reduce((t, p) => t + p.amount_primary, 0);
  let due = sale.total + sale.tip;
  for (const p of payments) {
    if (seen.has(p.id)) continue;
    const rate = sale.rates[p.currency]; if (!rate) throw badRequest('CURRENCY_NOT_ENABLED', `${p.currency} is not accepted at this location.`);
    if (p.amount <= 0) throw badRequest('BAD_AMOUNT', 'Enter an amount above zero.');
    if (p.tip) { due += p.tip; await c.tx.update(s.sales_transactions).set({ tip: sql`${s.sales_transactions.tip} + ${p.tip}` }).where(eq(s.sales_transactions.id, sale.id)); sale = { ...sale, tip: sale.tip + p.tip }; }
    const remaining = due - paid; const primary = tenderValue(p.amount, rate, remaining); let voucher_id: string | null = null;
    if (remaining <= 0) throw badRequest('ALREADY_PAID', 'This ticket is already fully paid.');
    if (p.method !== 'cash' && primary > remaining) throw badRequest('OVERPAYMENT', 'Only cash can be more than the balance due.', { remaining });
    // A sale made offline is accepted as it was: the customer already paid.
    if (isOwn(p.method) && !sale.is_offline) { const own = ownMethod(loc, p.method); if (own.ask_reference && !p.reference?.trim()) throw badRequest('REFERENCE_REQUIRED', `Enter the reference number of the ${own.name} payment.`); }
    if (p.charge_id && (p.method !== 'card' || sale.is_training)) throw badRequest('BAD_CHARGE', 'A terminal payment must be a card payment on a real sale.');
    if (p.charge_id) {
      const [k] = await c.tx.select().from(s.card_charges).where(eq(s.card_charges.id, p.charge_id)).for('update');
      if (!k || k.status !== 'approved' || k.payment_id || k.amount !== p.amount || k.currency !== p.currency || k.location_id !== loc.id) throw badRequest('BAD_CHARGE', 'That card payment was not approved for this amount, or it was already used.');
      await c.tx.update(s.card_charges).set({ payment_id: p.id, updated_at: new Date() }).where(eq(s.card_charges.id, k.id)); p.reference = k.card ?? k.provider_ref;
    }
    if (!sale.is_training) {
      if (p.method === 'gift_card' || p.method === 'store_credit') {
        const [v] = await c.tx.select().from(s.vouchers_and_credits).where(eq(s.vouchers_and_credits.code, (p.reference ?? '').trim().toUpperCase())).for('update');
        const kinds = p.method === 'gift_card' ? ['gift_card', 'excursion'] : ['store_credit'];
        if (!v || v.status !== 'active' || !kinds.includes(v.kind)) throw badRequest('VOUCHER_INVALID', 'That code is not valid or has been used.');
        if (v.currency !== p.currency) throw badRequest('VOUCHER_CURRENCY', `This code is in ${v.currency}. Choose ${v.currency} for this payment.`);
        if (v.balance < p.amount) throw badRequest('VOUCHER_BALANCE', `Only ${(v.balance / 100).toFixed(2)} ${v.currency} left on this code.`, { balance: v.balance });
        await c.tx.update(s.vouchers_and_credits).set({ balance: v.balance - p.amount, status: v.balance === p.amount ? 'used' : 'active' }).where(eq(s.vouchers_and_credits.id, v.id)); voucher_id = v.id;
      } else if (p.method === 'loyalty') {
        requireModule(c.auth, 'loyalty'); const cfg = c.auth.tenant.loyalty ?? DEFAULT_LOYALTY;
        if (cfg.mode !== 'points' || !sale.customer_id || p.currency !== sale.currency) throw badRequest('LOYALTY_UNAVAILABLE', 'Attach a customer with points to pay with loyalty, in the store currency.');
        const pts = Math.ceil(p.amount / cfg.point_value);
        const r = await c.tx.update(s.customers).set({ points: sql`${s.customers.points} - ${pts}` }).where(and(eq(s.customers.id, sale.customer_id), sql`${s.customers.points} >= ${pts}`)).returning();
        if (!r.length) throw badRequest('POINTS_BALANCE', `The customer does not have ${pts} points.`);
        await c.tx.insert(s.customer_ledger).values({ tenant_id: c.tenantId, customer_id: sale.customer_id, kind: 'points_redeemed', amount: -pts, sale_id: sale.id, user_id: c.user.id });
      } else if (p.method === 'house_account') {
        requireModule(c.auth, 'house_accounts'); if (!sale.customer_id) throw badRequest('CUSTOMER_REQUIRED', 'Attach the house account customer first.');
        const [cu] = await c.tx.select().from(s.customers).where(eq(s.customers.id, sale.customer_id)).for('update');
        if (cu.house_balance + primary > cu.house_credit_limit) throw badRequest('CREDIT_LIMIT', `This would pass ${cu.name}'s credit limit.`, { limit: cu.house_credit_limit, balance: cu.house_balance });
        await c.tx.update(s.customers).set({ house_balance: cu.house_balance + primary }).where(eq(s.customers.id, cu.id));
        await c.tx.insert(s.customer_ledger).values({ tenant_id: c.tenantId, customer_id: cu.id, kind: 'house_charge', amount: primary, sale_id: sale.id, due_at: new Date(Date.now() + cu.house_terms_days * 864e5), user_id: c.user.id });
      } else if (p.method === 'room_charge') { requireModule(c.auth, 'room_charge'); if (!p.reference) throw badRequest('REFERENCE_REQUIRED', 'Enter the room number or voucher reference.'); }
    }
    await c.tx.insert(s.sale_payments).values({ id: p.id, tenant_id: c.tenantId, sale_id: sale.id, closure_id: drawer?.id, method: p.method, currency: p.currency, amount: p.amount, rate, amount_primary: primary, tip: p.tip, reference: p.reference, voucher_id, check_label: p.check_label, user_id: c.user.id });
    paid += primary;
  }
  return { paid, remaining: due - paid };
}
const stepOf = (loc: Location, code: string) => ROUNDING_STEPS[(code === loc.primary_currency ? loc.primary_rounding : loc.secondary_currencies.find((x) => x.code === code)?.rounding ?? 'exact') as RoundingRule];

/** Settles change and rounding, then does everything a completed sale causes: stock, cost, loyalty, commission, receipt. */
export async function finalize(c: Ctx, sale: Sale, loc: Location, o: { change_currency?: string; allow_oversell?: boolean; at?: Date } = {}): Promise<Sale> {
  const pays = await getPayments(c, sale.id); const cash = pays.filter((p) => p.method === 'cash'); const at = o.at ?? new Date();
  if (o.change_currency && !sale.rates[o.change_currency]) throw badRequest('CURRENCY_NOT_ENABLED', `${o.change_currency} is not accepted at this location.`);
  const { remaining, rounding, change } = settle({ due: sale.total + sale.tip, paid: pays.reduce((t, p) => t + p.amount_primary, 0), cash: cash.map((p) => p.currency), currencies: tillCurrencies(loc).filter((x) => sale.rates[x.code]).map((x) => ({ ...x, rate: sale.rates[x.code] })), change_currency: o.change_currency });
  if (remaining > 0) throw badRequest('BALANCE_DUE', `${(remaining / 100).toFixed(2)} ${sale.currency} is still due.`, { remaining });
  if (change) await c.tx.insert(s.sale_payments).values({ id: uuidv7(), tenant_id: c.tenantId, sale_id: sale.id, closure_id: cash[0]?.closure_id ?? pays[0]?.closure_id, method: 'cash', currency: change.currency, amount: -change.amount, rate: sale.rates[change.currency], amount_primary: -change.primary, is_change: true, user_id: c.user.id });
  const lines = (await getLines(c, sale.id)).filter((l) => l.status === 'active'); let points = 0; let oversold = false;
  if (!sale.is_training) {
    oversold = await consumeStock(c, sale, lines.filter((l) => !l.stock_deducted), { allow_oversell: o.allow_oversell, at });
    const [seller] = await c.tx.select({ pct: s.users.commission_pct }).from(s.users).where(eq(s.users.id, sale.cashier_id));
    if (c.auth.tenant.modules.commissions && seller?.pct) for (const l of lines) await c.tx.update(s.sale_line_items).set({ commission: roundHalfUp((l.net * seller.pct) / 100) }).where(eq(s.sale_line_items.id, l.id));
    if (sale.customer_id) {
      const cfg = c.auth.tenant.loyalty ?? DEFAULT_LOYALTY; const on = c.auth.tenant.modules.loyalty === true;
      const redeemed = pays.filter((p) => p.method === 'loyalty').reduce((t, p) => t + p.amount_primary, 0); points = on ? pointsEarned(cfg, Math.max(0, sale.net - redeemed)) : 0;
      let punches = 0;
      if (on && cfg.mode === 'punch_card') { const won = sale.discount_note?.includes('Punch card reward'); punches = Math.trunc((await punchable(c, lines, cfg.punch_category_id)).reduce((t, l) => t + l.qty, 0)) - (won ? cfg.punches_required + 1 : 0); }
      await c.tx.update(s.customers).set({ points: sql`${s.customers.points} + ${points}`, punches: sql`greatest(0, ${s.customers.punches} + ${punches})`, lifetime_spend: sql`${s.customers.lifetime_spend} + ${sale.net}` }).where(eq(s.customers.id, sale.customer_id));
      if (points) await c.tx.insert(s.customer_ledger).values({ tenant_id: c.tenantId, customer_id: sale.customer_id, kind: 'points_earned', amount: points, sale_id: sale.id, user_id: c.user.id });
    }
  }
  if (!sale.is_training) for (const x of sale.offers) { const r = await c.tx.update(s.promotions).set({ uses: sql`${s.promotions.uses} + 1` }).where(and(eq(s.promotions.id, x.id), sale.is_offline ? undefined : sql`(${s.promotions.max_uses} is null or ${s.promotions.uses} < ${s.promotions.max_uses})`)).returning({ id: s.promotions.id }); if (!r.length && !sale.is_offline) throw conflict('COUPON_USED', `${x.name} was just used up on another register. Take the payment again.`); }
  const receipt_no = await docNumber(c, sale.is_training ? 'T' : 'R');
  const order_no = sale.order_no ?? (loc.operating_mode === 'qsr' || sale.order_type === 'takeout' || sale.order_type === 'delivery' ? ((await nextCounter(c, `order:${loc.id}`)) - 1) % 999 + 1 : null);
  const drawer = pays.find((p) => p.closure_id)?.closure_id ?? (sale.is_training ? null : (await openDrawer(c, { id: sale.register_id, location_id: loc.id })).id);
  const [done] = await c.tx.update(s.sales_transactions).set({ status: 'completed', completed_at: at, receipt_no, order_no, rounding, closure_id: drawer, points_earned: points, had_oversell: oversold, ...(sale.order_type === 'delivery' ? { delivery_status: sale.driver_id ? 'assigned' : 'pending' } : {}) }).where(eq(s.sales_transactions.id, sale.id)).returning();
  c.after(() => emitTenant(c.tenantId, 'sale', { id: done.id, location_id: loc.id, status: 'completed', table_id: done.table_id }));
  return done;
}

export async function consumeStock(c: Ctx, sale: Sale, lines: Line[], o: { allow_oversell?: boolean; at?: Date } = {}): Promise<boolean> {
  if (!lines.length || sale.is_training) return false;
  const products = await loadPriced(c, sale.location_id, lines.map((l) => l.product_id)); let oversold = false;
  const recipes = await loadRecipes(c, lines.filter((l) => !products.get(l.product_id)?.track_inventory).map((l) => l.product_id)); const made = new Map(lines.map((l) => [l.id, products.get(l.product_id)?.track_inventory ? [] : recipes.expand(l.product_id, l.qty, l.modifiers)]));
  await lockBalances(c, sale.location_id, [...lines.filter((l) => products.get(l.product_id)?.track_inventory).map((l) => l.product_id), ...[...made.values()].flat().filter((x) => x.tracked).map((x) => x.product_id)]);
  for (const l of [...lines].sort((a, b) => a.product_id.localeCompare(b.product_id))) {
    const p = products.get(l.product_id)!; let cogs = roundHalfUp(p.cost * l.qty); let avg = cogs; const parts = made.get(l.id)!; let ingredients: Line['ingredients'] = null;
    if (p.is_serialized) try { await moveSerials(c, { product_id: p.id, location_id: sale.location_id, serials: [l.serial_number ?? ''], expected: 1, from: 'in_stock', to: 'sold', sale_id: sale.id }); } catch (e) { if (!o.allow_oversell || !(e instanceof AppError)) throw e; oversold = true; await alert(c, 'serial_conflict', `Serial ${l.serial_number} was sold offline but was not in stock`, { product_id: p.id, sale_id: sale.id }, sale.location_id); }
    if (p.track_inventory) {
      const m = await moveStock(c, { location_id: sale.location_id, product_id: p.id, delta: -l.qty, type: 'sale', reference_id: sale.id, allow_negative: o.allow_oversell, at: o.at }); cogs = m.fifo; avg = m.avg;
      if (m.after < 0) { oversold = true; await alert(c, 'offline_oversell', `Recount needed: ${p.name} is at ${m.after}`, { product_id: p.id, product: p.name, qty: m.after, sale_id: sale.id }, sale.location_id); }
    }
    if (parts.length) {
      // A dish is never refused for a missing ingredient: the food is on the plate, so the count is what is wrong.
      cogs = 0; avg = 0; ingredients = [];
      for (const x of parts) {
        if (!x.tracked) { const cost = roundHalfUp(x.cost * x.qty); cogs += cost; avg += cost; continue; }
        const m = await moveStock(c, { location_id: sale.location_id, product_id: x.product_id, delta: -x.qty, type: 'recipe', reference_id: sale.id, reason: p.name, allow_negative: true, at: o.at }); cogs += m.fifo; avg += m.avg; ingredients.push({ product_id: x.product_id, qty: x.qty, cost: m.fifo });
        if (m.after < 0) await alert(c, 'ingredient_short', `Recount needed: ${x.name} is at ${m.after}`, { product_id: x.product_id, product: x.name, qty: m.after }, sale.location_id);
      }
    }
    await c.tx.update(s.sale_line_items).set({ cogs, cogs_avg: avg, ingredients, stock_deducted: true }).where(eq(s.sale_line_items.id, l.id));
  }
  return oversold;
}

/** Counter checkout in one step. Sending the same id again returns the first result, so a retry never charges twice. */
/** An open quote and what it promises. After its last day it still counts as sold, but promises nothing. */
async function quoteFor(c: Ctx, id: string | null | undefined, loc: Location): Promise<{ id: string; lines: Quoted[] } | null> {
  if (!id) return null; const [q] = await c.tx.select({ id: s.quotes.id, sale_id: s.quotes.sale_id, location_id: s.quotes.location_id, status: s.quotes.status, live: sql<boolean>`${s.quotes.valid_until} >= (now() at time zone ${loc.timezone})::date` }).from(s.quotes).where(eq(s.quotes.id, id)).for('update');
  if (!q || q.location_id !== loc.id || q.status !== 'open') return null; return { id: q.id, lines: q.live ? (await getLines(c, q.sale_id)).map((l) => ({ product_id: l.product_id, unit_price: l.unit_price, qty: l.qty, off: l.qty ? l.discount / l.qty : 0 })) : [] };
}
export async function checkout(c: Ctx, input: SaleIn, offline?: OfflineIn) {
  const [dup] = await c.tx.select({ id: s.sales_transactions.id, status: s.sales_transactions.status }).from(s.sales_transactions).where(eq(s.sales_transactions.id, input.id));
  if (dup) { if (dup.status === 'completed') return saleDetail(c, dup.id); throw conflict('SALE_EXISTS', 'This sale id is already in use.'); }
  const { register, location: loc } = await getRegister(c, input.register_id);
  if (input.use_employee_discount_for === c.user.id && !offline) throw forbidden('SELF_CHECKOUT', 'You cannot ring up your own staff purchase. Ask a colleague.');
  if (input.order_type === 'delivery') requireModule(c.auth, 'delivery');
  if (loc.settings.require_table && loc.operating_mode === 'full_service' && input.order_type === 'dine_in' && !offline) throw badRequest('TABLE_REQUIRED', 'Open a table or tab for dine-in orders.');
  let sale = await createDraft(c, register, loc, { id: input.id, customer_id: input.customer_id, employee_buyer_id: input.use_employee_discount_for, order_type: input.order_type, ticket_discount_pct: input.ticket_discount_pct, is_training: input.is_training, is_offline: !!offline, notes: input.notes, tax_exempt: false, coupons: offline ? input.coupons : await checkCoupons(c, input.coupons), delivery: input.delivery ? { address: input.delivery.address, phone: input.delivery.phone } : null, driver_id: input.delivery?.driver_id, ...(offline ? { created_at: new Date(offline.occurred_at) } : {}) });
  const quote = await quoteFor(c, input.quote_id, loc);
  await addLines(c, sale, input.lines, { quoted: quote?.lines, approval_ids: input.approval_ids, ticket_discount_pct: input.ticket_discount_pct, dob: input.customer_dob, age_verified: input.age_verified && !!offline, offline });
  sale = await recompute(c, sale.id, loc, offline);
  await takePayments(c, sale, loc, input.payments);
  const at = offline ? new Date(offline.occurred_at) : undefined;
  sale = await finalize(c, await getSale(c, sale.id), loc, { change_currency: input.change_currency, allow_oversell: !!offline, at });
  if (quote && !sale.is_training) await c.tx.update(s.quotes).set({ status: 'sold', sold_sale_id: sale.id }).where(eq(s.quotes.id, quote.id));
  if (loc.operating_mode === 'qsr' && !sale.is_training) await fireLines(c, sale, loc, (await getLines(c, sale.id)).filter((l) => l.status === 'active'), {});
  return saleDetail(c, sale.id);
}

/** Sends lines to their stations. Food is made at this point, so its stock leaves now rather than at payment. */
export async function fireLines(c: Ctx, sale: Sale, loc: Location, lines: Line[], o: { rush?: boolean }) {
  const todo = lines.filter((l) => !l.fired_at && l.status === 'active'); if (!todo.length) throw badRequest('NOTHING_TO_FIRE', 'Everything on this ticket has already been sent.');
  const products = await loadPriced(c, loc.id, todo.map((l) => l.product_id)); const groups = new Map<string, Line[]>();
  for (const l of todo) { const st = products.get(l.product_id)?.kitchen_station; if (st) { const k = `${st}|${l.course}`; groups.set(k, [...(groups.get(k) ?? []), l]); } }
  if (sale.status === 'open') await consumeStock(c, sale, todo.filter((l) => !l.stock_deducted));
  const [table] = sale.table_id ? await c.tx.select().from(s.restaurant_floor_tables).where(eq(s.restaurant_floor_tables.id, sale.table_id)) : [];
  const label = table ? `Table ${table.name}` : sale.tab_name ? `Tab ${sale.tab_name}` : `#${String(sale.order_no ?? 0).padStart(3, '0')}`;
  await c.tx.update(s.sale_line_items).set({ fired_at: new Date() }).where(inArray(s.sale_line_items.id, todo.map((l) => l.id)));
  const made: (typeof s.kitchen_tickets.$inferSelect)[] = [];
  for (const [k, ls] of groups) {
    const [station, course] = k.split('|');
    const [t] = await c.tx.insert(s.kitchen_tickets).values({ tenant_id: c.tenantId, location_id: loc.id, sale_id: sale.id, station, course: Number(course), label, server: c.user.name, allergy: sale.allergy, is_rush: !!o.rush, items: ls.map((l) => ({ line_id: l.id, name: l.name, qty: l.qty, seat: l.seat, modifiers: l.modifiers.map((m) => m.name), notes: l.notes })) }).returning(); made.push(t);
  }
  c.after(() => { for (const t of made) emitTenant(c.tenantId, 'kitchen', { type: 'fired', ticket: t }); emitTenant(c.tenantId, 'ticket', { id: sale.id, location_id: loc.id }); });
  return made;
}

export async function returnSale(c: Ctx, input: z.output<typeof returnSchema>) {
  const [dup] = await c.tx.select({ id: s.sales_transactions.id }).from(s.sales_transactions).where(eq(s.sales_transactions.id, input.id));
  if (dup) return { ...(await saleDetail(c, dup.id)), voucher: null };
  const orig = await getSale(c, input.original_sale_id, true); const { register, location: loc } = await getRegister(c, input.register_id);
  if (orig.type !== 'sale' || orig.status !== 'completed' || orig.is_training) throw badRequest('NOT_RETURNABLE', 'Only a completed sale can be returned.');
  const last = new Date(orig.completed_at!.getTime() + loc.settings.return_window_days * 864e5);
  if (last < new Date()) throw forbidden('RETURN_WINDOW', `The return window ended on ${last.toISOString().slice(0, 10)}.`, { last_day: last.toISOString() });
  const lines = new Map((await getLines(c, orig.id)).map((l) => [l.id, l])); const plan: { l: Line; qty: number; restock: boolean; serial?: string | null; part: Record<'gross' | 'discount' | 'net' | 'tax' | 'total' | 'cogs' | 'cogs_avg', number>; taxes: Line['taxes'] }[] = [];
  if (new Set(input.lines.map((l) => l.sale_line_id)).size !== input.lines.length) throw badRequest('DUPLICATE_LINE', 'List each line once.');
  for (const r of input.lines) {
    const l = lines.get(r.sale_line_id); if (!l || l.status !== 'active') throw badRequest('LINE_NOT_FOUND', 'That line is not on the receipt.');
    if (l.is_final_sale) throw forbidden('FINAL_SALE', `${l.name} was sold as Final Sale and cannot be returned.`);
    if (r.qty > l.qty - l.returned_qty + 1e-9) throw badRequest('QTY_RETURNED', `Only ${l.qty - l.returned_qty} of ${l.name} can still be returned.`);
    if (l.serial_number && l.serial_number !== r.serial_number?.trim()) throw badRequest('SERIAL_MISMATCH', `The serial number does not match the one sold (${l.name}).`);
    // Cumulative rounding: returning a line piece by piece refunds exactly what was paid for it.
    const share = (v: number) => roundHalfUp((v * (l.returned_qty + r.qty)) / l.qty) - roundHalfUp((v * l.returned_qty) / l.qty);
    const taxes = l.taxes.map((t) => ({ ...t, amount: -share(t.amount) })); const net = share(l.net); const tax = -taxes.reduce((a, t) => a + t.amount, 0);
    plan.push({ l, qty: r.qty, restock: r.restock && !l.ingredients, /* cooked food does not go back on the shelf */ serial: l.serial_number, taxes, part: { gross: share(l.gross), discount: share(l.discount), net, tax, total: net + tax, cogs: share(l.cogs), cogs_avg: share(l.cogs_avg) } });
  }
  const sum = (k: 'gross' | 'discount' | 'net' | 'tax' | 'total') => plan.reduce((t, p) => t + p.part[k], 0); const refund = sum('total');
  let approver: string | null = null;
  if (input.method === 'cash') {
    if (!loc.settings.allow_cash_refund) throw forbidden('CASH_REFUND_DISABLED', 'This location does not give cash refunds. Use store credit or an exchange.');
    approver = await requireApproval(c, 'cash_refund', { approval_ids: input.approval_ids, subject_id: orig.id, location_id: loc.id, context: { amount: refund }, matches: (x) => Number(x.amount) >= refund });
  }
  if (isOwn(input.method) && !(await getPayments(c, orig.id)).some((p) => p.method === input.method)) ownMethod(loc, input.method); // what the customer paid with can always be given back
  const drawer = await openDrawer(c, register); const taxTotals: Record<string, number> = {}; for (const p of plan) for (const t of p.taxes) taxTotals[t.name] = (taxTotals[t.name] ?? 0) + t.amount;
  const [ret] = await c.tx.insert(s.sales_transactions).values({ id: input.id, tenant_id: c.tenantId, location_id: loc.id, register_id: register.id, closure_id: drawer.id, customer_id: orig.customer_id, cashier_id: c.user.id, type: 'return', status: 'completed', original_sale_id: orig.id, currency: orig.currency, rates: orig.rates, subtotal: -sum('gross'), discount: -sum('discount'), net: -sum('net'), tax: -sum('tax'), taxes: taxTotals, total: -refund, approved_by: approver, notes: input.reason, receipt_no: await docNumber(c, 'R'), completed_at: new Date() }).returning();
  for (const [i, p] of plan.entries()) {
    await c.tx.insert(s.sale_line_items).values({ tenant_id: c.tenantId, sale_id: ret.id, product_id: p.l.product_id, name: p.l.name, sku: p.l.sku, sort: i, qty: -p.qty, unit: p.l.unit, original_price: p.l.original_price, unit_price: p.l.unit_price, tax_class: p.l.tax_class, modifiers: p.l.modifiers, gross: -p.part.gross, discount: -p.part.discount, net: -p.part.net, tax: -p.part.tax, taxes: p.taxes, total: -p.part.total, cogs: p.restock ? -p.part.cogs : 0, cogs_avg: p.restock ? -p.part.cogs_avg : 0, commission: -roundHalfUp((p.l.commission * p.qty) / p.l.qty), serial_number: p.serial, return_of_line_id: p.l.id, stock_deducted: true });
    await c.tx.update(s.sale_line_items).set({ returned_qty: sql`${s.sale_line_items.returned_qty} + ${p.qty}` }).where(eq(s.sale_line_items.id, p.l.id));
    const [prod] = await c.tx.select().from(s.products).where(eq(s.products.id, p.l.product_id));
    if (prod.track_inventory && p.restock) await moveStock(c, { location_id: loc.id, product_id: prod.id, delta: p.qty, type: 'return', unit_cost: p.part.cogs / p.qty, reference_id: ret.id, reason: input.reason });
    if (p.serial) await moveSerials(c, { product_id: prod.id, location_id: loc.id, serials: [p.serial], expected: 1, from: 'sold', to: p.restock ? 'in_stock' : 'returned_damaged', to_location_id: loc.id, sale_id: null });
  }
  let voucher = null; const asCredit = input.method === 'store_credit' || input.method === 'exchange';
  if (refund > 0) {
    if (asCredit) [voucher] = await c.tx.insert(s.vouchers_and_credits).values({ tenant_id: c.tenantId, kind: 'store_credit', code: voucherCode('SC'), currency: orig.currency, initial_amount: refund, balance: refund, customer_id: orig.customer_id, source_sale_id: ret.id, created_by: c.user.id }).returning();
    const cashOut = input.method === 'cash' && orig.currency === loc.primary_currency ? roundToStep(refund, stepOf(loc, orig.currency)) : refund;
    await c.tx.insert(s.sale_payments).values({ tenant_id: c.tenantId, sale_id: ret.id, closure_id: drawer.id, method: asCredit ? 'store_credit' : input.method, currency: orig.currency, amount: -cashOut, amount_primary: -cashOut, voucher_id: voucher?.id, user_id: c.user.id });
    if (cashOut !== refund) await c.tx.update(s.sales_transactions).set({ rounding: refund - cashOut }).where(eq(s.sales_transactions.id, ret.id));
  }
  if (orig.customer_id) {
    const back = orig.net > 0 ? Math.min(orig.points_earned, Math.round((orig.points_earned * sum('net')) / orig.net)) : 0;
    await c.tx.update(s.customers).set({ points: sql`greatest(0, ${s.customers.points} - ${back})`, lifetime_spend: sql`greatest(0, ${s.customers.lifetime_spend} - ${sum('net')})` }).where(eq(s.customers.id, orig.customer_id));
    if (back) await c.tx.insert(s.customer_ledger).values({ tenant_id: c.tenantId, customer_id: orig.customer_id, kind: 'points_reversed', amount: -back, sale_id: ret.id, user_id: c.user.id });
  }
  await audit(c, 'return', { entity: 'sale', entity_id: ret.id, location_id: loc.id, register_id: register.id, approved_by: approver, severity: input.method === 'cash' ? 'warning' : 'info', detail: { refund, method: input.method, reason: input.reason, original: orig.receipt_no } });
  return { ...(await saleDetail(c, ret.id)), voucher };
}

/** Corrects a payment recorded under the wrong button. The books change; no money moves at the bank. */
export async function swapTender(c: Ctx, payment_id: string, to: string, reason: string) {
  const [p] = await c.tx.select().from(s.sale_payments).where(eq(s.sale_payments.id, payment_id)).for('update'); if (!p) throw notFound('Payment');
  if (!(['cash', 'card'].includes(p.method) || isOwn(p.method)) || p.is_change) throw badRequest('NOT_SWAPPABLE', 'Only cash, card and your own payment methods can be swapped.');
  if (p.method === to) throw badRequest('SAME_TENDER', `This payment is already recorded as ${methodName(to)}.`);
  const [d] = p.closure_id ? await c.tx.select().from(s.register_closures).where(eq(s.register_closures.id, p.closure_id)).for('share') : [];
  if (d?.status !== 'open') throw conflict('DRAWER_CLOSED', 'That drawer is already closed. Post an audit correction on its Z-report instead.');
  const change = (await getPayments(c, p.sale_id)).filter((x) => x.is_change);
  if (isOwn(to)) ownMethod(await getLocation(c, d.location_id), to); if (to !== 'cash' && change.length) throw conflict('CHANGE_GIVEN', 'Change was given on this sale, so it was paid in cash. Return the sale and ring it again.');
  await c.tx.update(s.sale_payments).set({ method: to, original_method: p.original_method ?? p.method }).where(eq(s.sale_payments.id, p.id));
  await audit(c, 'tender_swap', { entity: 'sale', entity_id: p.sale_id, location_id: d.location_id, register_id: d.register_id, severity: 'warning', detail: { from: p.method, to, amount: p.amount, currency: p.currency, reason } });
  return saleDetail(c, p.sale_id);
}
