import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { adjustSchema, orderHtml, orderText, poReceiveSchema, poSchema, reorderQuerySchema, rtvSchema, transferReceiveSchema, transferSchema, writeOffSchema, zId, type OrderDoc, type adjustSchema as AdjustSchema } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit, person, requireModule, runAs, tenantRoute, type Ctx } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { todayAt } from '../services/books.js';
import { alert, docNumber, getLocation, requireApproval } from '../services/common.js';
import { mailOf, sendMail } from '../services/mail.js';
import { reorderList, slowStock } from '../services/restock.js';
import { lockBalances, moveSerials, moveStock } from '../services/stock.js';

async function product(c: Ctx, id: string) { const [p] = await c.tx.select().from(s.products).where(eq(s.products.id, id)); if (!p) throw notFound('Product'); return p; }
/** A manual count. The balance row is locked first, so two people counting at once cannot both be "the first count". */
export async function countStock(c: Ctx, b: z.output<typeof AdjustSchema>, o: { offline?: boolean; at?: Date } = {}) {
  await getLocation(c, b.location_id); const p = await product(c, b.product_id); if (!p.track_inventory) throw badRequest('NOT_TRACKED', `${p.name} does not track stock.`);
  const bal = (await lockBalances(c, b.location_id, [p.id])).get(p.id)!;
  const [last] = await c.tx.select({ id: s.inventory_adjustments.id, at: s.inventory_adjustments.created_at, qty: s.inventory_adjustments.qty_after }).from(s.inventory_adjustments).where(and(eq(s.inventory_adjustments.location_id, b.location_id), eq(s.inventory_adjustments.product_id, p.id), eq(s.inventory_adjustments.type, 'count'), gt(s.inventory_adjustments.created_at, new Date((o.at ?? new Date()).getTime() - 864e5)))).orderBy(desc(s.inventory_adjustments.created_at)).limit(1);
  // Everyone needs a second person here, supervisors included: that is what stops a count being quietly "fixed".
  const approved_by = last ? await requireApproval(c, 'recount_24h', { force: true, approval_ids: b.approval_id ? [b.approval_id] : [], subject_id: p.id, location_id: b.location_id, context: { counted_qty: b.counted_qty, previous_count: last.qty, product: p.name }, matches: (x) => x.counted_qty === b.counted_qty, message: `${p.name} was already counted in the last 24 hours. A supervisor must approve a recount.` }) : null;
  const m = await moveStock(c, { location_id: b.location_id, product_id: p.id, delta: b.counted_qty - bal.qty_on_hand, type: 'count', reason: b.reason, approved_by, allow_negative: true, at: o.at });
  if (approved_by) await audit(c, 'recount_24h', { entity: 'product', entity_id: p.id, location_id: b.location_id, approved_by, severity: 'warning', detail: { from: m.before, to: m.after, reason: b.reason } });
  if (m.after > 0) await c.tx.update(s.manager_alerts).set({ resolved_at: new Date(), resolved_by: c.user.id }).where(and(inArray(s.manager_alerts.kind, ['offline_oversell', 'ingredient_short']), eq(s.manager_alerts.location_id, b.location_id), sql`${s.manager_alerts.detail}->>'product_id' = ${p.id}`, sql`${s.manager_alerts.resolved_at} is null`));
  return { product_id: p.id, before: m.before, after: m.after, approved_by };
}
const hideCost = <T extends { unit_cost?: number }>(c: Ctx, x: T) => (c.has('can_view_cost_margin') || c.has('can_manage_warehouse') ? x : { ...x, unit_cost: undefined });

