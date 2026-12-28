import { and, eq, ne, sql } from 'drizzle-orm';
import { INVOICE_STATUS, costPer, invoiceLineSchema, lineCost, lineUnits, productSchema, roundHalfUp, sizeUnits, unitOf, type InvoiceLine, type InvoiceStatus } from '@pos/shared';
import type { z } from 'zod';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { audit, type Ctx } from '../lib/http.js';
import { isBarcode, type RawLine } from '../lib/invoiceread.js';
import { emitTenant } from '../lib/realtime.js';
import { createProduct } from '../routes/catalog.js';
import { docNumber } from './common.js';
import { billFor } from './books.js';
import { moveSerials, moveStock, type Batch } from './stock.js';

/*
 * Supplier invoices. Each line is received into a product already in the store, becomes a new product, or is skipped.
 * draft -> counting (someone counts what arrived) -> counted -> received. Receiving is one transaction: all of it happens, or none.
 *
 * A line is matched, in this order: what was remembered for this supplier's item code, the barcode, the SKU, then the item code at the
 * start of a product's name ("067-NAVY" is "067-NAVY (Crewneck)" with its sizes). Only a single candidate is used; several are offered
 * to pick from, and the pick is remembered. A name that is merely alike is only ever a suggestion.
 */
type Invoice = typeof s.supplier_invoices.$inferSelect;
type LineIn = z.output<typeof invoiceLineSchema>;
interface P { id: string; name: string; sku: string; price: number; cost: number; supplier_id: string | null; category_id: string | null; variant_group: string | null; variant_options: Record<string, string>; track_inventory: boolean; is_serialized: boolean; image_id: string | null; archived: boolean; unit: string; on_hand: number; codes: { barcode: string; pack_qty: number }[] }
interface Family { group: string | null; name: string; items: P[]; tokens: string[] }
export interface Found { product_id: string | null; group: string | null; name: string; sku: string; price: number | null; cost?: number | null; image_id: string | null; on_hand: number; unit: string; tracked: boolean; serialized: boolean; sizes: { product_id: string; size: string; sku: string; serialized: boolean }[] | null; by?: string; why?: string }
export type Matched = InvoiceLine & { match: Found | null; suggestions: Found[] };

const key = (x: unknown) => String(x ?? '').toLowerCase().normalize('NFD').replace(/[^\p{L}\p{N}]/gu, ''); const low = (x: string) => x.trim().toLowerCase().replace(/\s+/g, ' ');
const digits = (x: string) => x.replace(/\D/g, '').replace(/^0+/, ''); const codeKey = (code: string, design = '') => (key(design) ? `${key(code)}#${key(design)}` : key(code));
/** The most common value. */
const common = <T,>(list: T[]): T | null => { const n = new Map<T, number>(); for (const x of list) if (x !== null && x !== undefined) n.set(x, (n.get(x) ?? 0) + 1); return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; };
const sizeOf = (p: P) => Object.values(p.variant_options).filter(Boolean).join(' / ') || p.name;
const SIZES = ['xxs', 'xs', 's', 'm', 'l', 'xl', 'xxl', '2xl', 'xxxl', '3xl', '4xl', '5xl']; const rank = (x: string) => { const i = SIZES.indexOf(x.toLowerCase()); return i < 0 ? 99 : i; };

/* Item codes are compared word by word, so "BUTTER" is not "BUTTERCUP", and "SALT & PEPPER" is "SALT N PEPPER". */
const tokens = (x: string) => x.toUpperCase().replace(/&/g, ' ').split(/[^\p{L}\p{N}]+/u).filter((t) => t && t !== 'AND' && t !== 'N'); const head = (name: string) => name.split(/\s+\(|\s+-\s+/)[0];
const SALE = /^(SALE|CLEARANCE|CLR|CLEAR|OLD|DISC|DISCONTINUED|OUTLET|DAMAGED|DMG)$/;
/** The words after the code in a name, or null if the name does not start with it. */
function rest(code: string[], name: string[]): string[] | null { const want = code.join(''); let got = ''; for (let i = 0; i < name.length; i++) { got += name[i]; if (got === want) return name.slice(i + 1); if (!want.startsWith(got)) return null; } return null; }
const bag = (x: string) => new Set(low(x).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !['the', 'and', 'for', 'with', 'of', 'pk', 'ea', 'pc'].includes(w)));
const alike = (a: Set<string>, b: Set<string>) => { let n = 0; for (const w of a) if (b.has(w)) n++; return n ? n / (a.size + b.size - n) : 0; };

