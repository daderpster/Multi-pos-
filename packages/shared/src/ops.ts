import { z } from 'zod';
import { roundHalfUp } from './money.js';
import { saleLineSchema, zId } from './schemas.js';

/* ---- hours and pay ---- */
export const shiftSchema = z.object({ clock_in: z.iso.datetime(), clock_out: z.iso.datetime().nullable().default(null), break_minutes: z.number().int().min(0).max(720).default(0), note: z.string().trim().max(300).default('') })
  .refine((x) => !x.clock_out || Date.parse(x.clock_out) > Date.parse(x.clock_in), { message: 'The end must be after the start.', path: ['clock_out'] })
  .refine((x) => !x.clock_out || Date.parse(x.clock_out) - Date.parse(x.clock_in) <= 24 * 3600_000, { message: 'One shift can be 24 hours at most.', path: ['clock_out'] });
/** Someone still clocked in after this long most likely forgot to clock out. */
export const FORGOT_HOURS = 16;
/** Minutes worked, without the unpaid break. A shift that is still open counts until now. */
export const workedMinutes = (x: { clock_in: string | Date; clock_out: string | Date | null; break_minutes: number }, now = Date.now()): number => Math.max(0, Math.round(((x.clock_out ? new Date(x.clock_out).getTime() : now) - new Date(x.clock_in).getTime()) / 60_000) - x.break_minutes);
export const payFor = (minutes: number, hourly_rate: number): number => roundHalfUp((minutes * hourly_rate) / 60);
/** 505 minutes as "8:25". */
export const hoursText = (minutes: number): string => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;

/* ---- reservations and the waiting list ---- */
export const RESERVATION_STATUS = { booked: 'Booked', waiting: 'Waiting', seated: 'Seated', no_show: 'Did not come', cancelled: 'Cancelled' } as const;
export type ReservationStatus = keyof typeof RESERVATION_STATUS;
export const reservationSchema = z.object({ location_id: zId, waiting: z.boolean().default(false), name: z.string().trim().min(1).max(100), phone: z.string().trim().max(40).default(''), guests: z.number().int().min(1).max(500), starts_at: z.iso.datetime(), minutes: z.number().int().min(15).max(720).default(90), table_id: zId.nullable().default(null), notes: z.string().trim().max(500).default('') });
export const reservationStatusSchema = z.object({ status: z.enum(Object.keys(RESERVATION_STATUS) as [ReservationStatus]), table_id: zId.nullish() });