export async function inventoryRoutes(app: FastifyInstance) {
  tenantRoute(app, 'POST', '/inventory/count', { perm: 'can_manage_inventory', body: adjustSchema }, (c, r) => countStock(c, r.body));
  tenantRoute(app, 'POST', '/inventory/write-off', { body: writeOffSchema.extend({ approval_id: zId.optional() }) }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); const p = await product(c, b.product_id); if (!p.track_inventory) throw badRequest('NOT_TRACKED', `${p.name} does not track stock.`);
    const approved_by = await requireApproval(c, 'write_off', { approval_ids: b.approval_id ? [b.approval_id] : [], subject_id: p.id, location_id: b.location_id, context: { qty: b.qty, product: p.name }, matches: (x) => x.qty === b.qty });
    if (p.is_serialized) await moveSerials(c, { product_id: p.id, location_id: b.location_id, serials: [b.serial_number ?? ''], expected: b.qty, from: 'in_stock', to: 'written_off' });
    const m = await moveStock(c, { location_id: b.location_id, product_id: p.id, delta: -b.qty, type: b.type, reason: b.reason, approved_by, layer_id: b.layer_id }); await audit(c, 'write_off', { entity: 'product', entity_id: p.id, location_id: b.location_id, approved_by, severity: 'warning', detail: { qty: b.qty, type: b.type, reason: b.reason } });
    return { before: m.before, after: m.after, ...(c.has('can_view_cost_margin') ? { cost: m.fifo } : {}) };
  });
  tenantRoute(app, 'GET', '/inventory/history/:product_id', { perm: 'can_manage_inventory', query: z.object({ location_id: zId }) }, async (c, r) => (await rows(c.tx, sql`select a.id, a.type, a.qty_before, a.qty_delta, a.qty_after, a.reason, a.created_at, u.name as user_name, v.name as approver from inventory_adjustments a left join users u on u.id = a.user_id left join users v on v.id = a.approved_by where a.product_id = ${r.params.product_id} and a.location_id = ${r.query.location_id} order by a.created_at desc, a.id desc limit 200`)));
  /** Blind sheet: items to count, deliberately without the quantity the system expects. */
  tenantRoute(app, 'GET', '/inventory/count-sheet', { perm: 'can_manage_inventory', query: z.object({ location_id: zId, category_id: zId.optional() }) }, async (c, r) => { const loc = await getLocation(c, r.query.location_id); return { location: loc.name, generated_at: new Date(), items: await rows(c.tx, sql`select p.id, p.sku, p.name, coalesce(cat.name, 'Uncategorised') as category, (select barcode from product_barcodes b where b.product_id = p.id order by is_primary desc limit 1) as barcode from products p left join categories cat on cat.id = p.category_id where p.archived_at is null and p.track_inventory ${r.query.category_id ? sql`and p.category_id = ${r.query.category_id}` : sql``} order by category, p.name`) }; });
  tenantRoute(app, 'GET', '/inventory/serials/:product_id', { perm: ['can_manage_inventory', 'can_sell'] }, (c, r) => c.tx.select().from(s.serialized_units).where(eq(s.serialized_units.product_id, r.params.product_id)).orderBy(asc(s.serialized_units.serial_number)).limit(1000));

  /* purchase orders */
  const W = { perm: 'can_manage_warehouse' as const, module: 'warehouse' as const };
  const poDetail = async (c: Ctx, id: string) => { const [p] = await rows(c.tx, sql`select p.*, s.name as supplier, l.name as location from purchase_orders p join suppliers s on s.id = p.supplier_id join locations l on l.id = p.location_id where p.id = ${id}`); if (!p) throw notFound('Purchase order'); return { ...p, items: await rows(c.tx, sql`select i.*, pr.name, pr.sku, pr.is_serialized, pr.tracks_expiry, i.qty_ordered - i.qty_received - i.qty_cancelled as backorder from po_items i join products pr on pr.id = i.product_id where i.po_id = ${id} order by pr.name`) }; };
  tenantRoute(app, 'GET', '/purchase-orders', W, (c) => rows(c.tx, sql`select p.*, s.name as supplier, l.name as location, (select coalesce(sum(qty_ordered * unit_cost), 0) from po_items i where i.po_id = p.id) as value, (select coalesce(sum(qty_ordered - qty_received - qty_cancelled), 0) from po_items i where i.po_id = p.id) as backorder from purchase_orders p join suppliers s on s.id = p.supplier_id join locations l on l.id = p.location_id order by p.created_at desc limit 300`));
  tenantRoute(app, 'GET', '/purchase-orders/:id', W, (c, r) => poDetail(c, r.params.id));
  const poDoc = async (c: Ctx, id: string): Promise<OrderDoc> => {
    const [x] = await c.tx.select({ o: s.purchase_orders, supplier: s.suppliers.name }).from(s.purchase_orders).innerJoin(s.suppliers, eq(s.suppliers.id, s.purchase_orders.supplier_id)).where(eq(s.purchase_orders.id, id)); if (!x) throw notFound('Purchase order'); const loc = await getLocation(c, x.o.location_id);
    const lines = await rows<OrderDoc['lines'][number]>(c.tx, sql`select p.name, p.sku, p.unit, coalesce((select b.barcode from product_barcodes b where b.product_id = p.id order by b.is_primary desc limit 1), '') as barcode, i.qty_ordered::float as qty, i.unit_cost::float as unit_cost from po_items i join products p on p.id = i.product_id where i.po_id = ${id} order by p.name`);
    return { business: c.auth.tenant.name, address: loc.address, location: loc.name, number: x.o.number, date: x.o.created_at.toLocaleDateString('en-CA', { timeZone: loc.timezone }), expected: x.o.expected_at?.toISOString().slice(0, 10) ?? '', supplier: x.supplier, currency: loc.primary_currency, notes: x.o.notes, lines };
  };
  tenantRoute(app, 'GET', '/purchase-orders/:id/print', W, async (c, r) => { const d = await poDoc(c, r.params.id); return { html: orderHtml(d), text: orderText(d), number: d.number }; });
  app.post<{ Params: { id: string } }>('/api/purchase-orders/:id/email', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const a = await person(req, 'can_manage_warehouse'); requireModule(a, 'warehouse'); const id = zId.parse(req.params.id); const { to } = z.object({ to: z.email('Enter a complete email address').max(200) }).parse(req.body);
    const { m, d } = await runAs(a, req.ip, async (c) => ({ m: await mailOf(c), d: await poDoc(c, id) })); if (!m) throw badRequest('MAIL_OFF', 'Email is not set up. A manager can do it under Setup, Settings, Email.');
    await sendMail(m, { to, subject: `Purchase order ${d.number} from ${d.business}`, text: orderText(d), html: orderHtml(d) }); await runAs(a, req.ip, (c) => audit(c, 'po_emailed', { entity: 'purchase_order', entity_id: id, detail: { number: d.number, to } })); return { ok: true };
  });
  /** What will run out before a new delivery could arrive, from how fast it really sells. */
  tenantRoute(app, 'GET', '/reorder', { ...W, query: reorderQuerySchema }, async (c, r) => reorderList(c, await getLocation(c, r.query.location_id), r.query));
  tenantRoute(app, 'GET', '/slow-stock', { perm: ['can_view_reports', 'can_manage_inventory', 'can_manage_catalog'], query: z.object({ location_id: zId, days: z.coerce.number().int().min(1).max(3650).default(90) }) }, async (c, r) => slowStock(c, await getLocation(c, r.query.location_id), r.query.days, await todayAt(c, r.query.location_id)));
  tenantRoute(app, 'POST', '/purchase-orders', { ...W, body: poSchema }, async (c, r) => {
    const { items, expected_at, ...b } = r.body; await getLocation(c, b.location_id); if (new Set(items.map((i) => i.product_id)).size !== items.length) throw badRequest('DUPLICATE_ITEM', 'Each product can appear once on an order.');
    const [po] = await c.tx.insert(s.purchase_orders).values({ ...b, expected_at: expected_at ? new Date(expected_at) : null, tenant_id: c.tenantId, number: await docNumber(c, 'PO'), created_by: c.user.id }).returning(); await c.tx.insert(s.po_items).values(items.map((i) => ({ ...i, tenant_id: c.tenantId, po_id: po.id }))); return poDetail(c, po.id);
  });
  tenantRoute(app, 'POST', '/purchase-orders/:id/receive', { ...W, body: poReceiveSchema }, async (c, r) => {
    const [po] = await c.tx.select().from(s.purchase_orders).where(eq(s.purchase_orders.id, r.params.id)).for('update'); if (!po) throw notFound('Purchase order'); if (!['ordered', 'partial'].includes(po.status)) throw conflict('PO_CLOSED', `This order is ${po.status}.`); await getLocation(c, po.location_id);
    const items = new Map((await c.tx.select().from(s.po_items).where(eq(s.po_items.po_id, po.id))).map((i) => [i.id, i]));
    for (const x of r.body.items) {
      if (!x.qty) continue; const i = items.get(x.po_item_id); if (!i) throw notFound('Order line'); const p = await product(c, i.product_id); const open = i.qty_ordered - i.qty_received - i.qty_cancelled;
      if (x.qty > open + 1e-9) throw badRequest('OVER_RECEIVE', `${p.name}: only ${open} still expected.`); const cost = x.unit_cost ?? i.unit_cost;
      if (p.is_serialized) await moveSerials(c, { product_id: p.id, location_id: po.location_id, serials: x.serial_numbers, expected: x.qty, from: 'new', to: 'in_stock' });
      await moveStock(c, { location_id: po.location_id, product_id: p.id, delta: x.qty, type: 'receive', unit_cost: cost, reference_id: po.id, reason: po.number, expires: x.expires_on ? [{ expires_on: x.expires_on, qty: x.qty }] : undefined }); if (x.expires_on && !p.tracks_expiry) await c.tx.update(s.products).set({ tracks_expiry: true }).where(eq(s.products.id, p.id)); i.qty_received += x.qty; await c.tx.update(s.po_items).set({ qty_received: i.qty_received, unit_cost: cost }).where(eq(s.po_items.id, i.id));
    }
    if (r.body.close_backorders) for (const i of items.values()) { i.qty_cancelled = i.qty_ordered - i.qty_received; await c.tx.update(s.po_items).set({ qty_cancelled: i.qty_cancelled }).where(eq(s.po_items.id, i.id)); }
    const left = [...items.values()].some((i) => i.qty_ordered - i.qty_received - i.qty_cancelled > 1e-9); const any = [...items.values()].some((i) => i.qty_received > 0);
    await c.tx.update(s.purchase_orders).set(left ? { status: any ? 'partial' : 'ordered' } : { status: 'received', closed_at: new Date() }).where(eq(s.purchase_orders.id, po.id)); await audit(c, 'po_received', { entity: 'purchase_order', entity_id: po.id, location_id: po.location_id }); return poDetail(c, po.id);
  });

  /* transfers */
  const trDetail = async (c: Ctx, id: string) => { const [t] = await rows(c.tx, sql`select t.*, a.name as from_name, b.name as to_name from stock_transfers t join locations a on a.id = t.from_location_id join locations b on b.id = t.to_location_id where t.id = ${id}`); if (!t) throw notFound('Transfer'); const items = await rows<{ unit_cost?: number }>(c.tx, sql`select i.*, p.name, p.sku from transfer_items i join products p on p.id = i.product_id where i.transfer_id = ${id} order by p.name`); return { ...t, items: items.map((i) => hideCost(c, i)) }; };
  tenantRoute(app, 'GET', '/transfers', { perm: ['can_manage_warehouse', 'can_manage_inventory'], module: 'warehouse' }, (c) => rows(c.tx, sql`select t.*, a.name as from_name, b.name as to_name, (select count(*) from transfer_items i where i.transfer_id = t.id)::int as items from stock_transfers t join locations a on a.id = t.from_location_id join locations b on b.id = t.to_location_id order by t.created_at desc limit 300`));
  tenantRoute(app, 'GET', '/transfers/:id', { perm: ['can_manage_warehouse', 'can_manage_inventory'], module: 'warehouse' }, (c, r) => trDetail(c, r.params.id));
  tenantRoute(app, 'POST', '/transfers', { ...W, body: transferSchema }, async (c, r) => {
    const { items, ...b } = r.body; if (b.from_location_id === b.to_location_id) throw badRequest('SAME_LOCATION', 'Choose two different locations.'); await getLocation(c, b.from_location_id);
    const [to] = await c.tx.select().from(s.locations).where(eq(s.locations.id, b.to_location_id)); if (!to) throw notFound('Location'); if (new Set(items.map((i) => i.product_id)).size !== items.length) throw badRequest('DUPLICATE_ITEM', 'Each product can appear once on a transfer.');
    const [t] = await c.tx.insert(s.stock_transfers).values({ ...b, tenant_id: c.tenantId, number: await docNumber(c, 'TR'), created_by: c.user.id }).returning();
    for (const i of [...items].sort((x, y) => x.product_id.localeCompare(y.product_id))) { const p = await product(c, i.product_id); if (p.is_serialized) await moveSerials(c, { product_id: p.id, location_id: t.from_location_id, serials: i.serial_numbers, expected: i.qty, from: 'in_stock', to: 'in_transit' }); const m = await moveStock(c, { location_id: t.from_location_id, product_id: p.id, delta: -i.qty, type: 'transfer_out', reference_id: t.id, reason: t.number }); await c.tx.insert(s.transfer_items).values({ tenant_id: c.tenantId, transfer_id: t.id, product_id: p.id, qty_sent: i.qty, unit_cost: Math.round(m.fifo / i.qty), serial_numbers: i.serial_numbers, batches: m.batches }); }
    c.after(() => emitTenant(c.tenantId, 'transfer', { id: t.id, to: t.to_location_id })); return trDetail(c, t.id);
  });
  tenantRoute(app, 'POST', '/transfers/:id/receive', { perm: ['can_manage_warehouse', 'can_manage_inventory'], module: 'warehouse', body: transferReceiveSchema }, async (c, r) => {
    const [t] = await c.tx.select().from(s.stock_transfers).where(eq(s.stock_transfers.id, r.params.id)).for('update'); if (!t) throw notFound('Transfer'); if (t.status !== 'in_transit') throw conflict('TRANSFER_DONE', 'This transfer was already received.'); await getLocation(c, t.to_location_id);
    const got = new Map(r.body.items.map((i) => [i.transfer_item_id, i.qty_received])); const diffs: { product: string; sent: number; received: number }[] = [];
    for (const i of await c.tx.select().from(s.transfer_items).where(eq(s.transfer_items.transfer_id, t.id)).orderBy(asc(s.transfer_items.product_id))) {
      const q = got.get(i.id); if (q === undefined) throw badRequest('COUNT_ALL', 'Enter a count for every item in the box. Use 0 for missing items.'); const p = await product(c, i.product_id); if (q !== i.qty_sent) diffs.push({ product: p.name, sent: i.qty_sent, received: q });
      if (p.is_serialized) { if (q !== i.qty_sent) throw badRequest('SERIAL_COUNT', `${p.name} is serialized. Receive every unit, or send the box back.`); await moveSerials(c, { product_id: p.id, location_id: t.from_location_id, to_location_id: t.to_location_id, serials: i.serial_numbers, expected: q, from: 'in_transit', to: 'in_stock' }); }
      if (q > 0) await moveStock(c, { location_id: t.to_location_id, product_id: p.id, delta: q, type: 'transfer_in', unit_cost: i.unit_cost, reference_id: t.id, reason: t.number, expires: i.batches }); await c.tx.update(s.transfer_items).set({ qty_received: q }).where(eq(s.transfer_items.id, i.id));
    }
    await c.tx.update(s.stock_transfers).set({ status: 'received', received_at: new Date(), received_by: c.user.id, has_discrepancy: diffs.length > 0 }).where(eq(s.stock_transfers.id, t.id)); if (diffs.length) await alert(c, 'transfer_discrepancy', `${t.number} arrived with ${diffs.length} difference(s)`, { transfer_id: t.id, diffs }, t.to_location_id); return trDetail(c, t.id);
  });

  /** Everything under its minimum, with the quantity that brings it back to maximum. */
  tenantRoute(app, 'GET', '/restock', { perm: ['can_manage_warehouse', 'can_manage_inventory'], module: 'warehouse', query: z.object({ location_id: zId, from_location_id: zId.optional() }) }, async (c, r) => { await getLocation(c, r.query.location_id); return rows(c.tx, sql`select p.id as product_id, p.sku, p.name, p.supplier_id, s.name as supplier, ${c.has('can_view_cost_margin') || c.has('can_manage_warehouse') ? sql`p.cost` : sql`null`} as cost, coalesce(b.qty_on_hand, 0) as on_hand, l.min_qty, l.max_qty, greatest(l.max_qty, l.min_qty) - greatest(coalesce(b.qty_on_hand, 0), 0) as pick, coalesce(w.qty_on_hand, 0) as at_source from location_product_settings l join products p on p.id = l.product_id left join suppliers s on s.id = p.supplier_id left join inventory_balances b on b.product_id = p.id and b.location_id = l.location_id left join inventory_balances w on w.product_id = p.id and w.location_id = ${r.query.from_location_id ?? null}::uuid where l.location_id = ${r.query.location_id} and p.archived_at is null and l.min_qty > 0 and coalesce(b.qty_on_hand, 0) < l.min_qty order by p.name`); });

  /* vendor returns */
  tenantRoute(app, 'GET', '/rtv', W, (c) => rows(c.tx, sql`select r.*, s.name as supplier, l.name as location from vendor_rtv_returns r join suppliers s on s.id = r.supplier_id join locations l on l.id = r.location_id order by r.created_at desc limit 300`));
  tenantRoute(app, 'POST', '/rtv', { ...W, body: rtvSchema }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); const number = await docNumber(c, 'RTV'); const items = []; let credit = 0;
    const [v] = await c.tx.insert(s.vendor_rtv_returns).values({ tenant_id: c.tenantId, number, supplier_id: b.supplier_id, location_id: b.location_id, reason: b.reason, created_by: c.user.id }).returning();
    for (const i of b.items) { const p = await product(c, i.product_id); if (p.is_serialized) await moveSerials(c, { product_id: p.id, location_id: b.location_id, serials: i.serial_numbers, expected: i.qty, from: 'in_stock', to: 'returned_to_vendor' }); await moveStock(c, { location_id: b.location_id, product_id: p.id, delta: -i.qty, type: 'rtv', reference_id: v.id, reason: `${number}: ${b.reason}` }); credit += Math.round(i.qty * i.unit_cost); items.push({ product_id: p.id, name: p.name, qty: i.qty, unit_cost: i.unit_cost }); }
    return (await c.tx.update(s.vendor_rtv_returns).set({ items, expected_credit: credit }).where(eq(s.vendor_rtv_returns.id, v.id)).returning())[0];
  });
  tenantRoute(app, 'POST', '/rtv/:id/credit', { ...W, body: z.object({ credit_memo_no: z.string().trim().min(1).max(100), amount: z.number().int().min(0) }) }, async (c, r) => {
    const [v] = await c.tx.update(s.vendor_rtv_returns).set({ status: 'credited', credit_memo_no: r.body.credit_memo_no, credit_received: r.body.amount }).where(and(eq(s.vendor_rtv_returns.id, r.params.id), eq(s.vendor_rtv_returns.status, 'awaiting_credit'))).returning(); if (!v) throw conflict('RTV_DONE', 'This vendor return was already credited.'); await c.tx.update(s.suppliers).set({ credit_balance: sql`${s.suppliers.credit_balance} + ${r.body.amount}` }).where(eq(s.suppliers.id, v.supplier_id)); return v;
  });
}
