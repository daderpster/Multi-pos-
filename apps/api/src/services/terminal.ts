import { ask, mayReach, OutsideError } from '../lib/outside.js';
import { badRequest } from '../lib/errors.js';

/* One shape for every card terminal. To add a provider, write these functions; nothing else in the app knows which one a store uses. */
export interface Charge { id: string; amount: number; currency: string; provider_ref: string | null; created_at: Date }
export interface Outcome { status: 'pending' | 'approved' | 'declined' | 'cancelled'; ref?: string; card?: string | null; message?: string | null; /** what was really taken, in cents */ amount?: number }
interface Provider {
  name: string; about: string; fields: { key: string; label: string; hint?: string }[]; secret: string | null;
  test(c: Cfg): Promise<string>;
  /** `saved` stores the provider's own number before the card is asked for, so a crash cannot lose it. */
  start(c: Cfg, x: Charge, saved: (ref: string) => Promise<void>): Promise<Outcome>;
  status(c: Cfg, x: Charge): Promise<Outcome>; cancel(c: Cfg, x: Charge): Promise<void>; refund(c: Cfg, x: Charge): Promise<void>;
}
export interface Cfg { config: Record<string, string>; secret: string }
const digits = (cur: string) => new Intl.NumberFormat('en', { style: 'currency', currency: cur }).resolvedOptions().maximumFractionDigits ?? 2;
/** The app counts in hundredths. Yen has none and dinar has thousandths, so each amount is converted. */
export function toMinor(cents: number, cur: string): number { const v = (cents * 10 ** digits(cur)) / 100; if (!Number.isInteger(v)) throw badRequest('BAD_AMOUNT', `A card payment in ${cur} must be a whole amount.`); return v; }
export const fromMinor = (v: number, cur: string) => Math.round((v * 100) / 10 ** digits(cur));
const need = (x: Charge) => { if (!x.provider_ref) throw new OutsideError('The terminal never confirmed this payment. Look at the terminal itself.', false); return encodeURIComponent(x.provider_ref); };

