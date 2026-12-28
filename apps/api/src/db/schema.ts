import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, date, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { uuidv7, type CartModifier, type LocationSettings, type PayMethod, ReservationStatus, type Every, type RecipeUnit, type LoyaltyConfig, type ModifierGroup, type ModuleKey, type PermissionSet, type Currency, type DayFigures, type InvoiceColumn, type InvoiceLine, type Promotion } from '@pos/shared';

const id = () => uuid().primaryKey().$defaultFn(() => uuidv7());
const cents = () => bigint({ mode: 'number' }).notNull().default(0);
const qty = () => numeric({ precision: 14, scale: 3, mode: 'number' }).notNull().default(0);
const pct = () => numeric({ precision: 7, scale: 4, mode: 'number' }).notNull().default(0);
const rate = () => numeric({ precision: 18, scale: 8, mode: 'number' }).notNull().default(1);
const ts = () => timestamp({ withTimezone: true });
const now = () => ts().notNull().defaultNow();
const tenant = () => uuid().notNull().references((): AnyPgColumn => tenants.id);
const j = <T>() => jsonb().$type<T>();

/* ---- 1. SaaS control plane ---- */
export const saas_plans = pgTable('saas_plans', {
  id: id(), name: text().notNull(), description: text().notNull().default(''), base_price: cents(), price_per_location: cents(), price_per_register: cents(),
  billing_cycle: text().notNull().default('monthly'), currency: text().notNull().default('USD'), features: j<Partial<Record<ModuleKey, boolean>>>().notNull().default({}), is_active: boolean().notNull().default(true), created_at: now(),
}, (t) => [uniqueIndex().on(t.name)]);
export const tenants = pgTable('tenants', {
  id: id(), name: text().notNull(), slug: text().notNull(), plan_id: uuid().notNull().references(() => saas_plans.id), account_status: text().notNull().default('active'), status_reason: text(),
  billing_method: text().notNull().default('manual'), stripe_customer_id: text(), subscription_ends_at: ts().notNull(), offline_lease_expires_at: ts().notNull(), lease_version: integer().notNull().default(1),
  modules: j<Partial<Record<ModuleKey, boolean>>>().notNull().default({}), branding: j<{ logo_url?: string; primary_color?: string }>().notNull().default({}), loyalty: j<LoyaltyConfig>(), onboarded_at: ts(), created_at: now(),
}, (t) => [uniqueIndex().on(t.slug), index().on(t.account_status)]);
export const saas_invoices = pgTable('saas_invoices', {
  id: id(), tenant_id: tenant(), number: text().notNull(), period_start: ts().notNull(), period_end: ts().notNull(), currency: text().notNull().default('USD'), amount: cents(),
  line_items: j<{ label: string; qty: number; unit: number; amount: number }[]>().notNull().default([]), status: text().notNull().default('open'), due_at: ts().notNull(), paid_at: ts(), paid_via: text(), payment_reference: text(), stripe_session_id: text(), created_at: now(),
}, (t) => [uniqueIndex().on(t.number), uniqueIndex('saas_invoices_period').on(t.tenant_id, t.period_start)]);
export const support_tickets = pgTable('support_tickets', {
  id: id(), tenant_id: tenant(), user_id: uuid(), user_name: text().notNull().default(''), subject: text().notNull(), body: text().notNull(), priority: text().notNull().default('normal'), status: text().notNull().default('open'),
  screenshot: text(), diagnostics: j<Record<string, unknown>>().notNull().default({}), replies: j<{ from: string; body: string; at: string }[]>().notNull().default([]), created_at: now(), updated_at: now(),
}, (t) => [index().on(t.tenant_id, t.status)]);

/* ---- 2. Locations, hardware, RBAC ---- */
export const locations = pgTable('locations', {
  id: id(), tenant_id: tenant(), name: text().notNull(), address: text().notNull().default(''), timezone: text().notNull().default('America/Curacao'), operating_mode: text().notNull().default('retail'), is_warehouse: boolean().notNull().default(false),
  primary_currency: text().notNull().default('USD'), primary_rounding: text().notNull().default('exact'), secondary_currencies: j<Currency[]>().notNull().default([]), settings: j<Partial<LocationSettings>>().notNull().default({}),
  onboarded_at: ts(), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id)]);
export const registers = pgTable('registers', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), name: text().notNull(), is_lan_hub: boolean().notNull().default(false), hub_url: text(), device_token_hash: text(), last_seen_at: ts(), last_seq: bigint({ mode: 'number' }).notNull().default(0),
  hardware: j<Record<string, unknown>>().notNull().default({}), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id)]);
