import { and, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { splitBill, type saleLineSchema, type SplitRequest } from '@pos/shared';
import * as s from '../db/schema.js';
import { audit, type Ctx } from '../lib/http.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { emitTenant } from '../lib/realtime.js';
import { getLocation, requireApproval, type Location } from './common.js';
import { addLines, fireLines, getLines, getPayments, getSale, recompute, type Sale } from './sales.js';

export async function openTicket(c: Ctx, id: string): Promise<{ sale: Sale; loc: Location }> {
  const sale = await getSale(c, id, true); if (sale.status !== 'open') throw conflict('TICKET_CLOSED', `This ticket is ${sale.status}.`); return { sale, loc: await getLocation(c, sale.location_id) };
}
export const ping = (c: Ctx, sale: { id: string; location_id: string }) => c.after(() => emitTenant(c.tenantId, 'ticket', { id: sale.id, location_id: sale.location_id }));
export async function assertUnpaid(c: Ctx, id: string) { if ((await getPayments(c, id)).length) throw conflict('PARTLY_PAID', 'Part of this bill is already paid, so it can no longer be changed.'); }
export async function addToTicket(c: Ctx, id: string, lines: z.output<typeof saleLineSchema>[], o: { approval_ids: string[]; dob?: string }) {
  const { sale, loc } = await openTicket(c, id); await assertUnpaid(c, id); await addLines(c, sale, lines, { approval_ids: o.approval_ids, dob: o.dob }); ping(c, sale); return recompute(c, id, loc);
}
export async function fire(c: Ctx, id: string, o: { course?: number; line_ids?: string[]; rush: boolean }) {
  const { sale, loc } = await openTicket(c, id); if (loc.settings.require_table && sale.order_type === 'dine_in' && !sale.table_id && !sale.tab_name) throw badRequest('TABLE_REQUIRED', 'Choose a table or name the tab before sending to the kitchen.');
  const lines = (await getLines(c, id)).filter((l) => (!o.course || l.course === o.course) && (!o.line_ids || o.line_ids.includes(l.id))); return fireLines(c, sale, loc, lines, { rush: o.rush });
}
export async function voidLine(c: Ctx, sale_id: string, line_id: string, reason: string, approval_ids: string[]) {
  const { sale, loc } = await openTicket(c, sale_id); await assertUnpaid(c, sale_id); const l = (await getLines(c, sale_id)).find((x) => x.id === line_id && x.status === 'active'); if (!l) throw notFound('Line');
  // Removing something the kitchen never saw is an ordinary edit. Once it was sent, someone has to answer for it.
  const approver = l.fired_at ? await requireApproval(c, 'void_line', { approval_ids, subject_id: line_id, location_id: loc.id, context: { item: l.name, amount: l.total } }) : null;
  await c.tx.update(s.sale_line_items).set({ status: 'voided' }).where(eq(s.sale_line_items.id, l.id));
  if (l.fired_at) {
    await audit(c, 'void_line', { entity: 'sale', entity_id: sale.id, location_id: loc.id, register_id: sale.register_id, approved_by: approver, severity: 'warning', detail: { item: l.name, qty: l.qty, amount: l.total, reason } });
    for (const k of await c.tx.select().from(s.kitchen_tickets).where(eq(s.kitchen_tickets.sale_id, sale.id))) if (k.items.some((i) => i.line_id === l.id)) { const [t] = await c.tx.update(s.kitchen_tickets).set({ items: k.items.map((i) => (i.line_id === l.id ? { ...i, voided: true } : i)) }).where(eq(s.kitchen_tickets.id, k.id)).returning(); c.after(() => emitTenant(c.tenantId, 'kitchen', { type: 'updated', ticket: t })); }
  }
  ping(c, sale); return recompute(c, sale_id, loc);
}
export async function voidTicket(c: Ctx, id: string, reason: string, approval_ids: string[]) {
  const sale = await getSale(c, id, true); if (!['open', 'parked'].includes(sale.status)) throw conflict('NOT_VOIDABLE', 'Only an unpaid ticket can be voided. Use a return for a completed sale.'); await assertUnpaid(c, id);
  const lines = (await getLines(c, id)).filter((l) => l.status === 'active'); const approver = lines.length ? await requireApproval(c, 'void_ticket', { approval_ids, subject_id: id, location_id: sale.location_id, context: { total: sale.total } }) : null;
  await c.tx.update(s.sales_transactions).set({ status: 'voided', completed_at: new Date(), approved_by: approver }).where(eq(s.sales_transactions.id, id));
  const ks = await c.tx.update(s.kitchen_tickets).set({ status: 'voided' }).where(and(eq(s.kitchen_tickets.sale_id, id), inArray(s.kitchen_tickets.status, ['new', 'in_progress']))).returning(); c.after(() => { for (const t of ks) emitTenant(c.tenantId, 'kitchen', { type: 'updated', ticket: t }); });
  await audit(c, 'void_ticket', { entity: 'sale', entity_id: id, location_id: sale.location_id, register_id: sale.register_id, approved_by: approver, severity: 'warning', detail: { total: sale.total, reason } }); ping(c, sale); return { ok: true };
}
export async function transfer(c: Ctx, id: string, table_id: string) {
  const { sale } = await openTicket(c, id); const [t] = await c.tx.select().from(s.restaurant_floor_tables).where(and(eq(s.restaurant_floor_tables.id, table_id), eq(s.restaurant_floor_tables.location_id, sale.location_id))); if (!t || t.archived_at) throw notFound('Table');
  const [busy] = await c.tx.select({ id: s.sales_transactions.id }).from(s.sales_transactions).where(and(eq(s.sales_transactions.table_id, table_id), eq(s.sales_transactions.status, 'open'))); if (busy) throw conflict('TABLE_BUSY', `Table ${t.name} already has an open ticket. Merge them instead.`);
  await c.tx.update(s.sales_transactions).set({ table_id, tab_name: null }).where(eq(s.sales_transactions.id, id)); await c.tx.update(s.kitchen_tickets).set({ label: `Table ${t.name}` }).where(and(eq(s.kitchen_tickets.sale_id, id), inArray(s.kitchen_tickets.status, ['new', 'in_progress', 'ready']))); ping(c, sale); return getSale(c, id);
}
export async function merge(c: Ctx, into: string, from: string) {
  if (into === from) throw badRequest('SAME_TICKET', 'Choose two different tickets.'); for (const x of [into, from].sort()) await getSale(c, x, true);
  const a = await openTicket(c, into); const b = await openTicket(c, from); if (a.sale.location_id !== b.sale.location_id) throw badRequest('LOCATION_MISMATCH', 'Tickets are at different locations.'); await assertUnpaid(c, into); await assertUnpaid(c, from);
  await c.tx.update(s.sale_line_items).set({ sale_id: into }).where(eq(s.sale_line_items.sale_id, from)); await c.tx.update(s.kitchen_tickets).set({ sale_id: into }).where(eq(s.kitchen_tickets.sale_id, from));
  await c.tx.update(s.sales_transactions).set({ status: 'merged', table_id: null, completed_at: new Date(), subtotal: 0, discount: 0, net: 0, tax: 0, gratuity: 0, total: 0 }).where(eq(s.sales_transactions.id, from));
  await c.tx.update(s.sales_transactions).set({ coupons: [...new Set([...a.sale.coupons, ...b.sale.coupons])], guests: a.sale.guests + b.sale.guests, allergy: [a.sale.allergy, b.sale.allergy].filter(Boolean).join('; ') || null }).where(eq(s.sales_transactions.id, into));
  await audit(c, 'tickets_merged', { entity: 'sale', entity_id: into, location_id: a.loc.id, detail: { from } }); ping(c, a.sale); return recompute(c, into, a.loc);
}
export async function split(c: Ctx, id: string, req: SplitRequest) {
  const sale = await getSale(c, id); const lines = (await getLines(c, id)).filter((l) => l.status === 'active'); const pays = await getPayments(c, id); const paidBy = new Map<string, number>(); for (const p of pays) if (p.check_label) paidBy.set(p.check_label, (paidBy.get(p.check_label) ?? 0) + p.amount_primary - p.tip);
  const names = new Map(lines.map((l) => [l.id, l.name])); const checks = splitBill(lines, req, sale.gratuity);
  return { total: sale.total, checks: checks.map((k) => ({ ...k, paid: paidBy.get(k.label) ?? 0, items: k.items.map((i) => ({ ...i, name: names.get(i.line_id) })) })) };
}
export const openTickets = (c: Ctx, location_id: string) => c.tx.select({ id: s.sales_transactions.id, table_id: s.sales_transactions.table_id, tab_name: s.sales_transactions.tab_name, guests: s.sales_transactions.guests, total: s.sales_transactions.total, allergy: s.sales_transactions.allergy, order_type: s.sales_transactions.order_type, created_at: s.sales_transactions.created_at, server: s.users.name, lines: sql<number>`(select count(*) from sale_line_items l where l.sale_id = ${s.sales_transactions.id} and l.status = 'active')::int`, unfired: sql<number>`(select count(*) from sale_line_items l where l.sale_id = ${s.sales_transactions.id} and l.status = 'active' and l.fired_at is null)::int` }).from(s.sales_transactions).innerJoin(s.users, eq(s.users.id, s.sales_transactions.cashier_id)).where(and(eq(s.sales_transactions.location_id, location_id), eq(s.sales_transactions.status, 'open')));
