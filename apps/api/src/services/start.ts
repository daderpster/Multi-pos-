import { eq, sql } from 'drizzle-orm';
import { uuidv7 } from '@pos/shared';
import { rows, withTenant } from '../db/client.js';
import * as s from '../db/schema.js';
import { AppError, badRequest } from '../lib/errors.js';
import type { TenantAuth } from '../lib/http.js';
import { connect, safetyCopy } from './backup.js';
import { setSetting, setting } from './install.js';

/* From practising to real work: what was only tried out goes, what was set up stays. Every table is in one of these lists, and a test fails when a new one is not. */
/** Emptied, in this order, because later ones are pointed at by earlier ones. */
export const PRACTICE = ['stock_count_entries', 'stock_counts', 'quotes', 'reservations', 'kitchen_tickets', 'card_charges', 'sale_payments', 'sale_line_items', 'customer_ledger', 'vouchers_and_credits', 'cash_movements', 'sales_transactions', 'register_closures',
  'approval_requests', 'manager_alerts', 'timeclock_logs', 'supplier_bill_payments', 'supplier_bills', 'expenses', 'inventory_adjustments'];
/** How the stock got here. Emptied only when the stock itself starts at zero. */
export const DELIVERIES = ['supplier_invoices', 'po_items', 'purchase_orders', 'transfer_items', 'stock_transfers', 'vendor_rtv_returns', 'inventory_cost_layers', 'serialized_units'];
/** Kept, with practice amounts in them set to zero. */
export const RESET = ['customers', 'suppliers', 'promotions', 'inventory_balances', 'counters', 'sync_mutations'];
export const KEPT = ['saas_plans', 'tenants', 'saas_invoices', 'support_tickets', 'locations', 'registers', 'roles', 'users', 'refresh_tokens', 'categories', 'tax_rules', 'products', 'product_images', 'product_barcodes', 'location_product_settings', 'pending_price_batches', 'pending_price_items', 'combos', 'supplier_item_codes', 'recipe_items',
  'restaurant_floor_tables', 'security_audit_logs', 'saved_reports', 'app_settings', 'tenant_recovery', 'linked_stores', 'linked_days', 'store_uplinks', 'integrations', 'expense_schedules', 'daily_summaries', 'phones'];

const flag = (tenantId: string) => `started.${tenantId}`; const plain = (t: string) => t.trim().replace(/\s+/g, ' ').toLowerCase();
export const startedAt = async (tenantId: string) => (await setting<{ at: string }>(flag(tenantId)))?.at ?? null;
/** A sale made offline while practising, uploaded only after the real start. Ten minutes of doubt go to the sale, because clocks differ. */
export const wasPractice = (started: string | null, occurred: unknown) => !!started && typeof occurred === 'string' && Date.parse(occurred) < Date.parse(started) - 600_000;