export const roles = pgTable('roles', {
  id: id(), tenant_id: tenant(), name: text().notNull(), is_super_admin: boolean().notNull().default(false), permissions: j<PermissionSet>().notNull().default({}), archived_at: ts(), created_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.name)]);
export const users = pgTable('users', {
  id: id(), tenant_id: uuid().references(() => tenants.id), is_vendor_admin: boolean().notNull().default(false), role_id: uuid().references(() => roles.id), email: text().notNull(), name: text().notNull(), password_hash: text(), pin_hash: text(),
  can_permanent_delete: boolean().notNull().default(false), language: text().notNull().default('en'), commission_pct: pct(), employee_discount_pct: pct(), hourly_rate: bigint({ mode: 'number' }), location_ids: j<string[]>().notNull().default([]),
  is_active: boolean().notNull().default(true), failed_logins: integer().notNull().default(0), locked_until: ts(), created_at: now(),
}, (t) => [uniqueIndex('users_email_unique').on(sql`lower(${t.email})`), uniqueIndex('users_pin_unique').on(t.tenant_id, t.pin_hash)]);
export const refresh_tokens = pgTable('refresh_tokens', {
  id: id(), user_id: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }), family: uuid().notNull(), token_hash: text().notNull(), expires_at: ts().notNull(), used_at: ts(), created_at: now(),
}, (t) => [uniqueIndex().on(t.token_hash), index().on(t.family)]);
export const timeclock_logs = pgTable('timeclock_logs', {
  id: id(), tenant_id: tenant(), user_id: uuid().notNull().references(() => users.id), location_id: uuid().notNull().references(() => locations.id), clock_in: now(), clock_out: ts(), break_minutes: integer().notNull().default(0), /** pay per hour when it was worked; empty means the person's pay now */ rate: bigint({ mode: 'number' }), note: text().notNull().default(''), edited_by: uuid().references(() => users.id), edited_at: ts(), removed_at: ts(),
}, (t) => [index().on(t.tenant_id, t.user_id)]);

/* ---- 3. Catalog and zone pricing ---- */
export const categories = pgTable('categories', { id: id(), tenant_id: tenant(), name: text().notNull(), color: text().notNull().default('#0f766e'), sort: integer().notNull().default(0), archived_at: ts(), created_at: now() }, (t) => [uniqueIndex().on(t.tenant_id, t.name)]);
export const suppliers = pgTable('suppliers', { id: id(), tenant_id: tenant(), name: text().notNull(), email: text().notNull().default(''), phone: text().notNull().default(''), credit_balance: cents(), /** days they give to pay a bill */ terms_days: integer(), /** days from order to delivery */ lead_days: integer(), /** what each column of their invoices means */ invoice_columns: j<Record<string, InvoiceColumn>>().notNull().default({}), archived_at: ts(), created_at: now() }, (t) => [uniqueIndex().on(t.tenant_id, t.name)]);
export const tax_rules = pgTable('tax_rules', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), name: text().notNull(), rate: pct(), mode: text().notNull().default('exclusive'), is_compound: boolean().notNull().default(false), tax_class: text().notNull().default('standard'), priority: integer().notNull().default(0), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id)]);
export const products = pgTable('products', {
  id: id(), tenant_id: tenant(), name: text().notNull(), sku: text().notNull(), description: text().notNull().default(''), category_id: uuid().references(() => categories.id), supplier_id: uuid().references(() => suppliers.id),
  price: cents(), cost: cents(), tax_class: text().notNull().default('standard'), track_inventory: boolean().notNull().default(true), is_serialized: boolean().notNull().default(false), min_age: integer().notNull().default(0), is_final_sale: boolean().notNull().default(false),
  variant_group: text(), variant_options: j<Record<string, string>>().notNull().default({}), modifier_groups: j<ModifierGroup[]>().notNull().default([]), kitchen_station: text(), is_available: boolean().notNull().default(true), image_id: uuid(), is_open_price: boolean().notNull().default(false), /** only used in recipes, never sold by itself */ is_ingredient: boolean().notNull().default(false), tracks_expiry: boolean().notNull().default(false), unit: text().notNull().default('each'), plu: text(), archived_at: ts(), created_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.sku), index().on(t.tenant_id, t.category_id), index().on(t.tenant_id, t.variant_group), uniqueIndex().on(t.tenant_id, t.plu)]);
/** Small pictures, base64. A new picture gets a new id, so browsers may keep one for ever. */
export const product_images = pgTable('product_images', {
  id: id(), tenant_id: tenant(), product_id: uuid().notNull().references(() => products.id, { onDelete: 'cascade' }), mime: text().notNull(), data: text().notNull(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.product_id)]);
