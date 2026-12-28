import { formatMoney } from './money.js';
import { qtyText } from './weight.js';

const zplSafe = (s: string) => s.replace(/[\^~\\]/g, ' ').replace(/[\r\n]+/g, ' ').slice(0, 60);
export interface LabelData { name: string; barcode: string; sku: string; prices: { code: string; cents: number }[] }
/** 2.25" x 1.25" at 203 dpi. Only name, barcode, SKU and prices: no vendor, cost or date codes. */
export function zplLabel(d: LabelData, qty = 1): string {
  const code = d.barcode.replace(/[^\x20-\x7e]/g, '').replace(/[\^~]/g, '');
  const bc = /^\d{12,13}$/.test(code) ? `^BEN,60,Y,N^FD${code.padStart(13, '0').slice(0, 12)}^FS` : `^BCN,60,Y,N,N^FD${code}^FS`;
  return ['^XA', '^CI28', '^PW457', '^LL254', `^FO15,12^A0N,28,28^FB427,2,0,L^FD${zplSafe(d.name)}^FS`, `^FO15,76^BY2${bc}`,
    `^FO15,168^A0N,20,20^FDSKU ${zplSafe(d.sku)}^FS`,
    ...d.prices.slice(0, 3).map((p, i) => `^FO${15 + i * 150},198^A0N,${i ? 24 : 36},${i ? 24 : 36}^FD${formatMoney(p.cents, p.code)}^FS`),
    `^PQ${Math.max(1, Math.min(500, Math.floor(qty)))}`, '^XZ'].join('\n');
}

