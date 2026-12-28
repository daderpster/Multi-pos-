import { z } from 'zod';
import { zCurrencyCode, zId } from './schemas.js';
/** What a column of a supplier's invoice can mean. */
export const INVOICE_COLUMNS = ['qty', 'code', 'barcode', 'description', 'design', 'unit_cost', 'total', 'pack', 'unit', 'ignore'] as const;
export type InvoiceColumn = (typeof INVOICE_COLUMNS)[number];
export const INVOICE_COLUMN_NAMES: Record<InvoiceColumn, string> = { qty: 'Quantity', code: 'Item code', barcode: 'Barcode', description: 'Description', design: 'Design number', unit_cost: 'Cost', total: 'Line total', pack: 'Units per pack', unit: 'Unit letters (EA, DZ, CS)', ignore: 'Ignore' };
/** draft: being checked. counting: waiting for someone to count the boxes. counted: ready to receive. */
export const INVOICE_STATUS = { draft: 'Draft', counting: 'Waiting to be counted', counted: 'Ready to receive', received: 'Received', cancelled: 'Cancelled' } as const;
export type InvoiceStatus = keyof typeof INVOICE_STATUS;

const units = z.number().finite().min(0).max(100_000); const cents = z.number().finite().min(-1_000_000_000).max(1_000_000_000); const price = z.number().int().min(0).max(1_000_000_000); const str = (n: number) => z.string().trim().max(n).default('');
/** Costs are cents with decimals, in the invoice's currency: 12.5 is twelve and a half cents. */
export const invoiceLineSchema = z.object({
  qty: z.number().finite().min(-100_000).max(100_000).default(0), pack: z.number().int().min(1).max(1000).default(1), /** the letters on the invoice: EA, DZ, CS */ um: str(20), /** false: it counts in cases or packs, and nobody has said yet how many units are in one */ pack_known: z.boolean().default(true), /** what unit_cost pays for */ cost_per: z.enum(['pack', 'unit']).default('pack'), code: str(60), design: str(40), barcode: str(20), description: str(300), unit_cost: cents.nullable().default(null), total: cents.nullable().default(null), checks: z.array(z.string().max(300)).max(6).default([]),
  /** when what arrived goes bad */ expires_on: z.iso.date().nullable().default(null),
  action: z.enum(['match', 'new', 'skip']), /** the product already in the store, or for one with sizes its variant group */ product_id: zId.nullable().default(null), group: z.string().max(100).nullable().default(null),
  sizes: z.array(z.object({ product_id: zId.nullable().default(null), size: z.string().trim().max(40), qty: units.nullable().default(null) })).max(60).nullable().default(null), new_price: price.nullable().default(null),
  fresh: z.object({ name: str(200), sku: str(60), barcode: str(20), price: price.nullable().default(null), category_id: zId.nullable().default(null) }).nullable().default(null),
});
type Counted = { got?: number; serials?: string[] };
type Parsed = z.output<typeof invoiceLineSchema>;
export type InvoiceSize = NonNullable<Parsed['sizes']>[number] & Counted;
export type InvoiceLine = Omit<Parsed, 'sizes'> & Counted & { sizes: InvoiceSize[] | null };
export const invoiceColumnsSchema = z.array(z.object({ label: z.string().max(200), role: z.enum(INVOICE_COLUMNS) })).max(60);
export const invoiceSaveSchema = z.object({
  location_id: zId, supplier_id: zId.nullable().default(null), number: str(60), invoice_date: str(40), currency: zCurrencyCode.nullable().default(null), po_id: zId.nullable().default(null), file_name: str(200), notes: str(1000), subtotal: cents.nullable().default(null),
  lines: z.array(invoiceLineSchema).max(500), /** set to remember what each column means for this supplier */ remember_columns: invoiceColumnsSchema.nullable().default(null), /** true sends it on to be counted */ send: z.boolean().default(false),
});
const counted = { got: units, serials: z.array(z.string().trim().min(1).max(100)).max(5000).default([]) };
export const invoiceCountSchema = z.object({ note: str(500), /** one entry per invoice line, in the same order */ lines: z.array(z.object({ ...counted, sizes: z.array(z.object(counted)).max(60).nullable().default(null) })).min(1).max(500) });

