import { z } from 'zod';
import { zId } from './schemas.js';

/* ---- what to order ---- */
/** Days a delivery takes when the supplier has none filled in. */
export const DEFAULT_LEAD_DAYS = 7;
/** Days of stock that should still be there when the delivery arrives. */
export const SPARE_DAYS = 3;
export const reorderQuerySchema = z.object({ location_id: zId, cover: z.coerce.number().int().min(1).max(180).default(30), window: z.coerce.number().int().min(14).max(180).default(60) });
export interface StockUse {
  /** used in the period: sold and cooked with, less what came back */ used: number; /** days since it first came in, at most the period */ days_known: number; /** of those, days with nothing on the shelf */ days_out: number;
  on_hand: number; on_order: number; min_qty: number; max_qty: number; lead_days: number | null; unit: string;
}
export interface Suggestion { qty: number; per_day: number; /** until the shelf is empty; null when nothing sells */ days_left: number | null; reason: 'sales' | 'minimum'; /** the product's maximum made the order smaller */ capped: boolean }
/**
 * How many to order now, or null when there is enough. Days without stock are left out, or an item that sold out would look slow.
 * At least two weeks are counted (one for a new product), so that one good day does not order a mountain.
 */
export function suggestOrder(x: StockUse, cover: number): Suggestion | null {
  const known = Math.max(0, x.days_known); const days = Math.max(known - Math.max(0, x.days_out), known >= 14 ? 14 : Math.max(known, 7)); const rate = Math.max(0, x.used) / days;
  const lead = x.lead_days ?? DEFAULT_LEAD_DAYS; const hand = Math.max(0, x.on_hand); const have = hand + Math.max(0, x.on_order); const low = x.min_qty > 0 && have < x.min_qty; const soon = rate > 0 && have <= rate * (lead + SPARE_DAYS); if (!low && !soon) return null;
  let target = Math.max(rate * (lead + cover), low ? Math.max(x.min_qty, x.max_qty) : 0); const capped = x.max_qty > 0 && target > Math.max(x.max_qty, x.min_qty) + 1e-9; if (capped) target = Math.max(x.max_qty, x.min_qty);
  const step = x.unit === 'each' ? 1 : 10; const qty = Math.ceil((target - have) * step - 1e-6) / step; if (qty <= 0) return null;
  return { qty, per_day: Math.round(rate * 100) / 100, days_left: rate > 0 ? Math.floor(hand / rate) : null, reason: soon ? 'sales' : 'minimum', capped };
}

/* ---- the order on paper ---- */
export interface OrderDoc { business: string; address: string; location: string; number: string; date: string; expected: string; supplier: string; currency: string; notes: string; lines: { name: string; sku: string; barcode: string; qty: number; unit: string; unit_cost: number }[] }
const esc = (x: unknown) => String(x ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const amount = (n: number) => (n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const lineTotal = (l: OrderDoc['lines'][number]) => Math.round(l.qty * l.unit_cost); const total = (o: OrderDoc) => o.lines.reduce((a, l) => a + lineTotal(l), 0); const count = (l: OrderDoc['lines'][number]) => `${l.qty}${l.unit === 'each' ? '' : ` ${l.unit}`}`;
/** One page to print or email. Styles are on the elements, because mail programs drop style sheets. */
export function orderHtml(o: OrderDoc): string {
  const th = (t: string, right = true) => `<th style="padding:6px 8px;border-bottom:2px solid #333;text-align:${right ? 'right' : 'left'}">${t}</th>`; const td = (t: string, right = true) => `<td style="padding:6px 8px;border-bottom:1px solid #ddd;vertical-align:top;text-align:${right ? 'right' : 'left'}">${t}</td>`;
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111;max-width:720px;margin:0 auto"><h1 style="font-size:22px;margin:0">${esc(o.business)}</h1>
<h2 style="font-size:18px;margin:24px 0 4px">Purchase order ${esc(o.number)}</h2><div>To <b>${esc(o.supplier)}</b></div><div>Date: ${esc(o.date)}</div>${o.expected ? `<div>Wanted by: <b>${esc(o.expected)}</b></div>` : ''}<div>Deliver to: ${esc([o.location, o.address].filter(Boolean).join(', '))}</div>
<table style="width:100%;border-collapse:collapse;margin-top:16px"><thead><tr>${th('Item', false)}${th('Quantity')}${th('Unit cost')}${th(`Amount (${esc(o.currency)})`)}</tr></thead><tbody>${o.lines.map((l) => `<tr>${td(`${esc(l.name)}<div style="color:#555;font-size:12px">${esc([l.sku, l.barcode].filter(Boolean).join(' · '))}</div>`, false)}${td(esc(count(l)))}${td(amount(l.unit_cost))}${td(amount(lineTotal(l)))}</tr>`).join('')}</tbody><tfoot><tr><td colspan="3" style="padding:6px 8px;text-align:right"><b>Total</b></td><td style="padding:6px 8px;text-align:right;white-space:nowrap"><b>${esc(o.currency)} ${amount(total(o))}</b></td></tr></tfoot></table>${o.notes ? `<p style="white-space:pre-line">${esc(o.notes)}</p>` : ''}</div>`;
}
export const orderText = (o: OrderDoc): string => [o.business, `Purchase order ${o.number} for ${o.supplier}`, `Date: ${o.date}`, ...(o.expected ? [`Wanted by: ${o.expected}`] : []), `Deliver to: ${[o.location, o.address].filter(Boolean).join(', ')}`, '', ...o.lines.map((l) => `${count(l)} x ${l.name} (${l.barcode || l.sku})`), '', `Total: ${o.currency} ${amount(total(o))}`, ...(o.notes ? ['', o.notes] : [])].join('\n');
