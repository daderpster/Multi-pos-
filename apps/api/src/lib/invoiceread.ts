import { straighten } from '@pos/shared';
import { extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { INVOICE_COLUMNS, unitOf, type InvoiceColumn, type ScanWords } from '@pos/shared';
import { parseCsv } from './csv.js';
import { badRequest } from './errors.js';

/*
 * Reading a supplier's invoice. A PDF with real text in it, a CSV or an Excel file becomes rows of cells, then invoice lines.
 * Everything runs on this computer; nothing is sent anywhere.
 *
 * 1. PDF text comes with positions: pieces at the same height make a row, and a wide gap starts a new cell.
 * 2. The header is the first row whose cells read like column names. A supplier's remembered columns win over the guess.
 * 3. Below it, each row with a quantity and a price is a line. Rows of text only, close to a line, continue that line.
 * 4. A PDF with no header at all: rows that look like "qty code description price amount" are taken as guesses.
 */
export const MAX_FILE = 5 * 1024 * 1024; export const MAX_LINES = 500;
export type Layout = Record<string, InvoiceColumn>;
export interface RawLine { qty: number; code: string; barcode: string; description: string; design: string; unit_cost: number | null; total: number | null; /** units in one of what the quantity counts, or null when the invoice does not say */ pack: number | null; um: string; /** set when the invoice says so itself; otherwise the total decides */ cost_per: 'pack' | 'unit' | null; checks: string[] }
export interface Column { label: string; role: InvoiceColumn }
interface Cell { text: string; x0: number; x1: number }
interface Row { page: number; y: number; h: number; cells: Cell[] }
type ByRole = Partial<Record<InvoiceColumn, string>>;
interface Table { header: boolean; lines: RawLine[]; columns: Column[] }
const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;

/** "$1,234.50", "1.234,50", "(12.00)" as a negative, and "12 EA" as 12. */
export function parseNumber(v: unknown): number | null {
  let x = String(v ?? '').trim(); if (!x) return null; let neg = false;
  if (/^\(.*\)$/.test(x)) { neg = true; x = x.slice(1, -1).trim(); }
  x = x.replace(/^[A-Z]{1,3}\$|[$€£¥ƒ]|\b[A-Z]{3}\b/g, '').trim();
  if (/^-/.test(x)) { neg = !neg; x = x.slice(1).trim(); } if (/-$/.test(x)) { neg = !neg; x = x.slice(0, -1).trim(); }
  const m = x.match(/^\d[\d,.\u00a0' ]*/) ?? x.match(/^\.\d+/); if (!m) return null;
  let t = m[0].replace(/[\s\u00a0']/g, ''); const dot = t.lastIndexOf('.'); const comma = t.lastIndexOf(',');
  if (comma > dot) t = dot === -1 && t.length - comma === 4 ? t.replace(/,/g, '') : t.replace(/\./g, '').replace(',', '.'); else t = t.replace(/,/g, '');
  const n = Number(t); return Number.isFinite(n) ? (neg ? -n : n) : null;
}
const isMoney = (s: string) => /^\(?-?\s*[$€£]?\s*-?\d{1,3}(?:[,\s]?\d{3})*(?:[.,]\d{2,4})\)?-?$/.test(s.trim());
/** UPC, EAN-8, EAN-13 and GTIN-14 with a correct check digit. */
export function isBarcode(code: string) {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false; const d = [...code].map(Number); const check = d.pop()!; let sum = 0;
  for (let i = d.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += d[i] * w; return (10 - (sum % 10)) % 10 === check;
}

/* ---- column names, in English, Dutch, Spanish and French ---- */
const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9#/]+/g, ' ').trim();
const ROLE_NAMES: [InvoiceColumn, RegExp][] = [
  ['barcode', /^(upc|upc code|upc #|upc no|ean|ean code|barcode|bar code|gtin|upc ean|ean upc|upc\/ean|ean\/upc|streepjescode|codigo de barras|code barres?)$/],
  ['qty', /^(qty|quantity|qty (shipped|shp|ship|inv|invoiced|deliv|delivered|rcvd|received)|(shipped|shp|ship|delivered|invoiced) (qty|quantity)|shipped|units|qty ordered|qty ord|ordered|ord qty|order qty|cases|quantity ordered|quantity shipped|quan|qnty|aantal|hoeveelheid|geleverd|cantidad|cant|unidades|quantite|qte)$/],
  ['code', /^(item|item #|item#|item no|item number|item code|sku|sku #|part|part #|part no|part number|product code|prod code|code|style|style #|style no|article|art no|vendor item|vendor #|vendor sku|supplier code|catalog|catalog #|cat #|cat no|model|model #|model no|ref|reference|product id|product #|mfr #|mfg #|item id|artikel|artikelnummer|artikelnr|art nr|artikelcode|codigo|referencia|articulo)$/],
  ['design', /^(design|design #|design#|design no|design number|design code|dsn|dsn #|dsn#|artwork|artwork #|logo|logo #|logo#|graphic|graphic #)$/],
  ['description', /^(description|desc|item description|product description|product|product name|name|title|details|item name|items|description of goods|article description|omschrijving|artikelomschrijving|descripcion|producto|concepto|designation|libelle)$/],
  ['unit_cost', /^(unit price|price|unit cost|cost|rate|each|net price|price each|unit net|net unit|net cost|price ea|ea price|wholesale|list price|your price|net each|unit amt|price unit|unit pr|prijs|stukprijs|eenheidsprijs|prijs per stuk|precio|precio unitario|p unit|prix|prix unitaire|pu|pu ht)$/],
  ['total', /^(amount|total|ext|extended|ext price|ext amount|extended price|extended amount|line total|net amount|extension|line amount|total price|amt|net total|total amount|value|bedrag|totaal|regeltotaal|importe|monto|montant|total ht|montant ht)$/],
  ['pack', /^(pack|pk|case pack|inner|inner pack|units per case|per case|pack size|case qty|units case|qty per case|unit qty|verpakking|per doos)$/],
  ['unit', /^(uom|u m|u\/m|um|u of m|uofm|unit|unit of measure|measure|unit type|(sell|selling|sales|order) (unit|um|uom|u\/m)|sold by|sold as|pkg|packaging|eenheid|besteleenheid|unidad|unidad de medida|medida|unite)$/],
  ['ignore', /^(b o|bo|backorder|back order|back ordered|qty b o|disc|disc %|discount|tax|vat|btw|iva|tva|line|line #|ln|#|no|weight|wt|origin|country|country of origin|coo|hs code|tariff|retail|msrp|srp|suggested retail|type|fabric|fabric content|content|material|box|box #|box#|carton|carton #|ctn|ctn #)$/],
];
export function roleOf(label: string): InvoiceColumn | null {
  const n = norm(label); if (!n) return null; for (const [role, re] of ROLE_NAMES) if (re.test(n)) return role;
  const short = n.replace(/\s+(usd|cad|eur|gbp|xcg|ang|awg|xcd|ea|each|cs)$/, '').trim(); return short && short !== n ? roleOf(short) : null; // "Unit Price USD"
}
/** What was shipped is what is billed, so it beats what was ordered. */
const qtyRank = (l: string) => (/ship|shp|deliv|inv|rcv|receiv|gelev/.test(norm(l)) ? 0 : /ord/.test(norm(l)) ? 2 : 1);
/** One meaning per column, each meaning once: the remembered one first, then the best guess. */
function assign(labels: string[], saved: Layout): InvoiceColumn[] {
  const roles = labels.map((l) => { const k = norm(l); return k && Object.hasOwn(saved, k) ? { role: saved[k], kept: true } : { role: roleOf(l) ?? 'ignore' as InvoiceColumn, kept: false }; });
  for (const role of INVOICE_COLUMNS) {
    const at = role === 'ignore' ? [] : roles.flatMap((r, i) => (r.role === role ? [i] : [])); if (at.length < 2) continue;
    const keep = at.find((i) => roles[i].kept) ?? (role === 'qty' ? [...at].sort((a, b) => qtyRank(labels[a]) - qtyRank(labels[b]))[0] : role === 'total' ? at.at(-1)! : at[0]);
    for (const i of at) if (i !== keep) roles[i] = { role: 'ignore', kept: false };
  }
  return roles.map((r) => r.role);
}
const isHeader = (roles: InvoiceColumn[]) => { const x = new Set(roles); return x.has('qty') && (x.has('description') || x.has('code')) && (x.has('unit_cost') || x.has('total')); };
/** What to remember for a supplier: column name to meaning. */
export const layoutFrom = (columns: Column[]): Layout => Object.fromEntries(columns.map((c) => [norm(c.label), c.role] as const).filter(([k]) => k));

/* ---- files to rows ---- */
interface Piece { text: string; x0: number; x1: number; y: number; h: number }
/** Pieces of text at the same height make a row, and a wide gap starts a new cell. Higher up the page means a larger y. */
function toRows(items: Piece[], page: number, gap = 0.55): Row[] {
  const lines: { y: number; items: Piece[] }[] = []; for (const i of [...items].sort((a, b) => b.y - a.y || a.x0 - b.x0)) { const r = lines.find((l) => Math.abs(l.y - i.y) <= Math.max(2, i.h * 0.35)); if (r) r.items.push(i); else lines.push({ y: i.y, items: [i] }); }
  return lines.sort((a, b) => b.y - a.y).map((l) => {
    const cells: Cell[] = [];
    for (const i of l.items.sort((a, b) => a.x0 - b.x0)) {
      const last = cells.at(-1); // a gap wider than about one character starts a new cell
      if (last && i.x0 - last.x1 < Math.max(2.5, i.h * gap)) { last.text += (i.x0 - last.x1 > i.h * 0.12 ? ' ' : '') + i.text; last.x1 = Math.max(last.x1, i.x1); } else cells.push({ text: i.text, x0: i.x0, x1: i.x1 });
    }
    const h = l.items.map((i) => i.h).sort((a, b) => a - b); return { page, y: l.y, h: h[Math.floor(h.length / 2)] || 10, cells };
  });
}
/** Repairs what a picture often turns an amount into: 5:75 is 5.75, and 1O.5O is 10.50. Anything that does not look like an amount is left alone. */
export const fixAmount = (t: string): string => { const m = /^([$€£]?)([\dOoIl|]{1,3}(?:[,.]?[\dOoIl|]{3})*)[.,:;·•]([\dOoIl|]{2})$/.exec(t); return m && /\d/.test(m[2] + m[3]) ? `${m[1]}${`${m[2]}.${m[3]}`.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1')}` : t; };
/** Words read from a picture. Their boxes are tighter and less even than in a PDF, so every word on a page gets the same height. */
export function scanRows(pages: ScanWords): Row[] {
  return pages.flatMap((words, p) => { const hs = words.map((w) => w.y1 - w.y0).sort((a, b) => a - b); const h = hs[Math.floor(hs.length * 0.6)] || 10; const scale = 10 / h; // as if printed in 10 point, like a PDF
    const list = words.map((w) => ({ text: fixAmount(w.text.trim()), x0: w.x0 * scale, x1: w.x1 * scale, y: ((w.y0 + w.y1) / 2) * scale, h: 10 })).filter((w) => w.text && !/^[|_\-—=~.,:;'"\[\]]+$/.test(w.text)); const ys = straighten(list).rows;
    return toRows(list.map((w, i) => ({ ...w, y: -ys[i] })), p + 1, 0.95); });
}
/** A PDF's text as rows of cells, top to bottom. */
async function pdfRows(bytes: Uint8Array): Promise<Row[]> {
  // The library expects this browser class when it loads. Only drawing uses it, and nothing is drawn here.
  (globalThis as any).DOMMatrix ??= class {}; const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Inside the Windows app the library does not see that this is Node and looks for a browser worker. With its reading part loaded here it needs none.
  // @ts-ignore the worker file has no types
  (globalThis as any).pdfjsWorker ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0, disableFontFace: true, useSystemFonts: false }); const rows: Row[] = [];
  try {
    const doc = await task.promise.catch((e: Error) => { throw badRequest('INVOICE_FILE', /password/i.test(`${e?.name} ${e?.message}`) ? 'This PDF has a password. Save a copy without it and use that.' : 'This PDF could not be read. It may be damaged.'); });
    for (let p = 1; p <= Math.min(doc.numPages, 40); p++) {
      const text = await (await doc.getPage(p)).getTextContent(); const seen = new Map<string, { x0: number; y: number }[]>();
      const items = text.items.flatMap((i) => ('str' in i && i.str.trim() ? [{ text: i.str.replace(/\s+/g, ' ').trim(), x0: i.transform[4] as number, x1: (i.transform[4] as number) + (i.width || 0), y: i.transform[5] as number, h: Math.abs(i.height || i.transform[3] || 10) || 10 }] : []))
        .filter((i) => { const l = seen.get(i.text) ?? []; if (l.some((o) => Math.abs(o.x0 - i.x0) < 1.5 && Math.abs(o.y - i.y) < 1.5)) return false; seen.set(i.text, [...l, i]); return true; }); // some PDFs print text twice to make it bold
      rows.push(...toRows(items, p));
    }
  } finally { await task.destroy().catch(() => {}); }
  return rows;
}
/** The parts of an .xlsx needed to read its first sheet. */
function unzip(b: Buffer) {
  const files = new Map<string, string>(); let end = -1; for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (b.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw badRequest('INVOICE_FILE', 'This Excel file could not be opened. Save it again as .xlsx or CSV.');
  let p = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0 && p + 46 <= b.length && b.readUInt32LE(p) === 0x02014b50; n--) {
    const method = b.readUInt16LE(p + 10); const size = b.readUInt32LE(p + 20); const name = b.readUInt16LE(p + 28); const at = b.readUInt32LE(p + 42); const file = b.toString('utf8', p + 46, p + 46 + name);
    if (/^xl\/(sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(file) && at + 30 <= b.length) {
      const from = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28); const raw = b.subarray(from, from + size);
      try { files.set(file, (method === 8 ? inflateRawSync(raw, { maxOutputLength: 60 * 1024 * 1024 }) : raw).toString('utf8')); } catch { /* a damaged part is left out */ }
    }
    p += 46 + name + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return files;
}
const point = (n: number) => { try { return String.fromCodePoint(n); } catch { return ''; } };
const xml = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => point(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => point(parseInt(h, 16))).replace(/&amp;/g, '&');
const texts = (s: string) => [...s.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => xml(t[1])).join('');
export function xlsxRows(b: Buffer, most = 5000): string[][] {
  const files = unzip(b); const shared = [...(files.get('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
  const rid = files.get('xl/workbook.xml')?.match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1]; const rel = [...(files.get('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b([^>]*)\/?>/g)].map((m) => m[1]).find((a) => a.includes(`Id="${rid}"`))?.match(/Target="([^"]+)"/)?.[1];
  const sheet = (rel && files.get(`xl/${rel.replace(/^\/?(xl\/)?/, '')}`)) || [...files].filter(([k]) => k.startsWith('xl/worksheets/')).sort(([a], [z]) => a.localeCompare(z, undefined, { numeric: true }))[0]?.[1]; if (!sheet) throw badRequest('INVOICE_FILE', 'This Excel file has no sheets.');
  const rows: string[][] = [];
  for (const r of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = c[1].match(/\br="([A-Z]{1,3})\d+"/)?.[1]; const kind = c[1].match(/\bt="(\w+)"/)?.[1]; const v = c[2]?.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      const i = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length; while (cells.length < i) cells.push('');
      cells[i] = kind === 's' ? shared[Number(v)] ?? '' : kind === 'inlineStr' ? texts(c[2] ?? '') : v === undefined ? '' : xml(v);
    }
    rows.push(cells); if (rows.length > most) break;
  }
  return rows;
}

/* ---- rows to lines ---- */
const STOP = /^(sub ?-?total|total|invoice total|grand total|tax|sales tax|gst|hst|pst|vat|btw|iva|tva|freight|shipping|handling|balance|amount due|total due|payment|terms|thank you|remit|sub-?totaal|totaal|verzendkosten|vracht|te betalen|flete|envio|total a pagar|transport)\b/i;
/** The unit printed behind a number: "2 DZ", "36.00/DZ". */
const behind = (s?: string) => (s ?? '').replace(/^[^\p{L}]*\d[\d.,\s]*[/ ]*/u, '').trim();
const EACH = /\b(each|ea|stukprijs|per stuk)\b/i;
/** Columns without a known name that hold nothing but unit letters. */
const holdsUnits = (values: string[]) => { const v = values.filter(Boolean); return v.length > 0 && v.filter((x) => unitOf(x)).length >= v.length * 0.7; };
const squeeze = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim();
function toLine(r: ByRole, each = false): RawLine | null {
  const qty = parseNumber(r.qty); const total = parseNumber(r.total); let unit = parseNumber(r.unit_cost); const said = parseNumber(r.pack); const description = squeeze(r.description).slice(0, 300); let code = squeeze(r.code).slice(0, 60);
  let barcode = (r.barcode ?? '').replace(/[\s-]/g, ''); if (!/^\d{6,14}$/.test(barcode)) barcode = '';
  const bare = code.replace(/[\s-]/g, ''); if (!barcode && isBarcode(bare)) { barcode = bare; code = ''; } // an item code that is really a barcode
  if (!qty || Math.abs(qty) > 100_000 || (!description && !code && !barcode) || (unit === null && total === null)) return null;
  const um = [r.unit, behind(r.qty), r.pack].map(squeeze).find((x) => unitOf(x)) ?? squeeze(r.unit).slice(0, 20); const u = unitOf(um); const price = unitOf(behind(r.unit_cost)); const column = said && said > 1 && said <= 1000 && Number.isInteger(said) ? said : null;
  let pack = u?.size && u.size > 1 ? u.size : column ?? u?.size ?? null; const near = (n: number) => unit !== null && total !== null && Math.abs(unit * n - total) <= Math.max(0.02, Math.abs(total) * 0.01); let checks: string[] = [];
  if (u?.size === 1 && column && !near(qty * column)) pack = 1; // the quantity counts single units, however they are packed
  if (unit !== null && price?.size && price.size > 1 && (pack ?? 1) === 1) unit = round(unit / price.size, 6); // 24 EA at 36.00 a dozen
  if (unit && total !== null && !near(qty) && !near(qty * (pack ?? 1))) { const times = total / (unit * qty); const n = Math.round(times); if (n > 1 && n <= 1000 && Math.abs(times - n) < 0.02 && (pack ?? 1) === 1 && u?.size !== 1) { pack = n; checks = [`The line total is ${n} times quantity × cost, so this was read as ${n} units in a pack, with the cost for one unit.`]; } }
  const cost_per = total === null && unit !== null && (each || price?.size === 1) ? 'unit' as const : null; const pays = qty * (cost_per ? pack ?? 1 : 1);
  const line: RawLine = { um: um.slice(0, 20), cost_per, qty, code, barcode, description, design: squeeze(r.design).slice(0, 40), unit_cost: unit ?? round(total! / qty), total: total ?? round(unit! * pays, 2), pack, checks };
  if (unit !== null && total !== null && !near(qty * (pack ?? 1))) {
    const want = unit * qty; const times = want ? total / want : 0;
    if (Math.abs(want - total) > Math.max(0.02, Math.abs(total) * 0.01)) line.checks.push(times > 1.5 && Math.abs(times - Math.round(times)) < 0.02 ? `The line total is ${Math.round(times)} times quantity × cost. Check the pack size.` : `Quantity × cost is ${round(want, 2)}, but the line total says ${total}.`);
  }
  if (!u && !pack && /\b(dz|doz|dozen)\b/i.test(description)) line.checks.push('The description mentions a dozen. If you sell them one by one, set “Units per pack” to 12.');
  if (qty < 0 || line.total! < 0) line.checks.push('A credit or return. It is skipped unless you change it.');
  return line;
}
/** Rows of a CSV or Excel file. */
function tableLines(rows: string[][], saved: Layout): Table {
  const list = rows.map((r) => Array.from(r, (c) => String(c ?? '').trim())); let at = -1; let roles: InvoiceColumn[] = [];
  for (let i = 0; i < Math.min(list.length, 400); i++) { if (list[i].filter(Boolean).length < 3) continue; roles = assign(list[i], saved); if (isHeader(roles)) { at = i; break; } }
  if (at < 0) return { header: false, lines: [], columns: [] }; const lines: RawLine[] = [];
  if (!roles.includes('unit')) { const i = roles.findIndex((k, j) => k === 'ignore' && !Object.hasOwn(saved, norm(list[at][j])) && holdsUnits(list.slice(at + 1, at + 60).map((r) => r[j] ?? ''))); if (i >= 0) roles[i] = 'unit'; } const each = EACH.test(list[at][roles.indexOf('unit_cost')] ?? '');
  for (const r of list.slice(at + 1)) { if (lines.length >= MAX_LINES) break; if (STOP.test(r.find(Boolean) ?? '')) continue; const by: ByRole = {}; roles.forEach((k, i) => { if (k !== 'ignore' && r[i]) by[k] = r[i]; }); const l = toLine(by, each); if (l) lines.push(l); }
  return { header: true, lines, columns: list[at].map((label, i) => ({ label, role: roles[i] })).filter((c) => c.label) };
}
/** Headings printed as one piece ("Design# Box# Price Amount") are split into the names inside it. */
function splitHeading(c: Cell): Cell[] {
  const words = [...c.text.matchAll(/\S+/g)]; if (roleOf(c.text) || words.length < 2) return [c]; const per = (c.x1 - c.x0) / Math.max(1, c.text.length); const out: Cell[] = [];
  for (let i = 0; i < words.length;) { let k = Math.min(3, words.length - i); while (k && !roleOf(words.slice(i, i + k).map((w) => w[0]).join(' '))) k--; if (!k) return [c]; const a = words[i].index; const z = words[i + k - 1].index + words[i + k - 1][0].length; out.push({ text: c.text.slice(a, z), x0: c.x0 + a * per, x1: c.x0 + z * per }); i += k; }
  return out;
}
const join = (a = '', b = '') => (!a ? b : !b ? a : /[-/]$/.test(a) ? a + b : `${a} ${b}`); // "133-" + "ROSEWOOD"
const TEXT = ['code', 'barcode', 'description', 'design'] as const;
/**
 * A row with a quantity and a price is a line. Rows of text near it belong to it: an item name printed over two or three rows.
 * A cell goes to the column whose values start at the same place, else to the heading above it, else to the nearest heading.
 */
function pdfLines(rows: Row[], saved: Layout): Table {
  const lines: RawLine[] = []; let columns: Column[] = []; const pages = new Map<number, Row[]>(); for (const r of rows) pages.set(r.page, [...(pages.get(r.page) ?? []), r]);
  for (const page of pages.values()) {
    let cols: (Cell & { role: InvoiceColumn; xs: { x: number; w: number }[] })[] | null = null; let top = 0; const body: Row[] = [];
    for (const r of page) {
      const cells = r.cells.flatMap(splitHeading); const roles = assign(cells.map((c) => c.text), saved);
      if (isHeader(roles)) { if (body.length) break; cols = cells.map((c, i) => ({ ...c, role: roles[i], xs: [] })); top = r.y; columns = cols.map((c) => ({ label: c.text, role: c.role })); continue; } // a second table on the page is not the invoice
      if (!cols) continue; if (STOP.test(r.cells[0]?.text ?? '') || (r.cells.length <= 3 && r.cells.some((c) => STOP.test(c.text)))) break; body.push(r);
    }
    if (!cols || !body.length) continue; const heads = cols; type Head = (typeof heads)[number];
    const over = (c: Cell, min = 0) => { let best: Head | null = null; let most = 0; for (const h of heads) { const o = Math.min(c.x1, h.x1 + 4) - Math.max(c.x0, h.x0 - 4); if (o > most) { most = o; best = h; } } return best && most >= min * Math.max(1, c.x1 - c.x0) ? best : null; };
    const mid = (c: Cell) => (c.x0 + c.x1) / 2; const under = (c: Cell) => over(c) ?? heads.reduce((a, h) => (Math.abs(mid(h) - mid(c)) < Math.abs(mid(a) - mid(c)) ? h : a), heads[0]);
    if (!heads.some((h) => h.role === 'unit')) { const h = heads.find((x) => x.role === 'ignore' && !Object.hasOwn(saved, norm(x.text)) && holdsUnits(body.flatMap((r) => r.cells.filter((c) => over(c) === x).map((c) => c.text)))); if (h) { h.role = 'unit'; columns = heads.map((c) => ({ label: c.text, role: c.role })); } }
    const lettered = heads.some((h) => h.role === 'unit'); const each = EACH.test(heads.find((h) => h.role === 'unit_cost')?.text ?? '');
    const sorted = (r: Row, place: (c: Cell) => Head) => { const by: ByRole = {}; for (const c of r.cells) { let { role } = place(c); if (!lettered && role !== 'ignore' && role !== 'pack' && /^[A-Z]{2,3}$/.test(c.text) && unitOf(c.text)) role = 'unit'; // letters in a column without a heading
      if (role !== 'ignore') by[role] = join(by[role], c.text); } return by; };
    const anchors: Row[] = [];
    for (const r of body) { const by = sorted(r, under); const is = !!parseNumber(by.qty) && (parseNumber(by.unit_cost) !== null || parseNumber(by.total) !== null); if (is) anchors.push(r); for (const c of r.cells) (is ? under(c) : over(c, 0.3))?.xs.push({ x: c.x0, w: is ? 3 : 1 }); }
    const place = (c: Cell) => { let best: Head | null = null; let most = 0; for (const h of heads) { const n = h.xs.reduce((a, v) => a + (Math.abs(v.x - c.x0) < 3 ? v.w : 0), 0); if (n > most) { most = n; best = h; } } return best ?? under(c); };
    const groups = new Map(anchors.map((a) => [a, [a]]));
    for (const r of body) {
      if (groups.has(r) || r.cells.some((c) => isMoney(c.text))) continue; let best: Row | null = null; let near = Infinity;
      for (const a of anchors) { const d = Math.abs(a.y - r.y); if (d < near || (d === near && a.y > r.y)) { near = d; best = a; } }
      if (best && near <= 2.6 * r.h && Math.abs(top - r.y) >= near) groups.get(best)!.push(r);
    }
    for (const [a, near] of groups) {
      if (lines.length >= MAX_LINES) break; const own = sorted(a, place); const by: ByRole = { ...own }; for (const k of TEXT) by[k] = '';
      for (const r of near.sort((x, y) => y.y - x.y)) { const p = r === a ? own : sorted(r, place); for (const k of TEXT) by[k] = join(by[k], p[k]); }
      const l = toLine(by, each); if (l) lines.push(l);
    }
  }
  return { header: columns.length > 0, lines, columns };
}
/** No headings: "qty code description price amount", or "code description qty price amount". */
function guess(rows: string[]): RawLine[] {
  const out: RawLine[] = [];
  for (const r of rows) {
    if (STOP.test(r) || r.length > 400 || out.length >= MAX_LINES) continue; let l: RawLine | null = null;
    const a = r.match(/^\s*(\d{1,5}(?:\.\d+)?\s+(?:(?:DOZ|DZN|PCS|CTN|PKG|[A-Z]{2})\s+)?)([A-Z0-9][\w./-]{1,24})\s+(.{3,}?)\s+\$?([\d,]+\.\d{2,4})\s+\$?([\d,]+\.\d{2})\s*$/i); if (a) l = toLine({ qty: a[1], code: a[2], description: a[3], unit_cost: a[4], total: a[5] });
    else { const b = r.match(/^\s*([A-Z0-9][\w./-]{1,24})\s+(.{3,}?)\s+(\d{1,5}(?:\.\d+)?\s+(?:(?:DOZ|DZN|PCS|CTN|PKG|[A-Z]{2})\s+)?)\$?([\d,]+\.\d{2,4})\s+\$?([\d,]+\.\d{2})\s*$/i); if (b) l = toLine({ code: b[1], description: b[2], qty: b[3], unit_cost: b[4], total: b[5] }); }
    if (l) { l.checks.push('Read without column names. Check this line.'); out.push(l); }
  }
  return out;
}

/* ---- invoice number, date and totals ---- */
/** The value printed under a heading: "Invoice #" with "158016" below it. */
function below(rows: Row[], re: RegExp) {
  for (let i = 0; i < Math.min(rows.length, 120); i++) for (const c of rows[i].cells) { if (!re.test(c.text.trim())) continue; for (let j = i + 1; j < rows.length && rows[j].page === rows[i].page && rows[i].y - rows[j].y <= 3.5 * rows[i].h; j++) { const v = rows[j].cells.find((d) => d.x1 > c.x0 - 10 && d.x0 < c.x1 + 10); if (v) return v.text.trim(); } }
  return '';
}
function about(text: string, rows?: Row[]) {
  const t = text.replace(/\s+/g, ' '); const find = (re: RegExp) => t.match(re)?.[1] ?? ''; const sum = (re: RegExp) => { const m = find(re); return m ? parseNumber(m) : null; };
  let number = find(/(?:invoice\s*(?:no\.?|number|num|#)|factuur\s*(?:nummer|nr\.?)|factura\s*(?:no\.?|n[uú]mero|#)|facture\s*(?:n[o°]\.?|num[eé]ro))\s*[:#.]?\s*([A-Z0-9][A-Z0-9/-]{2,24})/i) || find(/\binv\s*#\s*([A-Z0-9][A-Z0-9/-]{2,24})/i); if (!/\d/.test(number)) number = '';
  let date = find(/(?:invoice\s*|factuur\s*)?(?:date|datum|fecha)\s*[:.]?\s*(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2,8}\.? \d{1,2},? \d{4}|\d{1,2} [A-Z][a-z]{2,8}\.? \d{4})/i);
  if (rows && !number) { const v = below(rows, /^(invoice|inv\.?)\s*(#|no\.?|number|num)\s*:?$/i); if (/^(?=.*\d)[A-Z0-9][A-Z0-9/-]{2,24}$/i.test(v)) number = v; } if (rows && !date) { const v = below(rows, /^(invoice\s*)?(date|datum|fecha)\s*:?$/i); if (/^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2})$/.test(v)) date = v; }
  return { number, date, subtotal: sum(/sub\s*-?\s*tota+l\s*[:$€]?\s*[$€]?\s*([\d,.]*\d[.,]\d{2})\b/i) };
}

export interface ReadInvoice { kind: 'pdf' | 'csv' | 'xlsx'; number: string; date: string; subtotal: number | null; lines: RawLine[]; columns: Column[]; notes: string[]; /** the first words, to look for the supplier's name */ top: string }
export async function readInvoice(bytes: Buffer, name: string, saved: Layout = {}, scan?: ScanWords): Promise<ReadInvoice> {
  if (!scan && !bytes.length) throw badRequest('INVOICE_FILE', 'The file is empty.'); if (bytes.length > MAX_FILE) throw badRequest('INVOICE_FILE', 'The file is too large. 5 MB at most.');
  const ext = extname(name).toLowerCase(); const head = bytes.subarray(0, 1024).toString('latin1'); let kind: ReadInvoice['kind']; let table: Table; let text: string; let rows: Row[] | undefined; let guessed = false;
  if (scan || head.includes('%PDF')) {
    kind = 'pdf'; rows = scan ? scanRows(scan) : await pdfRows(bytes); const flat = rows.map((r) => r.cells.map((c) => c.text).join('  ')); text = flat.join('\n'); if (text.replace(/\s/g, '').length < 15) throw badRequest(scan ? 'INVOICE_FILE' : 'INVOICE_SCAN', scan ? 'No text could be read. Take the photo again: flat, straight from above, in good light, with the whole page in view.' : 'This PDF is a scan or a photo, with no text in it.');
    table = pdfLines(rows, saved); if (!table.lines.length) { const g = guess(flat); if (g.length) { table = { ...table, lines: g }; guessed = true; } }
  } else if (head.startsWith('PK')) { kind = 'xlsx'; const list = xlsxRows(bytes); text = list.map((r) => Array.from(r, (c) => c ?? '').join('  ')).join('\n'); table = tableLines(list, saved); }
  else if (ext === '.xls' || head.startsWith('\xd0\xcf')) throw badRequest('INVOICE_FILE', 'Old .xls files cannot be read. Open it in Excel and save it as .xlsx or CSV.');
  else {
    kind = 'csv'; let s: string; try { s = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { s = new TextDecoder('windows-1252').decode(bytes); } if (s.includes('\0') || !['.csv', '.txt', '.tsv', ''].includes(ext)) throw badRequest('INVOICE_FILE', 'Use a PDF, CSV or Excel (.xlsx) invoice.'); text = s;
    table = [',', ';', '\t'].map((sep) => tableLines(parseCsv(s, sep), saved)).sort((a, b) => b.lines.length - a.lines.length || Number(b.header) - Number(a.header))[0]; // the first line may be a title, so it cannot say which separator is used
  }
  const info = about(text, rows); const notes: string[] = [];
  if (scan) notes.push('Read from a picture, so a letter or a number can be wrong. Compare every line with the paper.');
  if (guessed) notes.push('No column names were found, so lines were read from their layout. Check every line.');
  if (!table.lines.length) notes.push(table.header ? 'The column names were found, but no lines under them. Check which column is which.' : 'No invoice lines were found. Is this an itemised invoice? You can still add lines by hand.');
  if (table.lines.length >= MAX_LINES) notes.push(`Only the first ${MAX_LINES} lines were read.`);
  const sum = round(table.lines.reduce((a, l) => a + Math.max(0, l.total ?? 0), 0), 2); if (info.subtotal !== null && table.lines.length && Math.abs(sum - info.subtotal) > 0.05) notes.push(`The lines add up to ${sum.toFixed(2)}, but the invoice says ${info.subtotal.toFixed(2)}. A line may be missing or misread.`);
  return { kind, ...info, lines: table.lines, columns: table.columns, notes, top: text.slice(0, 2500) };
}