export const product_barcodes = pgTable('product_barcodes', {
  id: id(), tenant_id: tenant(), product_id: uuid().notNull().references(() => products.id, { onDelete: 'cascade' }), barcode: text().notNull(), pack_qty: qty(), label: text().notNull().default(''), is_primary: boolean().notNull().default(false),
}, (t) => [uniqueIndex().on(t.tenant_id, t.barcode), index().on(t.tenant_id, t.product_id)]);
export const location_product_settings = pgTable('location_product_settings', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), product_id: uuid().notNull().references(() => products.id, { onDelete: 'cascade' }), price_override: bigint({ mode: 'number' }), min_qty: qty(), max_qty: qty(), is_active: boolean().notNull().default(true),
}, (t) => [uniqueIndex().on(t.tenant_id, t.location_id, t.product_id)]);
export const pending_price_batches = pgTable('pending_price_batches', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), name: text().notNull(), status: text().notNull().default('pending_label_print'), created_by: uuid().references(() => users.id), activated_by: uuid().references(() => users.id), activated_at: ts(),
  retail_delta: cents(), cost_delta: cents(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.status)]);
export const pending_price_items = pgTable('pending_price_items', {
  id: id(), tenant_id: tenant(), batch_id: uuid().notNull().references(() => pending_price_batches.id, { onDelete: 'cascade' }), product_id: uuid().notNull().references(() => products.id), old_price: cents(), new_price: cents(), old_cost: cents(), new_cost: bigint({ mode: 'number' }), qty_at_activation: qty(), retail_delta: cents(), cost_delta: cents(),
}, (t) => [index().on(t.tenant_id, t.batch_id)]);
export const combos = pgTable('combos', { id: id(), tenant_id: tenant(), name: text().notNull(), price: cents(), product_ids: j<string[]>().notNull().default([]), archived_at: ts(), created_at: now() }, (t) => [index().on(t.tenant_id)]);
export const promotions = pgTable('promotions', {
  id: id(), tenant_id: tenant(), name: text().notNull(), kind: text().$type<Promotion['kind']>().notNull(), value: numeric({ precision: 14, scale: 2, mode: 'number' }).notNull(), buy_qty: integer().notNull().default(1), get_qty: integer().notNull().default(1), applies_to: text().$type<Promotion['applies_to']>().notNull().default('all'), target_ids: j<string[]>().notNull().default([]),
  code: text(), starts_on: date(), ends_on: date(), days: j<number[]>().notNull().default([]), time_from: text(), time_to: text(), min_spend: cents(), max_uses: integer(), uses: integer().notNull().default(0), location_ids: j<string[]>().notNull().default([]), is_active: boolean().notNull().default(true), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id), uniqueIndex('one_live_coupon').on(t.tenant_id, t.code).where(sql`code is not null and archived_at is null`)]);

/* ---- 4. Inventory and warehouse ---- */
export const inventory_balances = pgTable('inventory_balances', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), product_id: uuid().notNull().references(() => products.id), qty_on_hand: qty(), avg_cost: numeric({ precision: 16, scale: 4, mode: 'number' }).notNull().default(0), last_counted_at: ts(), stockout_at: ts(), updated_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.location_id, t.product_id)]);
export const inventory_cost_layers = pgTable('inventory_cost_layers', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), product_id: uuid().notNull().references(() => products.id), qty_received: qty(), qty_remaining: qty(), unit_cost: cents(), source: text().notNull().default('receive'), source_id: uuid(), expires_on: date(), received_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.product_id, t.received_at)]);
export const serialized_units = pgTable('serialized_units', {
  id: id(), tenant_id: tenant(), product_id: uuid().notNull().references(() => products.id), location_id: uuid().notNull().references(() => locations.id), serial_number: text().notNull(), status: text().notNull().default('in_stock'), sale_id: uuid(), updated_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.product_id, t.serial_number)]);
export const inventory_adjustments = pgTable('inventory_adjustments', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), product_id: uuid().notNull().references(() => products.id), type: text().notNull(), qty_before: qty(), qty_delta: qty(), qty_after: qty(), unit_cost: cents(), cost_value: cents(), reason: text().notNull().default(''),
  user_id: uuid().references(() => users.id), approved_by: uuid().references(() => users.id), reference_id: uuid(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.product_id, t.created_at), index().on(t.tenant_id, t.type, t.created_at)]);
export const purchase_orders = pgTable('purchase_orders', {
  id: id(), tenant_id: tenant(), number: text().notNull(), supplier_id: uuid().notNull().references(() => suppliers.id), location_id: uuid().notNull().references(() => locations.id), status: text().notNull().default('ordered'), expected_at: ts(), notes: text().notNull().default(''), created_by: uuid().references(() => users.id), created_at: now(), closed_at: ts(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.number), index().on(t.tenant_id, t.status)]);
