import type { FastifyInstance } from 'fastify';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { invoiceColumnsSchema, invoiceCountSchema, invoiceSaveSchema, lineAmount, lineUnits, scanWordsSchema, zId, type InvoiceLine } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { layoutFrom, readInvoice } from '../lib/invoiceread.js';
import { emitTenant } from '../lib/realtime.js';
import { getLocation, type Location } from '../services/common.js';
import { catalog, current, duplicate, expect, getInvoice, linksOf, markup, matchLines, mayChange, problems, receive, refuse, rememberPicks, search } from '../services/invoices.js';

const cents = (n: number | null) => (n === null ? null : Math.round(n * 1_000_000) / 10_000); // the file has whole units, the POS counts cents
const told = (c: Ctx, id: string) => c.after(() => emitTenant(c.tenantId, 'invoice', { id }));
/** One unit of the invoice's currency in the store's own. Locations keep it the other way round. */
function rateOf(l: Location, code: string) { if (code === l.primary_currency) return 1; const x = l.secondary_currencies.find((y) => y.code === code); if (!x?.rate) throw badRequest('CURRENCY', `${l.name} has no exchange rate for ${code}. Add it in Settings.`); return Math.round((1 / x.rate) * 1e8) / 1e8; }
async function supplier(c: Ctx, id: string | null) { if (!id) return null; const [x] = await c.tx.select().from(s.suppliers).where(eq(s.suppliers.id, id)); if (!x) throw badRequest('NO_SUPPLIER', 'That supplier was not found.'); return x; }
async function detail(c: Ctx, id: string) {
  const x = await getInvoice(c, id); await getLocation(c, x.location_id); const cat = await catalog(c, x.location_id); const cost = c.has('can_manage_warehouse') || c.has('can_view_cost_margin');
  const [n] = await rows(c.tx, sql`select (select name from suppliers where id = ${x.supplier_id}::uuid) as supplier, (select name from locations where id = ${x.location_id}::uuid) as location, (select number from purchase_orders where id = ${x.po_id}::uuid) as po, (select name from users where id = ${x.created_by}::uuid) as creator, (select name from users where id = ${x.counted_by}::uuid) as counter, (select name from users where id = ${x.received_by}::uuid) as receiver, (select status from pending_price_batches where id = ${x.price_batch_id}::uuid) as price_status`);
  return { ...x, ...n, ...(cost ? {} : { subtotal: null }), lines: x.lines.map((l) => ({ ...l, ...(cost ? {} : { unit_cost: null, total: null }), match: l.action === 'match' || x.status === 'received' ? current(c, cat, l) : null, suggestions: [] })), markup: cost ? markup(cat, x.supplier_id) : null, duplicate: x.status === 'draft' ? await duplicate(c, x.supplier_id, x.number, x.id) : null, second_person: !c.auth.role.is_super_admin && (x.created_by === c.user.id || x.counted_by === c.user.id) };
}
export async function invoiceRoutes(app: FastifyInstance) {
  const W = { perm: 'can_manage_warehouse' as const, module: 'warehouse' as const }; const COUNT = { perm: ['can_manage_warehouse' as const, 'can_manage_inventory' as const], module: 'warehouse' as const };
  tenantRoute(app, 'GET', '/supplier-invoices', { ...COUNT, query: z.object({ location_id: zId }) }, async (c, r) => {
    await getLocation(c, r.query.location_id); const all = c.has('can_manage_warehouse'); // people who only count see what there is to count
    return (await c.tx.select({ x: s.supplier_invoices, supplier: s.suppliers.name }).from(s.supplier_invoices).leftJoin(s.suppliers, eq(s.suppliers.id, s.supplier_invoices.supplier_id)).where(and(eq(s.supplier_invoices.location_id, r.query.location_id), all ? undefined : inArray(s.supplier_invoices.status, ['counting', 'counted', 'received']))).orderBy(sql`case ${s.supplier_invoices.status} when 'counted' then 0 when 'counting' then 1 when 'draft' then 2 else 3 end`, sql`${s.supplier_invoices.created_at} desc`).limit(300))
      .map(({ x: { lines, ...x }, supplier }) => { const used = lines.filter((l) => l.action !== 'skip'); return { ...x, supplier, lines: used.length, new_products: used.filter((l) => l.action === 'new').length, units: Math.round(used.reduce((a, l) => a + lineUnits(l), 0) * 1000) / 1000, ...(all || c.has('can_view_cost_margin') ? { value: Math.round(used.reduce((a, l) => a + lineAmount(l), 0)) } : { subtotal: undefined }) }; });
  });
  /** Reads a file and proposes what each line is. Nothing is saved. */
  tenantRoute(app, 'POST', '/supplier-invoices/read', { ...W, bodyLimit: 8 * 1024 * 1024, body: z.object({ location_id: zId, supplier_id: zId.nullable().default(null), file_name: z.string().max(200).default(''), data: z.string().max(7_500_000).default(''), /** words the browser read from a scan or a photo */ words: scanWordsSchema.nullable().default(null), columns: invoiceColumnsSchema.nullable().default(null) }) }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); const bytes = Buffer.from(b.data, 'base64'); const typed = b.columns ? layoutFrom(b.columns) : {}; const read = (l: Parameters<typeof readInvoice>[2]) => readInvoice(bytes, b.file_name, l, b.words ?? undefined); let who = await supplier(c, b.supplier_id); let doc = await read({ ...who?.invoice_columns, ...typed });
    if (!who) { // the longest supplier name printed at the top of the invoice
      const top = ` ${doc.top.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `; who = (await c.tx.select().from(s.suppliers).where(sql`${s.suppliers.archived_at} is null`)).filter((x) => { const n = x.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); return n.length >= 3 && top.includes(` ${n} `); }).sort((x, y) => y.name.length - x.name.length)[0] ?? null;
      if (who && Object.keys(who.invoice_columns).length) doc = await read({ ...who.invoice_columns, ...typed });
    }
    const cat = await catalog(c, b.location_id); const lines = matchLines(c, cat, doc.lines.map((l) => ({ ...l, unit_cost: cents(l.unit_cost), total: cents(l.total) })), await linksOf(c, who?.id ?? null), who?.id ?? null);
    return { supplier_id: who?.id ?? null, number: doc.number, invoice_date: doc.date, subtotal: cents(doc.subtotal), notes: doc.notes, columns: doc.columns, remembered: Object.keys(who?.invoice_columns ?? {}).length > 0, lines, markup: markup(cat, who?.id ?? null), duplicate: await duplicate(c, who?.id ?? null, doc.number) };
  });
  /** The same matching for lines typed by hand, or after choosing another supplier. */
  tenantRoute(app, 'POST', '/supplier-invoices/match', { ...W, body: z.object({ location_id: zId, supplier_id: zId.nullable().default(null), lines: z.array(z.object({ qty: z.number().finite(), pack: z.number().int().min(1).max(1000).nullable().default(null), um: z.string().max(20).default(''), cost_per: z.enum(['pack', 'unit']).nullable().default(null), code: z.string().max(60).default(''), design: z.string().max(40).default(''), barcode: z.string().max(20).default(''), description: z.string().max(300).default(''), unit_cost: z.number().finite().nullable().default(null), total: z.number().finite().nullable().default(null), checks: z.array(z.string().max(300)).max(6).default([]) })).max(500) }) }, async (c, r) => { await getLocation(c, r.body.location_id); await supplier(c, r.body.supplier_id); const cat = await catalog(c, r.body.location_id); return { lines: matchLines(c, cat, r.body.lines, await linksOf(c, r.body.supplier_id), r.body.supplier_id), markup: markup(cat, r.body.supplier_id) }; });
  tenantRoute(app, 'GET', '/supplier-invoices/search', { ...W, query: z.object({ location_id: zId, q: z.string().max(100) }) }, async (c, r) => { await getLocation(c, r.query.location_id); return search(c, await catalog(c, r.query.location_id), r.query.q); });
  tenantRoute(app, 'GET', '/supplier-invoices/orders', { ...W, query: z.object({ location_id: zId, supplier_id: zId }) }, (c, r) => c.tx.select({ id: s.purchase_orders.id, number: s.purchase_orders.number, created_at: s.purchase_orders.created_at }).from(s.purchase_orders).where(and(eq(s.purchase_orders.location_id, r.query.location_id), eq(s.purchase_orders.supplier_id, r.query.supplier_id), inArray(s.purchase_orders.status, ['ordered', 'partial']))).orderBy(asc(s.purchase_orders.created_at)));
  tenantRoute(app, 'GET', '/supplier-invoices/:id', COUNT, (c, r) => detail(c, r.params.id));

  const save = async (c: Ctx, b: z.output<typeof invoiceSaveSchema>, id?: string) => {
    const old = id ? await getInvoice(c, id, true) : null; if (old) { expect(old, 'draft'); if (old.location_id !== b.location_id) throw badRequest('LOCATION', 'An invoice stays at the location it was started for.'); }
    const loc = await getLocation(c, b.location_id); const who = await supplier(c, b.supplier_id); const currency = b.currency ?? loc.primary_currency; const { remember_columns, send, ...v } = b; let cat; const lines: InvoiceLine[] = b.lines;
    if (b.po_id) { const [po] = await c.tx.select().from(s.purchase_orders).where(eq(s.purchase_orders.id, b.po_id)); if (!po || po.location_id !== b.location_id || po.supplier_id !== b.supplier_id) throw badRequest('PO_MISMATCH', 'That purchase order is for another supplier or location.'); }
    if (send) {
      const errs = []; if (!who) errs.push('Pick the supplier.'); if (!b.number) errs.push('Enter the invoice number.'); cat = await catalog(c, b.location_id); errs.push(...problems(cat, lines));
      const same = await duplicate(c, b.supplier_id, b.number, id); if (same) errs.push(`Invoice ${b.number} from ${who!.name} is already here (${same.created_at.toISOString().slice(0, 10)}). The same invoice cannot be received twice.`); refuse(errs); mayChange(c, lines);
    }
    const set = { ...v, currency, rate: rateOf(loc, currency), lines, status: send ? 'counting' : 'draft', updated_at: new Date(), ...(send ? { note_back: '' } : {}) };
    const [x] = old ? await c.tx.update(s.supplier_invoices).set(set).where(eq(s.supplier_invoices.id, old.id)).returning() : await c.tx.insert(s.supplier_invoices).values({ ...set, tenant_id: c.tenantId, created_by: c.user.id }).returning();
    if (who) { if (remember_columns?.length) await c.tx.update(s.suppliers).set({ invoice_columns: layoutFrom(remember_columns) }).where(eq(s.suppliers.id, who.id)); await rememberPicks(c, who.id, lines); }
    if (send) await audit(c, 'invoice_sent_to_count', { entity: 'supplier_invoice', entity_id: x.id, location_id: x.location_id, detail: { number: x.number, supplier: who!.name } }); told(c, x.id); return detail(c, x.id);
  };
  tenantRoute(app, 'POST', '/supplier-invoices', { ...W, bodyLimit: 4 * 1024 * 1024, body: invoiceSaveSchema }, (c, r) => save(c, r.body));
  tenantRoute(app, 'PUT', '/supplier-invoices/:id', { ...W, bodyLimit: 4 * 1024 * 1024, body: invoiceSaveSchema }, (c, r) => save(c, r.body, r.params.id));
  tenantRoute(app, 'POST', '/supplier-invoices/:id/count', { ...COUNT, body: invoiceCountSchema }, async (c, r) => {
    const x = await getInvoice(c, r.params.id, true); expect(x, 'counting'); await getLocation(c, x.location_id); const b = r.body; if (b.lines.length !== x.lines.length) throw badRequest('COUNT_ALL', 'Enter a count for every line. Use 0 for what is missing.');
    const lines = x.lines.map((l, i): InvoiceLine => {
      const n = b.lines[i]; if (l.action === 'skip') return l; if (!l.sizes) return { ...l, got: n.got, serials: n.serials }; if (n.sizes?.length !== l.sizes.length) throw badRequest('COUNT_ALL', `Line ${i + 1}: enter a count for every size.`);
      const sizes = l.sizes.map((z, k) => ({ ...z, got: n.sizes![k].got, serials: n.sizes![k].serials })); return { ...l, sizes, got: Math.round(sizes.reduce((a, z) => a + z.got, 0) * 1000) / 1000 };
    });
    if (!lines.some((l) => l.action !== 'skip' && l.got)) throw badRequest('NOTHING_COUNTED', 'Nothing was counted. If nothing arrived, send the invoice back.');
    const wrong = lines.filter((l) => l.action !== 'skip' && l.got !== lineUnits(l)).length; await c.tx.update(s.supplier_invoices).set({ lines, status: 'counted', counted_by: c.user.id, counted_at: new Date(), count_note: b.note, updated_at: new Date() }).where(eq(s.supplier_invoices.id, x.id));
    await audit(c, 'invoice_counted', { entity: 'supplier_invoice', entity_id: x.id, location_id: x.location_id, detail: { number: x.number, differences: wrong } }); told(c, x.id); return detail(c, x.id);
  });
  tenantRoute(app, 'POST', '/supplier-invoices/:id/send-back', { ...COUNT, body: z.object({ note: z.string().trim().min(3, 'Say what is wrong').max(500) }) }, async (c, r) => {
    const x = await getInvoice(c, r.params.id, true); expect(x, 'counting', 'counted'); await getLocation(c, x.location_id); await c.tx.update(s.supplier_invoices).set({ status: 'draft', note_back: r.body.note, counted_by: null, counted_at: null, updated_at: new Date() }).where(eq(s.supplier_invoices.id, x.id));
    await audit(c, 'invoice_sent_back', { entity: 'supplier_invoice', entity_id: x.id, location_id: x.location_id, detail: { number: x.number, note: r.body.note } }); told(c, x.id); return detail(c, x.id);
  });
  tenantRoute(app, 'POST', '/supplier-invoices/:id/receive', W, async (c, r) => { const x = await getInvoice(c, r.params.id, true); await getLocation(c, x.location_id); const { invoice, ...out } = await receive(c, x); told(c, x.id); return { ...out, id: invoice.id }; });
  tenantRoute(app, 'POST', '/supplier-invoices/:id/cancel', W, async (c, r) => { const x = await getInvoice(c, r.params.id, true); expect(x, 'draft', 'counting', 'counted'); await getLocation(c, x.location_id); await c.tx.update(s.supplier_invoices).set({ status: 'cancelled', updated_at: new Date() }).where(eq(s.supplier_invoices.id, x.id)); await audit(c, 'invoice_cancelled', { entity: 'supplier_invoice', entity_id: x.id, location_id: x.location_id, detail: { number: x.number } }); told(c, x.id); });
}
