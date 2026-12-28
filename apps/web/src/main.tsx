import './styles.css';
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { can } from '@pos/shared';
import { ApiError, get, post, refresh, remember, tokens } from './lib/api';
import { AppProvider, isOffice, type AppState, type Profile } from './lib/app';
import { agentStatus, agentToken } from './lib/agent';
import { connect, disconnect, useLive } from './lib/live';
import { Button, Dialogs, Toasts, closeAllDialogs, toast } from './ui';
import { Login } from './pages/Login';

const Vendor = lazy(() => import('./pages/vendor/Vendor')); const Admin = lazy(() => import('./pages/admin/Admin')); const Onboarding = lazy(() => import('./pages/Onboarding')); const Pos = lazy(() => import('./pages/pos/Pos')); const Kds = lazy(() => import('./pages/Kds')); const Cfd = lazy(() => import('./pages/Cfd')); const Guest = lazy(() => import('./pages/Guest')); const PhoneCount = lazy(() => import('./pages/PhoneCount'));
window.addEventListener('error', (e) => remember(`error: ${e.message}`)); window.addEventListener('unhandledrejection', (e) => remember(`rejection: ${(e.reason as Error)?.message ?? e.reason}`));
if ('serviceWorker' in navigator && import.meta.env.PROD) void navigator.serviceWorker.register('/sw.js').catch(() => {});

class Boundary extends Component<{ children: ReactNode }, { err?: Error }> { state: { err?: Error } = {}; static getDerivedStateFromError(err: Error) { return { err }; } componentDidCatch(e: Error) { remember(`crash: ${e.message}`); } render() { return this.state.err ? <Center title="This screen stopped working" text={`${this.state.err.message}. Nothing on the server was lost.`}><Button kind="primary" onClick={() => location.reload()}>Reload</Button></Center> : this.props.children; } }
const Center = ({ title, text, children }: { title: string; text: string; children?: ReactNode }) => <main className="grid min-h-full place-items-center p-6"><div className="card max-w-md p-8 text-center"><h1 className="text-xl font-semibold">{title}</h1><p className="my-4 text-muted">{text}</p>{children}</div></main>;
const Wait = () => <div className="grid h-full place-items-center text-muted">Loading…</div>;