export const po_items = pgTable('po_items', {
  id: id(), tenant_id: tenant(), po_id: uuid().notNull().references(() => purchase_orders.id, { onDelete: 'cascade' }), product_id: uuid().notNull().references(() => products.id), qty_ordered: qty(), qty_received: qty(), qty_cancelled: qty(), unit_cost: cents(),
}, (t) => [index().on(t.tenant_id, t.po_id)]);
/** A supplier's invoice, from the uploaded file to stock on the shelf. Receiving it makes the products, a purchase order and the stock in one go. */
export const supplier_invoices = pgTable('supplier_invoices', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), supplier_id: uuid().references(() => suppliers.id), number: text().notNull().default(''), invoice_date: text().notNull().default(''), file_name: text().notNull().default(''), status: text().notNull().default('draft'),
  currency: text().notNull(), /** one unit of the invoice's currency in the store's own */ rate: rate(), subtotal: numeric({ precision: 18, scale: 4, mode: 'number' }), lines: j<InvoiceLine[]>().notNull().default([]), notes: text().notNull().default(''), note_back: text().notNull().default(''), count_note: text().notNull().default(''),
  po_id: uuid().references(() => purchase_orders.id), price_batch_id: uuid().references(() => pending_price_batches.id), created_by: uuid().references(() => users.id), counted_by: uuid().references(() => users.id), received_by: uuid().references(() => users.id), created_at: now(), updated_at: now(), counted_at: ts(), received_at: ts(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.created_at), uniqueIndex('one_received_invoice').on(t.tenant_id, t.supplier_id, sql`lower(${t.number})`).where(sql`status = 'received'`)]);
/** Which product a supplier's item code (and design number) means, so the next invoice finds it by itself. */
export const supplier_item_codes = pgTable('supplier_item_codes', {
  id: id(), tenant_id: tenant(), supplier_id: uuid().notNull().references(() => suppliers.id), code: text().notNull(), product_id: uuid().references(() => products.id, { onDelete: 'cascade' }), /** units in one case or pack of this item, when the invoice itself does not say */ pack: integer(), variant_group: text(), updated_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.supplier_id, t.code)]);
/** What one dish or drink is made of. `option` limits an ingredient to a choice such as "Extra cheese". */
export const recipe_items = pgTable('recipe_items', {
  id: id(), tenant_id: tenant(), product_id: uuid().notNull().references(() => products.id, { onDelete: 'cascade' }), ingredient_id: uuid().notNull().references(() => products.id), /** in the unit the ingredient is stocked in */ qty: numeric({ precision: 14, scale: 6, mode: 'number' }).notNull(), /** as it was typed: 150 g, 1 of 20 */ amount: numeric({ precision: 14, scale: 4, mode: 'number' }).notNull(), unit: text().$type<RecipeUnit>().notNull(), option: text(), sort: integer().notNull().default(0),
}, (t) => [index().on(t.tenant_id, t.product_id), index().on(t.tenant_id, t.ingredient_id)]);
export const stock_transfers = pgTable('stock_transfers', {
  id: id(), tenant_id: tenant(), number: text().notNull(), from_location_id: uuid().notNull().references(() => locations.id), to_location_id: uuid().notNull().references(() => locations.id), status: text().notNull().default('in_transit'), notes: text().notNull().default(''), has_discrepancy: boolean().notNull().default(false),
  created_by: uuid().references(() => users.id), received_by: uuid().references(() => users.id), created_at: now(), received_at: ts(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.number), index().on(t.tenant_id, t.to_location_id, t.status)]);
export const transfer_items = pgTable('transfer_items', {
  id: id(), tenant_id: tenant(), transfer_id: uuid().notNull().references(() => stock_transfers.id, { onDelete: 'cascade' }), product_id: uuid().notNull().references(() => products.id), qty_sent: qty(), qty_received: qty(), unit_cost: cents(), serial_numbers: j<string[]>().notNull().default([]), /** expiry dates that travel with the stock */ batches: j<{ expires_on: string; qty: number }[]>().notNull().default([]),
}, (t) => [index().on(t.tenant_id, t.transfer_id)]);
export const vendor_rtv_returns = pgTable('vendor_rtv_returns', {
  id: id(), tenant_id: tenant(), number: text().notNull(), supplier_id: uuid().notNull().references(() => suppliers.id), location_id: uuid().notNull().references(() => locations.id), status: text().notNull().default('awaiting_credit'), reason: text().notNull(), items: j<{ product_id: string; name: string; qty: number; unit_cost: number }[]>().notNull().default([]),
  expected_credit: cents(), credit_received: cents(), credit_memo_no: text(), created_by: uuid().references(() => users.id), created_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.number)]);

