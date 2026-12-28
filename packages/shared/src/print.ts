import { formatMoney } from './money.js';
import { qtyText } from './weight.js';

const ESC = '\x1b'; const GS = '\x1d';
const clean = (s: string) => s.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
export const ESCPOS = {
  init: `${ESC}@`, boldOn: `${ESC}E\x01`, boldOff: `${ESC}E\x00`, center: `${ESC}a\x01`, left: `${ESC}a\x00`,
  big: `${GS}!\x11`, huge: `${GS}!\x33`, normal: `${GS}!\x00`, tall: `${GS}!\x01`, cut: `\n\n\n${GS}V\x42\x00`, cutOnly: `${GS}V\x42\x00`, kick: `${ESC}p\x00\x19\xfa`,
};
/** Cuts at spaces where it can, so no word is lost at the edge of the paper. */
export function wrapText(s: string, w: number): string[] { const o: string[] = []; let l = ''; for (let word of s.split(' ')) { while (word.length > w) { if (l) { o.push(l); l = ''; } o.push(word.slice(0, w)); word = word.slice(w); } if (l && l.length + 1 + word.length > w) { o.push(l); l = word; } else l = l ? `${l} ${word}` : word; } if (l || !o.length) o.push(l); return o; }
/** A name with its amount at the right edge. A long name goes on below. */
const row = (l: string, r: string, w: number) => { const pad = /^ */.exec(l)![0]; const [a, ...more] = wrapText(clean(l).trim(), Math.max(4, w - r.length - 1 - pad.length)); return [pad + a + ' '.repeat(Math.max(1, w - pad.length - a.length - r.length)) + r, ...more.map((x) => `${pad}  ${x}`)].join('\n'); };
/** How receipts look, from the location's settings. */
export interface ReceiptLayout { receipt_cols: number; receipt_header: string; receipt_big_name: boolean; receipt_large: boolean; receipt_show_cashier: boolean; receipt_feed: number }
export const RECEIPT_LAYOUT: ReceiptLayout = { receipt_cols: 42, receipt_header: '', receipt_big_name: true, receipt_large: false, receipt_show_cashier: true, receipt_feed: 3 };
export interface ReceiptData {
  business: string; location: string; receipt_no: string; date: string; cashier: string; currency: string; order_no?: string | null; table?: string | null;
  lines: { name: string; qty: number; total: number; modifiers?: string[]; unit?: string; unit_price?: number }[]; offers?: { name: string; saving: number }[];
  subtotal: number; discount: number; taxes: Record<string, number>; gratuity: number; tip: number; total: number;
  payments: { method: string; currency: string; amount: number; rate: number }[]; change?: { currency: string; amount: number } | null;
  footer?: string; training?: boolean; bag_checklist?: boolean; layout?: Partial<ReceiptLayout>;
}
export function escposReceipt(r: ReceiptData): string {
  const y = { ...RECEIPT_LAYOUT, ...r.layout }; const w = y.receipt_cols; const line = `${'-'.repeat(w)}\n`; const amt = (l: string, n: number | string) => `${row(l, typeof n === 'number' ? (n / 100).toFixed(2) : n, w)}\n`; const mid = (t: string, at = w) => t.split('\n').flatMap((x) => wrapText(clean(x).trim(), at)).join('\n');
  const o: string[] = [ESCPOS.init, ESCPOS.center];
  if (r.training) o.push(ESCPOS.boldOn, '*** TRAINING - NOT A SALE ***\n', ESCPOS.boldOff);
  o.push(y.receipt_big_name ? ESCPOS.big : ESCPOS.boldOn, `${mid(r.business, y.receipt_big_name ? Math.floor(w / 2) : w)}\n`, y.receipt_big_name ? ESCPOS.normal : ESCPOS.boldOff, `${mid(r.location)}\n`); if (y.receipt_header.trim()) o.push(`${mid(y.receipt_header)}\n`);
  if (r.order_no) o.push(ESCPOS.huge, ESCPOS.boldOn, `#${r.order_no}\n`, ESCPOS.boldOff, ESCPOS.normal);
  if (y.receipt_large) o.push(ESCPOS.tall); const id = `${r.receipt_no}  ${r.date}`; const who = [y.receipt_show_cashier && `Cashier: ${clean(r.cashier)}`, r.table && `Table: ${clean(r.table)}`].filter(Boolean).join('   ');
  o.push(ESCPOS.left, id.length > w ? `${r.receipt_no}\n${r.date}\n` : `${id}\n`, who ? `${wrapText(who, w).join('\n')}\n` : '', line);
  for (const l of r.lines) { o.push(amt(`${r.bag_checklist ? '[ ] ' : ''}${qtyText(l.qty, l.unit)} x ${l.name}`, l.total)); if (l.unit && l.unit !== 'each' && l.unit_price !== undefined) o.push(`     ${(l.unit_price / 100).toFixed(2)} per ${l.unit}\n`); for (const m of l.modifiers ?? []) o.push(`     + ${clean(m)}\n`); }
  o.push(line, amt('Subtotal', r.subtotal));
  if (r.discount) o.push(amt('Discount', -r.discount)); for (const f of r.offers ?? []) o.push(amt(`  ${f.name}`, -f.saving));
  for (const [n, a] of Object.entries(r.taxes)) o.push(amt(n, a));
  if (r.gratuity) o.push(amt('Gratuity', r.gratuity));
  if (r.tip) o.push(amt('Tip', r.tip));
  o.push(ESCPOS.boldOn, amt('TOTAL', formatMoney(r.total, r.currency)), ESCPOS.boldOff);
  for (const p of r.payments) o.push(amt(`${p.method}${p.rate !== 1 ? ` @ ${p.rate}` : ''}`, formatMoney(p.amount, p.currency)));
  if (r.change?.amount) o.push(amt('Change', formatMoney(r.change.amount, r.change.currency)));
  o.push('\n', ESCPOS.center, mid(r.footer ?? 'Thank you!'), '\n'.repeat(Math.max(1, y.receipt_feed)), ESCPOS.cutOnly);
  return o.join('');
}
/** Any report as a receipt: a title, then parts with a name on the left and an amount on the right. */
export function escposReport(r: { title: string; lines: string[]; parts: { head: string; rows: { l: string; v: string; b?: boolean }[] }[]; notes?: string[] }, layout?: Partial<ReceiptLayout>): string {
  const y = { ...RECEIPT_LAYOUT, ...layout }; const w = y.receipt_cols; const o = [ESCPOS.init, ESCPOS.center, ESCPOS.big, `${wrapText(clean(r.title), Math.floor(w / 2)).join('\n')}\n`, ESCPOS.normal, ...r.lines.map((l) => `${wrapText(clean(l), w).join('\n')}\n`), ESCPOS.left];
  for (const p of r.parts) { if (!p.rows.length) continue; o.push(`${'-'.repeat(w)}\n`, ESCPOS.boldOn, `${wrapText(clean(p.head), w).join('\n')}\n`, ESCPOS.boldOff); for (const x of p.rows) o.push(...(x.b ? [ESCPOS.boldOn, `${row(x.l, clean(x.v), w)}\n`, ESCPOS.boldOff] : [`${row(x.l, clean(x.v), w)}\n`])); }
  for (const n of r.notes ?? []) o.push(`${'-'.repeat(w)}\n${wrapText(clean(n), w).join('\n')}\n`); o.push('\n'.repeat(Math.max(1, y.receipt_feed)), ESCPOS.cutOnly); return o.join('');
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