function App() {
  const [profile, setProfile] = useState<Profile | null>(null); const [state, setState] = useState<'boot' | 'out' | 'in' | 'offline'>('boot'); const [locked, setLocked] = useState<string>(); const [locations, setLocations] = useState<any[]>([]); const [locId, setLocId] = useState(localStorage.getItem('location_id') ?? ''); const path = useLocation().pathname; const nav = useNavigate();
  /* The device is signed in once with a password. After that a PIN says who is standing at it; `fresh` means the password was typed just now. */
  const [person, setPerson] = useState<Profile | null>(null); const [fresh, setFresh] = useState(false);
  const lock = useCallback(() => { tokens.setPin(null); setPerson(null); setFresh(false); }, []); const enterPin = useCallback((p: Profile) => { localStorage.removeItem('device_locked'); setPerson(p); }, []);
  useEffect(() => { if (!person) return; const f = () => { lock(); nav('/pos'); }; window.addEventListener('pos-lock', f); return () => window.removeEventListener('pos-lock', f); }, [person, lock, nav]);
  const reloadLocations = useCallback(async () => setLocations(await get('/locations')), []);
  const enter = useCallback(async (p: Profile) => { setProfile(p); setLocked(p.tenant?.account_status === 'suspended' ? 'This account is suspended.' : undefined); if (p.kind === 'tenant') { try { setLocations(await get('/locations')); } catch (e) { if ((e as ApiError).code === 'OFFLINE') throw e; } } connect(); setState('in'); }, []);
  const signOut = useCallback(() => { closeAllDialogs(); void post('/auth/logout', {}, { token: null }).catch(() => {}); tokens.set(null); disconnect(); lock(); localStorage.removeItem('device_locked'); setProfile(null); setLocations([]); setState('out'); nav('/'); }, [lock, nav]);
  useEffect(() => {
    tokens.onLost((why) => { if (why === 'login') { setProfile(null); lock(); disconnect(); setState('out'); toast('Your session ended. Sign in again.', 'info'); } else window.dispatchEvent(new Event('pos-lock')); }); tokens.onAccount((_c, m) => setLocked(m));
    // No cloud at start-up: a paired register can still open and sell from its own copy.
    void refresh().then((r) => enter(r.profile)).catch(async (e) => setState((e as ApiError).code === 'OFFLINE' && agentToken() && (await agentStatus()) ? 'offline' : 'out'));
  }, [enter, lock]);
  useLive('account', (d) => { if (d.status === 'suspended') setLocked('This account was suspended. Contact your provider to restore access.'); else if (d.status === 'active' || d.status === 'grace_period') { setLocked(undefined); void get('/auth/me').then(setProfile, () => {}); } });
  useEffect(() => { document.documentElement.lang = profile?.user.language ?? 'en'; const c = profile?.tenant?.branding?.primary_color; const s = document.documentElement.style; if (c) { s.setProperty('--brand', c); const n = parseInt(c.slice(1), 16); s.setProperty('--on-brand', ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 150 ? '#10201d' : '#ffffff'); } else { s.removeProperty('--brand'); s.removeProperty('--on-brand'); } }, [profile]);
  const loc = locations.find((l) => l.id === locId && !(path === '/pos' && l.is_warehouse)) ?? locations.find((l) => !l.is_warehouse) ?? locations[0];
  const app = useMemo<AppState | null>(() => profile && ({ profile, setProfile, locations, loc, reloadLocations, signOut, setLoc: (id) => { localStorage.setItem('location_id', id); setLocId(id); if (person && path === '/pos') lock(); }, has: (p) => can(profile.permissions, p), on: (m) => profile.tenant?.modules[m] === true }), [profile, locations, loc, reloadLocations, signOut, person, path, lock]);
  const me = useMemo<AppState | null>(() => app && (person ? { ...app, profile: person, has: (p) => can(person.permissions, p) } : app), [app, person]);
  if (path.startsWith('/order/')) return <Guest />; if (path.startsWith('/count/')) return <PhoneCount />;
  if (state === 'boot') return <Wait />;
  if (state === 'offline') return <Pos offlineStart onOnline={() => location.reload()} />;
  if (state === 'out' || !app || !me) return <Login onIn={(r) => { tokens.set(r.access_token); localStorage.removeItem('device_locked'); setFresh(true); void enter(r.profile).catch((e) => toast((e as Error).message, 'bad')); }} />;
  if (locked) return <Center title="Account suspended" text={locked}><div className="flex justify-center gap-2"><Button kind="primary" onClick={() => location.reload()}>Check again</Button><Button onClick={() => { setLocked(undefined); signOut(); }}>Sign out</Button></div></Center>;
  if (app.profile.kind === 'vendor') return <AppProvider value={app}><Routes><Route path="/vendor/*" element={<Vendor />} /><Route path="*" element={<Navigate to="/vendor" replace />} /></Routes></AppProvider>;
  if (!loc) return <Center title="No location yet" text="You are not assigned to any location. Ask your administrator to add you to one."><Button onClick={signOut}>Sign out</Button></Center>;
  const back = isOffice(me.has); const locked_ = !person && !fresh && !!localStorage.getItem('device_locked'); // someone may be standing at a locked register: PIN first
  return <AppProvider value={app}><Routes>
    <Route path="/setup" element={<Onboarding />} /><Route path="/pos" element={<Pos key={loc.id} session={{ fresh, me: person ? me : null, enter: enterPin, lock }} />} /><Route path="/kds" element={<Kds />} /><Route path="/display/:register" element={<Cfd />} />
    <Route path="/" element={<Navigate to={!app.profile.tenant!.onboarded && app.has('can_manage_settings') ? '/setup' : me.has('can_sell') || !back ? '/pos' : '/dashboard'} replace />} />
    <Route path="*" element={!app.profile.tenant!.onboarded && app.has('can_manage_settings') ? <Navigate to="/setup" replace /> : back && !locked_ ? <AppProvider value={me}><Admin /></AppProvider> : <Navigate to="/pos" replace />} />
  </Routes></AppProvider>;
}
createRoot(document.getElementById('root')!).render(<Boundary><BrowserRouter><Suspense fallback={<Wait />}><App /></Suspense><Dialogs /><Toasts /></BrowserRouter></Boundary>);