/* ---- 5. Customers and vouchers ---- */
export const customers = pgTable('customers', {
  id: id(), tenant_id: tenant(), name: text().notNull(), email: text().notNull().default(''), phone: text().notNull().default(''), company: text().notNull().default(''), allergies: text().notNull().default(''), points: bigint({ mode: 'number' }).notNull().default(0), punches: integer().notNull().default(0), lifetime_spend: cents(),
  house_credit_limit: cents(), house_terms_days: integer().notNull().default(30), house_balance: cents(), tax_exempt: boolean().notNull().default(false), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.name), index().on(t.tenant_id, t.phone)]);
export const vouchers_and_credits = pgTable('vouchers_and_credits', {
  id: id(), tenant_id: tenant(), kind: text().notNull(), code: text().notNull(), currency: text().notNull(), initial_amount: cents(), balance: cents(), customer_id: uuid().references(() => customers.id), source_sale_id: uuid(), status: text().notNull().default('active'), created_by: uuid().references(() => users.id), created_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.code), index().on(t.tenant_id, t.kind)]);
export const customer_ledger = pgTable('customer_ledger', {
  id: id(), tenant_id: tenant(), customer_id: uuid().notNull().references(() => customers.id), kind: text().notNull(), amount: cents(), sale_id: uuid(), due_at: ts(), note: text().notNull().default(''), user_id: uuid().references(() => users.id), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.customer_id, t.created_at)]);

/* ---- 6. Sales, restaurant, audit ---- */
export const restaurant_floor_tables = pgTable('restaurant_floor_tables', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), name: text().notNull(), kind: text().notNull().default('table'), shape: text().notNull().default('square'), seats: integer().notNull().default(4), x: integer().notNull().default(0), y: integer().notNull().default(0), width: integer().notNull().default(90), height: integer().notNull().default(90), section: text().notNull().default('Main'), qr_token: text(), archived_at: ts(),
}, (t) => [index().on(t.tenant_id, t.location_id), uniqueIndex().on(t.qr_token)]);
export const register_closures = pgTable('register_closures', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), register_id: uuid().notNull().references(() => registers.id), status: text().notNull().default('open'), z_number: integer(), opened_at: now(), opened_by: uuid().references(() => users.id), closed_at: ts(), closed_by: uuid().references(() => users.id),
  counts: j<Record<string, Record<string, number>>>(), expected: j<Record<string, number>>(), counted: j<Record<string, number>>(), variance: j<Record<string, number>>(), totals: j<Record<string, unknown>>(), warning: text(), approved_by: uuid().references(() => users.id), notes: text().notNull().default(''),
  corrections: j<{ at: string; by: string; by_name: string; reason: string; original: Record<string, number>; corrected: Record<string, number> }[]>().notNull().default([]),
}, (t) => [uniqueIndex('one_open_drawer').on(t.register_id).where(sql`status = 'open'`), index().on(t.tenant_id, t.location_id, t.closed_at)]);
export const sales_transactions = pgTable('sales_transactions', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), register_id: uuid().notNull().references(() => registers.id), closure_id: uuid().references(() => register_closures.id), customer_id: uuid().references(() => customers.id), cashier_id: uuid().notNull().references(() => users.id), employee_buyer_id: uuid().references(() => users.id),
  type: text().notNull().default('sale'), status: text().notNull().default('completed'), order_type: text().notNull().default('counter'), receipt_no: text(), order_no: integer(), original_sale_id: uuid(),
  currency: text().notNull(), rates: j<Record<string, number>>().notNull().default({}), subtotal: cents(), discount: cents(), net: cents(), tax: cents(), taxes: j<Record<string, number>>().notNull().default({}), gratuity: cents(), tip: cents(), rounding: cents(), total: cents(), ticket_discount_pct: pct(), extra_discount: cents(), discount_note: text(), coupons: j<string[]>().notNull().default([]), offers: j<{ id: string; name: string; saving: number }[]>().notNull().default([]),
  table_id: uuid().references(() => restaurant_floor_tables.id), tab_name: text(), guests: integer().notNull().default(1), allergy: text(), delivery: j<{ address: string; phone: string }>(), driver_id: uuid().references(() => users.id), delivery_status: text(), points_earned: integer().notNull().default(0),
  is_training: boolean().notNull().default(false), is_offline: boolean().notNull().default(false), had_oversell: boolean().notNull().default(false), tax_exempt: boolean().notNull().default(false), approved_by: uuid().references(() => users.id), notes: text(), created_at: now(), completed_at: ts(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.completed_at), index().on(t.tenant_id, t.status), uniqueIndex().on(t.tenant_id, t.receipt_no), index().on(t.closure_id), uniqueIndex('one_ticket_per_table').on(t.table_id).where(sql`status = 'open'`)]);