/** The whole product list, ready to be searched by code. */
export async function catalog(c: Ctx, location_id: string) {
  const all = await rows<P>(c.tx, sql`select p.id, p.name, p.sku, coalesce(l.price_override, p.price) as price, p.cost, p.supplier_id, p.category_id, p.variant_group, p.variant_options, p.track_inventory, p.is_serialized, p.image_id, p.archived_at is not null as archived, p.unit, coalesce(b.qty_on_hand, 0) as on_hand,
    coalesce((select json_agg(json_build_object('barcode', x.barcode, 'pack_qty', x.pack_qty)) from product_barcodes x where x.product_id = p.id), '[]'::json) as codes
    from products p left join location_product_settings l on l.product_id = p.id and l.location_id = ${location_id} left join inventory_balances b on b.product_id = p.id and b.location_id = ${location_id} where not p.is_open_price order by p.name`);
  for (const p of all) { p.price = Number(p.price); p.cost = Number(p.cost); p.on_hand = Number(p.on_hand); }
  const live = all.filter((p) => !p.archived); const byBarcode = new Map<string, { p: P; pack: number }[]>(); const bySku = new Map<string, P[]>(); const families = new Map<string, Family>(); const byHead = new Map<string, Family[]>();
  const put = <V,>(m: Map<string, V[]>, k: string, v: V) => { if (k) m.set(k, [...(m.get(k) ?? []), v]); };
  for (const p of live) {
    for (const x of p.codes) if (digits(x.barcode).length >= 6) put(byBarcode, digits(x.barcode), { p, pack: Number(x.pack_qty) || 1 }); put(bySku, key(p.sku), p); if (/^\d{8,14}$/.test(p.sku) && !p.codes.some((x) => digits(x.barcode) === digits(p.sku))) put(byBarcode, digits(p.sku), { p, pack: 1 });
    const k = p.variant_group ? `g:${p.variant_group}` : p.id; const f = families.get(k) ?? { group: p.variant_group, name: p.variant_group ?? p.name, items: [], tokens: [] }; f.items.push(p); families.set(k, f);
  }
  for (const f of families.values()) { f.items.sort((a, b) => rank(sizeOf(a)) - rank(sizeOf(b)) || sizeOf(a).localeCompare(sizeOf(b), undefined, { numeric: true })); f.tokens = tokens(head(f.name)); put(byHead, f.tokens[0] ?? '', f); }
  // Removed products still own their codes, so a new product cannot take them.
  const owner = new Map<string, P>(); for (const p of [...all].sort((a, b) => Number(b.archived) - Number(a.archived))) { owner.set(`s:${key(p.sku)}`, p); for (const x of p.codes) owner.set(`b:${digits(x.barcode)}`, p); }
  return { live, byId: new Map(live.map((p) => [p.id, p])), byBarcode, bySku, families, byHead, bags: new Map(live.map((p) => [p.id, bag(p.name)])), owner, names: new Map([...families.values()].map((f) => [low(f.name), f])) };
}
export type Catalog = Awaited<ReturnType<typeof catalog>>;
const seesCost = (c: Ctx) => c.has('can_view_cost_margin') || c.has('can_manage_warehouse');
function show(c: Ctx, f: Family, only?: P): Found {
  const list = only ? [only] : f.items; const sized = !only && f.group !== null; const p = list[0];
  return { product_id: sized ? null : p.id, group: sized ? f.group : null, name: sized ? f.name : p.name, sku: sized ? '' : p.sku, price: common(list.map((x) => x.price)), ...(seesCost(c) ? { cost: common(list.map((x) => x.cost)) } : {}), image_id: list.find((x) => x.image_id)?.image_id ?? null, on_hand: list.reduce((a, x) => a + x.on_hand, 0), unit: p.unit, tracked: list.every((x) => x.track_inventory), serialized: list.some((x) => x.is_serialized), sizes: sized ? list.map((x) => ({ product_id: x.id, size: sizeOf(x), sku: x.sku, serialized: x.is_serialized })) : null };
}
const familyOf = (cat: Catalog, p: P) => cat.families.get(p.variant_group ? `g:${p.variant_group}` : p.id)!;
const one = (c: Ctx, cat: Catalog, p: P) => show(c, familyOf(cat, p), p);
/** The product a saved line points at, as it is now. */
export const current = (c: Ctx, cat: Catalog, l: Pick<InvoiceLine, 'product_id' | 'group'>): Found | null => { if (l.group !== null) { const f = cat.families.get(`g:${l.group}`); return f ? show(c, f) : null; } const p = l.product_id ? cat.byId.get(l.product_id) : undefined; return p ? one(c, cat, p) : null; };
export function search(c: Ctx, cat: Catalog, q: string): Found[] {
  const want = low(q); const words = want.split(' '); const k = key(q); if (k.length < 2) return []; const hits: [number, Family][] = [];
  for (const f of cat.families.values()) { const codes = f.items.flatMap((p) => [p.sku, ...p.codes.map((x) => x.barcode)]); const exact = codes.some((x) => key(x) === k); const text = low(`${f.name} ${f.items.length < 40 ? f.items.map((p) => p.name).join(' ') : ''} ${codes.join(' ')}`); if (exact || words.every((w) => text.includes(w))) hits.push([exact ? 0 : low(f.name).startsWith(want) ? 1 : 2, f]); }
  return hits.sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).slice(0, 20).map(([, f]) => show(c, f));
}

