import { z } from 'zod';
import { labelLayoutSchema } from './label.js';
import { PROMO_KINDS } from './promo.js';
import { UNITS } from './weight.js';
import { OWN_METHOD, ownProblem } from './tender.js';
import { MODULE_KEYS, PERMISSION_KEYS, APPROVAL_ACTIONS } from './permissions.js';

export const zId = z.uuid();
const cents = z.number().int().min(-1_000_000_000).max(1_000_000_000);
const posCents = z.number().int().min(0).max(1_000_000_000);
const qty = z.number().finite().min(-1_000_000).max(1_000_000);
const pct = z.number().min(0).max(100);
const text = z.string().trim().min(1).max(200);
const code = z.string().trim().min(1).max(64);
export const zCurrencyCode = z.string().regex(/^[A-Z]{3}$/);

export const loginSchema = z.object({ email: z.email().max(200), password: z.string().min(1).max(200), tenant_slug: z.string().max(80).optional() });
export const pinSchema = z.object({ pin: z.string().regex(/^\d{4}$/), location_id: zId.optional() });

export const planSchema = z.object({
  name: text, description: z.string().max(500).default(''), base_price: posCents, price_per_location: posCents, price_per_register: posCents,
  billing_cycle: z.enum(['monthly', 'yearly']), currency: zCurrencyCode.default('USD'), features: z.partialRecord(z.enum(MODULE_KEYS), z.boolean()).default({}), is_active: z.boolean().default(true),
});
export const OPERATING_MODES = ['retail', 'full_service', 'qsr'] as const;
export const createTenantSchema = z.object({
  name: text, slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/), plan_id: zId, billing_method: z.enum(['stripe', 'manual']).default('manual'),
  primary_currency: zCurrencyCode.default('USD'), operating_mode: z.enum(OPERATING_MODES).default('retail'),
  admin_email: z.email(), admin_name: text, admin_password: z.string().min(10).max(200),
});
export const updateTenantSchema = z.object({
  name: text, plan_id: zId, billing_method: z.enum(['stripe', 'manual']), modules: z.partialRecord(z.enum(MODULE_KEYS), z.boolean()),
  branding: z.object({ logo_url: z.union([z.url({ protocol: /^https$/ }), z.literal('')]).optional(), primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() }),
}).partial();
export const tenantStatusSchema = z.object({ status: z.enum(['active', 'grace_period', 'suspended']), reason: z.string().max(500).optional() });
export const leaseSchema = z.object({ offline_lease_expires_at: z.iso.datetime() });
export const permissionSetSchema = z.partialRecord(z.enum(PERMISSION_KEYS), z.boolean()).and(z.object({ max_discount_pct: pct.optional() }));
export const roleSchema = z.object({ name: text, permissions: permissionSetSchema });
export const userSchema = z.object({
  name: text, email: z.email(), role_id: zId, password: z.string().min(10).max(200).optional(), pin: z.string().regex(/^\d{4}$/).optional(),
  language: z.enum(['en', 'es', 'fr', 'nl']).default('en'), commission_pct: pct.default(0), employee_discount_pct: pct.default(0), is_active: z.boolean().default(true),
  location_ids: z.array(zId).default([]),
});