export const sale_line_items = pgTable('sale_line_items', {
  id: id(), tenant_id: tenant(), sale_id: uuid().notNull().references(() => sales_transactions.id, { onDelete: 'cascade' }), product_id: uuid().notNull().references(() => products.id), name: text().notNull(), sku: text().notNull(), sort: integer().notNull().default(0), qty: numeric({ precision: 16, scale: 5, mode: 'number' }).notNull().default(0), unit: text().notNull().default('each'), original_price: cents(), unit_price: cents(), tax_class: text().notNull().default('standard'), modifiers: j<CartModifier[]>().notNull().default([]),
  discount_pct: pct(), discount_amount: cents(), gross: cents(), discount: cents(), net: cents(), tax: cents(), taxes: j<{ id: string; name: string; amount: number }[]>().notNull().default([]), total: cents(), cogs: cents(), cogs_avg: cents(), commission: cents(),
  seat: integer(), course: integer().notNull().default(1), notes: text(), serial_number: text(), status: text().notNull().default('active'), fired_at: ts(), stock_deducted: boolean().notNull().default(false), /** what a recipe took out of stock for this line */ ingredients: j<{ product_id: string; qty: number; cost: number }[]>(), returned_qty: numeric({ precision: 16, scale: 5, mode: 'number' }).notNull().default(0), return_of_line_id: uuid(), is_final_sale: boolean().notNull().default(false),
}, (t) => [index().on(t.tenant_id, t.sale_id), index().on(t.tenant_id, t.product_id)]);
export const sale_payments = pgTable('sale_payments', {
  id: id(), tenant_id: tenant(), sale_id: uuid().notNull().references(() => sales_transactions.id, { onDelete: 'cascade' }), closure_id: uuid().references(() => register_closures.id), method: text().notNull(), original_method: text(), currency: text().notNull(), amount: cents(), rate: rate(), amount_primary: cents(), tip: cents(), is_change: boolean().notNull().default(false),
  reference: text(), voucher_id: uuid().references(() => vouchers_and_credits.id), check_label: text(), user_id: uuid().references(() => users.id), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.sale_id), index().on(t.closure_id)]);
export const kitchen_tickets = pgTable('kitchen_tickets', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), sale_id: uuid().notNull().references(() => sales_transactions.id, { onDelete: 'cascade' }), station: text().notNull(), course: integer().notNull().default(1), label: text().notNull(), server: text().notNull().default(''), allergy: text(), is_rush: boolean().notNull().default(false),
  items: j<{ line_id: string; name: string; qty: number; seat?: number | null; modifiers: string[]; notes?: string | null; voided?: boolean }[]>().notNull().default([]), status: text().notNull().default('new'), fired_at: now(), bumped_at: ts(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.status)]);
export const security_audit_logs = pgTable('security_audit_logs', {
  id: id(), tenant_id: tenant(), location_id: uuid(), register_id: uuid(), user_id: uuid(), user_name: text().notNull().default(''), approved_by: uuid(), action: text().notNull(), entity: text().notNull().default(''), entity_id: text(), severity: text().notNull().default('info'), detail: j<Record<string, unknown>>().notNull().default({}), ip: text(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.created_at), index().on(t.tenant_id, t.user_id, t.action)]);
export const cash_movements = pgTable('cash_movements', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), register_id: uuid().notNull().references(() => registers.id), closure_id: uuid().references(() => register_closures.id), type: text().notNull(), currency: text().notNull(), amount: cents(), reason: text().notNull().default(''), user_id: uuid().references(() => users.id), approved_by: uuid().references(() => users.id), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.created_at)]);
export const approval_requests = pgTable('approval_requests', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), register_id: uuid().references(() => registers.id), action: text().notNull(), reason: text().notNull(), subject_id: uuid(), context: j<Record<string, unknown>>().notNull().default({}), status: text().notNull().default('pending'), requested_by: uuid().notNull().references(() => users.id), requested_by_name: text().notNull().default(''),
  decided_by: uuid().references(() => users.id), decided_via: text(), decided_at: ts(), consumed_at: ts(), expires_at: ts().notNull(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.status)]);
export const manager_alerts = pgTable('manager_alerts', {
  id: id(), tenant_id: tenant(), location_id: uuid().references(() => locations.id), kind: text().notNull(), title: text().notNull(), detail: j<Record<string, unknown>>().notNull().default({}), resolved_at: ts(), resolved_by: uuid(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.resolved_at)]);
