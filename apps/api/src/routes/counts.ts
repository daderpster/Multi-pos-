import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { countEntrySchema, countedQty, zId } from '@pos/shared';
import { rows, withTenant, type Tx } from '../db/client.js';
import * as s from '../db/schema.js';
import { randomToken } from '../lib/crypto.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { getLocation } from '../services/common.js';
import { lockBalances } from '../services/stock.js';
import { countStock } from './inventory.js';

/*
 * Counting with phones. The office starts a count and shows a code. A phone that scans it can only do one thing: add to this count, until it is finished or a day old.
 * Phones send what they saw ("one more", or a typed total), each with its own id, so sending the same thing twice changes nothing.
 * Phones are not told what the stock should be. What was sold after a product was last counted is taken into account when the count is used.
 */
type Count = typeof s.stock_counts.$inferSelect; type Entry = typeof s.stock_count_entries.$inferSelect;
const HOURS = 24; const live = (x: Count) => x.status === 'open' && Date.now() - x.created_at.getTime() < HOURS * 3600_000;
const entriesOf = (tx: Tx, id: string): Promise<Entry[]> => tx.select().from(s.stock_count_entries).where(eq(s.stock_count_entries.count_id, id)).orderBy(asc(s.stock_count_entries.seq));
const byProduct = (list: Entry[]) => { const m = new Map<string, Entry[]>(); for (const e of list) m.set(e.product_id, [...(m.get(e.product_id) ?? []), e]); return m; };
async function addEntry(tx: Tx, x: Count, b: z.output<typeof countEntrySchema>, by: string) {
  const [p] = await tx.select().from(s.products).where(eq(s.products.id, b.product_id)); if (!p || p.archived_at || !p.track_inventory || p.is_serialized) throw badRequest('NOT_COUNTED', `${p?.name ?? 'That product'} cannot be counted this way.`); if (p.unit === 'each' && b.qty % 1) throw badRequest('WHOLE_ONLY', `${p.name} is counted in whole pieces.`);
  await tx.insert(s.stock_count_entries).values({ id: b.id, tenant_id: x.tenant_id, count_id: x.id, product_id: p.id, kind: b.kind, qty: b.qty, by }).onConflictDoNothing();
  const mine = await tx.select().from(s.stock_count_entries).where(and(eq(s.stock_count_entries.count_id, x.id), eq(s.stock_count_entries.product_id, p.id))).orderBy(asc(s.stock_count_entries.seq)); return { product_id: p.id, qty: countedQty(mine) };
}
export async function countRoutes(app: FastifyInstance) {
  const I = { perm: 'can_manage_inventory' as const }; const told = (c: Ctx, id: string) => c.after(() => emitTenant(c.tenantId, 'count', { id }));
  const one = async (c: Ctx, id: string, lock = false): Promise<Count> => { const q = c.tx.select().from(s.stock_counts).where(eq(s.stock_counts.id, id)); const [x] = lock ? await q.for('update') : await q; if (!x) throw notFound('Count'); await getLocation(c, x.location_id); return x; };
  const open = async (c: Ctx, id: string) => { const x = await one(c, id, true); if (x.status !== 'open') throw conflict('COUNT_CLOSED', 'This count is already finished.'); return x; };
  /** Each product as counted, against what the stock was at the moment it was last counted. */
  const lines = async (c: Ctx, x: Count) => {
    const m = byProduct(await entriesOf(c.tx, x.id)); if (!m.size) return []; const at = [...m].map(([product_id, l]) => ({ product_id, at: l.at(-1)!.created_at.toISOString() })); const cost = c.has('can_view_cost_margin');
    const now = await rows<Record<string, any>>(c.tx, sql`select p.id, p.name, p.sku, p.unit, coalesce(b.qty_on_hand, 0) as on_hand, coalesce(b.avg_cost, p.cost) as cost, coalesce((select sum(a.qty_delta) from inventory_adjustments a where a.location_id = ${x.location_id} and a.product_id = p.id and a.created_at > j.at), 0) as since, exists (select 1 from inventory_adjustments a where a.location_id = ${x.location_id} and a.product_id = p.id and a.type = 'count' and a.created_at > now() - interval '24 hours') as recent from jsonb_to_recordset(${JSON.stringify(at)}::jsonb) as j(product_id uuid, at timestamptz) join products p on p.id = j.product_id left join inventory_balances b on b.product_id = p.id and b.location_id = ${x.location_id} order by p.name`);
    return now.map((p) => { const l = m.get(p.id)!; const counted = countedQty(l); const expected = Math.round((Number(p.on_hand) - Number(p.since)) * 1000) / 1000; const diff = Math.round((counted - expected) * 1000) / 1000; return { id: p.id, product_id: p.id, name: p.name, sku: p.sku, unit: p.unit, counted, expected, diff, on_hand: Number(p.on_hand), recent: p.recent, by: [...new Set(l.map((e) => e.by).filter(Boolean))].join(', '), ...(cost ? { value: Math.round(diff * Number(p.cost)) } : {}) }; });
  };
  tenantRoute(app, 'GET', '/stock-counts', { ...I, query: z.object({ location_id: zId }) }, async (c, r) => { await getLocation(c, r.query.location_id); return rows(c.tx, sql`select x.id, x.name, x.status, x.created_at, x.closed_at, x.result, u.name as by, (select count(distinct product_id) from stock_count_entries e where e.count_id = x.id)::int as products from stock_counts x left join users u on u.id = x.created_by where x.location_id = ${r.query.location_id} order by x.created_at desc limit 100`); });
  tenantRoute(app, 'POST', '/stock-counts', { ...I, body: z.object({ location_id: zId, name: z.string().trim().min(1).max(100) }) }, async (c, r) => { await getLocation(c, r.body.location_id); const [x] = await c.tx.insert(s.stock_counts).values({ ...r.body, tenant_id: c.tenantId, token: randomToken(24), created_by: c.user.id }).returning(); return x; });
  tenantRoute(app, 'GET', '/stock-counts/:id', I, async (c, r) => { const x = await one(c, r.params.id); const { token, ...rest } = x; return { ...rest, link: live(x) ? `${c.tenantId}.${token}` : null, lines: x.status === 'open' ? await lines(c, x) : [] }; });
  tenantRoute(app, 'POST', '/stock-counts/:id/entry', { ...I, body: countEntrySchema }, async (c, r) => { const x = await open(c, r.params.id); const out = await addEntry(c.tx, x, r.body, c.user.name); told(c, x.id); return out; });
  tenantRoute(app, 'POST', '/stock-counts/:id/drop', { ...I, body: z.object({ product_id: zId }) }, async (c, r) => { const x = await open(c, r.params.id); await c.tx.delete(s.stock_count_entries).where(and(eq(s.stock_count_entries.count_id, x.id), eq(s.stock_count_entries.product_id, r.body.product_id))); told(c, x.id); });
  tenantRoute(app, 'POST', '/stock-counts/:id/cancel', I, async (c, r) => { const x = await open(c, r.params.id); await c.tx.update(s.stock_counts).set({ status: 'cancelled', closed_at: new Date(), closed_by: c.user.id }).where(eq(s.stock_counts.id, x.id)); told(c, x.id); });
  /** Puts the counted stock in the books. A product counted earlier today is left alone: a second count needs a supervisor, one product at a time. */
  tenantRoute(app, 'POST', '/stock-counts/:id/use', I, async (c, r) => {
    const x = await open(c, r.params.id); const first = await lines(c, x); if (!first.length) throw badRequest('NOTHING_COUNTED', 'Nothing was counted yet.'); await lockBalances(c, x.location_id, first.map((l) => l.product_id)); const list = await lines(c, x); // read again under the lock, so a sale in between cannot be lost
    const skipped = list.filter((l) => l.recent); let changed = 0; for (const l of list.filter((y) => !y.recent)) { await countStock(c, { location_id: x.location_id, product_id: l.product_id, counted_qty: Math.max(0, Math.round((l.on_hand + l.diff) * 1000) / 1000), reason: `Count: ${x.name}` }); if (l.diff) changed++; }
    const result = { products: list.length - skipped.length, changed, skipped: skipped.map((l) => ({ name: l.name, counted: l.counted })) }; await c.tx.update(s.stock_counts).set({ status: 'used', closed_at: new Date(), closed_by: c.user.id, result }).where(eq(s.stock_counts.id, x.id));
    await audit(c, 'stock_count_used', { entity: 'stock_count', entity_id: x.id, location_id: x.location_id, detail: { name: x.name, products: result.products, changed } }); told(c, x.id); return result;
  });

  /* ---- what a phone may do ---- */
  const phone = <T,>(raw: string, f: (tx: Tx, x: Count) => Promise<T>): Promise<T> => { const [tid, token] = raw.split('.'); if (!z.uuid().safeParse(tid).success || !token) throw notFound('Count'); return withTenant(tid, async (tx) => { const [x] = await tx.select().from(s.stock_counts).where(eq(s.stock_counts.token, token)); const [t] = await tx.select().from(s.tenants).where(eq(s.tenants.id, tid)); if (!x || !t || t.account_status === 'suspended') throw notFound('Count'); if (!live(x)) throw conflict('COUNT_CLOSED', 'This count is finished. Ask for a new code.'); return f(tx, x); }); };
  type P = FastifyRequest<{ Params: { token: string } }>; const rl = { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } };
  app.get('/api/public/count/:token', rl, (req) => phone((req as P).params.token, async (tx, x) => {
    const [l] = await tx.select().from(s.locations).where(eq(s.locations.id, x.location_id)); const products = await tx.select({ id: s.products.id, name: s.products.name, sku: s.products.sku, unit: s.products.unit }).from(s.products).where(and(isNull(s.products.archived_at), eq(s.products.track_inventory, true), eq(s.products.is_serialized, false))).orderBy(asc(s.products.name));
    const codes = await tx.select({ product_id: s.product_barcodes.product_id, barcode: s.product_barcodes.barcode, pack_qty: s.product_barcodes.pack_qty }).from(s.product_barcodes); const counted = [...byProduct(await entriesOf(tx, x.id))].map(([product_id, e]) => ({ product_id, qty: countedQty(e), at: e.at(-1)!.created_at })).sort((a, b) => b.at.getTime() - a.at.getTime());
    return { name: x.name, location: l.name, products, codes, counted };
  }));
  app.post('/api/public/count/:token', rl, async (req) => { const b = countEntrySchema.parse(req.body); let tid = '', id = ''; const out = await phone((req as P).params.token, (tx, x) => { tid = x.tenant_id; id = x.id; return addEntry(tx, x, b, b.by); }); emitTenant(tid, 'count', { id }); return out; });
}