export const currencySchema = z.object({ code: zCurrencyCode, rate: z.number().positive().max(1e6), rounding: z.enum(['exact', 'nickel', 'quarter', 'whole']).default('exact'), rate_mode: z.enum(['manual', 'live']).default('manual') });
export const locationSettingsSchema = z.object({
  return_window_days: z.number().int().min(0).max(3650).default(30),
  /** `no_pin`: whoever is signed in on the device sells. A store turns PINs on in the setup wizard or in Settings. */
  accountability: z.enum(['no_pin', 'shared_pin', 'shift_based', 'single_station']).default('no_pin'), custom_amount: z.boolean().default(true),
  blind_drop: z.boolean().default(false), /** how early a product shows up as expiring */ expiry_days: z.number().int().min(1).max(365).default(14), /** the evening email: who gets it, and from what time */ summary_on: z.boolean().default(false), summary_to: z.string().trim().max(500).default(''), summary_at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time such as 21:00').default('21:00'), idle_lock_seconds: z.number().int().min(0).max(3600).default(180),
  allow_cash_refund: z.boolean().default(true), auto_gratuity_pct: pct.default(0), auto_gratuity_min_guests: z.number().int().min(1).max(100).default(6),
  require_table: z.boolean().default(false), show_cfd: z.boolean().default(true), receipt_footer: z.string().max(300).default('Thank you!'),
  /** How receipts are printed: characters per line (32 on 58 mm paper), lines above the items, and blank lines before the cut. */
  receipt_cols: z.number().int().min(24).max(64).default(42), receipt_header: z.string().max(300).default(''), receipt_big_name: z.boolean().default(true), receipt_large: z.boolean().default(false), receipt_show_cashier: z.boolean().default(true), receipt_feed: z.number().int().min(1).max(12).default(3),
  /** The store's own label layouts, the first one is used unless another is chosen. Empty: the standard label. */
  labels: z.array(labelLayoutSchema).max(12).default([]),
  kitchen_stations: z.array(z.string().min(1).max(40)).max(12).default(['Kitchen', 'Bar']), speed_keys: z.array(zId).max(60).default([]),
  /** First two digits of labels printed by a scale; empty means not used. */
  weight_label_prefix: z.string().regex(/^(02|2\d)?$/, 'Use 02 or 20 to 29').default(''), price_label_prefix: z.string().regex(/^(02|2\d)?$/, 'Use 02 or 20 to 29').default(''),
  /** The store's own ways to be paid, shown beside cash and card. */
  payment_methods: z.array(z.object({ name: z.string().trim().min(1).max(30).regex(/^[^\p{C}]+$/u), ask_reference: z.boolean().default(false) })).max(12).superRefine((l, x) => { const p = ownProblem(l); if (p) x.addIssue({ code: 'custom', message: p }); }).default([]),
});
export type LocationSettings = z.infer<typeof locationSettingsSchema>;
export const locationSchema = z.object({
  name: text, address: z.string().max(300).default(''), timezone: z.string().max(60).default('America/Curacao'), operating_mode: z.enum(OPERATING_MODES),
  primary_currency: zCurrencyCode, primary_rounding: z.enum(['exact', 'nickel', 'quarter', 'whole']).default('exact'),
  secondary_currencies: z.array(currencySchema).max(2).default([]), settings: locationSettingsSchema.partial().default({}), is_warehouse: z.boolean().default(false),
});
export const registerSchema = z.object({ location_id: zId, name: text, is_lan_hub: z.boolean().default(false) });
export const taxRuleSchema = z.object({ location_id: zId, name: text, rate: z.number().min(0).max(100), mode: z.enum(['inclusive', 'exclusive', 'exempt']), is_compound: z.boolean().default(false), tax_class: z.string().min(1).max(40).default('standard'), priority: z.number().int().default(0) });
export const onboardingSchema = z.object({
  location_id: zId, location: locationSchema, taxes: z.array(taxRuleSchema.omit({ location_id: true })).max(10), registers: z.array(text).min(1).max(20),
  modules: z.partialRecord(z.enum(MODULE_KEYS), z.boolean()).default({}), pin: z.string().regex(/^\d{4}$/, 'Use four digits').optional(),
});