export const saved_reports = pgTable('saved_reports', { id: id(), tenant_id: tenant(), name: text().notNull(), report: text().notNull(), query: j<Record<string, unknown>>().notNull().default({}), is_shared: boolean().notNull().default(false), created_by: uuid().notNull().references(() => users.id), created_at: now() }, (t) => [index().on(t.tenant_id)]);
export const sync_mutations = pgTable('sync_mutations', { id: uuid().primaryKey(), tenant_id: tenant(), register_id: uuid().notNull().references(() => registers.id), seq: bigint({ mode: 'number' }).notNull(), kind: text().notNull(), status: text().notNull(), error: text(), payload: j<Record<string, unknown>>(), occurred_at: ts().notNull(), applied_at: now() }, (t) => [index().on(t.tenant_id, t.register_id, t.seq)]);
export const counters = pgTable('counters', { id: id(), tenant_id: tenant(), key: text().notNull(), value: bigint({ mode: 'number' }).notNull().default(0) }, (t) => [uniqueIndex().on(t.tenant_id, t.key)]);

/* ---- 7. This installation: edition, recovery, linked stores ---- */
/** One installation, not one business. Keys that start with "pc." belong to this PC and are left out of backups. */
export const app_settings = pgTable('app_settings', { key: text().primaryKey(), value: j<unknown>().notNull(), updated_at: now() });
/** Kept apart from tenants, so no screen that reads a business can show it. */
export const tenant_recovery = pgTable('tenant_recovery', { tenant_id: uuid().primaryKey().references(() => tenants.id), code_hash: text().notNull(), created_at: now() });
/** Another store that sends its figures here. The key encrypts what it sends. */
export const linked_stores = pgTable('linked_stores', {
  id: id(), tenant_id: tenant(), name: text().notNull(), key: text().notNull(), last_seen_at: ts(), last_sent: bigint({ mode: 'number' }).notNull().default(0), info: j<{ business?: string; edition?: string | null; version?: string; low_stock?: number; out_of_stock?: number }>().notNull().default({}), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id)]);
export const linked_days = pgTable('linked_days', {
  id: id(), tenant_id: tenant(), store_id: uuid().notNull().references(() => linked_stores.id, { onDelete: 'cascade' }), location: text().notNull(), location_name: text().notNull(), currency: text().notNull(), day: text().notNull(), data: j<DayFigures>().notNull(), updated_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.store_id, t.location, t.day)]);
/** Where this business sends its own figures. */
export const store_uplinks = pgTable('store_uplinks', {
  id: id(), tenant_id: tenant(), urls: j<string[]>().notNull(), target: text().notNull(), key: text().notNull(), owner: text().notNull().default(''), last_ok_at: ts(), last_full_at: ts(), last_error: text(), created_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id)]);

/* ---- 8. Outside services ---- */
/** Email account or card terminal of a business. The secret is encrypted and never sent to a browser. */
export const integrations = pgTable('integrations', {
  id: id(), tenant_id: tenant(), kind: text().$type<'email' | 'terminal'>().notNull(), provider: text().notNull(), name: text().notNull(), config: j<Record<string, any>>().notNull().default({}), secret: text(), register_ids: j<string[]>().notNull().default([]), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.kind)]);
/** Every charge sent to a card terminal, written before the terminal is asked, so money taken without a finished sale can always be found. */
export const card_charges = pgTable('card_charges', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), register_id: uuid().notNull().references(() => registers.id), terminal_id: uuid().notNull().references(() => integrations.id), sale_id: uuid().notNull(), payment_id: uuid(), user_id: uuid().notNull().references(() => users.id),
  amount: cents(), currency: text().notNull(), status: text().$type<'pending' | 'approved' | 'declined' | 'cancelled' | 'refunded'>().notNull().default('pending'), provider_ref: text(), card: text(), message: text(), created_at: now(), updated_at: now(),
}, (t) => [index().on(t.tenant_id, t.status, t.created_at), uniqueIndex().on(t.payment_id)]);

/* ---- 9. Money going out ---- */
/** What is owed to a supplier. Amounts are in the bill's own currency. */
export const supplier_bills = pgTable('supplier_bills', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), supplier_id: uuid().notNull().references(() => suppliers.id), invoice_id: uuid().references(() => supplier_invoices.id), number: text().notNull().default(''), bill_date: date().notNull(), due_on: date(), currency: text().notNull(), amount: cents(), paid: cents(), notes: text().notNull().default(''),
  created_by: uuid().references(() => users.id), cancelled_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.due_on), uniqueIndex('one_bill_per_number').on(t.tenant_id, t.supplier_id, sql`lower(${t.number})`).where(sql`number <> '' and cancelled_at is null`)]);
export const supplier_bill_payments = pgTable('supplier_bill_payments', {
  id: id(), tenant_id: tenant(), bill_id: uuid().notNull().references(() => supplier_bills.id), amount: cents(), method: text().$type<PayMethod>().notNull(), paid_on: date().notNull(), reference: text().notNull().default(''), user_id: uuid().references(() => users.id), undone_at: ts(), undone_by: uuid().references(() => users.id), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.bill_id)]);
