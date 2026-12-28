import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { addDays, lineAmount, nextDue, readDay, type ReportQuery } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { forbidden } from '../lib/errors.js';
import type { Ctx } from '../lib/http.js';

/** Today where the store is, which can be another day than on the server. */
export async function todayAt(c: Ctx, location_id: string): Promise<string> { const [x] = await rows<{ d: string }>(c.tx, sql`select ((now() at time zone timezone)::date)::text as d from locations where id = ${location_id}`); return x.d; }

/** Writes the expenses whose day has arrived. Called whenever expenses are read, so nothing has to run in the background. */
export async function catchUp(c: Ctx, location_id?: string) {
  const due = await c.tx.select({ x: s.expense_schedules, today: sql<string>`((now() at time zone ${s.locations.timezone})::date)::text` }).from(s.expense_schedules).innerJoin(s.locations, eq(s.locations.id, s.expense_schedules.location_id))
    .where(and(isNull(s.expense_schedules.stopped_at), lte(s.expense_schedules.next_on, sql`(now() at time zone ${s.locations.timezone})::date`), location_id ? eq(s.expense_schedules.location_id, location_id) : undefined)).orderBy(asc(s.expense_schedules.id)).for('update', { of: s.expense_schedules });
  for (const { x, today } of due) {
    let on = x.next_on;
    for (let i = 0; i < 600 && on <= today; i++) { await c.tx.insert(s.expenses).values({ tenant_id: c.tenantId, location_id: x.location_id, schedule_id: x.id, category: x.category, name: x.name, amount: x.amount, method: x.method, spent_on: on, user_id: x.created_by }).onConflictDoNothing(); on = nextDue(on, x.every, x.starts_on); }
    await c.tx.update(s.expense_schedules).set({ next_on: on }).where(eq(s.expense_schedules.id, x.id));
  }
}

/** The bill that comes with a received invoice. One that was typed in earlier with the same number is linked instead. */
export async function billFor(c: Ctx, x: typeof s.supplier_invoices.$inferSelect): Promise<{ id: string; amount: number; currency: string; due_on: string | null } | null> {
  // The printed total also holds what was skipped, such as freight, and that has to be paid too.
  const amount = Math.round(x.subtotal && x.subtotal > 0 ? x.subtotal : x.lines.reduce((a, l) => a + lineAmount(l), 0)); if (amount <= 0 || !x.supplier_id) return null;
  const [same] = x.number ? await c.tx.update(s.supplier_bills).set({ invoice_id: x.id }).where(and(eq(s.supplier_bills.supplier_id, x.supplier_id), isNull(s.supplier_bills.cancelled_at), sql`lower(${s.supplier_bills.number}) = lower(${x.number})`)).returning() : []; if (same) return same;
  const today = await todayAt(c, x.location_id); const bill_date = readDay(x.invoice_date, today) ?? today; const [sup] = await c.tx.select({ terms: s.suppliers.terms_days }).from(s.suppliers).where(eq(s.suppliers.id, x.supplier_id));
  const [b] = await c.tx.insert(s.supplier_bills).values({ tenant_id: c.tenantId, location_id: x.location_id, supplier_id: x.supplier_id, invoice_id: x.id, number: x.number, bill_date, due_on: sup?.terms == null ? null : addDays(bill_date, sup.terms), currency: x.currency, amount, created_by: c.user.id }).returning(); return b;
}

export type Month = { month: string; location_id: string; location: string; currency: string; sales: number; cogs: number; losses: number; expenses: number; profit: number };
/** Net sales, less what the goods cost, less stock that was lost, less expenses. Tax and tips are left out because they are not the store's money. */
export async function profitByMonth(c: Ctx, q: Pick<ReportQuery, 'from' | 'to' | 'location_id'>): Promise<Month[]> {
  const mine = c.user.location_ids; const limited = !c.auth.role.is_super_admin && mine.length > 0; if (limited && q.location_id && !mine.includes(q.location_id)) throw forbidden('LOCATION_FORBIDDEN', 'You are not assigned to this location.');
  await catchUp(c, q.location_id); const ids = q.location_id ? [q.location_id] : limited ? mine : null; const here = ids ? sql`and lo.id in (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)})` : sql``;
  const list = await rows<Record<string, any>>(c.tx, sql`with x as (
    select t.location_id, to_char(t.completed_at at time zone lo.timezone, 'YYYY-MM') as month, sum(l.net) as sales, sum(l.cogs) as cogs, 0 as losses, 0 as expenses from sales_transactions t join sale_line_items l on l.sale_id = t.id join locations lo on lo.id = t.location_id where t.status = 'completed' and not t.is_training and l.status = 'active' and (t.completed_at at time zone lo.timezone)::date between ${q.from}::date and ${q.to}::date ${here} group by 1, 2
    union all select a.location_id, to_char(a.created_at at time zone lo.timezone, 'YYYY-MM'), 0, 0, -sum(a.cost_value), 0 from inventory_adjustments a join locations lo on lo.id = a.location_id where a.type in ('damage', 'spoilage', 'count') and (a.created_at at time zone lo.timezone)::date between ${q.from}::date and ${q.to}::date ${here} group by 1, 2
    union all select e.location_id, to_char(e.spent_on, 'YYYY-MM'), 0, 0, 0, sum(e.amount) from expenses e join locations lo on lo.id = e.location_id where e.archived_at is null and e.spent_on between ${q.from}::date and ${q.to}::date ${here} group by 1, 2)
    select x.month, x.location_id, lo.name as location, lo.primary_currency as currency, sum(x.sales) as sales, sum(x.cogs) as cogs, sum(x.losses) as losses, sum(x.expenses) as expenses from x join locations lo on lo.id = x.location_id group by 1, 2, 3, 4 order by 1, 3`);
  return list.map((r) => { const n = { sales: Number(r.sales), cogs: Number(r.cogs), losses: Number(r.losses), expenses: Number(r.expenses) }; return { month: r.month, location_id: r.location_id, location: r.location, currency: r.currency, ...n, profit: n.sales - n.cogs - n.losses - n.expenses }; });
}