export const modifierGroupSchema: z.ZodType<ModifierGroup> = z.lazy(() => z.object({
  name: text, required: z.boolean(), min: z.number().int().min(0).max(20), max: z.number().int().min(1).max(20),
  options: z.array(z.object({ name: text, price: cents, groups: z.array(modifierGroupSchema).max(5).optional() })).min(1).max(50),
}));
export interface ModifierGroup { name: string; required: boolean; min: number; max: number; options: { name: string; price: number; groups?: ModifierGroup[] }[] }
export const productSchema = z.object({
  name: text, sku: code, barcode: code.optional(), description: z.string().max(1000).default(''), category_id: zId.nullish(), supplier_id: zId.nullish(),
  price: posCents, cost: posCents.default(0), tax_class: z.string().min(1).max(40).default('standard'), track_inventory: z.boolean().default(true), is_serialized: z.boolean().default(false),
  min_age: z.number().int().min(0).max(99).default(0), is_final_sale: z.boolean().default(false), variant_group: z.string().max(100).nullish(), variant_options: z.record(z.string(), z.string()).default({}),
  modifier_groups: z.array(modifierGroupSchema).max(10).default([]), kitchen_station: z.string().max(40).nullish(), initial_qty: z.number().min(0).max(1e6).optional(), location_id: zId.optional(),
  /** `kg` and `lb` are weighed when sold, and the price is per kg or lb. */
  is_ingredient: z.boolean().default(false), tracks_expiry: z.boolean().default(false), unit: z.enum(UNITS).default('each'), plu: z.string().regex(/^\d{1,5}$/, 'Use up to five digits').transform((x) => x.padStart(5, '0')).nullish(),
});
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time such as 17:00');
export const promotionSchema = z.object({
  name: text, kind: z.enum(PROMO_KINDS), value: z.number().min(0).max(1_000_000_000), buy_qty: z.number().int().min(1).max(100).default(1), get_qty: z.number().int().min(1).max(100).default(1),
  applies_to: z.enum(['all', 'categories', 'products']).default('all'), target_ids: z.array(zId).max(500).default([]), code: z.string().trim().max(40).transform((x) => x.toUpperCase().replace(/\s+/g, '') || null).nullable().default(null),
  starts_on: z.iso.date().nullable().default(null), ends_on: z.iso.date().nullable().default(null), days: z.array(z.number().int().min(0).max(6)).max(7).default([]), time_from: hhmm.nullable().default(null), time_to: hhmm.nullable().default(null),
  min_spend: posCents.default(0), max_uses: z.number().int().min(1).max(1e6).nullable().default(null), location_ids: z.array(zId).max(100).default([]),
}).superRefine((p, x) => {
  const no = (path: string, message: string) => x.addIssue({ code: 'custom', path: [path], message });
  if (p.kind !== 'price' && p.value <= 0) no('value', 'Enter a discount above zero'); if (['percent', 'buy_get'].includes(p.kind) ? p.value > 100 : p.value % 1) no('value', 'Enter 0 to 100, or an amount'); if (p.applies_to !== 'all' && !p.target_ids.length) no('target_ids', 'Choose at least one product or category');
  if (p.starts_on && p.ends_on && p.ends_on < p.starts_on) no('ends_on', 'The last day is before the first day'); if (!p.time_from !== !p.time_to || (p.time_from && p.time_from === p.time_to)) no('time_to', 'Enter both a start and an end time');
});
/** A picture the browser has already made small. SVG is refused because it can carry scripts. */
export const photoSchema = z.object({ image: z.string().max(700_000, 'This picture is too large.').regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/, 'Use a JPG, PNG or WebP picture.').nullable() });
export const barcodeSchema = z.object({ barcode: code, pack_qty: z.number().positive().max(10000).default(1), label: z.string().max(60).default('') });
export const priceBatchSchema = z.object({ location_id: zId, name: text, items: z.array(z.object({ product_id: zId, new_price: posCents, new_cost: posCents.optional() })).min(1).max(2000) });

