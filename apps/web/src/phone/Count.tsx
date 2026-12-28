import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, get, post, type ApiError } from '../lib/api';
import { useApp, useData, when } from '../lib/app';
import { Badge, Button, Loaded, Page, formDialog } from '../ui';
import PhoneCount, { countStore } from '../pages/PhoneCount';

/** The count this phone worked on last, so it can go on without a connection. */
interface Open { id: string; link: string; name: string; who: string }
const list = <T,>(k: string): T[] => { try { return (JSON.parse(localStorage.getItem(k) ?? '[]') as T[]) ?? []; } catch { return []; } }; const opened = () => list<Open>('open_counts'); export const openCount = (): Open | null => opened()[0] ?? null; const waiting = (o: Open) => list<any>(countStore(o.link));
/** Counts made without a connection are sent when their page is open; this sends what was left behind on another page. An entry sent twice counts once. */
export async function sendRest(): Promise<void> { for (const o of opened()) for (let l = waiting(o); l.length; l = waiting(o)) { try { await api('POST', `/public/count/${o.link}`, l[0], { token: null, timeout: 10_000 }); } catch (e) { const x = e as ApiError; if (x.code === 'OFFLINE' || x.status === 429 || x.status >= 500) throw new Error('What this phone counted is not sent yet. Stay on the store’s Wi-Fi and try again.'); if (x.code === 'COUNT_CLOSED') { localStorage.removeItem(countStore(o.link)); break; } } localStorage.setItem(countStore(o.link), JSON.stringify(waiting(o).filter((e) => e.id !== l[0].id))); } }
/** Nobody may finish a count while this phone still holds part of it. */
export function Sent({ children }: { children: ReactNode }) { const [ok, set] = useState(false); const [err, setErr] = useState(''); const go = () => { setErr(''); void sendRest().then(() => set(true), (e: Error) => setErr(e.message)); }; useEffect(go, []); return ok ? <>{children}</> : <div className="space-y-3 p-6 text-center text-muted">{err ? <><p>{err}</p><Button onClick={go}>Try again</Button></> : 'Sending what was counted…'}</div>; }
export function CountList() {
  const { loc } = useApp(); const nav = useNavigate(); const q = useData<any[]>(`/stock-counts?location_id=${loc.id}`, ['count']); const open = q.data?.filter((x) => x.status === 'open') ?? []; const old = q.data?.filter((x) => x.status !== 'open').slice(0, 10) ?? [];
  const start = async () => { const x = await formDialog<any>({ title: 'New count', submit: 'Start counting', fields: [{ key: 'name', label: 'What are you counting?', placeholder: 'Front shelf' }], onSubmit: (v) => post('/stock-counts', { ...v, location_id: loc.id }) }); if (x) nav(`/count/${x.id}`); };
  return <Page title="Count stock" sub="Several people can work on the same count. Stock only changes when someone uses the count." actions={<Button kind="primary" onClick={() => void start()}>New count</Button>}><Loaded q={q}>
    {open.map((x) => <section key={x.id} className="card space-y-3 p-4"><div className="flex items-start justify-between gap-3"><div><h2 className="font-semibold">{x.name}</h2><p className="text-sm text-muted">{x.products} product{x.products === 1 ? '' : 's'} counted, started {when(x.created_at)}</p></div><Badge tone="warn">Counting</Badge></div><div className="flex gap-2"><Button kind="primary" className="min-h-12 flex-1" onClick={() => nav(`/count/${x.id}`)}>Count</Button><Button className="min-h-12 flex-1" onClick={() => nav(`/stock-counts/${x.id}`)}>Check and finish</Button></div></section>)}
    {!open.length && <div className="card p-8 text-center text-muted">Nothing is being counted now.</div>}
    {old.length > 0 && <section><h2 className="mb-2 font-semibold">Earlier</h2><div className="card divide-y divide-line">{old.map((x) => <button key={x.id} className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-2 text-left" onClick={() => nav(`/stock-counts/${x.id}`)}><span>{x.name}<span className="block text-xs text-muted">{when(x.created_at)}</span></span><Badge tone={x.status === 'used' ? 'ok' : 'mute'}>{x.status === 'used' ? 'Used' : 'Cancelled'}</Badge></button>)}</div></section>}</Loaded></Page>;
}
export function Count(p: { link?: string; who?: string }) { return p.link ? <PhoneCount link={p.link} who={p.who} /> : <Online />; }
function Online() {
  const { id = '' } = useParams(); const { profile } = useApp(); const nav = useNavigate(); const [link, setLink] = useState(() => opened().find((o) => o.id === id)?.link ?? ''); const [err, setErr] = useState('');
  useEffect(() => { void get(`/stock-counts/${id}`).then((x) => { if (!x.link) return setErr('This count is finished or too old. Start a new one.'); localStorage.setItem('open_counts', JSON.stringify([{ id, link: x.link, name: x.name, who: profile.user.name }, ...opened().filter((o) => o.id !== id && waiting(o).length)])); setLink(x.link); }, (e) => { if (!link) setErr(e.message); }); }, [id]); // eslint-disable-line
  return <><div className="flex justify-between px-2 pt-2"><button className="btn btn-quiet" onClick={() => nav('/stock-counts')}>‹ All counts</button><button className="btn btn-quiet" onClick={() => nav(`/stock-counts/${id}`)}>Check and finish ›</button></div>{err ? <p className="p-6 text-center text-muted">{err}</p> : link ? <PhoneCount key={link} link={link} who={profile.user.name} /> : <p className="p-6 text-center text-muted">Loading…</p>}</>;
}
