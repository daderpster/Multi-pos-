import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { productSchema, roundHalfUp, uuidv7, zId } from '@pos/shared';
import * as s from '../db/schema.js';
import { parseCsv, parseMoney } from '../lib/csv.js';
import { badRequest } from '../lib/errors.js';
import { audit, type Ctx } from '../lib/http.js';
import { xlsxRows } from '../lib/invoiceread.js';
import { getLocation } from './common.js';

/* Lists from another system: products with their sizes, and customers. The whole file is planned first and saved after, so "Check the file" and "Import" always say the same. */
export const importSchema = z.object({ csv: z.string().max(11_000_000).optional(), /** the file itself, base64 */ data: z.string().max(11_000_000).optional(), location_id: zId.nullish(), dry_run: z.boolean().default(false), mapping: z.record(z.string(), z.string()).default({}) });
type In = z.output<typeof importSchema>; const MOST = 20_000;
/** Column names are compared without capitals, underscores and closing dots: "Retail_Price" is "retail price". */
const norm = (h: string) => h.replace(/[_\s]+/g, ' ').trim().toLowerCase().replace(/[.:*]+$/, '');
const PRODUCT: Record<string, string[]> = {
  name: ['name', 'product name', 'item name', 'item', 'title', 'product', 'description', 'artikel', 'token name'], sku: ['sku', 'variant sku', 'system id', 'custom sku', 'manufact. sku', 'item code', 'item number', 'number', 'article number', 'reference', 'code'],
  barcode: ['barcode', 'variant barcode', 'upc', 'ean', 'gtin', 'upc/ean', 'codes'], price: ['price', 'variant price', 'default price', 'retail price', 'selling price', 'sales price', 'sale price', 'default - price', 'unit price'], cost: ['cost', 'cost per item', 'default cost', 'default unit cost', 'supply price', 'purchase price', 'unit cost', 'cost price'],
  category: ['category', 'product category', 'reporting category', 'commodity group', 'department', 'categories', 'type'], supplier: ['supplier', 'supplier name', 'default vendor name', 'default vendor', 'vendor'], qty: ['qty', 'quantity', 'qoh', 'stock', 'on hand', 'current quantity', 'variant inventory qty', 'qty on hand', 'quantity on hand', 'stock on hand', 'in stock'],
  group: ['handle', 'parent sku', 'parent id', 'variant group', 'product group'], size: ['size', 'maat'], color: ['color', 'colour', 'kleur'], description: ['description', 'body (html)', 'long description'], active: ['active', 'status', 'archived'],
};
const CUSTOMER: Record<string, string[]> = {
  first_name: ['first name', 'first', 'firstname', 'given name'], last_name: ['last name', 'last', 'lastname', 'surname', 'family name'], name: ['name', 'customer name', 'full name', 'customer', 'display name', 'contact name'], email: ['email', 'email address', 'e-mail', 'e-mail address', 'mail'],
  phone: ['phone', 'phone number', 'mobile', 'mobile phone', 'cell', 'telephone', 'default address phone', 'home phone', 'work phone'], company: ['company', 'company name', 'business name', 'default address company', 'organization'], points: ['points', 'loyalty points', 'loyalty balance', 'points balance', 'reward points'],
};
const NTH = ['one', 'two', 'three'];
function read(b: In): string[][] {
  if (b.data === undefined) return parseCsv(b.csv ?? '');
  const bytes = Buffer.from(b.data, 'base64'); const head = bytes.subarray(0, 4).toString('latin1');
  if (head.startsWith('PK')) return xlsxRows(bytes, MOST + 20).map((r) => Array.from(r, (c) => (/^\d(\.\d+)?E\+?\d+$/i.test(c ?? '') ? String(Number(c)) : c ?? ''))).filter((r) => r.some((x) => x.trim())); // a long barcode is a number in Excel
  if (head.startsWith('\xd0\xcf')) throw badRequest('IMPORT_FILE', 'Old .xls files cannot be read. Open it in Excel and save it as .xlsx or CSV.');
  let t: string; if (head.startsWith('\xff\xfe')) t = new TextDecoder('utf-16le').decode(bytes); else try { t = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { t = new TextDecoder('windows-1252').decode(bytes); }
  if (t.includes('\0') || head.startsWith('%PDF')) throw badRequest('IMPORT_FILE', 'Use a CSV or Excel (.xlsx) file.');
  const top = t.slice(0, 20_000); const width = (x: string) => Math.max(0, ...parseCsv(top, x).slice(0, 15).map((r) => r.filter((c) => c.trim()).length)); return parseCsv(t, [',', ';', '\t'].map((x) => ({ x, n: width(x) })).sort((a, z) => z.n - a.n)[0].x); // the first line may be a title
}
/** Finds the line with the column names, which may come after a title, and which column is which. */
function table(b: In, names: Record<string, string[]>, ready: (c: Record<string, number>) => boolean) {
  const all = read(b); if (all.length < 2) throw badRequest('CSV_EMPTY', 'The file has no rows to import.');
  const cols = (r: string[]) => { const head = r.map(norm); return Object.fromEntries(Object.entries(names).map(([k, list]) => { const own = b.mapping[k]; return [k, own !== undefined ? (own ? head.indexOf(norm(own)) : -1) : list.map((n) => head.indexOf(n)).find((i) => i >= 0) ?? -1]; })) as Record<string, number>; };
  let at = all.slice(0, 15).findIndex((r) => ready(cols(r))); const found = at >= 0; if (!found) at = 0; const col = cols(all[at]); const header = all[at].map((h) => h.trim());
  if (all.length - at - 1 > MOST) throw badRequest('CSV_TOO_LARGE', 'Import up to 20,000 rows at a time.');
  return { rows: all.slice(at + 1), first: at + 2, header, head: header.map(norm), col, found, used: () => Object.fromEntries(Object.entries(col).filter(([, i]) => i >= 0).map(([k, i]) => [k, header[i]])) };
}
const cell = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '').trim().replace(/^'(?=[+=\-@\d])/, '') : '');
const plain = (t: string) => t.trim().replace(/\s+/g, ' ').toLowerCase();
interface Row { row: number; reason: string }

export async function importProducts(c: Ctx, b: In) {
  const t = table(b, PRODUCT, (x) => x.name >= 0 && x.price >= 0); const { col, head, header } = t; if (!t.found) throw badRequest('CSV_COLUMNS', 'Could not find the name and price columns. Choose them by hand.', { columns: header, detected: t.used() });
  const loc = b.location_id ? await getLocation(c, b.location_id) : null; const skipped: Row[] = []; const notes: Row[] = []; let pictures = 0;
  if (col.description === col.name) col.description = -1;
  if (col.qty < 0) { // stock per shop: "Current Quantity Main Street", "inventory_Main_Street"
    const per = head.map((h, i) => ({ i, shop: h.match(/^(?:current quantity|inventory|qty on hand|stock on hand|stock) (?!policy|tracker|tracked|item|management)(.+)$/)?.[1] })).filter((x) => x.shop); const mine = per.filter((x) => loc && x.shop === plain(loc.name)); const one = mine.length === 1 ? mine : per.length === 1 ? per : [];
    if (one.length) col.qty = one[0].i; else if (per.length && loc) notes.push({ row: t.first - 1, reason: `Stock was left out, because the file has it for ${per.length} shops: ${per.map((x) => header[x.i]).join(', ')}. Choose one under "Match columns by hand".` });
  }
  /* What makes sizes differ: pairs of a name and a value (Shopify, Square, Lightspeed), or a column of its own. */
  const pairs = [0, 1, 2].map((n) => ({ name: head.findIndex((h) => [`option${n + 1} name`, `option name ${n + 1}`, `variant option ${NTH[n]} name`].includes(h)), value: head.findIndex((h) => [`option${n + 1} value`, `option value ${n + 1}`, `variant option ${NTH[n]} value`].includes(h)) })).filter((p) => p.value >= 0); const variation = head.indexOf('variation name');
  const parents = new Map<string, { name: string; category: string; supplier: string; description: string; active: string; options: string[] }>();
  const list = t.rows.flatMap((r, i) => {
    const get = (k: string) => cell(r, col[k]); const row = t.first + i; const group = get('group'); const up = group ? parents.get(plain(group)) : undefined; const name = get('name') || up?.name || '';
    if (up && !get('name') && !get('price')) { pictures++; return []; } // one more photo of the product above
    const names = pairs.map((p, n) => cell(r, p.name) || up?.options[n] || 'Option'); const base = { name, category: get('category') || up?.category || '', supplier: get('supplier') || up?.supplier || '', description: get('description') || up?.description || '', active: get('active') || up?.active || '' }; if (group && !up) parents.set(plain(group), { ...base, options: names });
    const options: Record<string, string> = {}; pairs.forEach((p, n) => { const v = cell(r, p.value); if (v && !/^default( title)?$/i.test(v)) options[names[n].slice(0, 40)] = v.slice(0, 60); });
    if (!Object.keys(options).length) { if (get('size')) options.Size = get('size').slice(0, 60); if (get('color')) options.Color = get('color').slice(0, 60); } if (!Object.keys(options).length && variation >= 0 && cell(r, variation)) options.Option = cell(r, variation).slice(0, 60);
    return [{ ...base, row, options, family: plain(group || name), sku: get('sku'), barcode: get('barcode'), price: get('price'), cost: get('cost'), qty: get('qty') }];
  });
  const members = new Map<string, number>(); for (const x of list) if (Object.keys(x.options).length) members.set(x.family, (members.get(x.family) ?? 0) + 1);

  const have = await c.tx.select({ id: s.products.id, sku: s.products.sku, name: s.products.name }).from(s.products).where(eq(s.products.is_open_price, false)); const skus = new Map(have.map((x) => [x.sku.toLowerCase(), x.id])); const byName = new Map<string, string | null>(); for (const x of have) byName.set(plain(x.name), byName.has(plain(x.name)) ? null : x.id); // a name used twice says nothing
  const owner = new Map((await c.tx.select({ b: s.product_barcodes.barcode, p: s.product_barcodes.product_id }).from(s.product_barcodes)).map((x) => [x.b, x.p])); const touched = new Set<string>(); const taken = new Set((await c.tx.select({ sku: s.products.sku }).from(s.products)).map((x) => x.sku.toLowerCase())); const inFile = new Set<string>(); const fileCodes = new Set<string>(); let next = 1;
  const plan: { old?: string; name: string; sku: string; barcode: string; price: number; cost: number | null; category: string; supplier: string; description: string; qty: number; group: string | null; options: Record<string, string> }[] = [];
  const off = norm(header[col.active] ?? '') === 'archived' ? /^(1|y|yes|true)$/i : /^(0|false|no|inactive|disabled|archived|draft)$/i; const own = new Map(loc ? (await c.tx.select({ id: s.location_product_settings.product_id, p: s.location_product_settings.price_override }).from(s.location_product_settings).where(eq(s.location_product_settings.location_id, loc.id))).map((x) => [x.id, x.p]) : []);
  for (const x of list) {
    const skip = (reason: string) => skipped.push({ row: x.row, reason }); if (!x.name) { skip('No name'); continue; }
    const many = (members.get(x.family) ?? 0) > 1; const values = Object.values(x.options).filter((v) => many || !/^(regular|standard|n\/?a|-)$/i.test(v)); const have2 = ` ${plain(x.name)} `; const extra = values.filter((v) => !have2.includes(` ${plain(v)} `)); const name = [x.name, ...extra].join(' ').slice(0, 200);
    if (off.test(x.active)) { skip(`${name}: switched off in the other system`); continue; }
    const price = parseMoney(x.price); if (price === null || price < 0) { skip(`${name}: price "${x.price}" is not a number`); continue; }
    const cut = /^\d([.,]\d+)?E\+\d+$/i; let barcode = x.barcode.split(/[;, |]/)[0].slice(0, 64); if (cut.test(x.barcode)) { notes.push({ row: x.row, reason: `${name}: Excel shortened barcode ${x.barcode}, so it was left out. Scan it in later, or export the file again without opening it in Excel.` }); barcode = ''; } const given = cut.test(x.sku) ? '' : x.sku.slice(0, 64);
    if (given && inFile.has(given.toLowerCase())) { skip(`${name}: SKU ${given} appears twice in the file`); continue; }
    let old = given ? skus.get(given.toLowerCase()) : undefined; if (!old && barcode) { const o = owner.get(barcode) ?? skus.get(barcode.toLowerCase()); if (o && !touched.has(o)) old = o; } if (!old && !given && !barcode) old = byName.get(plain(name)) ?? undefined;
    if (old && touched.has(old)) { skip(`${name}: appears twice in the file`); continue; } if (!old && !given && !barcode && inFile.has(`name:${plain(name)}`)) { skip(`${name}: appears twice in the file`); continue; }
    if (barcode && (fileCodes.has(barcode) || (owner.has(barcode) && owner.get(barcode) !== old))) { notes.push({ row: x.row, reason: `${name}: barcode ${barcode} already belongs to another product, so it was left out.` }); barcode = ''; } if (barcode) fileCodes.add(barcode);
    let sku = given || barcode; if (!old && (!sku || taken.has(sku.toLowerCase()))) { do sku = `IMP-${String(next++).padStart(5, '0')}`; while (taken.has(sku.toLowerCase())); } if (!old) taken.add(sku.toLowerCase()); if (given) inFile.add(given.toLowerCase()); inFile.add(`name:${plain(name)}`); if (old) touched.add(old);
    if (old && (own.get(old) ?? price) !== price) notes.push({ row: x.row, reason: `${name}: has its own price at ${loc!.name}, and that price stays.` });
    const q = Number(x.qty.replace(/,(?=\d{3}\b)/g, '').replace(',', '.')); const cost = x.cost ? parseMoney(x.cost) : null; const group = many ? x.name.slice(0, 100) : null;
    plan.push({ old, name, sku, barcode, price, cost: cost === null ? null : Math.max(0, cost), category: x.category.split(/[;|]/)[0].split(' > ').at(-1)!.trim().slice(0, 100), supplier: x.supplier.slice(0, 100), description: x.description.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 1000), qty: Number.isFinite(q) ? Math.min(1e6, Math.max(0, q)) : 0, group, options: group ? x.options : {} });
  }
  if (!b.dry_run) {
    const cats = new Map((await c.tx.select().from(s.categories)).map((x) => [x.name.toLowerCase(), x.id])); const sups = new Map((await c.tx.select().from(s.suppliers)).map((x) => [x.name.toLowerCase(), x.id]));
    const ref = async (map: Map<string, string>, tb: typeof s.categories | typeof s.suppliers, v: string) => { if (!v) return null; const k = v.toLowerCase(); if (!map.has(k)) { const [n] = await c.tx.insert(tb).values({ tenant_id: c.tenantId, name: v }).returning(); map.set(k, n.id); } return map.get(k)!; };
    const coded = new Set(owner.values()); const fresh: (z.output<typeof productSchema> & { id: string; qty: number })[] = [];
    for (const x of plan) {
      const category_id = await ref(cats, s.categories, x.category); const supplier_id = await ref(sups, s.suppliers, x.supplier);
      if (x.old) { // an empty cell never wipes what is there
        await c.tx.update(s.products).set({ name: x.name, price: x.price, archived_at: null, ...(x.cost !== null && { cost: x.cost }), ...(category_id && { category_id }), ...(supplier_id && { supplier_id }), ...(x.description && { description: x.description }), ...(x.group && { variant_group: x.group, variant_options: x.options }) }).where(eq(s.products.id, x.old));
        if (x.barcode && !owner.has(x.barcode)) await c.tx.insert(s.product_barcodes).values({ tenant_id: c.tenantId, product_id: x.old, barcode: x.barcode, pack_qty: 1, is_primary: !coded.has(x.old) });
      } else fresh.push({ id: uuidv7(), qty: b.location_id ? Math.round(x.qty * 1000) / 1000 : 0, ...productSchema.parse({ name: x.name, sku: x.sku, price: x.price, cost: x.cost ?? 0, category_id, supplier_id, description: x.description, variant_group: x.group, variant_options: x.options, ...(x.barcode && { barcode: x.barcode }) }) });
    }
    /* New products go in by the hundreds. Opening stock is written as moveStock would, which for a product without any stock is one layer at its cost. */
    for (let i = 0; i < fresh.length; i += 500) {
      const some = fresh.slice(i, i + 500); const tenant_id = c.tenantId; await c.tx.insert(s.products).values(some.map(({ barcode: _b, qty: _q, initial_qty: _i, location_id: _l, ...v }) => ({ ...v, tenant_id })));
      const codes = some.filter((x) => x.barcode); if (codes.length) await c.tx.insert(s.product_barcodes).values(codes.map((x) => ({ tenant_id, product_id: x.id, barcode: x.barcode!, pack_qty: 1, is_primary: true })));
      const stock = some.filter((x) => x.qty > 0); if (!stock.length || !loc) continue; const at = { tenant_id, location_id: loc.id };
      await c.tx.insert(s.inventory_balances).values(stock.map((x) => ({ ...at, product_id: x.id, qty_on_hand: x.qty, avg_cost: x.cost }))); await c.tx.insert(s.inventory_cost_layers).values(stock.map((x) => ({ ...at, product_id: x.id, qty_received: x.qty, qty_remaining: x.qty, unit_cost: x.cost, source: 'opening' })));
      await c.tx.insert(s.inventory_adjustments).values(stock.map((x) => { const worth = roundHalfUp(x.qty * x.cost); return { ...at, product_id: x.id, type: 'opening', qty_before: 0, qty_delta: x.qty, qty_after: x.qty, unit_cost: roundHalfUp(worth / x.qty), cost_value: worth, reason: 'Opening stock', user_id: c.user.id }; }));
    }
  }
  const updated = plan.filter((x) => x.old).length; const created = plan.length - updated; if (!b.dry_run) await audit(c, 'products_imported', { detail: { created, updated, skipped: skipped.length } });
  return { created, updated, skipped, notes, pictures, groups: new Set(plan.filter((x) => x.group).map((x) => x.group)).size, columns: t.used(), header, dry_run: b.dry_run, sample: plan.slice(0, 8).map((x) => ({ name: x.name, sku: x.sku, barcode: x.barcode, price: x.price, cost: x.cost, category: x.category, qty: x.old || !loc ? null : x.qty, sizes: Object.entries(x.options).map(([k, v]) => `${k}: ${v}`).join(', '), known: !!x.old })) };
}

