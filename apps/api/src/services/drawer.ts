import { and, desc, eq, sql } from 'drizzle-orm';
import { countDrawer, fatFinger, isOwn, methodName } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { toCsv } from '../lib/csv.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { audit, type Ctx } from '../lib/http.js';
import { getLocation, getRegister, nextCounter, openDrawer, requireApproval } from './common.js';

type Closure = typeof s.register_closures.$inferSelect;
/** Cash that should be in the drawer, per currency: float + pay-ins + cash taken − change − pay-outs − drops. */
export async function expectedCash(c: Ctx, closure_id: string, codes: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = Object.fromEntries(codes.map((x) => [x, 0]));
  for (const r of await rows<{ currency: string; amount: number }>(c.tx, sql`select currency, sum(amount) as amount from sale_payments where closure_id = ${closure_id} and method = 'cash' group by currency union all select currency, sum(case when type in ('pay_in', 'opening_float') then amount when type in ('pay_out', 'drop') then -amount else 0 end) from cash_movements where closure_id = ${closure_id} group by currency`)) out[r.currency] = (out[r.currency] ?? 0) + Number(r.amount);
  return out;
}
export async function drawerTotals(c: Ctx, id: string) {
  const [sales] = await rows(c.tx, sql`select count(*) filter (where type = 'sale')::int as sales, count(*) filter (where type = 'return')::int as returns, coalesce(sum(net), 0) as net, coalesce(sum(tax), 0) as tax, coalesce(sum(gratuity), 0) as gratuity, coalesce(sum(tip), 0) as tip, coalesce(sum(discount), 0) as discount, coalesce(sum(rounding), 0) as rounding, coalesce(sum(total), 0) as total from sales_transactions where closure_id = ${id} and status = 'completed'`);
  const [cost] = await rows<{ cogs: number }>(c.tx, sql`select coalesce(sum(l.cogs), 0) as cogs from sale_line_items l join sales_transactions t on t.id = l.sale_id where t.closure_id = ${id} and t.status = 'completed' and l.status = 'active'`);
  const tenders = await rows<{ method: string; amount: number }>(c.tx, sql`select method, sum(amount_primary) as amount from sale_payments where closure_id = ${id} group by method order by method`);
  const taxes = await rows<{ name: string; amount: number }>(c.tx, sql`select t.key as name, sum(t.value::bigint) as amount from sales_transactions x, jsonb_each_text(x.taxes) t where x.closure_id = ${id} and x.status = 'completed' group by t.key order by t.key`);
  const movements = await rows<{ type: string; account: string; amount: number }>(c.tx, sql`select m.type, case when m.reason like 'House account payment%' then 'Accounts Receivable' when m.reason like 'Sold gift card%' or m.reason like 'Sold excursion%' then 'Gift Card Liability' when m.type = 'drop' then 'Safe' else 'Petty Cash' end as account, sum(case when m.type in ('pay_out', 'drop') then -m.amount else m.amount end / case when m.currency = l.primary_currency then 1 else coalesce((select (x->>'rate')::numeric from jsonb_array_elements(l.secondary_currencies) x where x->>'code' = m.currency), 1) end)::bigint as amount from cash_movements m join locations l on l.id = m.location_id where m.closure_id = ${id} and m.type <> 'no_sale' group by 1, 2 order by 1, 2`);
  return { ...(sales as Record<string, number>), movements, cogs: Number(cost.cogs), tenders: Object.fromEntries(tenders.map((t) => [t.method, Number(t.amount)])), taxes: Object.fromEntries(taxes.map((t) => [t.name, Number(t.amount)])) };
}
export async function closeDrawer(c: Ctx, b: { register_id: string; counts: Record<string, Record<string, number>>; acknowledge_warning: boolean; approval_id?: string; notes: string }) {
  const { register, location: loc } = await getRegister(c, b.register_id);
  if (!c.has('can_close_z_report') && !(loc.settings.accountability === 'shift_based' && c.has('can_sell'))) throw forbidden('FORBIDDEN', 'Your role cannot close the drawer.', { needs: ['can_close_z_report'] });
  await openDrawer(c, register);
  const [d] = await c.tx.select().from(s.register_closures).where(and(eq(s.register_closures.register_id, register.id), eq(s.register_closures.status, 'open'))).for('update'); if (!d) throw conflict('DRAWER_CLOSED', 'This drawer was just closed.');
  const codes = [loc.primary_currency, ...loc.secondary_currencies.map((x) => x.code)]; const expected = await expectedCash(c, d.id, codes); const counted: Record<string, number> = {}; const variance: Record<string, number> = {}; const warnings: string[] = [];
  for (const k of Object.keys(expected)) { if (!b.counts[k] && expected[k] !== 0) throw badRequest('COUNT_REQUIRED', `Count the ${k} cash too.`, { currency: k }); counted[k] = countDrawer(b.counts[k] ?? {}); variance[k] = counted[k] - expected[k]; const w = fatFinger(expected[k], counted[k], b.counts[k]); if (w) warnings.push(`${k}: ${w}`); }
  // In a blind drop the message must not reveal what the system expected.
  const blind = loc.settings.blind_drop && !c.has('can_correct_closure'); let approved_by: string | null = null;
  if (warnings.length) { if (!b.acknowledge_warning) throw new AppError(409, 'FAT_FINGER', blind ? 'This count looks wrong. Recount the drawer before closing.' : warnings.join(' '), blind ? {} : { expected, counted }); approved_by = await requireApproval(c, 'fat_finger', { approval_ids: b.approval_id ? [b.approval_id] : [], subject_id: register.id, location_id: loc.id, context: { counted }, matches: (x) => JSON.stringify(x.counted) === JSON.stringify(counted), message: 'A supervisor must confirm this count.' }); }
  const totals = await drawerTotals(c, d.id);
  const [z] = await c.tx.update(s.register_closures).set({ status: 'closed', z_number: await nextCounter(c, `z:${register.id}`), closed_at: new Date(), closed_by: c.user.id, counts: b.counts, expected, counted, variance, totals, warning: warnings.join(' ') || null, approved_by, notes: b.notes }).where(eq(s.register_closures.id, d.id)).returning();
  await audit(c, 'drawer_closed', { entity: 'closure', entity_id: z.id, location_id: loc.id, register_id: register.id, approved_by, severity: Object.values(variance).some(Boolean) ? 'warning' : 'info', detail: { variance, z: z.z_number } });
  return blind ? { id: z.id, z_number: z.z_number, counted, blind: true } : z;
}
export async function correctClosure(c: Ctx, id: string, counted: Record<string, number>, reason: string): Promise<Closure> {
  const [d] = await c.tx.select().from(s.register_closures).where(eq(s.register_closures.id, id)).for('update'); if (!d) throw notFound('Z-report'); if (d.status !== 'closed') throw badRequest('NOT_CLOSED', 'Close the drawer first.');
  const prev = d.corrections.at(-1)?.corrected ?? d.counted ?? {};
  const [x] = await c.tx.update(s.register_closures).set({ corrections: [...d.corrections, { at: new Date().toISOString(), by: c.user.id, by_name: c.user.name, reason, original: prev, corrected: { ...prev, ...counted } }] }).where(eq(s.register_closures.id, id)).returning();
  await audit(c, 'closure_corrected', { entity: 'closure', entity_id: id, location_id: d.location_id, register_id: d.register_id, severity: 'warning', detail: { from: prev, to: counted, reason } }); return x;
}
/** A balanced journal entry per Z-report, in the layout QuickBooks imports. */
export async function quickbooksCsv(c: Ctx, id: string): Promise<{ name: string; csv: string; debit: number; credit: number }> {
  const [d] = await c.tx.select().from(s.register_closures).where(eq(s.register_closures.id, id)); if (!d) throw notFound('Z-report'); if (d.status !== 'closed') throw badRequest('NOT_CLOSED', 'Close the drawer first.');
  const loc = await getLocation(c, d.location_id); const t = d.totals as unknown as Awaited<ReturnType<typeof drawerTotals>> & { net: number; tax: number; gratuity: number; tip: number; rounding: number }; const [reg] = await c.tx.select().from(s.registers).where(eq(s.registers.id, d.register_id));
  const L: { acct: string; amt: number; memo: string }[] = []; const add = (acct: string, amt: number, memo = '') => { if (amt) L.push({ acct, amt, memo }); };
  const ACCT: Record<string, string> = { cash: 'Undeposited Funds', card: 'Card Clearing', store_credit: 'Store Credit Liability', gift_card: 'Gift Card Liability', loyalty: 'Loyalty Discounts', house_account: 'Accounts Receivable', room_charge: 'Room Charge Receivable' };
  for (const [m, a] of Object.entries(t.tenders)) add(ACCT[m] ?? methodName(m), a, `${isOwn(m) ? methodName(m) : m} tenders`);
  for (const m of t.movements ?? []) { add(m.type === 'card_in' ? 'Card Clearing' : isOwn(m.type) ? methodName(m.type) : 'Undeposited Funds', m.amount, methodName(m.type)); add(m.account, -m.amount, methodName(m.type)); }
  const final = d.corrections.at(-1)?.corrected ?? d.counted ?? {}; let short = 0;
  for (const [k, e] of Object.entries(d.expected ?? {})) { const rate = k === loc.primary_currency ? 1 : loc.secondary_currencies.find((x) => x.code === k)?.rate ?? 1; short += Math.round(((final[k] ?? 0) - e) / rate); }
  add('Undeposited Funds', short, 'Drawer over/short'); add('Cash Over/Short', -short, 'Drawer over/short');
  add('Sales Income', -t.net, 'Net sales'); for (const [n, a] of Object.entries(t.taxes)) add('Sales Tax Payable', -a, n); add('Gratuities Payable', -(t.gratuity + t.tip), 'Tips and gratuity'); add('Rounding', -t.rounding, 'Cash rounding');
  add('Cost of Goods Sold', t.cogs, 'FIFO cost'); add('Inventory Asset', -t.cogs, 'FIFO cost');
  // Part-payments on tickets and layaways that finish in another drawer sit in a deposits account until then.
  add('Customer Deposits', -L.reduce((a, l) => a + l.amt, 0), 'Open tickets and layaways');
  const date = d.closed_at!.toISOString().slice(0, 10); const no = `Z-${reg.name.replace(/\W+/g, '')}-${d.z_number}`; const f = (n: number) => (n / 100).toFixed(2);
  const debit = L.filter((l) => l.amt > 0).reduce((a, l) => a + l.amt, 0); const credit = -L.filter((l) => l.amt < 0).reduce((a, l) => a + l.amt, 0);
  return { name: `${no}.csv`, debit, credit, csv: toCsv([['*JournalNo', '*JournalDate', '*Currency', 'Memo', '*AccountName', '*Debits', '*Credits', 'Description', 'Location'], ...L.map((l) => [no, date, loc.primary_currency, `POS close ${no}`, l.acct, l.amt > 0 ? f(l.amt) : '', l.amt < 0 ? f(-l.amt) : '', l.memo, loc.name])]) };
}
export const listClosures = (c: Ctx, location_id: string) => c.tx.select().from(s.register_closures).where(eq(s.register_closures.location_id, location_id)).orderBy(desc(s.register_closures.opened_at)).limit(100);
