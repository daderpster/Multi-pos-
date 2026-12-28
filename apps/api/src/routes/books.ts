import type { FastifyInstance } from 'fastify';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { addDays, billEditSchema, billPaySchema, billSchema, daysBetween, expenseSchema, nextDue, scheduleSchema, zId } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { catchUp, profitByMonth, todayAt } from '../services/books.js';
import { assertLocation, getLocation } from '../services/common.js';

const told = (c: Ctx) => c.after(() => emitTenant(c.tenantId, 'books', {})); const at = z.object({ location_id: zId });
async function bill(c: Ctx, id: string) { const [b] = await c.tx.select().from(s.supplier_bills).where(eq(s.supplier_bills.id, id)).for('update'); if (!b) throw notFound('Bill'); assertLocation(c, b.location_id); if (b.cancelled_at) throw conflict('BILL_REMOVED', 'This bill was removed.'); return b; }
export async function bookRoutes(app: FastifyInstance) {
  const P = { perm: 'can_manage_money' as const };
  /* ---- what is owed to suppliers ---- */
  tenantRoute(app, 'GET', '/supplier-bills', { ...P, query: at.extend({ status: z.enum(['open', 'paid']).default('open') }) }, async (c, r) => {
    const { location_id, status } = r.query; await getLocation(c, location_id); const today = await todayAt(c, location_id);
    const list = await c.tx.select({ b: s.supplier_bills, supplier: s.suppliers.name, credit: s.suppliers.credit_balance }).from(s.supplier_bills).innerJoin(s.suppliers, eq(s.suppliers.id, s.supplier_bills.supplier_id)).where(and(eq(s.supplier_bills.location_id, location_id), isNull(s.supplier_bills.cancelled_at), status === 'open' ? sql`${s.supplier_bills.paid} < ${s.supplier_bills.amount}` : sql`${s.supplier_bills.paid} >= ${s.supplier_bills.amount}`)).orderBy(...(status === 'open' ? [sql`${s.supplier_bills.due_on} asc nulls last`, s.supplier_bills.bill_date] : [desc(s.supplier_bills.bill_date), desc(s.supplier_bills.id)])).limit(1000);
    const bills = list.map(({ b, supplier, credit }) => { const left = b.amount - b.paid; const days = b.due_on ? daysBetween(today, b.due_on) : null; return { ...b, supplier, credit, left, days, state: left <= 0 ? 'paid' : days === null ? 'open' : days < 0 ? 'late' : days <= 7 ? 'soon' : 'open' }; });
    // Different currencies are never added together.
    const owed = new Map<string, { currency: string; left: number; late: number; soon: number }>(); const by = new Map<string, { supplier_id: string; supplier: string; currency: string; left: number; late: number; bills: number }>();
    if (status === 'open') for (const b of bills) { const o = owed.get(b.currency) ?? { currency: b.currency, left: 0, late: 0, soon: 0 }; o.left += b.left; if (b.state === 'late') o.late += b.left; if (b.state === 'soon') o.soon += b.left; owed.set(b.currency, o); const k = `${b.supplier_id}${b.currency}`; const x = by.get(k) ?? { supplier_id: b.supplier_id, supplier: b.supplier, currency: b.currency, left: 0, late: 0, bills: 0 }; x.left += b.left; x.bills++; if (b.state === 'late') x.late += b.left; by.set(k, x); }
    return { today, bills, owed: [...owed.values()], suppliers: [...by.values()].sort((a, b) => b.left - a.left) };
  });
  tenantRoute(app, 'GET', '/supplier-bills/:id/payments', P, async (c, r) => { const [b] = await c.tx.select().from(s.supplier_bills).where(eq(s.supplier_bills.id, r.params.id)); if (!b) throw notFound('Bill'); assertLocation(c, b.location_id); return rows(c.tx, sql`select p.id, p.amount::float as amount, p.method, p.paid_on::text as paid_on, p.reference, p.undone_at, u.name as user_name from supplier_bill_payments p left join users u on u.id = p.user_id where p.bill_id = ${b.id} order by p.paid_on, p.created_at`); });
  tenantRoute(app, 'POST', '/supplier-bills', { ...P, body: billSchema }, async (c, r) => {
    const { currency, due_on, ...b } = r.body; const loc = await getLocation(c, b.location_id); const [sup] = await c.tx.select().from(s.suppliers).where(eq(s.suppliers.id, b.supplier_id)); if (!sup) throw notFound('Supplier'); const code = currency ?? loc.primary_currency; if (code !== loc.primary_currency && !loc.secondary_currencies.some((x) => x.code === code)) throw badRequest('CURRENCY', `${loc.name} does not use ${code}. Add it in Settings.`);
    if (due_on && due_on < b.bill_date) throw badRequest('BAD_DUE', 'The bill cannot be due before its own date.');
    const [x] = await c.tx.insert(s.supplier_bills).values({ ...b, tenant_id: c.tenantId, currency: code, due_on: due_on ?? (sup.terms_days === null ? null : addDays(b.bill_date, sup.terms_days)), created_by: c.user.id }).returning(); await audit(c, 'bill_added', { entity: 'supplier_bill', entity_id: x.id, location_id: b.location_id, detail: { supplier: sup.name, number: b.number, amount: b.amount, currency: code } }); told(c); return x;
  });
  tenantRoute(app, 'PATCH', '/supplier-bills/:id', { ...P, body: billEditSchema }, async (c, r) => {
    const b = await bill(c, r.params.id); if (r.body.amount < b.paid) throw badRequest('ALREADY_PAID', `${(b.paid / 100).toFixed(2)} ${b.currency} was already paid on this bill.`); if (r.body.due_on && r.body.due_on < r.body.bill_date) throw badRequest('BAD_DUE', 'The bill cannot be due before its own date.');
    const [x] = await c.tx.update(s.supplier_bills).set(r.body).where(eq(s.supplier_bills.id, b.id)).returning(); if (b.amount !== x.amount) await audit(c, 'bill_changed', { entity: 'supplier_bill', entity_id: b.id, location_id: b.location_id, severity: 'warning', detail: { number: x.number, from: b.amount, to: x.amount } }); told(c); return x;
  });
  tenantRoute(app, 'POST', '/supplier-bills/:id/pay', { ...P, body: billPaySchema }, async (c, r) => {
    const b = await bill(c, r.params.id); const p = r.body; const [dup] = await c.tx.select({ id: s.supplier_bill_payments.id }).from(s.supplier_bill_payments).where(eq(s.supplier_bill_payments.id, p.id)); if (dup) return b;
    if (p.amount > b.amount - b.paid) throw badRequest('TOO_MUCH', `Only ${((b.amount - b.paid) / 100).toFixed(2)} ${b.currency} is still owed.`);
    if (p.method === 'credit') { const loc = await getLocation(c, b.location_id); if (b.currency !== loc.primary_currency) throw badRequest('CREDIT_CURRENCY', `Supplier credit is kept in ${loc.primary_currency}, and this bill is in ${b.currency}.`); const ok = await c.tx.update(s.suppliers).set({ credit_balance: sql`${s.suppliers.credit_balance} - ${p.amount}` }).where(and(eq(s.suppliers.id, b.supplier_id), sql`${s.suppliers.credit_balance} >= ${p.amount}`)).returning({ id: s.suppliers.id }); if (!ok.length) throw badRequest('NOT_ENOUGH_CREDIT', 'This supplier does not owe you that much credit.'); }
    await c.tx.insert(s.supplier_bill_payments).values({ ...p, tenant_id: c.tenantId, bill_id: b.id, user_id: c.user.id }); const [x] = await c.tx.update(s.supplier_bills).set({ paid: b.paid + p.amount }).where(eq(s.supplier_bills.id, b.id)).returning();
    await audit(c, 'bill_paid', { entity: 'supplier_bill', entity_id: b.id, location_id: b.location_id, detail: { number: b.number, amount: p.amount, currency: b.currency, method: p.method } }); told(c); return x;
  });
  tenantRoute(app, 'POST', '/supplier-bills/:id/payments/:payment_id/undo', P, async (c, r) => {
    const b = await bill(c, r.params.id); const [p] = await c.tx.update(s.supplier_bill_payments).set({ undone_at: new Date(), undone_by: c.user.id }).where(and(eq(s.supplier_bill_payments.id, r.params.payment_id), eq(s.supplier_bill_payments.bill_id, b.id), isNull(s.supplier_bill_payments.undone_at))).returning(); if (!p) throw notFound('Payment');
    if (p.method === 'credit') await c.tx.update(s.suppliers).set({ credit_balance: sql`${s.suppliers.credit_balance} + ${p.amount}` }).where(eq(s.suppliers.id, b.supplier_id)); const [x] = await c.tx.update(s.supplier_bills).set({ paid: b.paid - p.amount }).where(eq(s.supplier_bills.id, b.id)).returning();
    await audit(c, 'bill_payment_undone', { entity: 'supplier_bill', entity_id: b.id, location_id: b.location_id, severity: 'warning', detail: { number: b.number, amount: p.amount, currency: b.currency } }); told(c); return x;
  });
  tenantRoute(app, 'POST', '/supplier-bills/:id/remove', P, async (c, r) => { const b = await bill(c, r.params.id); if (b.paid) throw conflict('HAS_PAYMENTS', 'This bill has payments. Undo them first.'); await c.tx.update(s.supplier_bills).set({ cancelled_at: new Date() }).where(eq(s.supplier_bills.id, b.id)); await audit(c, 'bill_removed', { entity: 'supplier_bill', entity_id: b.id, location_id: b.location_id, severity: 'warning', detail: { number: b.number, amount: b.amount, currency: b.currency } }); told(c); });

  /* ---- expenses and what is left ---- */
  const month = z.object({ location_id: zId, from: z.iso.date(), to: z.iso.date() });
  tenantRoute(app, 'GET', '/expenses', { ...P, query: month }, async (c, r) => {
    const { location_id, from, to } = r.query; await getLocation(c, location_id); await catchUp(c, location_id);
    return { expenses: await rows(c.tx, sql`select e.id, e.schedule_id, e.category, e.name, e.amount::float as amount, e.method, e.spent_on::text as spent_on, e.notes, u.name as user_name from expenses e left join users u on u.id = e.user_id where e.location_id = ${location_id} and e.archived_at is null and e.spent_on between ${from}::date and ${to}::date order by e.spent_on desc, e.created_at desc limit 2000`),
      schedules: await c.tx.select().from(s.expense_schedules).where(and(eq(s.expense_schedules.location_id, location_id), isNull(s.expense_schedules.stopped_at))).orderBy(s.expense_schedules.next_on) };
  });
  tenantRoute(app, 'GET', '/profit', { perm: 'can_manage_money', query: month }, async (c, r) => {
    const { location_id, from, to } = r.query; const loc = await getLocation(c, location_id); if (to < from) throw badRequest('BAD_RANGE', 'The end date is before the start date.'); const months = await profitByMonth(c, r.query); const sum = (k: 'sales' | 'cogs' | 'losses' | 'expenses' | 'profit') => months.reduce((a, m) => a + m[k], 0);
    const by_category = await rows(c.tx, sql`select category, sum(amount)::float as amount, count(*)::int as count from expenses where location_id = ${location_id} and archived_at is null and spent_on between ${from}::date and ${to}::date group by 1 order by 2 desc`);
    const [x] = await rows<{ paid_out: number }>(c.tx, sql`select coalesce(sum(amount), 0)::float as paid_out from cash_movements where location_id = ${location_id} and type = 'pay_out' and currency = ${loc.primary_currency} and (created_at at time zone ${loc.timezone})::date between ${from}::date and ${to}::date`);
    return { currency: loc.primary_currency, sales: sum('sales'), cogs: sum('cogs'), losses: sum('losses'), expenses: sum('expenses'), profit: sum('profit'), by_category, paid_out: x.paid_out };
  });
  tenantRoute(app, 'POST', '/expenses', { ...P, body: expenseSchema }, async (c, r) => { await getLocation(c, r.body.location_id); const [x] = await c.tx.insert(s.expenses).values({ ...r.body, tenant_id: c.tenantId, user_id: c.user.id }).returning(); await audit(c, 'expense_added', { entity: 'expense', entity_id: x.id, location_id: x.location_id, detail: { name: x.name, amount: x.amount } }); told(c); return x; });
  const expense = async (c: Ctx, id: string) => { const [e] = await c.tx.select().from(s.expenses).where(and(eq(s.expenses.id, id), isNull(s.expenses.archived_at))).for('update'); if (!e) throw notFound('Expense'); assertLocation(c, e.location_id); return e; };
  tenantRoute(app, 'PATCH', '/expenses/:id', { ...P, body: expenseSchema.omit({ location_id: true }) }, async (c, r) => { const e = await expense(c, r.params.id); const [x] = await c.tx.update(s.expenses).set(r.body).where(eq(s.expenses.id, e.id)).returning(); if (x.amount !== e.amount) await audit(c, 'expense_changed', { entity: 'expense', entity_id: e.id, location_id: e.location_id, detail: { name: x.name, from: e.amount, to: x.amount } }); told(c); return x; });
  tenantRoute(app, 'POST', '/expenses/:id/remove', P, async (c, r) => { const e = await expense(c, r.params.id); await c.tx.update(s.expenses).set({ archived_at: new Date() }).where(eq(s.expenses.id, e.id)); await audit(c, 'expense_removed', { entity: 'expense', entity_id: e.id, location_id: e.location_id, severity: 'warning', detail: { name: e.name, amount: e.amount } }); told(c); });
  tenantRoute(app, 'POST', '/expense-schedules', { ...P, body: scheduleSchema }, async (c, r) => {
    await getLocation(c, r.body.location_id); const today = await todayAt(c, r.body.location_id); if (daysBetween(r.body.starts_on, today) > 370) throw badRequest('TOO_LONG_AGO', 'Start at most a year back.');
    const [x] = await c.tx.insert(s.expense_schedules).values({ ...r.body, next_on: r.body.starts_on, tenant_id: c.tenantId, created_by: c.user.id }).returning(); await catchUp(c, x.location_id); await audit(c, 'expense_schedule_added', { entity: 'expense_schedule', entity_id: x.id, location_id: x.location_id, detail: { name: x.name, amount: x.amount, every: x.every } }); told(c); return x;
  });
  const schedule = async (c: Ctx, id: string) => { const [x] = await c.tx.select().from(s.expense_schedules).where(and(eq(s.expense_schedules.id, id), isNull(s.expense_schedules.stopped_at))).for('update'); if (!x) throw notFound('Expense'); assertLocation(c, x.location_id); return x; };
  /** Changes what comes next. What was already written stays as it is. */
  tenantRoute(app, 'PATCH', '/expense-schedules/:id', { ...P, body: scheduleSchema.pick({ category: true, name: true, amount: true, method: true }) }, async (c, r) => { const x = await schedule(c, r.params.id); await catchUp(c, x.location_id); const [y] = await c.tx.update(s.expense_schedules).set(r.body).where(eq(s.expense_schedules.id, x.id)).returning(); told(c); return { ...y, after: nextDue(y.next_on, y.every, y.starts_on) }; });
  tenantRoute(app, 'POST', '/expense-schedules/:id/stop', P, async (c, r) => { const x = await schedule(c, r.params.id); await catchUp(c, x.location_id); await c.tx.update(s.expense_schedules).set({ stopped_at: new Date() }).where(eq(s.expense_schedules.id, x.id)); await audit(c, 'expense_schedule_stopped', { entity: 'expense_schedule', entity_id: x.id, location_id: x.location_id, detail: { name: x.name } }); told(c); });

  /* ---- what goes bad soon ---- */
  const S = { perm: ['can_manage_inventory' as const, 'can_manage_warehouse' as const, 'can_write_off_damage' as const] }; const K = { perm: ['can_manage_inventory' as const, 'can_manage_warehouse' as const] };
  tenantRoute(app, 'GET', '/expiring', { ...S, query: at.extend({ days: z.coerce.number().int().min(0).max(3650).default(3650) }) }, async (c, r) => {
    const loc = await getLocation(c, r.query.location_id); const today = await todayAt(c, loc.id); const see = c.has('can_view_cost_margin');
    const list = await rows<Record<string, any>>(c.tx, sql`select x.id, x.product_id, p.name, p.sku, p.unit, p.is_ingredient, x.expires_on::text as expires_on, x.qty_remaining::float as qty, x.received_at, (x.qty_remaining * x.unit_cost)::float as value, coalesce(l.price_override, p.price)::float as price, (select m.name from promotions m where m.archived_at is null and m.is_active and m.applies_to = 'products' and m.target_ids ? p.id::text and (m.ends_on is null or m.ends_on >= ${today}::date) limit 1) as offer from inventory_cost_layers x join products p on p.id = x.product_id left join location_product_settings l on l.product_id = p.id and l.location_id = x.location_id where x.location_id = ${loc.id} and x.expires_on is not null and x.qty_remaining > 0 and p.archived_at is null and x.expires_on <= ${today}::date + ${r.query.days}::int order by x.expires_on, p.name limit 2000`);
    return { today, warn: loc.settings.expiry_days, items: list.map((x) => ({ ...x, value: see ? Math.round(x.value) : null, days: daysBetween(today, x.expires_on) })) };
  });
  /** Puts a date on stock that is already on the shelf. The newest deliveries without a date get it first. */
  tenantRoute(app, 'POST', '/expiring', { ...K, body: at.extend({ product_id: zId, qty: z.number().positive().max(1e6), expires_on: z.iso.date() }) }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); const layers = await c.tx.select().from(s.inventory_cost_layers).where(and(eq(s.inventory_cost_layers.location_id, b.location_id), eq(s.inventory_cost_layers.product_id, b.product_id), gt(s.inventory_cost_layers.qty_remaining, 0), isNull(s.inventory_cost_layers.expires_on))).orderBy(desc(s.inventory_cost_layers.received_at), desc(s.inventory_cost_layers.id)).for('update');
    const r3 = (n: number) => Math.round(n * 1000) / 1000; const free = r3(layers.reduce((a, l) => a + l.qty_remaining, 0)); if (b.qty > free + 1e-9) throw badRequest('NOT_THAT_MANY', free ? `Only ${free} on hand have no date yet.` : 'Nothing on hand is without a date.'); let need = b.qty;
    for (const l of layers) {
      if (need <= 0) break; const n = r3(Math.min(need, l.qty_remaining)); need = r3(need - n); if (n === l.qty_remaining) { await c.tx.update(s.inventory_cost_layers).set({ expires_on: b.expires_on }).where(eq(s.inventory_cost_layers.id, l.id)); continue; }
      await c.tx.update(s.inventory_cost_layers).set({ qty_remaining: r3(l.qty_remaining - n), qty_received: r3(l.qty_received - n) }).where(eq(s.inventory_cost_layers.id, l.id)); const { id: _i, ...same } = l; await c.tx.insert(s.inventory_cost_layers).values({ ...same, qty_received: n, qty_remaining: n, expires_on: b.expires_on });
    }
    await c.tx.update(s.products).set({ tracks_expiry: true }).where(eq(s.products.id, b.product_id)); await audit(c, 'expiry_set', { entity: 'product', entity_id: b.product_id, location_id: b.location_id, detail: { qty: b.qty, expires_on: b.expires_on } });
  });
  tenantRoute(app, 'POST', '/expiring/:id', { ...K, body: z.object({ expires_on: z.iso.date().nullable() }) }, async (c, r) => { const [l] = await c.tx.select().from(s.inventory_cost_layers).where(eq(s.inventory_cost_layers.id, r.params.id)); if (!l) throw notFound('Delivery'); assertLocation(c, l.location_id); await c.tx.update(s.inventory_cost_layers).set({ expires_on: r.body.expires_on }).where(eq(s.inventory_cost_layers.id, l.id)); await audit(c, 'expiry_set', { entity: 'product', entity_id: l.product_id, location_id: l.location_id, detail: { from: l.expires_on, expires_on: r.body.expires_on } }); });
}
