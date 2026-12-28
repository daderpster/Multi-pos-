import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { barcodeSchema, photoSchema, priceBatchSchema, productSchema, promotionSchema, roundHalfUp, zId, type LabelData } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { getLocation } from '../services/common.js';
import { importCustomers, importProducts, importSchema } from '../services/imports.js';
import { moveStock } from '../services/stock.js';

type ProductIn = z.output<typeof productSchema>;
export async function createProduct(c: Ctx, b: ProductIn) {
  const { barcode, initial_qty, location_id, ...v } = b;
  if (v.is_serialized && initial_qty) throw badRequest('SERIALS_REQUIRED', 'Receive serialized items through a purchase order so each serial is recorded.');
  const [p] = await c.tx.insert(s.products).values({ ...v, tenant_id: c.tenantId }).returning();
  if (barcode) await c.tx.insert(s.product_barcodes).values({ tenant_id: c.tenantId, product_id: p.id, barcode, pack_qty: 1, is_primary: true });
  if (initial_qty && location_id) { await getLocation(c, location_id); await moveStock(c, { location_id, product_id: p.id, delta: initial_qty, type: 'opening', unit_cost: p.cost, reason: 'Opening stock' }); }
  return p;
}
const changed = (c: Ctx, location_id?: string) => c.after(() => emitTenant(c.tenantId, 'catalog', { location_id }));
export async function catalogRoutes(app: FastifyInstance) {
  tenantRoute(app, 'GET', '/products', { query: z.object({ q: z.string().max(100).optional(), location_id: zId.optional(), archived: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(30_000).default(500) }) }, async (c, r) => {
    const q = r.query.q?.trim(); const like = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : '';
    const list = await c.tx.select({ p: s.products, category: s.categories.name, supplier: s.suppliers.name, override: s.location_product_settings.price_override, min_qty: s.location_product_settings.min_qty, max_qty: s.location_product_settings.max_qty, qty: s.inventory_balances.qty_on_hand })
      .from(s.products).leftJoin(s.categories, eq(s.categories.id, s.products.category_id)).leftJoin(s.suppliers, eq(s.suppliers.id, s.products.supplier_id))
      .leftJoin(s.location_product_settings, and(eq(s.location_product_settings.product_id, s.products.id), eq(s.location_product_settings.location_id, r.query.location_id ?? sql`null`)))
      .leftJoin(s.inventory_balances, and(eq(s.inventory_balances.product_id, s.products.id), eq(s.inventory_balances.location_id, r.query.location_id ?? sql`null`)))
      .where(and(eq(s.products.is_open_price, false), r.query.archived === 'true' ? sql`${s.products.archived_at} is not null` : isNull(s.products.archived_at), q ? or(ilike(s.products.name, like), ilike(s.products.sku, like), sql`exists (select 1 from product_barcodes b where b.product_id = ${s.products.id} and b.barcode = ${q})`) : undefined)).orderBy(asc(s.products.name)).limit(r.query.limit);
    const codes = list.length ? await c.tx.select().from(s.product_barcodes).where(inArray(s.product_barcodes.product_id, list.map((x) => x.p.id))) : [];
    return list.map(({ p, ...x }) => { const out = { ...p, ...x, price_here: x.override ?? p.price, qty: x.qty ?? 0, barcodes: codes.filter((b) => b.product_id === p.id) }; return c.has('can_view_cost_margin') ? out : { ...out, cost: undefined }; });
  });
  tenantRoute(app, 'POST', '/products', { perm: 'can_manage_catalog', body: productSchema }, async (c, r) => { const p = await createProduct(c, r.body); await audit(c, 'product_created', { entity: 'product', entity_id: p.id, detail: { name: p.name } }); changed(c); return p; });
  /** Scan-to-create: an unknown code returns 404 with the code, ready to prefill the new-product form. */
  tenantRoute(app, 'GET', '/barcode/:code', {}, async (c, r) => { const [b] = await c.tx.select({ b: s.product_barcodes, p: s.products }).from(s.product_barcodes).innerJoin(s.products, eq(s.products.id, s.product_barcodes.product_id)).where(eq(s.product_barcodes.barcode, r.params.code)); if (!b) throw notFound(`Barcode ${r.params.code}`); return { product: c.has('can_view_cost_margin') ? b.p : { ...b.p, cost: undefined }, pack_qty: b.b.pack_qty }; });
  tenantRoute(app, 'PATCH', '/products/:id', { perm: 'can_manage_catalog', body: productSchema.omit({ barcode: true, initial_qty: true, location_id: true, price: true }).partial() }, async (c, r) => {
    const sent = Object.fromEntries(Object.entries(r.body).filter(([k]) => k in ((r.req.body as object) ?? {})));
    if (!Object.keys(sent).length) throw badRequest('NOTHING_TO_CHANGE', 'Nothing to update. Prices change through a price batch.');
    if ('cost' in sent && !c.has('can_view_cost_margin')) delete sent.cost;
    const [p] = await c.tx.update(s.products).set(sent).where(eq(s.products.id, r.params.id)).returning(); if (!p) throw notFound('Product'); await audit(c, 'product_updated', { entity: 'product', entity_id: p.id, detail: { fields: Object.keys(sent) } }); changed(c); return p;
  });
  tenantRoute(app, 'PUT', '/products/:id/photo', { perm: 'can_manage_catalog', body: photoSchema }, async (c, r) => {
    let image_id: string | null = null; const [have] = await c.tx.select({ id: s.products.id }).from(s.products).where(eq(s.products.id, r.params.id)); if (!have) throw notFound('Product');
    await c.tx.delete(s.product_images).where(eq(s.product_images.product_id, have.id));
    if (r.body.image) { const [head, data] = r.body.image.split(',') as [string, string]; const mime = head.slice(5, -7); const b = Buffer.from(data, 'base64'); const real = b.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg' : b.subarray(0, 4).toString('hex') === '89504e47' ? 'image/png' : b.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : ''; if (real !== mime) throw badRequest('BAD_PICTURE', 'This file is not a JPG, PNG or WebP picture.'); image_id = (await c.tx.insert(s.product_images).values({ tenant_id: c.tenantId, product_id: have.id, mime, data }).returning({ id: s.product_images.id }))[0].id; }
    await c.tx.update(s.products).set({ image_id }).where(eq(s.products.id, have.id)); await audit(c, 'product_updated', { entity: 'product', entity_id: have.id, detail: { fields: ['photo'] } }); changed(c); return { id: have.id, image_id };
  });
  for (const [path, on] of [['archive', true], ['restore', false]] as const) tenantRoute(app, 'POST', `/products/:id/${path}`, { perm: 'can_manage_catalog' }, async (c, r) => { const [p] = await c.tx.update(s.products).set({ archived_at: on ? new Date() : null }).where(eq(s.products.id, r.params.id)).returning(); if (!p) throw notFound('Product'); await audit(c, `product_${path}d`, { entity: 'product', entity_id: p.id, detail: { name: p.name } }); changed(c); return p; });
  tenantRoute(app, 'DELETE', '/products/:id', {}, async (c, r) => { const [p] = await c.tx.delete(s.products).where(eq(s.products.id, r.params.id)).returning(); if (!p) throw notFound('Product'); await audit(c, 'product_deleted', { entity: 'product', entity_id: p.id, severity: 'critical', detail: { name: p.name, sku: p.sku } }); changed(c); });
  tenantRoute(app, 'POST', '/products/:id/barcodes', { perm: 'can_manage_catalog', body: barcodeSchema }, async (c, r) => { const [b] = await c.tx.insert(s.product_barcodes).values({ ...r.body, tenant_id: c.tenantId, product_id: r.params.id }).returning(); changed(c); return b; });
  /** Unlinking an alias is an edit of the product, not the deletion of a record, so it is not behind the delete lock. */
  tenantRoute(app, 'POST', '/barcodes/:id/unlink', { perm: 'can_manage_catalog' }, async (c, r) => { const [b] = await c.tx.delete(s.product_barcodes).where(eq(s.product_barcodes.id, r.params.id)).returning(); if (!b) throw notFound('Barcode'); await audit(c, 'barcode_unlinked', { entity: 'product', entity_id: b.product_id, detail: { barcode: b.barcode } }); changed(c); return b; });
  tenantRoute(app, 'PUT', '/products/:id/location/:location_id', { perm: 'can_manage_catalog', body: z.object({ min_qty: z.number().min(0).max(1e6), max_qty: z.number().min(0).max(1e6), is_active: z.boolean() }).partial() }, async (c, r) => { await getLocation(c, r.params.location_id); const [x] = await c.tx.insert(s.location_product_settings).values({ ...r.body, tenant_id: c.tenantId, product_id: r.params.id, location_id: r.params.location_id }).onConflictDoUpdate({ target: [s.location_product_settings.tenant_id, s.location_product_settings.location_id, s.location_product_settings.product_id], set: { ...r.body, tenant_id: c.tenantId } }).returning(); if (x.max_qty < x.min_qty) throw badRequest('PAR_LEVELS', 'Maximum must be at least the minimum.'); changed(c, r.params.location_id); return x; });
  tenantRoute(app, 'POST', '/products/:id/availability', { perm: ['can_manage_catalog', 'can_manage_inventory'], body: z.object({ available: z.boolean() }) }, async (c, r) => { const [p] = await c.tx.update(s.products).set({ is_available: r.body.available }).where(eq(s.products.id, r.params.id)).returning(); if (!p) throw notFound('Product'); changed(c); return { id: p.id, is_available: p.is_available }; });
  /** Case breaking: open one 24-pack product into 24 singles, carrying the cost across. */
  tenantRoute(app, 'POST', '/products/:id/break-case', { perm: 'can_manage_inventory', body: z.object({ location_id: zId, into_product_id: zId, cases: z.number().int().positive().max(1000), units_per_case: z.number().int().min(2).max(10000) }) }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); if (b.into_product_id === r.params.id) throw badRequest('SAME_PRODUCT', 'Choose a different product for the single units.');
    const out = await moveStock(c, { location_id: b.location_id, product_id: r.params.id, delta: -b.cases, type: 'transfer_out', reason: 'Case break' }); const units = b.cases * b.units_per_case;
    const inn = await moveStock(c, { location_id: b.location_id, product_id: b.into_product_id, delta: units, type: 'transfer_in', unit_cost: out.fifo / units, reason: 'Case break', expires: out.batches.map((x) => ({ ...x, qty: x.qty * b.units_per_case })) }); await audit(c, 'case_break', { entity: 'product', entity_id: r.params.id, location_id: b.location_id, detail: b }); return { cases_left: out.after, units: inn.after };
  });

  tenantRoute(app, 'GET', '/categories', {}, (c) => c.tx.select().from(s.categories).where(isNull(s.categories.archived_at)).orderBy(asc(s.categories.sort), asc(s.categories.name)));
  const category = z.object({ name: z.string().trim().min(1).max(100), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#0f766e'), sort: z.number().int().min(0).max(9999).default(0) }); const supplier = z.object({ name: z.string().trim().min(1).max(200), email: z.string().max(200).default(''), phone: z.string().max(40).default(''), terms_days: z.number().int().min(0).max(365).nullable().default(null), lead_days: z.number().int().min(0).max(365).nullable().default(null) }); const sent = (b: object, raw: unknown) => { const x = Object.fromEntries(Object.entries(b).filter(([k]) => k in ((raw as object) ?? {}))); if (!Object.keys(x).length) throw badRequest('NOTHING_TO_CHANGE', 'Nothing to update.'); return x; };
  /* Adding a name that was removed earlier brings it back. */
  tenantRoute(app, 'POST', '/categories', { perm: 'can_manage_catalog', body: category }, async (c, r) => { const [x] = await c.tx.insert(s.categories).values({ ...r.body, tenant_id: c.tenantId }).onConflictDoUpdate({ target: [s.categories.tenant_id, s.categories.name], set: { ...r.body, archived_at: null }, setWhere: sql`${s.categories.archived_at} is not null` }).returning(); if (!x) throw conflict('DUPLICATE', `There is already a category called ${r.body.name}.`); changed(c); return x; });
  tenantRoute(app, 'PATCH', '/categories/:id', { perm: 'can_manage_catalog', body: category.partial() }, async (c, r) => { const [x] = await c.tx.update(s.categories).set(sent(r.body, r.req.body)).where(eq(s.categories.id, r.params.id)).returning(); if (!x) throw notFound('Category'); changed(c); return x; });
  tenantRoute(app, 'POST', '/categories/:id/archive', { perm: 'can_manage_catalog' }, async (c, r) => { const [x] = await c.tx.update(s.categories).set({ archived_at: new Date() }).where(eq(s.categories.id, r.params.id)).returning(); if (!x) throw notFound('Category'); await c.tx.update(s.products).set({ category_id: null }).where(eq(s.products.category_id, x.id)); await audit(c, 'category_archived', { entity: 'category', entity_id: x.id, detail: { name: x.name } }); changed(c); return x; });
  tenantRoute(app, 'GET', '/suppliers', {}, (c) => c.tx.select().from(s.suppliers).where(isNull(s.suppliers.archived_at)).orderBy(asc(s.suppliers.name)));
  tenantRoute(app, 'POST', '/suppliers', { perm: ['can_manage_catalog', 'can_manage_warehouse'], body: supplier }, async (c, r) => { const [x] = await c.tx.insert(s.suppliers).values({ ...r.body, tenant_id: c.tenantId }).onConflictDoUpdate({ target: [s.suppliers.tenant_id, s.suppliers.name], set: { ...r.body, archived_at: null }, setWhere: sql`${s.suppliers.archived_at} is not null` }).returning(); if (!x) throw conflict('DUPLICATE', `There is already a supplier called ${r.body.name}.`); changed(c); return x; });
  tenantRoute(app, 'PATCH', '/suppliers/:id', { perm: ['can_manage_catalog', 'can_manage_warehouse'], body: supplier.partial() }, async (c, r) => { const [x] = await c.tx.update(s.suppliers).set(sent(r.body, r.req.body)).where(eq(s.suppliers.id, r.params.id)).returning(); if (!x) throw notFound('Supplier'); changed(c); return x; });
  tenantRoute(app, 'POST', '/suppliers/:id/archive', { perm: ['can_manage_catalog', 'can_manage_warehouse'] }, async (c, r) => { const [x] = await c.tx.update(s.suppliers).set({ archived_at: new Date() }).where(eq(s.suppliers.id, r.params.id)).returning(); if (!x) throw notFound('Supplier'); await audit(c, 'supplier_archived', { entity: 'supplier', entity_id: x.id, detail: { name: x.name } }); changed(c); return x; });
  /* A change never edits an offer in place on past receipts: they keep its name and saving. */
  tenantRoute(app, 'GET', '/promotions', { perm: ['can_manage_catalog', 'can_view_reports'] }, async (c) => { const given = new Map((await rows(c.tx, sql`select o->>'id' as id, sum((o->>'saving')::bigint)::bigint as saved from sales_transactions t, jsonb_array_elements(t.offers) o where t.status = 'completed' and not t.is_training group by 1`)).map((x: any) => [x.id, Number(x.saved)])); return (await c.tx.select().from(s.promotions).where(isNull(s.promotions.archived_at)).orderBy(desc(s.promotions.created_at))).map((p) => ({ ...p, given: given.get(p.id) ?? 0 })); });
  const freeCode = async (c: Ctx, code: string | null, id?: string) => { if (!code) return; const [x] = await c.tx.select().from(s.promotions).where(and(eq(s.promotions.code, code), isNull(s.promotions.archived_at))); if (x && x.id !== id) throw conflict('CODE_TAKEN', `The code ${code} is already used by ${x.name}.`); };
  tenantRoute(app, 'POST', '/promotions', { perm: 'can_manage_catalog', body: promotionSchema }, async (c, r) => { await freeCode(c, r.body.code); const [x] = await c.tx.insert(s.promotions).values({ ...r.body, tenant_id: c.tenantId }).returning(); await audit(c, 'promotion_created', { entity: 'promotion', entity_id: x.id, detail: { name: x.name } }); changed(c); return x; });
  tenantRoute(app, 'PUT', '/promotions/:id', { perm: 'can_manage_catalog', body: promotionSchema }, async (c, r) => { await freeCode(c, r.body.code, r.params.id); const [x] = await c.tx.update(s.promotions).set(r.body).where(and(eq(s.promotions.id, r.params.id), isNull(s.promotions.archived_at))).returning(); if (!x) throw notFound('Promotion'); await audit(c, 'promotion_changed', { entity: 'promotion', entity_id: x.id, detail: { name: x.name } }); changed(c); return x; });
  tenantRoute(app, 'POST', '/promotions/:id/active', { perm: 'can_manage_catalog', body: z.object({ active: z.boolean() }) }, async (c, r) => { const [x] = await c.tx.update(s.promotions).set({ is_active: r.body.active }).where(eq(s.promotions.id, r.params.id)).returning(); if (!x) throw notFound('Promotion'); changed(c); return x; });
  tenantRoute(app, 'POST', '/promotions/:id/archive', { perm: 'can_manage_catalog' }, async (c, r) => { const [x] = await c.tx.update(s.promotions).set({ archived_at: new Date() }).where(eq(s.promotions.id, r.params.id)).returning(); if (!x) throw notFound('Promotion'); changed(c); return x; });
  tenantRoute(app, 'GET', '/combos', {}, (c) => c.tx.select().from(s.combos).where(isNull(s.combos.archived_at)));
  tenantRoute(app, 'POST', '/combos', { perm: 'can_manage_catalog', body: z.object({ name: z.string().trim().min(1).max(100), price: z.number().int().min(0), product_ids: z.array(zId).min(2).max(10) }) }, async (c, r) => (await c.tx.insert(s.combos).values({ ...r.body, tenant_id: c.tenantId }).returning())[0]);
  tenantRoute(app, 'POST', '/combos/:id/archive', { perm: 'can_manage_catalog' }, async (c, r) => { const [x] = await c.tx.update(s.combos).set({ archived_at: new Date() }).where(eq(s.combos.id, r.params.id)).returning(); if (!x) throw notFound('Combo'); return x; });

  /* What goes on a label. The PC with the printer draws it, with the store's own layout. */
  const labelData = (c: Ctx, loc: Awaited<ReturnType<typeof getLocation>>, p: { name: string; sku: string }, code: string | null, price: number, qty = 1): LabelData => ({ name: p.name, barcode: code ?? p.sku, sku: p.sku, business: c.auth.tenant.name, qty, prices: [{ code: loc.primary_currency, cents: price }, ...loc.secondary_currencies.map((x) => ({ code: x.code, cents: roundHalfUp(price * x.rate) }))] });
  /* price batches */
  const labels = async (c: Ctx, batch_id: string) => {
    const [b] = await c.tx.select().from(s.pending_price_batches).where(eq(s.pending_price_batches.id, batch_id)); if (!b) throw notFound('Price batch'); const loc = await getLocation(c, b.location_id);
    const items = await c.tx.select({ i: s.pending_price_items, p: s.products, code: sql<string | null>`(select barcode from product_barcodes b where b.product_id = ${s.products.id} order by is_primary desc limit 1)` }).from(s.pending_price_items).innerJoin(s.products, eq(s.products.id, s.pending_price_items.product_id)).where(eq(s.pending_price_items.batch_id, batch_id)).orderBy(asc(s.products.name));
    return { batch: b, items: items.map(({ i, p }) => ({ ...i, name: p.name, sku: p.sku, ...(c.has('can_view_cost_margin') ? {} : { old_cost: undefined, new_cost: undefined, cost_delta: undefined }) })), layouts: loc.settings.labels ?? [], labels: items.map(({ i, p, code }) => labelData(c, loc, p, code, i.new_price)) };
  };
  tenantRoute(app, 'GET', '/price-batches', {}, async (c) => (await c.tx.select({ b: s.pending_price_batches, location: s.locations.name, items: sql<number>`(select count(*) from pending_price_items i where i.batch_id = ${s.pending_price_batches.id})::int` }).from(s.pending_price_batches).innerJoin(s.locations, eq(s.locations.id, s.pending_price_batches.location_id)).orderBy(desc(s.pending_price_batches.created_at)).limit(200)).map(({ b, ...x }) => ({ ...b, ...x, ...(c.has('can_view_cost_margin') ? {} : { cost_delta: undefined }) })));
  tenantRoute(app, 'GET', '/price-batches/:id', {}, (c, r) => labels(c, r.params.id));
  tenantRoute(app, 'POST', '/price-batches', { perm: 'can_manage_catalog', body: priceBatchSchema }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); if (new Set(b.items.map((i) => i.product_id)).size !== b.items.length) throw badRequest('DUPLICATE_ITEM', 'Each product can appear once in a batch.');
    const list = new Map((await c.tx.select({ p: s.products, o: s.location_product_settings.price_override }).from(s.products).leftJoin(s.location_product_settings, and(eq(s.location_product_settings.product_id, s.products.id), eq(s.location_product_settings.location_id, b.location_id))).where(inArray(s.products.id, b.items.map((i) => i.product_id)))).map((x) => [x.p.id, x]));
    const [batch] = await c.tx.insert(s.pending_price_batches).values({ tenant_id: c.tenantId, location_id: b.location_id, name: b.name, created_by: c.user.id }).returning();
    await c.tx.insert(s.pending_price_items).values(b.items.map((i) => { const x = list.get(i.product_id); if (!x) throw notFound('Product'); return { tenant_id: c.tenantId, batch_id: batch.id, product_id: i.product_id, old_price: x.o ?? x.p.price, new_price: i.new_price, old_cost: x.p.cost, new_cost: c.has('can_view_cost_margin') ? i.new_cost : undefined }; }));
    c.after(() => emitTenant(c.tenantId, 'price_batch', { id: batch.id, location_id: b.location_id })); return batch;
  });
  tenantRoute(app, 'POST', '/price-batches/:id/activate', { perm: 'can_activate_price_batch' }, async (c, r) => {
    const [b] = await c.tx.select().from(s.pending_price_batches).where(eq(s.pending_price_batches.id, r.params.id)).for('update'); if (!b) throw notFound('Price batch'); if (b.status !== 'pending_label_print') throw conflict('BATCH_DONE', `This batch is already ${b.status}.`); await getLocation(c, b.location_id);
    let retail = 0; let cost = 0;
    for (const i of await c.tx.select().from(s.pending_price_items).where(eq(s.pending_price_items.batch_id, b.id))) {
      const [bal] = await c.tx.select().from(s.inventory_balances).where(and(eq(s.inventory_balances.location_id, b.location_id), eq(s.inventory_balances.product_id, i.product_id))); const q = Math.max(0, bal?.qty_on_hand ?? 0);
      const [cur] = await c.tx.select({ p: s.products.price, cost: s.products.cost, o: s.location_product_settings.price_override }).from(s.products).leftJoin(s.location_product_settings, and(eq(s.location_product_settings.product_id, s.products.id), eq(s.location_product_settings.location_id, b.location_id))).where(eq(s.products.id, i.product_id));
      const old = cur.o ?? cur.p; const rd = roundHalfUp((i.new_price - old) * q); const cd = i.new_cost === null ? 0 : roundHalfUp((i.new_cost - cur.cost) * q); retail += rd; cost += cd;
      await c.tx.update(s.pending_price_items).set({ old_price: old, qty_at_activation: q, retail_delta: rd, cost_delta: cd }).where(eq(s.pending_price_items.id, i.id));
      await c.tx.insert(s.location_product_settings).values({ tenant_id: c.tenantId, location_id: b.location_id, product_id: i.product_id, price_override: i.new_price }).onConflictDoUpdate({ target: [s.location_product_settings.tenant_id, s.location_product_settings.location_id, s.location_product_settings.product_id], set: { price_override: i.new_price } });
      if (i.new_cost !== null) await c.tx.update(s.products).set({ cost: i.new_cost }).where(eq(s.products.id, i.product_id));
    }
    await c.tx.update(s.pending_price_batches).set({ status: 'activated', activated_at: new Date(), activated_by: c.user.id, retail_delta: retail, cost_delta: cost }).where(eq(s.pending_price_batches.id, b.id));
    await audit(c, 'price_batch_activated', { entity: 'price_batch', entity_id: b.id, location_id: b.location_id, detail: { retail_delta: retail } }); changed(c, b.location_id); return labels(c, b.id);
  });
  tenantRoute(app, 'POST', '/price-batches/:id/cancel', { perm: 'can_manage_catalog' }, async (c, r) => { const [b] = await c.tx.update(s.pending_price_batches).set({ status: 'cancelled' }).where(and(eq(s.pending_price_batches.id, r.params.id), eq(s.pending_price_batches.status, 'pending_label_print'))).returning(); if (!b) throw conflict('BATCH_DONE', 'Only a pending batch can be cancelled.'); return b; });
  tenantRoute(app, 'POST', '/labels', { perm: ['can_activate_price_batch', 'can_manage_catalog'], body: z.object({ location_id: zId, items: z.array(z.object({ product_id: zId, qty: z.number().int().min(1).max(500) })).min(1).max(500) }) }, async (c, r) => {
    const loc = await getLocation(c, r.body.location_id); const out: LabelData[] = [];
    for (const i of r.body.items) { const [p] = await c.tx.select({ p: s.products, o: s.location_product_settings.price_override, code: sql<string | null>`(select barcode from product_barcodes b where b.product_id = ${s.products.id} order by is_primary desc limit 1)` }).from(s.products).leftJoin(s.location_product_settings, and(eq(s.location_product_settings.product_id, s.products.id), eq(s.location_product_settings.location_id, loc.id))).where(eq(s.products.id, i.product_id)); if (!p) throw notFound('Product'); const price = p.o ?? p.p.price; out.push(labelData(c, loc, p.p, p.code, price, i.qty)); }
    return { layouts: loc.settings.labels ?? [], labels: out };
  });

  /* competitor migration */
  const file = { module: 'csv_import' as const, bodyLimit: 12 * 1024 * 1024, body: importSchema };
  tenantRoute(app, 'POST', '/import/products', { perm: 'can_manage_catalog', ...file }, async (c, r) => { const x = await importProducts(c, r.body); if (!x.dry_run) changed(c); return x; });
  tenantRoute(app, 'POST', '/import/customers', { perm: 'can_manage_customers', ...file }, (c, r) => importCustomers(c, r.body));
}