const ESC = '\x1b'; const GS = '\x1d';
const clean = (s: string) => s.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
export const ESCPOS = {
  init: `${ESC}@`, boldOn: `${ESC}E\x01`, boldOff: `${ESC}E\x00`, center: `${ESC}a\x01`, left: `${ESC}a\x00`,
  big: `${GS}!\x11`, huge: `${GS}!\x33`, normal: `${GS}!\x00`, cut: `\n\n\n${GS}V\x42\x00`, kick: `${ESC}p\x00\x19\xfa`,
};
const row = (l: string, r: string, w = 42) => { const a = clean(l).slice(0, w - r.length - 1); return a + ' '.repeat(Math.max(1, w - a.length - r.length)) + r; };
export interface ReceiptData {
  business: string; location: string; receipt_no: string; date: string; cashier: string; currency: string; order_no?: string | null; table?: string | null;
  lines: { name: string; qty: number; total: number; modifiers?: string[]; unit?: string; unit_price?: number }[]; offers?: { name: string; saving: number }[];
  subtotal: number; discount: number; taxes: Record<string, number>; gratuity: number; tip: number; total: number;
  payments: { method: string; currency: string; amount: number; rate: number }[]; change?: { currency: string; amount: number } | null;
  footer?: string; training?: boolean; bag_checklist?: boolean;
}
export function escposReceipt(r: ReceiptData): string {
  const o: string[] = [ESCPOS.init, ESCPOS.center];
  if (r.training) o.push(ESCPOS.boldOn, '*** TRAINING - NOT A SALE ***\n', ESCPOS.boldOff);
  o.push(ESCPOS.big, `${clean(r.business)}\n`, ESCPOS.normal, `${clean(r.location)}\n`);
  if (r.order_no) o.push(ESCPOS.huge, ESCPOS.boldOn, `#${r.order_no}\n`, ESCPOS.boldOff, ESCPOS.normal);
  o.push(ESCPOS.left, `${r.receipt_no}  ${r.date}\nCashier: ${clean(r.cashier)}${r.table ? `   Table: ${clean(r.table)}` : ''}\n`, '-'.repeat(42), '\n');
  for (const l of r.lines) { o.push(row(`${r.bag_checklist ? '[ ] ' : ''}${qtyText(l.qty, l.unit)} x ${l.name}`, (l.total / 100).toFixed(2)), '\n'); if (l.unit && l.unit !== 'each' && l.unit_price !== undefined) o.push(`     ${(l.unit_price / 100).toFixed(2)} per ${l.unit}\n`); for (const m of l.modifiers ?? []) o.push(`     + ${clean(m)}\n`); }
  o.push('-'.repeat(42), '\n', row('Subtotal', (r.subtotal / 100).toFixed(2)), '\n');
  if (r.discount) o.push(row('Discount', (-r.discount / 100).toFixed(2)), '\n'); for (const f of r.offers ?? []) o.push(row(`  ${f.name}`, (-f.saving / 100).toFixed(2)), '\n');
  for (const [n, a] of Object.entries(r.taxes)) o.push(row(n, (a / 100).toFixed(2)), '\n');
  if (r.gratuity) o.push(row('Gratuity', (r.gratuity / 100).toFixed(2)), '\n');
  if (r.tip) o.push(row('Tip', (r.tip / 100).toFixed(2)), '\n');
  o.push(ESCPOS.boldOn, row('TOTAL', formatMoney(r.total, r.currency)), '\n', ESCPOS.boldOff);
  for (const p of r.payments) o.push(row(`${p.method}${p.rate !== 1 ? ` @ ${p.rate}` : ''}`, formatMoney(p.amount, p.currency)), '\n');
  if (r.change?.amount) o.push(row('Change', formatMoney(r.change.amount, r.change.currency)), '\n');
  o.push('\n', ESCPOS.center, (r.footer ?? 'Thank you!').split('\n').map(clean).join('\n'), ESCPOS.cut);
  return o.join('');
}
export interface KitchenData { station: string; order_no?: string | null; table?: string | null; server: string; time: string; course: number; rush?: boolean; allergy?: string | null; items: { name: string; qty: number; seat?: number | null; modifiers?: string[]; notes?: string | null }[] }
export function escposKitchen(k: KitchenData): string {
  const o = [ESCPOS.init, ESCPOS.center, ESCPOS.huge, `${clean(k.table ? `T ${k.table}` : `#${k.order_no ?? ''}`)}\n`, ESCPOS.normal, ESCPOS.boldOn];
  if (k.rush) o.push('*** RUSH ***\n');
  if (k.allergy) o.push(ESCPOS.big, `!! ALLERGY: ${clean(k.allergy)} !!\n`, ESCPOS.normal);
  o.push(ESCPOS.boldOff, ESCPOS.left, `${clean(k.station)}  Course ${k.course}  ${k.time}\nServer: ${clean(k.server)}\n`, '-'.repeat(42), '\n');
  for (const i of k.items) { o.push(ESCPOS.big, `${i.qty} x ${clean(i.name)}\n`, ESCPOS.normal); if (i.seat) o.push(`   Seat ${i.seat}\n`); for (const m of i.modifiers ?? []) o.push(`   > ${clean(m)}\n`); if (i.notes) o.push(`   ** ${clean(i.notes)}\n`); }
  o.push(ESCPOS.cut);
  return o.join('');
}
/** The amounts below the items, in the order they are printed. */
function sums(r: ReceiptData): [string, string][] {
  const m = (n: number) => (n / 100).toFixed(2); const o: [string, string][] = [['Subtotal', m(r.subtotal)]]; if (r.discount) o.push(['Discount', m(-r.discount)]); for (const f of r.offers ?? []) o.push([`  ${f.name}`, m(-f.saving)]);
  for (const [n, a] of Object.entries(r.taxes)) o.push([n, m(a)]); if (r.gratuity) o.push(['Gratuity', m(r.gratuity)]); if (r.tip) o.push(['Tip', m(r.tip)]); return o;
}
const paidBy = (r: ReceiptData): [string, string][] => [...r.payments.map((p): [string, string] => [p.method[0].toUpperCase() + p.method.slice(1), formatMoney(p.amount, p.currency)]), ...(r.change?.amount ? [['Change', formatMoney(r.change.amount, r.change.currency)] as [string, string]] : [])];
/** For a message: no columns, because phones do not use a fixed-width font. */
export function textReceipt(r: ReceiptData): string {
  const o = [r.business, r.location, `Receipt ${r.receipt_no}`, r.date, '']; if (r.training) o.unshift('TRAINING - NOT A SALE');
  for (const l of r.lines) { o.push(`${qtyText(l.qty, l.unit)} x ${l.name}: ${(l.total / 100).toFixed(2)}`); for (const m of l.modifiers ?? []) o.push(`  + ${m}`); }
  o.push('', ...sums(r).map(([a, b]) => `${a}: ${b}`), `TOTAL: ${formatMoney(r.total, r.currency)}`, ...paidBy(r).map(([a, b]) => `${a}: ${b}`)); if (r.footer) o.push('', r.footer); return o.join('\n');
}
const html = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** For email: a table with its styles on the elements, which is all that mail programs agree on. */
export function htmlReceipt(r: ReceiptData): string {
  const tr = (a: string, b: string, s = '') => `<tr><td style="padding:3px 0;${s}">${a}</td><td align="right" style="padding:3px 0 3px 16px;white-space:nowrap;${s}">${html(b)}</td></tr>`; const rule = '<tr><td colspan="2" style="border-top:1px solid #cccccc;padding:3px 0"></td></tr>';
  const small = (x: string) => `<div style="color:#666666;font-size:13px">${html(x)}</div>`;
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f4"><table role="presentation" align="center" width="420" style="max-width:100%;background:#ffffff;padding:24px;font:15px Arial,sans-serif;color:#111111"><tr><td colspan="2" align="center" style="padding-bottom:16px">${r.training ? '<b>TRAINING - NOT A SALE</b><br>' : ''}<b style="font-size:20px">${html(r.business)}</b>${small(r.location)}${small(`Receipt ${r.receipt_no}`)}${small(r.date)}</td></tr>${r.lines.map((l) => tr(`${html(`${qtyText(l.qty, l.unit)} x ${l.name}`)}${l.unit && l.unit !== 'each' && l.unit_price !== undefined ? small(`${(l.unit_price / 100).toFixed(2)} per ${l.unit}`) : ''}${(l.modifiers ?? []).map((m) => small(`+ ${m}`)).join('')}`, (l.total / 100).toFixed(2))).join('')}${rule}${sums(r).map(([a, b]) => tr(html(a), b)).join('')}${tr('Total', formatMoney(r.total, r.currency), 'font-weight:bold;font-size:18px')}${paidBy(r).map(([a, b]) => tr(html(a), b)).join('')}${r.footer ? `<tr><td colspan="2" align="center" style="padding-top:16px;color:#666666">${html(r.footer).replace(/\n/g, '<br>')}</td></tr>` : ''}</table></body></html>`;
}
/** Digits only, the way wa.me wants them. Null when the country code cannot be there. */
export function waNumber(phone: string): string | null { const t = phone.trim(); const d = t.replace(/\D/g, '').replace(/^00/, ''); return /^(\+|00)/.test(t) && d.length >= 7 && d.length <= 15 && d[0] !== '0' ? d : null; }