export async function importCustomers(c: Ctx, b: In) {
  const t = table(b, CUSTOMER, (x) => (x.name >= 0 || x.first_name >= 0 || x.last_name >= 0 || x.company >= 0) && [x.name, x.first_name, x.last_name, x.company, x.email, x.phone].filter((i) => i >= 0).length > 1); if (!t.found && t.col.name < 0 && t.col.first_name < 0) throw badRequest('CSV_COLUMNS', 'Could not find the name column. Choose it by hand.', { columns: t.header, detected: t.used() });
  const skipped: Row[] = []; const notes: Row[] = []; const digits = (p: string) => p.replace(/\D/g, '').replace(/^0+/, ''); const mayPoints = c.has('can_manage_settings'); const canMail = z.email();
  interface Known { id: string | null; email: string; phone: string; archived: boolean } const known = new Map<string, Known[]>(); const remember = (name: string, k: Known) => known.set(plain(name), [...(known.get(plain(name)) ?? []), k]);
  for (const x of await c.tx.select().from(s.customers)) remember(x.name, { id: x.id, email: x.email.toLowerCase(), phone: digits(x.phone), archived: !!x.archived_at });
  const plan: { old: string | null; name: string; email: string; phone: string; company: string; points: number }[] = []; const done = new Set<Known>();
  if (t.col.points >= 0 && !mayPoints) notes.push({ row: t.first - 1, reason: 'Points were left out. Only a manager can give points.' });
  t.rows.forEach((r, i) => {
    const row = t.first + i; const get = (k: string) => cell(r, t.col[k]); const company = get('company').slice(0, 200); const name = ([get('first_name'), get('last_name')].filter(Boolean).join(' ') || get('name') || company).slice(0, 200); if (!name) { skipped.push({ row, reason: get('email') || get('phone') ? `No name for ${get('email') || get('phone')}` : 'No name' }); return; }
    let email = get('email'); if (email && !canMail.safeParse(email).success) { notes.push({ row, reason: `${name}: "${email}" is not an email address, so it was left out.` }); email = ''; } let phone = get('phone').slice(0, 40); if (/^\d([.,]\d+)?E\+\d+$/i.test(phone)) { notes.push({ row, reason: `${name}: Excel shortened the phone number, so it was left out.` }); phone = ''; }
    /* The same name alone is not enough: two people called Ana Silva with different numbers are two customers. */
    const e = email.toLowerCase(); const p = digits(phone); const hit = (known.get(plain(name)) ?? []).find((k) => (e && k.email === e) || (p && k.phone === p) || (!e && !p) || (!k.email && !k.phone));
    if (hit && (hit.id === null || done.has(hit))) { skipped.push({ row, reason: `${name}: appears twice in the file` }); return; }
    const points = mayPoints ? Math.min(1e9, Math.max(0, Math.floor(Number(get('points').replace(/,/g, '')) || 0))) : 0; if (hit) done.add(hit); else remember(name, { id: null, email: e, phone: p, archived: false }); plan.push({ old: hit?.id ?? null, name, email, phone, company, points });
  });
  if (!b.dry_run) for (const x of plan) {
    if (x.old) await c.tx.update(s.customers).set({ name: x.name, archived_at: null, ...(x.email && { email: x.email }), ...(x.phone && { phone: x.phone }), ...(x.company && { company: x.company }) }).where(eq(s.customers.id, x.old)); // points earned here stay as they are
    else await c.tx.insert(s.customers).values({ tenant_id: c.tenantId, name: x.name, email: x.email, phone: x.phone, company: x.company, points: x.points });
  }
  const updated = plan.filter((x) => x.old).length; const created = plan.length - updated; if (!b.dry_run) await audit(c, 'customers_imported', { detail: { created, updated, skipped: skipped.length, points: plan.reduce((a, x) => a + (x.old ? 0 : x.points), 0) } });
  return { created, updated, skipped, notes, columns: t.used(), header: t.header, dry_run: b.dry_run, sample: plan.slice(0, 8).map((x) => ({ ...x, points: x.old ? null : x.points, known: !!x.old, old: undefined })) };
}
