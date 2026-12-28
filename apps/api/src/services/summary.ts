import { and, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { addDays, locationSettingsSchema, mailList, methodName, wallClock } from '@pos/shared';
import { rows, vendorDb, withTenant, type Tx } from '../db/client.js';
import * as s from '../db/schema.js';
import { mailOf, sendMail } from './mail.js';

/*
 * The evening email: what was sold, whether the cash was right, and what needs attention tomorrow.
 * One row per store and day is written before anything is sent, so a restart or a second server never sends it twice.
 */
type Loc = typeof s.locations.$inferSelect; const TRIES = 5;
const esc = (x: unknown) => String(x ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`); const money = (n: unknown) => (Number(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); const n3 = (n: unknown) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 });
export const localNow = wallClock;
interface Part { title: string; lines: [string, string][]; warn?: boolean }

export async function writeSummary(tx: Tx, loc: Loc, day: string): Promise<{ subject: string; text: string; html: string }> {
  const set = locationSettingsSchema.parse(loc.settings); const cur = loc.primary_currency; const at = (col: string) => sql`(${sql.raw(col)} at time zone ${loc.timezone})::date`; const parts: Part[] = [];
  const [k] = await rows<Record<string, number>>(tx, sql`select coalesce(sum(net) filter (where ${at('completed_at')} = ${day}::date), 0) as net, coalesce(sum(tax) filter (where ${at('completed_at')} = ${day}::date), 0) as tax, coalesce(sum(tip + gratuity) filter (where ${at('completed_at')} = ${day}::date), 0) as tips, count(*) filter (where type = 'sale' and ${at('completed_at')} = ${day}::date)::int as sales, coalesce(-sum(net) filter (where type = 'return' and ${at('completed_at')} = ${day}::date), 0) as returns, coalesce(sum(net) filter (where ${at('completed_at')} = ${day}::date - 7), 0) as before from sales_transactions where location_id = ${loc.id} and status = 'completed' and not is_training and completed_at > ${day}::date - 9`);
  const change = Number(k.before) > 0 ? Math.round(((Number(k.net) - Number(k.before)) / Number(k.before)) * 100) : null;
  parts.push({ title: 'Sales', lines: [['Net sales, without tax', `${cur} ${money(k.net)}`], ['Number of sales', String(k.sales)], ...(change === null ? [] : [['Against the same day last week', `${change > 0 ? '+' : ''}${change}%`] as [string, string]]), ['Tax', money(k.tax)], ...(Number(k.tips) ? [['Tips and gratuity', money(k.tips)] as [string, string]] : []), ...(Number(k.returns) ? [['Returned', money(k.returns)] as [string, string]] : [])] });
  const pay = await rows(tx, sql`select p.method, p.currency, sum(p.amount) as amount from sale_payments p join sales_transactions t on t.id = p.sale_id where t.location_id = ${loc.id} and not t.is_training and ${at('p.created_at')} = ${day}::date and p.created_at > ${day}::date - 2 and t.status in ('completed', 'open', 'layaway') group by 1, 2 order by 3 desc`);
  if (pay.length) parts.push({ title: 'Paid with', lines: pay.map((p) => [`${methodName(p.method as string)}${p.currency === cur ? '' : ` (${p.currency})`}`, money(p.amount)]) });
  const closed = await rows(tx, sql`select g.name, x.status, x.variance, x.counted, u.name as by, (select count(*) from sale_payments p where p.closure_id = x.id)::int as used from register_closures x join registers g on g.id = x.register_id left join users u on u.id = x.closed_by where x.location_id = ${loc.id} and ((x.status = 'closed' and ${at('x.closed_at')} = ${day}::date) or x.status = 'open') order by x.closed_at nulls last`);
  const cash: [string, string][] = []; let off = false; for (const x of closed) { if (x.status === 'open') { if (x.used) cash.push([x.name as string, 'The drawer is not closed yet']); continue; } const v = Object.entries((x.variance ?? {}) as Record<string, number>).filter(([, n]) => Number(n)); if (v.length) off = true; cash.push([`${x.name}${x.by ? `, closed by ${x.by}` : ''}`, v.length ? v.map(([c, n]) => `${c} ${money(Math.abs(n))} ${n < 0 ? 'short' : 'over'}`).join(', ') : 'Correct']); }
  if (cash.length) parts.push({ title: 'Cash drawers', lines: cash, warn: off });
  const low = await rows(tx, sql`select p.name, p.unit, b.qty_on_hand as qty, count(*) over ()::int as n from inventory_balances b join products p on p.id = b.product_id left join location_product_settings l on l.product_id = b.product_id and l.location_id = b.location_id where b.location_id = ${loc.id} and p.track_inventory and p.archived_at is null and (b.qty_on_hand < coalesce(l.min_qty, 0) or (b.qty_on_hand <= 0 and b.stockout_at > now() - interval '30 days')) order by b.qty_on_hand <= 0 desc, b.qty_on_hand / greatest(coalesce(l.min_qty, 1), 1), p.name limit 15`);
  if (low.length) parts.push({ title: 'Running low', warn: true, lines: [...low.map((p): [string, string] => [p.name as string, Number(p.qty) <= 0 ? 'None left' : `${n3(p.qty)}${p.unit === 'each' ? '' : ` ${p.unit}`} left`]), ...(Number(low[0].n) > low.length ? [['And more', String(Number(low[0].n) - low.length)] as [string, string]] : [])] });
  const old = await rows(tx, sql`select p.name, p.unit, x.qty_remaining as qty, (x.expires_on)::text as on from inventory_cost_layers x join products p on p.id = x.product_id where x.location_id = ${loc.id} and x.qty_remaining > 0 and p.archived_at is null and x.expires_on <= ${day}::date + ${set.expiry_days}::int order by x.expires_on limit 10`);
  if (old.length) parts.push({ title: 'Expires soon', warn: true, lines: old.map((x) => [`${x.name}, ${n3(x.qty)}${x.unit === 'each' ? '' : ` ${x.unit}`}`, String(x.on) < day ? `Expired ${x.on}` : String(x.on)]) });
  const bills = await rows(tx, sql`select v.name, b.number, b.currency, b.amount - b.paid as left, b.due_on::text as due from supplier_bills b join suppliers v on v.id = b.supplier_id where b.location_id = ${loc.id} and b.cancelled_at is null and b.amount > b.paid and b.due_on <= ${day}::date + 7 order by b.due_on limit 10`);
  if (bills.length) parts.push({ title: 'Bills to pay', warn: true, lines: bills.map((b) => [`${b.name} ${b.number}`.trim(), `${b.currency} ${money(b.left)}, ${String(b.due) < day ? 'late since' : 'before'} ${b.due}`]) });
  const nice = new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }); const head = `${loc.name}, ${nice}`;
  return { subject: `${head}: ${cur} ${money(k.net)} in ${k.sales} sale${Number(k.sales) === 1 ? '' : 's'}`, text: [head, ...parts.flatMap((p) => ['', p.title.toUpperCase(), ...p.lines.map(([a, b]) => `${a}: ${b}`)])].join('\n'),
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111;max-width:560px"><h1 style="font-size:20px;margin:0 0 12px">${esc(head)}</h1>${parts.map((p) => `<h2 style="font-size:15px;margin:20px 0 4px;color:${p.warn ? '#a81f1f' : '#0f766e'}">${esc(p.title)}</h2><table style="width:100%;border-collapse:collapse">${p.lines.map(([a, b]) => `<tr><td style="padding:5px 0;border-bottom:1px solid #eee">${esc(a)}</td><td style="padding:5px 0;border-bottom:1px solid #eee;text-align:right">${esc(b)}</td></tr>`).join('')}</table>`).join('')}</div>` };
}
/** Which day is due now: today once the time has come, or yesterday when this PC was off last night. */
export function dueDay(now: { day: string; time: string }, at: string, last: string | null): string | null { if (now.time >= at) return last === now.day ? null : now.day; const y = addDays(now.day, -1); return last && last < y ? y : null; }