const S = 'https://api.stripe.com/v1'; const stripe = (c: Cfg, m: string, path: string, form?: Record<string, string>, idem?: string) => ask('Stripe', m, `${S}${path}`, { headers: { authorization: `Bearer ${c.secret}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(idem ? { 'idempotency-key': idem } : {}) }, body: form ? new URLSearchParams(form).toString() : undefined });
const Q = 'https://connect.squareup.com/v2'; const square = (c: Cfg, m: string, path: string, body?: object) => ask('Square', m, `${Q}${path}`, { headers: { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
const sumup = (c: Cfg, m: string, v: string, path: string, body?: object) => ask('SumUp', m, `https://api.sumup.com/${v}/merchants/${encodeURIComponent(c.config.merchant_code)}${path}`, { headers: { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
const other = async (c: Cfg, m: string, path: string, body?: object) => { const u = new URL(c.config.url); await mayReach(u.hostname); return ask('The terminal', m, `${u.href.replace(/\/+$/, '')}${path}`, { headers: { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); };

export const PROVIDERS: Record<string, Provider> = {
  stripe: {
    name: 'Stripe Terminal', about: 'Stripe Reader S700, S710 or WisePOS E', secret: 'Secret key', fields: [{ key: 'reader_id', label: 'Reader ID', hint: 'Starts with tmr_' }],
    test: async (c) => { const r = await stripe(c, 'GET', `/terminal/readers/${encodeURIComponent(c.config.reader_id)}`); return `${r.label ?? 'Reader'} is ${r.status ?? 'known'}.`; },
    async start(c, x, saved) {
      const pi = await stripe(c, 'POST', '/payment_intents', { amount: String(toMinor(x.amount, x.currency)), currency: x.currency.toLowerCase(), 'payment_method_types[]': 'card_present', capture_method: 'automatic', 'metadata[pos_charge]': x.id }, `${x.id}-pi`); await saved(pi.id);
      try { await stripe(c, 'POST', `/terminal/readers/${encodeURIComponent(c.config.reader_id)}/process_payment_intent`, { payment_intent: pi.id }, `${x.id}-go`); } catch (e) { if (e instanceof OutsideError && e.sure) await stripe(c, 'POST', `/payment_intents/${pi.id}/cancel`, {}).catch(() => {}); throw e; } return { status: 'pending', ref: pi.id };
    },
    async status(c, x) {
      const p = await stripe(c, 'GET', `/payment_intents/${need(x)}?expand[]=latest_charge`); const d = p.latest_charge?.payment_method_details; const k = d?.card_present ?? d?.interac_present;
      if (p.status === 'succeeded') return { status: 'approved', card: k ? `${k.brand ?? 'card'} ${k.last4 ?? ''}`.trim() : null, amount: fromMinor(p.amount_received, x.currency) }; if (p.status === 'canceled') return { status: 'cancelled' };
      if (p.status === 'requires_payment_method' && p.last_payment_error) { await PROVIDERS.stripe.cancel(c, x); return { status: 'declined', message: p.last_payment_error.message }; } return { status: 'pending' };
    },
    async cancel(c, x) { await stripe(c, 'POST', `/terminal/readers/${encodeURIComponent(c.config.reader_id)}/cancel_action`, {}).catch(() => {}); await stripe(c, 'POST', `/payment_intents/${need(x)}/cancel`, {}).catch(() => {}); },
    async refund(c, x) { await stripe(c, 'POST', '/refunds', { payment_intent: decodeURIComponent(need(x)) }, `${x.id}-re`); },
  },
  square: {
    name: 'Square Terminal', about: 'The Square Terminal device', secret: 'Access token', fields: [{ key: 'device_id', label: 'Device ID' }],
    test: async (c) => { await square(c, 'GET', '/locations'); return 'The access token works. The device is checked with the first payment.'; },
    async start(c, x, saved) { const r = await square(c, 'POST', '/terminals/checkouts', { idempotency_key: x.id, checkout: { amount_money: { amount: toMinor(x.amount, x.currency), currency: x.currency }, reference_id: x.id.slice(0, 40), device_options: { device_id: c.config.device_id, skip_receipt_screen: true, tip_settings: { allow_tipping: false } } } }); await saved(r.checkout.id); return { status: 'pending', ref: r.checkout.id }; },
    async status(c, x) { const { checkout: k } = await square(c, 'GET', `/terminals/checkouts/${need(x)}`); if (k.status === 'CANCELED') return { status: 'cancelled', message: k.cancel_reason === 'TIMED_OUT' ? 'The terminal timed out.' : null }; if (k.status !== 'COMPLETED') return { status: 'pending' }; const { payment: p } = await square(c, 'GET', `/payments/${encodeURIComponent(k.payment_ids[0])}`); return { status: 'approved', card: p.card_details?.card ? `${p.card_details.card.card_brand} ${p.card_details.card.last_4}` : null, amount: fromMinor(p.total_money.amount, x.currency) }; },
    async cancel(c, x) { await square(c, 'POST', `/terminals/checkouts/${need(x)}/cancel`, {}); },
    async refund(c, x) { const { checkout: k } = await square(c, 'GET', `/terminals/checkouts/${need(x)}`); await square(c, 'POST', '/refunds', { idempotency_key: `${x.id}-r`, payment_id: k.payment_ids[0], amount_money: { amount: toMinor(x.amount, x.currency), currency: x.currency } }); },
  },
  sumup: {
    name: 'SumUp Solo', about: 'SumUp Solo readers, over the internet', secret: 'API key', fields: [{ key: 'merchant_code', label: 'Merchant code' }, { key: 'reader_id', label: 'Reader ID', hint: 'Starts with rdr_' }],
    test: async (c) => { const r = await sumup(c, 'GET', 'v0.1', `/readers/${encodeURIComponent(c.config.reader_id)}`); return `${r.name ?? 'Reader'} is ${r.status ?? 'known'}.`; },
    async start(c, x, saved) { const r = await sumup(c, 'POST', 'v0.1', `/readers/${encodeURIComponent(c.config.reader_id)}/checkout`, { total_amount: { currency: x.currency, minor_unit: digits(x.currency), value: toMinor(x.amount, x.currency) }, description: `POS ${x.id.slice(-8)}` }); const ref = r.data?.client_transaction_id ?? r.client_transaction_id; await saved(ref); return { status: 'pending', ref }; },
    // A payment that has not begun yet is not known to SumUp, which answers "not found".
    async status(c, x) { let t: any; try { t = await sumup(c, 'GET', 'v2.1', `/transactions?client_transaction_id=${need(x)}`); } catch (e) { if (x.provider_ref && e instanceof OutsideError && e.http === 404) return { status: 'pending' }; throw e; } return t.status === 'SUCCESSFUL' ? { status: 'approved', card: t.card ? `${t.card.type ?? 'card'} ${t.card.last_4_digits ?? ''}`.trim() : null, amount: Math.round(Number(t.amount) * 100) } : t.status === 'FAILED' ? { status: 'declined' } : t.status === 'CANCELLED' ? { status: 'cancelled' } : { status: 'pending' }; },
    async cancel(c) { await sumup(c, 'POST', 'v0.1', `/readers/${encodeURIComponent(c.config.reader_id)}/terminate`); },
    async refund(c, x) { const t = await sumup(c, 'GET', 'v2.1', `/transactions?client_transaction_id=${need(x)}`); await sumup(c, 'POST', 'v1.0', `/payments/${encodeURIComponent(t.id)}/refunds`); },
  },
  other: {
    name: 'Another terminal', about: 'Any bank or local provider, through a small connector', secret: 'Connector key', fields: [{ key: 'url', label: 'Connector address', hint: 'For example http://192.168.1.40:9000' }],
    test: async (c) => { await other(c, 'GET', '/status'); return 'The connector answers.'; },
    async start(c, x, saved) { await saved(x.id); return { ...clean(await other(c, 'POST', '/charges', { id: x.id, amount: x.amount, currency: x.currency })), ref: x.id }; }, status: async (c, x) => clean(await other(c, 'GET', `/charges/${need(x)}`)),
    async cancel(c, x) { await other(c, 'POST', `/charges/${need(x)}/cancel`, {}); }, async refund(c, x) { await other(c, 'POST', `/charges/${need(x)}/refund`, { amount: x.amount }); },
  },
  practice: {
    name: 'Practice terminal', about: 'Approves after a few seconds. No card is charged', secret: null, fields: [], test: async () => 'Ready. Amounts that end in 13 cents are declined, to practise that too.',
    async start(_c, x, saved) { await saved(`practice-${x.id.slice(-8)}`); return { status: 'pending' }; }, status: async (_c, x) => (Date.now() - x.created_at.getTime() < 2500 ? { status: 'pending' } : x.amount % 100 === 13 ? { status: 'declined', message: 'Practice decline.' } : { status: 'approved', card: 'Practice 4242', amount: x.amount }), async cancel() {}, async refund() {},
  },
};
function clean(r: any): Outcome { const status = ['pending', 'approved', 'declined', 'cancelled'].includes(r?.status) ? r.status : 'pending'; return { status, card: typeof r?.card === 'string' ? r.card.slice(0, 40) : null, message: typeof r?.message === 'string' ? r.message.slice(0, 200) : null, amount: Number.isInteger(r?.amount) ? r.amount : undefined }; }
