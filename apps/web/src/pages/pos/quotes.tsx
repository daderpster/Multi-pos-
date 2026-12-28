import { useEffect, useState } from 'react';
import { addDays, uuidv7, waNumber, wallClock } from '@pos/shared';
import { get, post } from '../../lib/api';
import { day, money, useApp, useData } from '../../lib/app';
import { withApproval } from '../../lib/approval';
import { printHtml } from '../../lib/print';
import { Act, Badge, Button, Modal, Note, Table, confirmDialog, dialog, formDialog, toast } from '../../ui';
import type { Boot, Cart } from './cart';

const plain = (d: string) => day(`${d}T00:00:00`);
/** Keeps what is on the register as a price promise. Nothing leaves the stock. */
export async function saveQuote(boot: Boot, register_id: string, cart: Cart, total: number): Promise<boolean> {
  const id = uuidv7(); const today = wallClock(boot.location.timezone).day;
  const q = await formDialog<any>({ title: 'Save as quote', submit: 'Save quote', wide: true, intro: <>A quote keeps these prices for the customer until the last day. Nothing is sold or set aside. Now: <b className="text-ink">{money(total, boot.location.primary_currency)}</b>{cart.customer && ', without points or member discounts, which are added when it is sold'}.</>, fields: [{ key: 'name', label: 'For', placeholder: 'Name or company', half: true }, { key: 'email', label: 'Email', type: 'email', optional: true, half: true }, { key: 'valid_until', label: 'Valid until', type: 'date', half: true }, { key: 'notes', label: 'Text on the quote', type: 'textarea', optional: true, placeholder: 'Delivery included' }], initial: { name: cart.customer?.name ?? cart.label ?? '', email: cart.customer?.email ?? '', valid_until: addDays(today, 14) },
    onSubmit: (v) => withApproval((approval_ids) => post('/quotes', { id, register_id, customer_id: cart.customer?.id ?? null, name: v.name, email: v.email ?? '', valid_until: v.valid_until, notes: v.notes ?? '', lines: cart.lines, ticket_discount_pct: cart.discount_pct, approval_ids }), register_id) });
  if (!q) return false; await sendQuote({ ...q, currency: boot.location.primary_currency }, true); return true;
}
/** Print it, email it, or open WhatsApp with the quote already typed. */
export const sendQuote = (q: any, fresh = false) => dialog<void>((close) => <Send q={q} fresh={fresh} close={() => close()} />);
function Send({ q, fresh, close }: { q: any; fresh: boolean; close: () => void }) {
  const { has } = useApp(); const [d, setD] = useState<{ html: string; text: string }>(); const [ready, setReady] = useState<boolean>(); const [to, setTo] = useState(q.email ?? ''); const [phone, setPhone] = useState(''); const wa = waNumber(phone); useEffect(() => { void get(`/quotes/${q.id}/print`).then(setD, (e) => toast(e.message, 'bad')); void get('/mail').then((m) => setReady(m.ready), () => setReady(false)); }, [q.id]);
  return <Modal wide title={`${fresh ? 'Saved: q' : 'Q'}uote ${q.number}`} onClose={close} footer={<><Button disabled={!d} onClick={() => printHtml(d!.html, `Quote ${q.number}`)}>Print or save as PDF</Button><Button kind="primary" onClick={close}>Done</Button></>}><div className="space-y-5">{d ? <div className="max-h-72 overflow-auto rounded-lg border border-line bg-white p-4" dangerouslySetInnerHTML={{ __html: d.html }} /> : <p className="text-muted">Loading…</p>}
    <div className="grid gap-5 sm:grid-cols-2"><section className="space-y-2"><label className="block text-sm font-medium">Email address<input className="input mt-1" type="email" value={to} disabled={ready === false} onChange={(e) => setTo(e.target.value)} /></label>{ready === false ? <Note>Email is not set up yet. {has('can_manage_settings') ? 'Do it' : 'Ask a manager to do it'} under Setup, Settings, Email.</Note> : <Act disabled={!ready || !/^\S+@\S+\.\S+$/.test(to)} done="Quote sent." run={() => post(`/quotes/${q.id}/email`, { to: to.trim() }, { timeout: 60_000 })}>Send email</Act>}</section>
      <section className="space-y-2"><label className="block text-sm font-medium">WhatsApp number<input className="input mt-1" type="tel" placeholder="+1 555 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} /></label><Button disabled={!wa || !d} onClick={() => window.open(`https://wa.me/${wa}?text=${encodeURIComponent(d!.text)}`, '_blank', 'noopener')}>Open in WhatsApp</Button></section></div></div></Modal>;
}
const STATE: Record<string, [string, 'ok' | 'warn' | 'mute']> = { open: ['Open', 'ok'], expired: ['Expired', 'warn'], sold: ['Sold', 'mute'], cancelled: ['Cancelled', 'mute'] };
/** All quotes of this store. Answers with a cart when one is to be sold. */
export const quoteList = (boot: Boot) => dialog<any>((close) => <Quotes boot={boot} close={close} />);
function Quotes({ boot, close }: { boot: Boot; close: (v?: any) => void }) {
  const q = useData<any[]>(`/quotes?location_id=${boot.location.id}`); const live = (x: any) => x.state === 'open' || x.state === 'expired';
  return <Modal wide="xl" title="Quotes" onClose={() => close()}><Table rows={q.data} search={(x) => `${x.number} ${x.name}`} empty="No quotes yet. Put the items on the register, then choose Quote." cols={[{ key: 'number', label: 'Quote', render: (x) => <><b className="num font-medium">{x.number}</b><div className="text-xs text-muted">{day(x.created_at)}{x.by && `, ${x.by}`}</div></> }, { key: 'name', label: 'For' }, { key: 'valid_until', label: 'Valid until', render: (x) => plain(x.valid_until) }, { key: 'state', label: '', render: (x) => <Badge tone={STATE[x.state][1]}>{STATE[x.state][0]}</Badge> }, { key: 'total', label: 'Total', right: true, render: (x) => money(x.total, x.currency) }, { key: 'x', label: '', right: true, render: (x) => <div className="flex flex-wrap justify-end gap-1">{live(x) && <Act kind="primary" run={async () => close(await get(`/quotes/${x.id}/cart`))}>Sell</Act>}<Button onClick={() => void sendQuote(x)}>Show</Button>{live(x) && <Act kind="quiet" run={async () => { if (await confirmDialog(`Cancel ${x.number}?`, 'It stays in this list, but can no longer be sold.', 'Cancel quote', true)) { await post(`/quotes/${x.id}/cancel`); await q.reload(); } }}>Cancel</Act>}</div> }]} /></Modal>;
}