export async function summarySweep(at = new Date()): Promise<number> {
  let sent = 0; const list = await vendorDb.select({ l: s.locations }).from(s.locations).innerJoin(s.tenants, eq(s.tenants.id, s.locations.tenant_id)).where(and(isNull(s.locations.archived_at), ne(s.tenants.account_status, 'suspended'), sql`${s.locations.settings}->>'summary_on' = 'true'`));
  for (const { l } of list) try {
    const set = locationSettingsSchema.parse(l.settings); const to = mailList(set.summary_to); if (!to?.length) continue; const now = localNow(l.timezone, at);
    const job = await withTenant(l.tenant_id, async (tx) => {
      const D = s.daily_summaries; const mine = eq(D.location_id, l.id); const mail = await mailOf({ tx }); if (!mail) return null;
      // One that failed, or was cut off by a power cut, gets another go. It is claimed first, so only one server takes it.
      const [again] = await tx.update(D).set({ status: 'sending', tries: sql`${D.tries} + 1`, updated_at: new Date() }).where(and(mine, inArray(D.status, ['failed', 'sending']), lt(D.tries, TRIES), lt(D.updated_at, new Date(Date.now() - 10 * 60_000)), sql`${D.day} >= ${addDays(now.day, -1)}::date`)).returning(); let row = again;
      if (!row) { const [last] = await rows<{ day: string | null }>(tx, sql`select max(day)::text as day from daily_summaries where location_id = ${l.id}`); const day = dueDay(now, set.summary_at, last?.day ?? null); if (!day) return null; [row] = await tx.insert(D).values({ tenant_id: l.tenant_id, location_id: l.id, day }).onConflictDoNothing().returning(); if (!row) return null; }
      return { row, mail, m: await writeSummary(tx, l, row.day) };
    });
    if (!job) continue; let error: string | null = null; try { await sendMail(job.mail, { to: to.join(', '), ...job.m }); sent++; } catch (e) { error = (e as Error).message; }
    await withTenant(l.tenant_id, (tx) => tx.update(s.daily_summaries).set({ status: error ? 'failed' : 'sent', error, updated_at: new Date() }).where(eq(s.daily_summaries.id, job.row.id)));
  } catch (e) { console.error('daily summary failed', e); }
  return sent;
}
export function startSummaries(every = 5 * 60_000) { let busy = false; const run = async () => { if (busy) return; busy = true; try { await summarySweep(); } catch (e) { console.error('daily summaries failed', e); } finally { busy = false; } }; const first = setTimeout(() => void run(), 30_000); const timer = setInterval(() => void run(), every); return () => { clearTimeout(first); clearInterval(timer); }; }