/** Rent, power and other costs that come back. Each one writes an expense when its day arrives. */
export const expense_schedules = pgTable('expense_schedules', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), category: text().notNull(), name: text().notNull(), amount: cents(), method: text().$type<PayMethod>().notNull().default('bank'), every: text().$type<Every>().notNull().default('month'), /** the day it started on, so the 31st stays the 31st */ starts_on: date().notNull(), next_on: date().notNull(), stopped_at: ts(), created_by: uuid().references(() => users.id), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id)]);
/** Costs of running the store, in the location's own currency. Stock is not an expense: its cost counts when it is sold. */
export const expenses = pgTable('expenses', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), schedule_id: uuid().references(() => expense_schedules.id), category: text().notNull(), name: text().notNull(), amount: cents(), method: text().$type<PayMethod>().notNull().default('bank'), spent_on: date().notNull(), notes: text().notNull().default(''), user_id: uuid().references(() => users.id), archived_at: ts(), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.spent_on), uniqueIndex('one_expense_per_due_day').on(t.schedule_id, t.spent_on)]);

/* ---- 10. Bookings, quotes, counts by phone, the evening email ---- */
export const reservations = pgTable('reservations', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), /** on the waiting list instead of booked for a time */ waiting: boolean().notNull().default(false), status: text().$type<ReservationStatus>().notNull().default('booked'), name: text().notNull(), phone: text().notNull().default(''), guests: integer().notNull(), starts_at: ts().notNull(), minutes: integer().notNull().default(90),
  table_id: uuid().references(() => restaurant_floor_tables.id), notes: text().notNull().default(''), created_by: uuid().references(() => users.id), created_at: now(), closed_at: ts(),
}, (t) => [index().on(t.tenant_id, t.location_id, t.starts_at), index().on(t.table_id)]);
/** The lines and totals are a sale row with the status "quote". */
export const quotes = pgTable('quotes', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), sale_id: uuid().notNull().references(() => sales_transactions.id), number: text().notNull(), customer_id: uuid().references(() => customers.id), name: text().notNull(), email: text().notNull().default(''), valid_until: date().notNull(), notes: text().notNull().default(''),
  status: text().$type<'open' | 'sold' | 'cancelled'>().notNull().default('open'), sold_sale_id: uuid().references(() => sales_transactions.id), created_by: uuid().references(() => users.id), created_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.number), index().on(t.tenant_id, t.location_id, t.created_at)]);
/** One count of a shelf or a whole store. The token opens it on a phone, for a day at most. */
export const stock_counts = pgTable('stock_counts', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), name: text().notNull(), token: text().notNull(), status: text().$type<'open' | 'used' | 'cancelled'>().notNull().default('open'), result: j<{ products: number; changed: number; skipped: { name: string; counted: number }[] }>(), created_by: uuid().references(() => users.id), created_at: now(), closed_by: uuid().references(() => users.id), closed_at: ts(),
}, (t) => [uniqueIndex().on(t.token), index().on(t.tenant_id, t.location_id, t.created_at)]);
export const stock_count_entries = pgTable('stock_count_entries', {
  id: uuid().primaryKey(), tenant_id: tenant(), count_id: uuid().notNull().references(() => stock_counts.id), product_id: uuid().notNull().references(() => products.id, { onDelete: 'cascade' }), /** "add" what was scanned, or "set" the total typed in */ kind: text().$type<'add' | 'set'>().notNull(), qty: qty(), by: text().notNull().default(''), seq: bigserial({ mode: 'number' }), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.count_id, t.product_id, t.seq)]);
/** One row per store and day, so a summary is never sent twice. */
export const daily_summaries = pgTable('daily_summaries', {
  id: id(), tenant_id: tenant(), location_id: uuid().notNull().references(() => locations.id), day: date().notNull(), status: text().$type<'sending' | 'sent' | 'failed'>().notNull().default('sending'), tries: integer().notNull().default(1), error: text(), updated_at: now(),
}, (t) => [uniqueIndex().on(t.tenant_id, t.location_id, t.day)]);
/** Phones with the app. Each works as one member of staff until it is removed. */
export const phones = pgTable('phones', {
  id: id(), tenant_id: tenant(), user_id: uuid().notNull().references(() => users.id), name: text().notNull(), /** made up by the phone itself; empty until a phone has used the code */ device: text(), codes: integer().notNull().default(1), code_at: now(), paired_at: ts(), last_seen_at: ts(), removed_at: ts(), created_by: uuid().references(() => users.id), created_at: now(),
}, (t) => [index().on(t.tenant_id, t.user_id)]);