export async function startPreview(tenantId: string) {
  const [x] = await withTenant(tenantId, (tx) => rows<Record<string, any>>(tx, sql`select count(*) filter (where status = 'completed')::int as sales, min(completed_at) as first, max(completed_at) as last,
    (select count(*) from card_charges c join integrations i on i.id = c.terminal_id where c.status = 'approved' and i.provider <> 'practice')::int as cards from sales_transactions`));
  return { started_at: await startedAt(tenantId), ...x };
}
export async function startForReal(a: TenantAuth, ip: string, o: { name: string; stock: 'keep' | 'zero' }) {
  const id = a.tenant.id; const once = () => new AppError(409, 'ALREADY_STARTED', 'This store already started for real. This works only once, so real sales can never be cleared.');
  if (await startedAt(id)) throw once(); if (plain(o.name) !== plain(a.tenant.name)) throw badRequest('WRONG_NAME', `Type the name of the store: ${a.tenant.name}`);
  const [busy] = await withTenant(id, (tx) => rows<{ n: number }>(tx, sql`select count(*)::int as n from card_charges where status = 'pending' and created_at > now() - interval '15 minutes'`)); if (busy.n) throw new AppError(409, 'CARD_BUSY', 'A card payment is still waiting. Finish or cancel it first.');
  await safetyCopy('-before-start'); // without a backup nothing is cleared
  const c = await connect(); let since: string | null = null; const at = new Date().toISOString(); const run = (q: string, more: unknown[] = []) => c.query(q, [id, ...more]);
  try {
    await c.query('begin'); await c.query(`set local lock_timeout = '20s'`); await c.query('lock table sales_transactions, register_closures, inventory_balances, inventory_adjustments, counters in share row exclusive mode');
    if (!(await c.query('insert into app_settings (key, value) values ($1, $2::jsonb) on conflict do nothing', [flag(id), JSON.stringify({ at, stock: o.stock })])).rowCount) throw once();
    const [r] = (await run(`select to_char(min(completed_at) - interval '1 day', 'YYYY-MM-DD') as first, count(*) filter (where status = 'completed') as sales from sales_transactions where tenant_id = $1`)).rows; since = r.first;
    for (const t of [...PRACTICE, ...(o.stock === 'zero' ? DELIVERIES : [])]) await run(`delete from ${t} where tenant_id = $1`);
    await run('update customers set points = 0, punches = 0, lifetime_spend = 0, house_balance = 0 where tenant_id = $1'); await run('update promotions set uses = 0 where tenant_id = $1');
    await run('update sync_mutations set payload = null where tenant_id = $1'); // the row stays, so nothing already sent is ever taken in twice
    if (o.stock === 'zero') { await run('update inventory_balances set qty_on_hand = 0, last_counted_at = null, stockout_at = null, updated_at = now() where tenant_id = $1'); await run('update suppliers set credit_balance = 0 where tenant_id = $1'); await run(`delete from counters where tenant_id = $1 and key <> 'P'`); } else {
      await run('update inventory_balances set qty_on_hand = greatest(qty_on_hand, 0), last_counted_at = null, stockout_at = null, updated_at = now() where tenant_id = $1'); await run(`delete from serialized_units where tenant_id = $1 and status in ('sold', 'returned_damaged')`); await run(`delete from counters where tenant_id = $1 and key not in ('P', 'PO', 'TR', 'RTV')`);
      for (const b of (await run('select location_id, product_id, qty_on_hand as qty, round(avg_cost)::bigint as cost, round(avg_cost * qty_on_hand)::bigint as worth from inventory_balances where tenant_id = $1 and qty_on_hand > 0')).rows)
        await run(`insert into inventory_adjustments (id, tenant_id, location_id, product_id, type, qty_before, qty_delta, qty_after, unit_cost, cost_value, reason, user_id) values ($2, $1, $3, $4, 'opening', 0, $5, $5, $6, $7, 'Stock at the real start', $8)`, [uuidv7(), b.location_id, b.product_id, b.qty, b.cost, b.worth, a.user.id]);
    }
    await run(`insert into security_audit_logs (id, tenant_id, user_id, user_name, action, severity, detail, ip) values ($2, $1, $3, $4, 'started_for_real', 'critical', $5::jsonb, $6)`, [uuidv7(), a.user.id, a.user.name, JSON.stringify({ stock: o.stock, practice_sales: Number(r.sales) }), ip]);
    await c.query('commit');
  } catch (e) { await c.query('rollback').catch(() => {}); if ((e as { code?: string }).code === '55P03') throw new AppError(409, 'BUSY', 'The store is busy. Close other screens and try again. Nothing was changed.'); throw e; } finally { await c.end().catch(() => {}); }
  const [linked] = await withTenant(id, (tx) => tx.select({ id: s.store_uplinks.id }).from(s.store_uplinks).where(eq(s.store_uplinks.tenant_id, id))); if (linked && since) await setSetting(`link.since.${id}`, since); // the main PC still shows the practice days
  return { ok: true, at };
}