export const saleLineSchema = z.object({
  /** Only used for a custom amount, which has no product name of its own. */
  name: z.string().trim().max(100).optional(),
  id: zId, product_id: zId, qty: qty.refine((n) => n !== 0, 'Quantity cannot be zero'), price_override: posCents.optional(), discount_pct: pct.optional(), discount_amount: posCents.optional(),
  modifiers: z.array(z.object({ group: z.string().max(100).optional(), name: text, price: cents })).max(40).optional(),
  seat: z.number().int().min(1).max(99).nullish(), course: z.number().int().min(1).max(9).default(1), notes: z.string().max(300).nullish(),
  serial_number: z.string().max(100).nullish(), return_of_line_id: zId.nullish(),
});
export const TENDERS = ['cash', 'card', 'store_credit', 'gift_card', 'loyalty', 'house_account', 'room_charge'] as const;
const zOwn = z.string().regex(OWN_METHOD); /** cash, card, or one of the store's own methods */ export const zPaidBy = z.union([z.enum(['cash', 'card']), zOwn]);
export const paymentSchema = z.object({ id: zId, method: z.union([z.enum(TENDERS), zOwn]), currency: zCurrencyCode, amount: cents.refine((n) => n !== 0), reference: z.string().max(100).nullish(), check_label: z.string().max(60).nullish(), tip: posCents.default(0), charge_id: zId.nullish() });
export const saleSchema = z.object({
  /** sells what was quoted, at the quoted prices */ quote_id: zId.nullish(),
  id: zId, register_id: zId, customer_id: zId.nullish(), lines: z.array(saleLineSchema).min(1).max(500), payments: z.array(paymentSchema).max(50).default([]),
  ticket_discount_pct: pct.default(0), use_employee_discount_for: zId.nullish(), change_currency: zCurrencyCode.optional(), customer_dob: z.iso.date().optional(), age_verified: z.boolean().default(false),
  approval_ids: z.array(zId).max(20).default([]), is_training: z.boolean().default(false), notes: z.string().max(500).nullish(), order_type: z.enum(['counter', 'dine_in', 'takeout', 'delivery']).default('counter'),
  delivery: z.object({ address: z.string().max(300), phone: z.string().max(40), driver_id: zId.nullish() }).nullish(), tax_exempt: z.boolean().default(false), coupons: z.array(z.string().max(40)).max(10).default([]),
});
export type SaleInput = z.infer<typeof saleSchema>;
/** Offline sales also carry the prices the customer was actually charged, and the time of sale. */
export const offlineSaleSchema = saleSchema.extend({ cashier_id: zId, approver_id: zId.nullish(), occurred_at: z.iso.datetime(), charged: z.array(z.object({ line_id: zId, unit_price: posCents, /** offers the customer got while offline */ offer: posCents.optional() })).max(500), offers: z.array(z.object({ id: zId, name: z.string().max(200), saving: posCents })).max(100).optional() });
export const refundMethod = z.union([z.enum(['exchange', 'store_credit', 'cash', 'card']), zOwn]);
export const returnSchema = z.object({
  id: zId, register_id: zId, original_sale_id: zId, lines: z.array(z.object({ sale_line_id: zId, qty: z.number().positive().max(1e6), restock: z.boolean().default(true), serial_number: z.string().max(100).nullish() })).min(1).max(200),
  method: refundMethod, reason: z.string().trim().min(3).max(300), approval_ids: z.array(zId).default([]),
});
export const swapTenderSchema = z.object({ payment_id: zId, to_method: zPaidBy, reason: z.string().trim().min(3).max(300) });

export const adjustSchema = z.object({ location_id: zId, product_id: zId, counted_qty: z.number().min(0).max(1e6), reason: z.string().trim().min(3).max(300), approval_id: zId.optional() });
export const writeOffSchema = z.object({ location_id: zId, product_id: zId, qty: z.number().positive().max(1e6), type: z.enum(['damage', 'spoilage']), reason: z.string().trim().min(3).max(300), serial_number: z.string().max(100).optional(), /** take it from this delivery, when one batch expired */ layer_id: zId.optional() });
export const poSchema = z.object({ supplier_id: zId, location_id: zId, expected_at: z.iso.date().nullish(), notes: z.string().max(500).default(''), items: z.array(z.object({ product_id: zId, qty_ordered: z.number().positive().max(1e6), unit_cost: posCents })).min(1).max(1000) });
export const poReceiveSchema = z.object({ items: z.array(z.object({ po_item_id: zId, qty: z.number().min(0).max(1e6), unit_cost: posCents.optional(), expires_on: z.iso.date().nullish(), serial_numbers: z.array(z.string().min(1).max(100)).default([]) })).min(1), close_backorders: z.boolean().default(false) });
export const transferSchema = z.object({ from_location_id: zId, to_location_id: zId, notes: z.string().max(500).default(''), items: z.array(z.object({ product_id: zId, qty: z.number().positive().max(1e6), serial_numbers: z.array(z.string().min(1).max(100)).default([]) })).min(1).max(1000) });
export const transferReceiveSchema = z.object({ items: z.array(z.object({ transfer_item_id: zId, qty_received: z.number().min(0).max(1e6) })).min(1) });
export const rtvSchema = z.object({ supplier_id: zId, location_id: zId, reason: z.string().trim().min(3).max(300), items: z.array(z.object({ product_id: zId, qty: z.number().positive().max(1e6), unit_cost: posCents, serial_numbers: z.array(z.string()).default([]) })).min(1).max(500) });
export const customerSchema = z.object({ name: text, email: z.union([z.email(), z.literal('')]).default(''), phone: z.string().max(40).default(''), company: z.string().max(200).default(''), allergies: z.string().max(300).default(''), house_credit_limit: posCents.default(0), house_terms_days: z.union([z.literal(15), z.literal(30)]).default(30), tax_exempt: z.boolean().default(false) });
export const voucherSchema = z.object({ kind: z.enum(['gift_card', 'store_credit', 'excursion']), amount: posCents.min(1), currency: zCurrencyCode, customer_id: zId.nullish() });