/* ---- matching ---- */
type Links = Map<string, { product_id: string | null; variant_group: string | null; pack: number | null }>;
export const linksOf = async (c: Ctx, supplier_id: string | null): Promise<Links> => new Map(supplier_id ? (await c.tx.select().from(s.supplier_item_codes).where(eq(s.supplier_item_codes.supplier_id, supplier_id))).map((x) => [x.code, x]) : []);
async function remember(c: Ctx, supplier_id: string, list: { code: string; design: string; product_id: string | null; group: string | null; pack: number; um: string; pack_known: boolean }[]) {
  const unique = new Map(list.filter((l) => key(l.code) && (l.product_id || l.group)).map((l) => [codeKey(l.code, l.design), l])); if (!unique.size) return;
  await c.tx.insert(s.supplier_item_codes).values([...unique].map(([code, l]) => ({ tenant_id: c.tenantId, supplier_id, code, product_id: l.group ? null : l.product_id, variant_group: l.group, pack: l.pack_known !== false && (l.pack > 1 || unitOf(l.um)?.size === null) ? l.pack : null }))).onConflictDoUpdate({ target: [s.supplier_item_codes.tenant_id, s.supplier_item_codes.supplier_id, s.supplier_item_codes.code], set: { product_id: sql`excluded.product_id`, variant_group: sql`excluded.variant_group`, pack: sql`coalesce(excluded.pack, ${s.supplier_item_codes.pack})`, updated_at: new Date() } });
}
/** Products whose name starts with the item code, best first. */
function styles(cat: Catalog, code: string) {
  const want = tokens(code); if (!want.length) return []; const out: { f: Family; kind: number; slot: number }[] = [];
  for (const f of cat.byHead.get(want[0]) ?? []) { const r = rest(want, f.tokens); if (r) out.push({ f, kind: !r.length ? 0 : r.length === 1 && /^\d{1,2}$/.test(r[0]) ? 1 : r.some((t) => SALE.test(t)) ? 3 : 2, slot: !r.length ? 1 : r.length === 1 && /^\d{1,2}$/.test(r[0]) ? Number(r[0]) : 0 }); }
  return out.sort((a, b) => a.kind - b.kind || a.slot - b.slot);
}
type Raw = Pick<RawLine, 'code' | 'design' | 'barcode' | 'description'>;
function find(c: Ctx, cat: Catalog, l: Raw, links: Links, supplier_id: string | null): { match: Found | null; pack?: number; suggestions: Found[]; next?: number; style?: boolean } {
  const pick = <T,>(list: T[] | undefined, p: (x: T) => P) => { if (!list || list.length < 2) return list?.[0]; const own = list.filter((x) => supplier_id && p(x).supplier_id === supplier_id); return own.length === 1 ? own[0] : undefined; };
  const k = key(l.code); const kept = k ? links.get(codeKey(l.code, l.design)) : undefined; const hit = kept && current(c, cat, { product_id: kept.product_id, group: kept.variant_group }); if (hit) return { match: { ...hit, by: 'remembered from an earlier invoice' }, pack: kept.pack ?? undefined, suggestions: [] };
  const bar = digits(l.barcode); if (bar.length >= 6) { const x = pick(cat.byBarcode.get(bar), (y) => y.p); if (x) return { match: { ...one(c, cat, x.p), by: 'found by barcode' }, pack: x.pack > 1 && Number.isInteger(x.pack) ? x.pack : undefined, suggestions: [] }; }
  if (k) { const x = pick(cat.bySku.get(k), (y) => y); if (x) return { match: { ...one(c, cat, x), by: 'found by SKU' }, suggestions: [] }; }
  const near = k ? styles(cat, l.code) : [];
  if (near.length) {
    // A product already received for another design of this code belongs to that design.
    const taken = new Map([...links].filter(([x]) => x.startsWith(`${k}#`)).map(([x, v]) => [v.variant_group ?? v.product_id, x.slice(k.length + 1)])); const id = (f: Family) => f.group ?? f.items[0].id; const mine = key(l.design);
    const real = near.filter((x) => x.kind !== 3); const free = real.filter((x) => !(mine && taken.has(id(x.f)) && taken.get(id(x.f)) !== mine)); const next = Math.max(1, ...near.map((x) => x.slot)) + 1;
    const offer = near.slice(0, 8).map((x) => ({ ...show(c, x.f), why: x.kind === 3 ? 'a sale copy' : taken.has(id(x.f)) ? `design ${taken.get(id(x.f))} on an earlier invoice` : x.kind === 1 ? `design version ${x.slot}` : 'its name starts with the item code' }));
    if (free.length === 1) return { match: { ...show(c, free[0].f), by: 'found by the item code in its name' }, suggestions: offer.filter((x) => (x.group ?? x.product_id) !== id(free[0].f)), next, style: true };
    return { match: null, suggestions: offer, next, style: true };
  }
  const several = [...new Set([...(cat.byBarcode.get(bar) ?? []).map((x) => x.p), ...((k && cat.bySku.get(k)) || [])])]; if (several.length > 1) return { match: null, suggestions: several.slice(0, 5).map((p) => ({ ...one(c, cat, p), why: 'has the same code' })) };
  const w = bag(l.description); const near2 = cat.live.map((p) => ({ p, n: alike(w, cat.bags.get(p.id)!) })).filter((x) => x.n >= 0.34).sort((a, b) => b.n - a.n).slice(0, 3); return { match: null, suggestions: near2.map(({ p, n }) => ({ ...one(c, cat, p), why: `name is ${Math.round(n * 100)}% alike` })) };
}
/** "SEA SALT CANDLE 8OZ" becomes "Sea Salt Candle 8oz". Names in mixed case stay as they are. */
const tidy = (x: string) => { const t = x.replace(/\s+/g, ' ').trim(); return (/\p{Ll}/u.test(t) ? t : t.toLowerCase().replace(/(^|[\s(/-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase())).slice(0, 200); };
/** What a new product would be. Clothing takes the sizes, category and price of the same style in another colour. */
function fresh(cat: Catalog, l: Raw, supplier_id: string | null, next = 0): Pick<InvoiceLine, 'fresh' | 'sizes'> {
  const barcode = isBarcode(l.barcode) && !cat.owner.has(`b:${digits(l.barcode)}`) ? l.barcode : ''; const f = { name: tidy(l.description || l.code), sku: l.code && !cat.owner.has(`s:${key(l.code)}`) ? l.code : '', barcode, price: null as number | null, category_id: null as string | null }; const want = tokens(l.code); if (!want.length || barcode) return { fresh: f, sizes: null };
  const good = (x: Family) => x.group !== null && !x.tokens.some((t) => SALE.test(t)); const code = `${l.code.replace(/\s+/g, ' ').trim()}${next > 1 ? ` ${next}` : ''}`; const blank = (x: Family) => x.items.map((p) => ({ product_id: null, size: sizeOf(p), qty: null }));
  const [sister] = want.length > 1 || next ? (cat.byHead.get(want[0]) ?? []).filter(good).sort((a, b) => Number(!rest(want, a.tokens)) - Number(!rest(want, b.tokens)) || b.items.length - a.items.length) : [];
  if (sister) return { fresh: { ...f, sku: cat.owner.has(`s:${key(code)}`) ? '' : code, name: `${code} ${sister.name.slice(head(sister.name).length).trim()}`.trim().slice(0, 100), category_id: sister.items[0].category_id, price: common(sister.items.map((p) => p.price)) }, sizes: blank(sister) };
  // No sister: this supplier's usual sizes, when most of what they sell here has sizes.
  const own = supplier_id ? [...cat.families.values()].filter((x) => x.items[0].supplier_id === supplier_id) : []; const sized = own.filter(good); if (sized.length < 3 || sized.length * 2 < own.length) return { fresh: f, sizes: null };
  const usual = common(sized.map((x) => x.items.map(sizeOf).join('|'))); return { fresh: { ...f, category_id: common(sized.map((x) => x.items[0].category_id)) }, sizes: blank(sized.find((x) => x.items.map(sizeOf).join('|') === usual)!) };
}
/** Lines as read from the file (or typed) become lines with a product, or a proposal for a new one. */
export function matchLines(c: Ctx, cat: Catalog, raw: (Raw & { qty: number; pack?: number | null; um: string; cost_per: 'pack' | 'unit' | null; unit_cost: number | null; total: number | null; checks: string[] })[], links: Links, supplier_id: string | null): Matched[] {
  const out = raw.map((l) => {
    const m = find(c, cat, l, links, supplier_id); const pack = l.pack ?? m.pack ?? 1; const pack_known = !!(l.pack ?? m.pack) || unitOf(l.um)?.size !== null; const cost_per = l.cost_per ?? costPer({ ...l, pack }); const n = fresh(cat, l, supplier_id, m.next); const action: InvoiceLine['action'] = l.qty < 0 || (l.total ?? 0) < 0 ? 'skip' : m.match || m.style ? 'match' : 'new';
    return { line: { qty: l.qty, pack, um: l.um, pack_known, cost_per, code: l.code, design: l.design, barcode: l.barcode, description: l.description, unit_cost: l.unit_cost, total: l.total, checks: l.checks, action, product_id: null, group: null, new_price: null, ...n, match: m.match, suggestions: m.suggestions } as Matched, style: m.style };
  });
  // Two designs of one code on the same invoice cannot both be the one product found by its name: a person picks.
  const same = new Map<string, Matched[]>(); for (const { line: l, style } of out) if (style && l.match && !l.match.by?.startsWith('remembered')) { const k = l.match.group ?? l.match.product_id!; same.set(k, [...(same.get(k) ?? []), l]); }
  for (const g of same.values()) if (new Set(g.map((l) => key(l.design))).size > 1) for (const l of g) { l.suggestions = [{ ...l.match!, why: 'its name starts with the item code' }, ...l.suggestions]; l.match = null; l.checks = [...l.checks, `This invoice has another design of ${l.code}. Pick the product for design ${l.design || '(none)'}, or make it a new product.`]; }
  // Clothing suppliers print the same description for every colour, so names that would clash get the item code in front (and the design, if that differs too).
  const clashing = (name: (l: Matched) => string) => { const n = new Map<string, number>(); for (const { line: l } of out) if (l.fresh?.name && !l.match) n.set(low(name(l)), (n.get(low(name(l))) ?? 0) + 1); return (l: Matched) => (n.get(low(name(l))) ?? 0) > 1 || cat.names.has(low(name(l))); };
  const plain = clashing((l) => l.fresh!.name); const coded = (l: Matched) => `${l.code} (${l.fresh!.name})`; const again = clashing(coded);
  const better = out.map(({ line: l }) => (!l.match && l.fresh?.name && l.code && plain(l) && rest(tokens(l.code), tokens(l.fresh.name)) === null ? (again(l) && l.design ? `${l.code} ${l.design} (${l.fresh.name})` : coded(l)).slice(0, 100) : null)); better.forEach((name, i) => { if (name) out[i].line.fresh = { ...out[i].line.fresh!, name }; });
  for (const { line: l } of out) if (l.match) use(l, l.match); return out.map((x) => x.line);
}
function use(l: InvoiceLine, m: Found) { l.product_id = m.product_id; l.group = m.group; l.sizes = m.sizes?.map((x) => ({ product_id: x.product_id, size: x.size, qty: m.sizes!.length === 1 ? lineUnits(l) : null })) ?? null; }
/** This supplier's usual price over cost, to suggest prices for new products. */
export function markup(cat: Catalog, supplier_id: string | null) { const of = (list: P[]) => { const r = list.filter((p) => p.price > 0 && p.cost > 0).map((p) => p.price / p.cost).filter((x) => x >= 1 && x <= 10).sort((a, b) => a - b); return r.length < 3 ? null : Math.round(r[Math.floor(r.length / 2)] * 100) / 100; }; return (supplier_id && of(cat.live.filter((p) => p.supplier_id === supplier_id))) || of(cat.live); }

/* ---- saving and checking ---- */
export async function getInvoice(c: Ctx, id: string, lock = false): Promise<Invoice> { const q = c.tx.select().from(s.supplier_invoices).where(eq(s.supplier_invoices.id, id)); const [x] = await (lock ? q.for('update') : q); if (!x) throw notFound('Invoice'); return x; }
export const expect = (x: Invoice, ...want: InvoiceStatus[]) => { if (!want.includes(x.status as InvoiceStatus)) throw conflict('INVOICE_STATUS', `This invoice is now “${INVOICE_STATUS[x.status as InvoiceStatus]}”. Open it again to see the latest.`); };
export async function duplicate(c: Ctx, supplier_id: string | null, number: string, id?: string) { if (!supplier_id || !number) return null; const [x] = await c.tx.select({ id: s.supplier_invoices.id, status: s.supplier_invoices.status, created_at: s.supplier_invoices.created_at }).from(s.supplier_invoices).where(and(eq(s.supplier_invoices.supplier_id, supplier_id), sql`lower(${s.supplier_invoices.number}) = ${number.toLowerCase()}`, ne(s.supplier_invoices.status, 'cancelled'), id ? ne(s.supplier_invoices.id, id) : undefined)).limit(1); return x ?? null; }
/** Everything that stops this invoice, line by line, against the products as they are now. */
export function problems(cat: Catalog, lines: LineIn[]): string[] {
  const errs: string[] = []; const used = lines.map((l, i) => ({ l, n: i + 1 })).filter((x) => x.l.action !== 'skip'); if (!used.length) errs.push('Every line is skipped, so there is nothing to receive.');
  const skus = new Map<string, number>(); const codes = new Map<string, number>(); const names = new Map<string, number>(); const prices = new Map<string, { price: number; n: number }>();
  for (const { l, n } of used) {
    const at = `Line ${n}${l.code || l.description ? ` (${(l.code || l.description).slice(0, 40)}${l.design ? `, design ${l.design}` : ''})` : ''}`; const units = lineUnits(l); if (l.qty <= 0) errs.push(`${at}: the quantity must be above 0.`); if (l.pack_known === false) errs.push(`${at}: the invoice counts in ${l.um || 'packs'}. Fill in how many units are in one, or 1 if you sell it whole.`); if (l.unit_cost !== null && l.unit_cost < 0) errs.push(`${at}: the cost cannot be below 0.`);
    if (l.sizes) { if (!l.sizes.length) errs.push(`${at}: add the sizes, or turn off “Has sizes”.`); if (l.sizes.some((x) => !x.size)) errs.push(`${at}: every size needs a name.`); if (new Set(l.sizes.map((x) => low(x.size))).size !== l.sizes.length) errs.push(`${at}: a size is listed twice.`); const sum = sizeUnits(l.sizes); if (Math.abs(sum - units) > 0.0005) errs.push(`${at}: say how many of each size came. They add up to ${sum}, and the invoice has ${units}.`); }
    if (l.action === 'match') {
      const f = l.group !== null ? cat.families.get(`g:${l.group}`) : undefined; const p = l.product_id ? cat.byId.get(l.product_id) : undefined; if (l.group !== null ? !f : !p) { errs.push(`${at}: pick the product, or make it a new one.`); continue; }
      const list = f && l.group !== null ? f.items : [p!]; if (l.group !== null && (!l.sizes || l.sizes.some((x) => !list.some((y) => y.id === x.product_id)))) errs.push(`${at}: the sizes of ${l.group} have changed. Pick the product again.`);
      const off = list.find((x) => !x.track_inventory); if (off) errs.push(`${at}: ${off.name} does not track stock. Turn that on for the product, or skip the line.`);
      if (l.new_price !== null) for (const x of list) { const other = prices.get(x.id); if (other && other.price !== l.new_price) { errs.push(`${at}: line ${other.n} gives ${x.name} another new price.`); break; } prices.set(x.id, { price: l.new_price, n }); }
      continue;
    }
    const f = l.fresh; if (!f?.name) { errs.push(`${at}: the new product needs a name.`); continue; } if (f.price === null) errs.push(`${at}: enter a selling price for ${f.name}.`); if (l.sizes && f.name.length > 100) errs.push(`${at}: use a name of up to 100 letters for a product with sizes.`);
    if (cat.names.has(low(f.name))) errs.push(`${at}: ${f.name} is already in the store. Receive it instead, or change the name.`); else if (names.has(low(f.name))) errs.push(`${at}: line ${names.get(low(f.name))} makes a new product with the same name.`); else names.set(low(f.name), n);
    const clash = (k: string, what: string, seen: Map<string, number>) => { const o = cat.owner.get(k); if (o) errs.push(`${at}: ${what} already belongs to ${o.name}${o.archived ? ', which was removed. Restore it on the Products page, or change this' : ''}.`); else if (seen.has(k)) errs.push(`${at}: ${what} is also on line ${seen.get(k)}.`); else seen.set(k, n); };
    if (f.sku) clash(`s:${key(f.sku)}`, `SKU ${f.sku}`, skus); if (f.barcode && !l.sizes) { if (!/^\d{6,14}$/.test(f.barcode)) errs.push(`${at}: a barcode is 6 to 14 digits. Leave it empty if there is none.`); else clash(`b:${digits(f.barcode)}`, `Barcode ${f.barcode}`, codes); }
  }
  return errs;
}
export function mayChange(c: Ctx, lines: LineIn[]) { if (!c.has('can_manage_catalog') && lines.some((l) => l.action === 'new' || (l.action === 'match' && l.new_price !== null))) throw forbidden('FORBIDDEN', 'Your role cannot add products or change prices. Skip those lines, or ask someone who can.'); }
export const refuse = (errs: string[]) => { if (errs.length) throw badRequest('INVOICE_PROBLEMS', errs.length === 1 ? errs[0] : `${errs.length} things need fixing first.`, { problems: errs }); };
export const rememberPicks = (c: Ctx, supplier_id: string, lines: LineIn[]) => remember(c, supplier_id, lines.filter((l) => l.action === 'match'));

/** New products, one purchase order, the stock and the new prices, all or nothing. */
export async function receive(c: Ctx, x: Invoice) {
  expect(x, 'counted'); const owner = c.auth.role.is_super_admin; const lines = x.lines; const supplier_id = x.supplier_id; if (!supplier_id) throw badRequest('NO_SUPPLIER', 'Pick the supplier first.');
  if (!owner && (x.created_by === c.user.id || x.counted_by === c.user.id)) throw forbidden('SECOND_PERSON', `You ${x.created_by === c.user.id ? 'entered' : 'counted'} this invoice, so someone else receives it.`);
  mayChange(c, lines); if (await duplicate(c, supplier_id, x.number, x.id).then((d) => d?.status === 'received')) throw conflict('INVOICE_DUPLICATE', `Invoice ${x.number} from this supplier was already received.`);
  const cat = await catalog(c, x.location_id); refuse(problems(cat, lines)); let made = 0; const links: Parameters<typeof remember>[2] = [];
  const parts = new Map<string, { ordered: number; got: number; worth: number; priced: number; serials: string[]; expires: Batch[] }>();
  const add = (id: string, ordered: number, got: number, cost: number | null, serials: string[] = [], expires_on?: string | null) => { const p = parts.get(id) ?? { ordered: 0, got: 0, worth: 0, priced: 0, serials: [], expires: [] }; if (expires_on && got) p.expires.push({ expires_on, qty: got }); const n = got || ordered; p.ordered += ordered; p.got += got; if (cost !== null) { p.worth += cost * n; p.priced += n; } p.serials.push(...serials); parts.set(id, p); };
  const free = (sku: string) => { let k = sku.slice(0, 60); for (let i = 2; cat.owner.has(`s:${key(k)}`); i++) k = `${sku.slice(0, 56)}-${i}`; cat.owner.set(`s:${key(k)}`, {} as P); return k; };
  for (const l of lines) {
    if (l.action === 'skip') continue; const cost = lineCost(l, x.rate); let product_id = l.product_id; let sizes = l.sizes; let group = l.group;
    if (l.action === 'new') {
      const f = l.fresh!; const base = f.sku || (l.code && !cat.owner.has(`s:${key(l.code)}`) ? l.code : (!l.sizes && f.barcode) || (await docNumber(c, 'P'))); const common = { price: f.price!, cost: roundHalfUp(cost ?? 0), category_id: f.category_id, supplier_id };
      if (sizes) { group = f.name; product_id = null; if (f.sku) cat.owner.set(`s:${key(f.sku)}`, {} as P); for (const z of sizes) { const p = await createProduct(c, productSchema.parse({ ...common, name: `${f.name} ${z.size}`.slice(0, 200), sku: free(`${base.slice(0, 40)}-${z.size.replace(/\s+/g, '')}`), variant_group: f.name, variant_options: { Size: z.size } })); z.product_id = p.id; made++; } }
      else { const p = await createProduct(c, productSchema.parse({ ...common, name: f.name, sku: free(base), ...(f.barcode ? { barcode: f.barcode } : {}) })); product_id = p.id; made++; }
    }
    if (sizes) for (const z of sizes) { if (z.qty || z.got) add(z.product_id!, z.qty ?? 0, z.got ?? 0, cost, z.serials, l.expires_on); } else add(product_id!, lineUnits(l), l.got ?? 0, cost, l.serials, l.expires_on);
    links.push({ pack: l.pack, um: l.um ?? '', pack_known: l.pack_known, code: l.code, design: l.design, product_id, group }); l.product_id = product_id; l.group = group; // from here on the line points at the real product
  }
  /* the purchase order: the one this delivery was ordered on, or a new one that is complete at once */
  let po: typeof s.purchase_orders.$inferSelect | undefined; if (x.po_id) { [po] = await c.tx.select().from(s.purchase_orders).where(eq(s.purchase_orders.id, x.po_id)).for('update'); if (!po || po.location_id !== x.location_id || po.supplier_id !== supplier_id) throw badRequest('PO_MISMATCH', 'That purchase order is for another supplier or location.'); if (!['ordered', 'partial'].includes(po.status)) throw conflict('PO_CLOSED', `Order ${po.number} is already ${po.status}. Send the invoice back and choose another.`); }
  const open = !!po; po ??= (await c.tx.insert(s.purchase_orders).values({ tenant_id: c.tenantId, number: await docNumber(c, 'PO'), supplier_id, location_id: x.location_id, notes: `Invoice ${x.number}`, created_by: x.created_by }).returning())[0];
  const items = new Map((await c.tx.select().from(s.po_items).where(eq(s.po_items.po_id, po.id))).map((i) => [i.product_id, i])); let got = 0;
  for (const [id, p] of [...parts].sort(([a], [b]) => a.localeCompare(b))) {
    const each = p.priced ? p.worth / p.priced : undefined; const unit_cost = each === undefined ? undefined : roundHalfUp(each); const old = items.get(id); const was = cat.byId.get(id);
    if (old) { old.qty_received += p.got; old.qty_ordered = Math.max(old.qty_ordered, old.qty_received + old.qty_cancelled); await c.tx.update(s.po_items).set({ qty_received: old.qty_received, qty_ordered: old.qty_ordered, ...(unit_cost === undefined ? {} : { unit_cost }) }).where(eq(s.po_items.id, old.id)); }
    else { const qty_ordered = open ? p.got : Math.max(p.ordered, p.got); if (qty_ordered) { const [i] = await c.tx.insert(s.po_items).values({ tenant_id: c.tenantId, po_id: po.id, product_id: id, qty_ordered, qty_received: p.got, qty_cancelled: qty_ordered - p.got, unit_cost: unit_cost ?? was?.cost ?? 0 }).returning(); items.set(id, i); } }
    if (!p.got) continue; got += p.got; if (was?.is_serialized) await moveSerials(c, { product_id: id, location_id: x.location_id, serials: p.serials, expected: p.got, from: 'new', to: 'in_stock' });
    await moveStock(c, { location_id: x.location_id, product_id: id, delta: p.got, type: 'receive', unit_cost: each ?? was?.cost, reference_id: po.id, reason: `Invoice ${x.number}`, expires: p.expires }); if (p.expires.length) await c.tx.update(s.products).set({ tracks_expiry: true }).where(eq(s.products.id, id));
    if (was && (unit_cost !== undefined || !was.supplier_id)) await c.tx.update(s.products).set({ ...(unit_cost === undefined ? {} : { cost: unit_cost }), ...(was.supplier_id ? {} : { supplier_id }) }).where(eq(s.products.id, id));
  }
  const left = [...items.values()].some((i) => i.qty_ordered - i.qty_received - i.qty_cancelled > 1e-9); await c.tx.update(s.purchase_orders).set(left ? { status: 'partial' } : { status: 'received', closed_at: new Date() }).where(eq(s.purchase_orders.id, po.id));
  /* new prices wait for their labels, like every other price change */
  const prices = new Map<string, number>(); for (const l of lines) if (l.action === 'match' && l.new_price !== null) for (const id of l.sizes ? l.sizes.map((z) => z.product_id!) : [l.product_id!]) if (cat.byId.get(id)?.price !== l.new_price) prices.set(id, l.new_price); let price_batch_id: string | null = null;
  if (prices.size) { const [b] = await c.tx.insert(s.pending_price_batches).values({ tenant_id: c.tenantId, location_id: x.location_id, name: `Invoice ${x.number}`, created_by: c.user.id }).returning(); price_batch_id = b.id; await c.tx.insert(s.pending_price_items).values([...prices].map(([product_id, new_price]) => ({ tenant_id: c.tenantId, batch_id: b.id, product_id, old_price: cat.byId.get(product_id)!.price, new_price, old_cost: cat.byId.get(product_id)!.cost, new_cost: null }))); c.after(() => emitTenant(c.tenantId, 'price_batch', { id: b.id, location_id: x.location_id })); }
  const bill = await billFor(c, x); await remember(c, supplier_id, links); const [done] = await c.tx.update(s.supplier_invoices).set({ status: 'received', lines, po_id: po.id, price_batch_id, received_by: c.user.id, received_at: new Date(), updated_at: new Date() }).where(eq(s.supplier_invoices.id, x.id)).returning();
  await audit(c, 'invoice_received', { entity: 'supplier_invoice', entity_id: x.id, location_id: x.location_id, detail: { number: x.number, order: po.number, units: got, new_products: made, new_prices: prices.size } }); if (made) c.after(() => emitTenant(c.tenantId, 'catalog', {})); return { invoice: done, order: po.number, units: Math.round(got * 1000) / 1000, new_products: made, new_prices: prices.size, bill };
}
