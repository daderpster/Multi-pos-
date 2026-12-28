import '../styles.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter, Navigate, NavLink, Route, Routes } from 'react-router';
import { App as Phone } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { can, readPhoneCode } from '@pos/shared';
import { ApiError, get, post, refresh, tokens } from '../lib/api';
import { AppProvider, type AppState, type Profile } from '../lib/app';
import { useApprovals } from '../lib/approval';
import { connect, disconnect, useLive } from '../lib/live';
import { Button, Dialogs, Note, Toasts, attempt, closeAllDialogs, confirmDialog } from '../ui';
import { Camera } from '../pages/PhoneCount';
import { CountPage } from '../pages/admin/Counts';
import { InvoicePage, Invoices } from '../pages/admin/Invoices';
import { Count, CountList, Sent, openCount } from './Count';
import { Home } from './Home';
import { Scan } from './Scan';
import { forget, fromCode, keep, load, signIn, use } from './store';

/** The first screen: scan the code on the PC, once. */
function Connect({ why, onDone }: { why: string; onDone: () => void }) {
  const [cam, setCam] = useState(false); const [busy, setBusy] = useState(false); const [err, setErr] = useState(why); const [typed, setTyped] = useState('');
  const take = async (text: string) => { setCam(false); const c = readPhoneCode(text); if (!c) return setErr('That is not a code from the POS. On the PC open Setup, Phone app, and press Connect a phone.'); setBusy(true); setErr(''); try { const s = fromCode(c); await signIn(s); keep(s); onDone(); } catch (e) { setErr((e as Error).message); } setBusy(false); };
  return <main className="mx-auto flex min-h-full max-w-lg flex-col justify-center gap-5 p-6"><div><h1 className="text-2xl font-semibold">Connect to your store</h1><ol className="mt-3 list-decimal space-y-1.5 pl-5 text-muted"><li>Put this phone on the same Wi-Fi as the store PC.</li><li>On the PC open Setup, then Phone app.</li><li>Press Connect a phone, and scan the code that appears.</li></ol></div>{err && <Note tone="bad">{err}</Note>}
    <Button kind="primary" className="min-h-14 w-full text-lg" busy={busy} onClick={() => setCam(true)}>{busy ? 'Connecting…' : 'Scan the code'}</Button><details><summary className="text-sm text-muted">The camera does not work</summary><form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); void take(typed); }}><input className="input" aria-label="Code as text" placeholder="Paste the code here" value={typed} onChange={(e) => setTyped(e.target.value)} /><Button type="submit" disabled={!typed.trim() || busy}>Connect</Button></form></details>{cam && <Camera qr onClose={() => setCam(false)} onCode={(c) => void take(c)} />}</main>;
}
const ICON: Record<string, ReactNode> = { home: <path d="M4 11 12 4l8 7v9h-5v-6H9v6H4z" />, scan: <path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M8 9v6M11 9v6M14 9v6M16.5 9v6" />, count: <path d="M8 4h8v3H8zM8 5H5v15h14V5h-3M9 13l2 2 4-4" />, bill: <path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6" /> };
const Tab = ({ to, icon, label, n = 0 }: { to: string; icon: string; label: string; n?: number }) => <NavLink to={to} className={({ isActive }) => `relative flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-xs font-medium ${isActive ? 'text-brand' : 'text-muted'}`}><svg viewBox="0 0 24 24" className="size-6 fill-none stroke-current stroke-[1.8]" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{ICON[icon]}</svg>{label}{n > 0 && <span className="absolute top-1 left-1/2 ml-2 rounded-full bg-bad-bg px-1.5 text-[11px] font-semibold text-bad">{n}</span>}</NavLink>;
function Shell({ app, down }: { app: AppState; down: boolean }) {
  const { has, on, locations, loc, setLoc, profile, signOut } = app; const waiting = useApprovals().list.length; const counts = has('can_manage_inventory'); const bills = on('warehouse') && (has('can_manage_warehouse') || counts);
  return <div className="flex h-full flex-col"><header className="flex items-center justify-between gap-3 border-b border-line bg-card px-4 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2"><div className="min-w-0"><b className="block truncate">{profile.tenant!.name}</b>{locations.length > 1 ? <select className="-ml-1 bg-transparent text-xs text-muted" aria-label="Location" value={loc.id} onChange={(e) => setLoc(e.target.value)}>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select> : <span className="text-xs text-muted">{loc.name}</span>}</div><button className="btn btn-quiet shrink-0 text-xs" onClick={signOut}>{profile.user.name}</button></header>
    {down && <div className="bg-warn-bg px-4 py-2 text-sm text-warn" role="status">No connection to the store. Trying again…</div>}
    <div className="min-h-0 flex-1 overflow-y-auto" key={loc.id}><Routes><Route path="/home" element={<Home />} /><Route path="/scan" element={<Scan />} />{counts && <><Route path="/stock-counts" element={<Sent><CountList /></Sent>} /><Route path="/stock-counts/:id" element={<Sent><CountPage /></Sent>} /><Route path="/count/:id" element={<Count />} /></>}{bills && <><Route path="/supplier-invoices" element={<Invoices />} /><Route path="/supplier-invoices/:id" element={<InvoicePage />} /></>}<Route path="*" element={<Navigate to="/home" replace />} /></Routes></div>
    <nav aria-label="Pages" className="flex border-t border-line bg-card pb-[env(safe-area-inset-bottom)]"><Tab to="/home" icon="home" label="Home" n={waiting} /><Tab to="/scan" icon="scan" label="Scan" />{counts && <Tab to="/stock-counts" icon="count" label="Count" />}{bills && <Tab to="/supplier-invoices" icon="bill" label="Invoices" />}</nav></div>;
}
function App() {
  const [state, setState] = useState<'boot' | 'new' | 'away' | 'in'>('boot'); const [why, setWhy] = useState(''); const [profile, setProfile] = useState<Profile>(); const [locations, setLocations] = useState<any[]>([]); const [locId, setLocId] = useState(localStorage.getItem('location_id') ?? ''); const [down, setDown] = useState(false); const [counting, setCounting] = useState(false);
  const reloadLocations = useCallback(async () => setLocations(await get('/locations')), []); const leave = useCallback((text: string) => { closeAllDialogs(); disconnect(); tokens.set(null); forget(); setWhy(text); setProfile(undefined); setState('new'); }, []);
  const start = useCallback(async () => { const s = load(); if (!s) return setState('new'); use(s); try { const r = await refresh(); setLocations(await get('/locations')); setProfile(r.profile); connect(); setDown(false); setState('in'); } catch (e) { const x = e as ApiError; if (x.status === 401) return leave(x.message); setWhy(x.message); setState('away'); } }, [leave]);
  useEffect(() => { void start(); }, [start]); useEffect(() => { if (state !== 'away' || counting) return; const t = setInterval(() => void start(), 5000); return () => clearInterval(t); }, [state, start, counting]);
  useEffect(() => { tokens.onLost(() => leave('This phone is not connected to the store any more. Scan a new code.')); }, [leave]);
  /* A phone sleeps and walks out of range, so it asks now and then whether the store is still there, and when it wakes up. */
  const misses = useRef(0); useEffect(() => { if (state !== 'in') return; const look = () => { if (document.visibilityState !== 'visible') return; void get('/auth/me', { timeout: 6000 }).then((p) => { setProfile(p); if (misses.current > 1) connect(); misses.current = 0; setDown(false); }, (e: ApiError) => { if (e.code === 'OFFLINE' && ++misses.current > 1) setDown(true); }); }; const t = setInterval(look, 15_000); document.addEventListener('visibilitychange', look); return () => { clearInterval(t); document.removeEventListener('visibilitychange', look); }; }, [state]);
  useLive('phone', () => { void refresh().catch((e: ApiError) => { if (e.status === 401) leave(e.message); }); });
  useEffect(() => { const c = profile?.tenant?.branding?.primary_color; const s = document.documentElement.style; if (!c) { s.removeProperty('--brand'); s.removeProperty('--on-brand'); return; } s.setProperty('--brand', c); const n = parseInt(c.slice(1), 16); s.setProperty('--on-brand', ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 150 ? '#10201d' : '#ffffff'); }, [profile]);
  const loc = locations.find((l) => l.id === locId) ?? locations.find((l) => !l.is_warehouse) ?? locations[0];
  const signOut = useCallback(() => { void confirmDialog('Disconnect this phone?', 'To use it again you scan a new code on the PC. Counts that were not sent yet are lost.', 'Disconnect', true).then((ok) => { if (ok) { const id = load()?.id; void attempt(async () => { if (id) await post(`/phones/${id}/remove`); }).finally(() => leave('')); } }); }, [leave]);
  const app = useMemo<AppState | null>(() => (profile && loc ? { profile, setProfile, locations, loc, reloadLocations, signOut, setLoc: (id) => { localStorage.setItem('location_id', id); setLocId(id); }, has: (p) => can(profile.permissions, p), on: (m) => profile.tenant?.modules[m] === true } : null), [profile, locations, loc, reloadLocations, signOut]);
  if (state === 'boot') return <div className="grid h-full place-items-center text-muted">Connecting to the store…</div>;
  if (state === 'new') return <Connect key={why} why={why} onDone={() => { setState('boot'); void start(); }} />;
  if (state === 'away') { const c = openCount(); if (counting && c) return <div className="h-full overflow-y-auto"><button data-back className="btn btn-quiet m-2" onClick={() => { setCounting(false); void start(); }}>‹ Back</button><Count link={c.link} who={c.who} /></div>; return <main className="grid min-h-full place-items-center p-6"><div className="max-w-sm space-y-4 text-center"><h1 className="text-xl font-semibold">The store cannot be reached</h1><p className="text-muted">{why}</p><p className="text-sm text-muted">Trying again by itself.</p>{c && <Button kind="primary" className="min-h-12 w-full" onClick={() => setCounting(true)}>Go on counting: {c.name}</Button>}<Button className="w-full" onClick={() => void start()}>Try now</Button><button className="text-sm underline" onClick={() => void confirmDialog('Scan a new code?', 'Do this when the store PC has a new address, or was replaced.', 'Scan a new code').then((ok) => { if (ok) leave(''); })}>Scan a new code</button></div></main>; }
  if (!app) return <main className="grid min-h-full place-items-center p-6 text-center text-muted">You are not assigned to any location. Ask the owner to add you to one.</main>;
  return <AppProvider value={app}><Shell app={app} down={down} /></AppProvider>;
}
/* The back button of the phone: close what is on top, else one page back, and only from the first page out of the app. */
if (Capacitor.getPlatform() === 'android') void Phone.addListener('backButton', () => { const top = [...document.querySelectorAll<HTMLElement>('[aria-label="Close"], [data-back]')].pop(); if (top) top.click(); else if (/^#?\/?(home)?$/.test(location.hash)) void Phone.minimizeApp(); else history.back(); });
createRoot(document.getElementById('root')!).render(<HashRouter><App /><Dialogs /><Toasts /></HashRouter>);