export const approvalActionSchema = z.enum(Object.keys(APPROVAL_ACTIONS) as [keyof typeof APPROVAL_ACTIONS]);
export const approvalRequestSchema = z.object({ action: approvalActionSchema, location_id: zId, register_id: zId.nullish(), reason: z.string().trim().min(3).max(300), subject_id: zId.nullish(), context: z.record(z.string(), z.unknown()).default({}) });
export const closureSchema = z.object({ register_id: zId, counts: z.record(zCurrencyCode, z.record(z.string().regex(/^\d+$/), z.number().int().min(0).max(100000))), acknowledge_warning: z.boolean().default(false), approval_id: zId.optional(), notes: z.string().max(500).default('') });
export const cashMovementSchema = z.object({ register_id: zId, type: z.enum(['pay_in', 'pay_out', 'drop', 'no_sale', 'opening_float']), currency: zCurrencyCode, amount: posCents, reason: z.string().trim().min(1).max(300), approval_id: zId.optional() });

export const tableSchema = z.object({ id: zId, name: z.string().min(1).max(30), kind: z.enum(['table', 'bar_seat']), shape: z.enum(['square', 'round', 'rect']), seats: z.number().int().min(1).max(40), x: z.number().min(0).max(4000), y: z.number().min(0).max(4000), width: z.number().min(20).max(800), height: z.number().min(20).max(800), section: z.string().max(60).default('Main') });
export const ticketSchema = z.object({ id: zId, register_id: zId, table_id: zId.nullish(), tab_name: z.string().max(60).nullish(), guests: z.number().int().min(1).max(200).default(1), customer_id: zId.nullish(), allergy: z.string().max(300).nullish(), order_type: z.enum(['dine_in', 'takeout', 'delivery']).default('dine_in') });
export const splitSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('seat') }), z.object({ mode: z.literal('item'), assignments: z.record(zId, z.string().min(1).max(40)) }),
  z.object({ mode: z.literal('fraction'), shares: z.record(zId, z.array(z.string().min(1).max(40)).min(1).max(20)) }), z.object({ mode: z.literal('even'), ways: z.number().int().min(1).max(50) }),
]);
export const mutationSchema = z.object({ id: zId, seq: z.number().int().min(0), kind: z.enum(['sale', 'adjustment', 'cash_movement']), occurred_at: z.iso.datetime(), register_id: zId, payload: z.record(z.string(), z.unknown()) });
export const supportTicketSchema = z.object({ subject: text, body: z.string().trim().min(1).max(5000), priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'), screenshot: z.string().max(3_000_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/).nullish(), diagnostics: z.record(z.string(), z.unknown()).default({}) });
export const assistantSchema = z.object({ question: z.string().trim().min(1).max(2000), location_id: zId.nullish(), screen: z.string().max(100).optional(), history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(8000) })).max(20).default([]) });
export const reportQuerySchema = z.object({ from: z.iso.date(), to: z.iso.date(), group_by: z.string().max(40).optional(), measure: z.array(z.string().max(40)).max(12).optional(), compare: z.enum(['none', 'previous_period', 'previous_year']).default('none'), location_id: zId.optional(), filters: z.record(z.string(), z.string().max(200)).default({}), include: z.string().max(100).optional(), exclude: z.string().max(100).optional() });
export type ReportQuery = z.infer<typeof reportQuerySchema>;