const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** Single units on a line: 2 boxes of 12 are 24. */
export const lineUnits = (l: Pick<InvoiceLine, 'qty' | 'pack'>): number => r3(l.qty * (l.pack || 1));
export const sizeUnits = (sizes: { qty: number | null }[]): number => r3(sizes.reduce((a, s) => a + (s.qty ?? 0), 0));
/** What one unit costs in the store's own currency, in cents with decimals. */
export const lineCost = (l: Pick<InvoiceLine, 'unit_cost' | 'pack' | 'cost_per'>, rate = 1): number | null => (l.unit_cost === null ? null : Math.round((l.unit_cost / (l.cost_per === 'unit' ? 1 : l.pack || 1)) * rate * 10000) / 10000);
/** What the whole line costs, in the invoice's currency. */
export const lineAmount = (l: Pick<InvoiceLine, 'qty' | 'unit_cost' | 'pack' | 'cost_per'>): number => (l.unit_cost ?? 0) * (l.cost_per === 'unit' ? lineUnits(l) : l.qty);
/** Whether a cost is for the pack or for one unit: the line total says so. */
export function costPer(l: { qty: number; pack: number; unit_cost: number | null; total: number | null }): 'pack' | 'unit' {
  if (l.pack <= 1 || l.unit_cost === null || l.total === null) return 'pack'; const off = (n: number) => Math.abs(l.unit_cost! * n - l.total!); return off(l.qty * l.pack) < off(l.qty) ? 'unit' : 'pack';
}
const words = (s: string, size: number | null) => s.split(' ').map((w) => [w, size] as const);
const UNITS = new Map<string, number | null>([...words('EA EACH PC PCS PCE PIECE PIECES UN UNIT UNITS UD UDS UNIDAD UNIDADES ST STK STUK STUKS PIEZA PIEZAS PZ PZA PR PAIR PRS SET', 1), ...words('DZ DZN DZS DOZ DOZEN DOZENS DOZIJN DOCENA DOCENAS DOUZAINE', 12), ...words('HD HDZ', 6), ...words('GR GRS GROSS', 144),
  ...words('CS CSE CASE CASES CT CTN CTNS CRT CARTON CARTONS BX BXS BOX BOXES PK PKS PKG PKT PACK PACKS PACKET BDL BUNDLE INR INNER DOOS PAK CAJA CAJAS CJ PAQ PAQUETE PAQUETES COLIS DSP DISPLAY SLV SLEEVE', null)]);
/** "DZ" is 12, "CS/12" and "12/CS" are 12, "EA" is 1. A case or pack without a number has size null: unknown. Anything else is no unit at all. */
export function unitOf(text: string | null | undefined): { size: number | null } | null {
  const m = /^(?:(\d{1,4})\s*[/x-]?\s*)?([A-Z]+)\.?(?:\s*(?:[/x-]|OF)?\s*(\d{1,4}))?$/i.exec((text ?? '').trim()); const size = m ? UNITS.get(m[2].toUpperCase()) : undefined; if (!m || size === undefined) return null;
  const before = Number(m[1] || 1); const n = size === null ? (before > 1 ? before : Number(m[3] || 0)) : size === 1 ? Math.max(before, Number(m[3] || 1)) : before * size; return { size: n >= 1 && n <= 1000 ? n : null };
}
export const marginOf = (sell: number | null | undefined, cost: number | null): number | null => (sell && sell > 0 && cost !== null ? Math.round(((sell - cost) / sell) * 1000) / 10 : null);
/** The price that leaves this margin on this cost, or nothing when there is none. */
export const priceAt = (cost: number | null, margin: number): number | null => (cost !== null && cost > 0 && margin < 100 ? Math.max(0, Math.round(cost / (1 - margin / 100))) : null);
