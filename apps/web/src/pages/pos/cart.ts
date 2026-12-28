import { applyPromotions, comboUnits, computeCart, detectCombos, roundHalfUp, uuidv7, vipTier, type CartTotals, type Combo, type LocationSettings, type LoyaltyConfig, type ModifierGroup, type Promotion, type TaxRule } from '@pos/shared';

export interface Product { id: string; name: string; sku: string; category_id: string | null; price: number; tax_class: string; track_inventory: boolean; is_serialized: boolean; min_age: number; is_final_sale: boolean; is_available: boolean; modifier_groups: ModifierGroup[]; kitchen_station: string | null; image_id?: string | null; tenant_id?: string; is_open_price?: boolean; unit?: string; plu?: string | null; qty: number; barcodes: { barcode: string; pack_qty: number }[] }
export interface Boot { location: { id: string; name: string; timezone: string; operating_mode: 'retail' | 'full_service' | 'qsr'; primary_currency: string; primary_rounding: string; secondary_currencies: { code: string; rate: number; rounding: string }[]; settings: LocationSettings }; registers: { id: string; name: string }[]; products: Product[]; categories: { id: string; name: string; color: string }[]; combos: Combo[]; promotions?: Promotion[]; taxes: TaxRule[]; tables: any[]; loyalty: LoyaltyConfig; modules: Record<string, boolean>; business: string; at: string }
export interface Line { id: string; product_id: string; /** what a custom amount is for */ name?: string; qty: number; price_override?: number; discount_pct?: number; /** taken off by a quote */ discount_amount?: number; modifiers: { group?: string; name: string; price: number }[]; seat?: number | null; course: number; notes?: string | null; serial_number?: string | null }
/** A new quantity. An amount off the line shrinks and grows with it. */
export const withQty = (l: Line, qty: number): Line => ({ ...l, qty, ...(l.discount_amount ? { discount_amount: Math.floor((l.discount_amount / l.qty) * qty + 1e-6) } : {}) });
export type OrderType = 'counter' | 'dine_in' | 'takeout' | 'delivery';
export interface Cart { id: string; lines: Line[]; customer: any | null; discount_pct: number; staff: { id: string; name: string; discount: number } | null; order_type: OrderType; delivery: { address: string; phone: string; driver_id?: string | null } | null; dob?: string; label?: string; coupons?: string[]; /** the quote this sale comes from */ quote?: { id: string; number: string } }
export const defaultType = (mode: Boot['location']['operating_mode']): OrderType => (mode === 'retail' ? 'counter' : mode === 'qsr' ? 'dine_in' : 'takeout');
export const newCart = (type: OrderType): Cart => ({ id: uuidv7(), lines: [], customer: null, discount_pct: 0, staff: null, order_type: type, delivery: null });

/** Mirrors the server's automatic discounts, so the total on screen is the total that gets charged. */
export function cartTotals(cart: Cart, boot: Boot, offline = false): CartTotals & { notes: string[]; extra: number } {
  const by = new Map(boot.products.map((p) => [p.id, p])); const lines = cart.lines.map((l) => { const p = by.get(l.product_id); return { ...l, unit_price: l.price_override ?? p?.price ?? 0, tax_class: p?.tax_class ?? 'standard', tax_exempt: !offline && !!cart.customer?.tax_exempt }; });
  const notes: string[] = []; let extra = 0; const found = detectCombos(lines, boot.combos); for (const c of found) { extra += c.saving; notes.push(`${c.combo.name} ×${c.count}`); }
  const offer = applyPromotions(lines.map((l) => { const p = by.get(l.product_id); return { ...l, unit: p?.unit, category_id: p?.category_id, manual: !!p?.is_open_price || l.unit_price !== p?.price || !!l.discount_pct || !!l.discount_amount }; }), boot.promotions ?? [], { coupons: cart.coupons, location_id: boot.location.id, timezone: boot.location.timezone, used: comboUnits(found) }); for (const x of offer.applied) notes.push(`${x.name} (−${(x.saving / 100).toFixed(2)})`);
  if (!offline) {
    const base = Math.max(0, lines.reduce((t, l) => t + l.unit_price * l.qty, 0) - extra - offer.total); const pct = (p: number, label: string) => { if (p > 0) { extra += roundHalfUp((base * p) / 100); notes.push(`${label} ${p}%`); } };
    if (cart.staff) pct(cart.staff.discount, 'Staff');
    if (cart.customer && boot.modules.loyalty) {
      const tier = vipTier(boot.loyalty, cart.customer.lifetime_spend); if (tier && !cart.staff) pct(tier.discount_pct, tier.name);
      if (boot.loyalty.mode === 'punch_card' && cart.customer.punches >= boot.loyalty.punches_required) { const cat = boot.loyalty.punch_category_id; const free = Math.max(0, ...lines.filter((l) => !cat || by.get(l.product_id)?.category_id === cat).map((l) => l.unit_price)); if (free > 0) { extra += free; notes.push('Punch card reward'); } }
    }
  }
  return { ...computeCart(lines, boot.taxes, { ticket_discount_pct: cart.discount_pct, ticket_discount_amount: extra, line_discounts: offer.line }), notes, extra };
}
/** The request body shared by the cloud and the offline agent. */
export const saleBody = (cart: Cart, register_id: string, payments: unknown[], o: { change_currency?: string; is_training?: boolean; approval_ids?: string[] } = {}) => ({ id: cart.id, register_id, customer_id: cart.customer?.id ?? null, lines: cart.lines, payments, ticket_discount_pct: cart.discount_pct, use_employee_discount_for: cart.staff?.id ?? null, coupons: cart.coupons ?? [], order_type: cart.order_type, delivery: cart.order_type === 'delivery' ? cart.delivery : null, customer_dob: cart.dob, quote_id: cart.quote?.id ?? null, notes: cart.label ?? null, ...o });
export const deltas = (lines: { product_id: string; qty: number }[], by: Map<string, Product>) => { const d: Record<string, number> = {}; for (const l of lines) if (by.get(l.product_id)?.track_inventory) d[l.product_id] = (d[l.product_id] ?? 0) - l.qty; return d; };