/* ---- quotes ---- */
export const quoteSchema = z.object({ id: zId, register_id: zId, customer_id: zId.nullable().default(null), name: z.string().trim().min(1, 'Enter who the quote is for').max(100), email: z.union([z.email(), z.literal('')]).default(''), valid_until: z.iso.date(), notes: z.string().trim().max(1000).default(''), lines: z.array(saleLineSchema).min(1).max(300), ticket_discount_pct: z.number().min(0).max(100).default(0), approval_ids: z.array(zId).max(20).default([]) });
export interface QuoteDoc { business: string; address: string; location: string; number: string; date: string; valid_until: string; name: string; currency: string; notes: string; lines: { name: string; qty: number; unit: string; unit_price: number; total: number; modifiers: string[] }[]; subtotal: number; discount: number; taxes: Record<string, number>; total: number }
const esc = (x: unknown) => String(x ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const amount = (n: number) => (n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quoteQty = (l: QuoteDoc['lines'][number]) => `${l.qty}${l.unit === 'each' ? '' : ` ${l.unit}`}`;
/** One page to print or email. Styles are on the elements, because mail programs drop style sheets. */
export function quoteHtml(q: QuoteDoc): string {
  const row = (a: string, b: string, strong = false) => `<tr><td colspan="3" style="padding:4px 8px;text-align:right">${strong ? '<b>' : ''}${esc(a)}${strong ? '</b>' : ''}</td><td style="padding:4px 8px;text-align:right;white-space:nowrap">${strong ? '<b>' : ''}${esc(b)}${strong ? '</b>' : ''}</td></tr>`;
  const th = (t: string, right = true) => `<th style="padding:6px 8px;border-bottom:2px solid #333;text-align:${right ? 'right' : 'left'}">${t}</th>`; const td = (t: string, right = true) => `<td style="padding:6px 8px;border-bottom:1px solid #ddd;vertical-align:top;text-align:${right ? 'right' : 'left'}">${t}</td>`;
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111;max-width:720px;margin:0 auto"><h1 style="font-size:22px;margin:0">${esc(q.business)}</h1><div style="color:#555">${esc([q.location !== q.business && q.location, q.address].filter(Boolean).join(', '))}</div>
<h2 style="font-size:18px;margin:24px 0 4px">Quote ${esc(q.number)}</h2><div>For <b>${esc(q.name)}</b></div><div>Date: ${esc(q.date)}</div><div>Valid until: <b>${esc(q.valid_until)}</b></div>
<table style="width:100%;border-collapse:collapse;margin-top:16px"><thead><tr>${th('Item', false)}${th('Quantity')}${th('Price')}${th(`Amount (${esc(q.currency)})`)}</tr></thead><tbody>${q.lines.map((l) => `<tr>${td(`${esc(l.name)}${l.modifiers.length ? `<div style="color:#555;font-size:12px">${esc(l.modifiers.join(', '))}</div>` : ''}`, false)}${td(esc(quoteQty(l)))}${td(amount(l.unit_price))}${td(amount(l.total))}</tr>`).join('')}</tbody><tfoot>${row('Subtotal', amount(q.subtotal))}${q.discount ? row('Discount', `-${amount(q.discount)}`) : ''}${Object.entries(q.taxes).map(([k, v]) => row(k, amount(v))).join('')}${row('Total', `${q.currency} ${amount(q.total)}`, true)}</tfoot></table>${q.notes ? `<p style="white-space:pre-line">${esc(q.notes)}</p>` : ''}</div>`;
}
export const quoteText = (q: QuoteDoc): string => [`${q.business}`, `Quote ${q.number} for ${q.name}`, `Date: ${q.date}`, `Valid until: ${q.valid_until}`, '', ...q.lines.map((l) => `${quoteQty(l)} x ${l.name}${l.modifiers.length ? ` (${l.modifiers.join(', ')})` : ''}: ${amount(l.total)}`), '', ...(q.discount ? [`Discount: -${amount(q.discount)}`] : []), ...Object.entries(q.taxes).map(([k, v]) => `${k}: ${amount(v)}`), `Total: ${q.currency} ${amount(q.total)}`, ...(q.notes ? ['', q.notes] : [])].join('\n');

/* ---- counting stock with a phone ---- */
export const countEntrySchema = z.object({ id: zId, product_id: zId, kind: z.enum(['add', 'set']), qty: z.number().min(0).max(1e6), by: z.string().trim().max(40).default('') });
/** What was counted for one product: the last typed total, plus everything scanned after it. */
export const countedQty = (entries: { kind: string; qty: number }[]): number => Math.round(entries.reduce((n, e) => (e.kind === 'set' ? e.qty : n + e.qty), 0) * 1000) / 1000;

/* ---- words read from a scan or a photo ---- */
export const scanWordsSchema = z.array(z.array(z.object({ text: z.string().min(1).max(200), x0: z.number().finite(), x1: z.number().finite(), y0: z.number().finite(), y1: z.number().finite() })).max(6000)).min(1).max(10);
export type ScanWords = z.infer<typeof scanWordsSchema>;

/* ---- the daily summary ---- */
/** "a@x.com, b@y.com" as a list, or null when one of them is not an address. */
export function mailList(text: string): string[] | null { const list = text.split(/[,;\s]+/).filter(Boolean); return list.length <= 10 && list.every((x) => z.email().safeParse(x).success) ? [...new Set(list)] : null; }

/* ---- clocks ---- */
/** Date and time on the wall clock of a store, wherever the reader is. */
export function wallClock(timezone: string, at: Date | string = new Date()): { day: string; time: string } { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map((x) => [x.type, x.value])); return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }; }
/** The other way round: "2027-03-01", "18:30" at that store, as an exact moment. */
export function instantAt(day: string, time: string, timezone: string): string { const want = Date.parse(`${day}T${time}:00Z`); let t = want; for (let i = 0; i < 2; i++) { const w = wallClock(timezone, new Date(t)); t += want - Date.parse(`${w.day}T${w.time}:00Z`); } return new Date(t).toISOString(); }
