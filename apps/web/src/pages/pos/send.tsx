import { useEffect, useState } from 'react';
import { waNumber } from '@pos/shared';
import { get, post } from '../../lib/api';
import { useApp } from '../../lib/app';
import { Act, Button, Modal, Note, dialog, toast } from '../../ui';

/** Sends a receipt by email from the store's own account, or opens WhatsApp with the receipt already typed. */
export const sendReceipt = (sale: { id: string; receipt_no?: string | null; customer?: { email?: string; phone?: string } | null }) => dialog<void>((close) => <Send sale={sale} close={() => close()} />);
function Send({ sale, close }: { sale: Parameters<typeof sendReceipt>[0]; close: () => void }) {
  const { has } = useApp(); const [email, setEmail] = useState(sale.customer?.email ?? ''); const [phone, setPhone] = useState(sale.customer?.phone ?? ''); const [ready, setReady] = useState<boolean>(); const [text, setText] = useState(''); const wa = waNumber(phone);
  useEffect(() => { void get('/mail').then((m) => setReady(m.ready), () => setReady(false)); void get(`/sales/${sale.id}/text`).then((r) => setText(r.text), () => {}); }, [sale.id]);
  return <Modal title={`Send receipt ${sale.receipt_no ?? ''}`} onClose={close}><div className="space-y-5">
    <section className="space-y-2"><label className="block text-sm font-medium">Email address<input className="input mt-1" type="email" value={email} disabled={ready === false} onChange={(e) => setEmail(e.target.value)} /></label>{ready === false ? <Note>Email is not set up yet. {has('can_manage_settings') ? 'Do it under Setup, Settings, Email.' : 'Ask a manager to do it under Setup, Settings, Email.'}</Note> : <Act kind="primary" disabled={!ready || !/^\S+@\S+\.\S+$/.test(email)} run={async () => { await post(`/sales/${sale.id}/email`, { to: email.trim() }, { timeout: 60_000 }); toast('Receipt sent.'); close(); }}>Send email</Act>}</section>
    <section className="space-y-2"><label className="block text-sm font-medium">WhatsApp number<input className="input mt-1" type="tel" placeholder="+1 555 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} /></label>{phone.trim() && !wa && <p className="text-sm text-muted">Start with + and the country code.</p>}<Button disabled={!wa || !text} onClick={() => { window.open(`https://wa.me/${wa}?text=${encodeURIComponent(text)}`, '_blank', 'noopener'); }}>Open in WhatsApp</Button><p className="text-xs text-muted">WhatsApp opens with the receipt already typed. Press send there.</p></section></div></Modal>;
}
