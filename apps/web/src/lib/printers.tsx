import { useEffect, useState } from 'react';
import { Badge, Button, Note, attempt } from '../ui';
import { agentStatus, printAgent } from './agent';

export type Role = 'receipt' | 'kitchen' | 'bar' | 'label';
type Target = { type: 'windows'; name: string } | { type: 'tcp'; host: string; port: number };
export interface Device { kind: 'printer' | 'scanner'; name: string; vendor?: string; suggested?: 'receipt' | 'label'; dpi?: number; target?: Target; ready: boolean }
/** Belongs to the printer on this PC, so it is kept on this PC: how fine it prints, and a nudge when it prints off centre. */
export interface LabelPrinter { dpi: number; dx: number; dy: number; dark: number }
const KEY = 'label_printer'; export const labelPrinter = (): LabelPrinter => { try { return { dpi: 203, dx: 0, dy: 0, dark: 0, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return { dpi: 203, dx: 0, dy: 0, dark: 0 }; } };
export const saveLabelPrinter = (x: Partial<LabelPrinter>) => localStorage.setItem(KEY, JSON.stringify({ ...labelPrinter(), ...x }));
const nameOf = (t: Target) => (t.type === 'windows' ? t.name : `${t.host}:${t.port}`); const same = (a?: Target, b?: Target) => !!a && !!b && nameOf(a) === nameOf(b);

/** The printers of this PC and which one does what. `state` is null when the part that prints is not running. */
export function usePrinters() {
  const [state, set] = useState<any>(); const [devices, setDevices] = useState<Device[]>(); const [error, setError] = useState('');
  const load = async () => set(await agentStatus()); const find = async (lan = false) => { setError(''); try { setDevices((await printAgent('GET', `/hardware?lan=${lan ? 1 : 0}`, undefined, 60_000)).devices); } catch (e) { setDevices((d) => d ?? []); setError((e as Error).message); } };
  useEffect(() => { void load().then(() => find()); }, []);
  const assign = async (role: Role, t: Target | null) => { await printAgent('POST', '/printers', { [role]: t }); const dpi = devices?.find((d) => same(d.target, t ?? undefined))?.dpi; if (role === 'label' && dpi) saveLabelPrinter({ dpi }); await load(); };
  return { state, devices, error, load, find, assign, chosen: (r: Role): Target | undefined => state?.printers?.[r] };
}
export type Printers = ReturnType<typeof usePrinters>;
export function PrinterPick({ p, role, label }: { p: Printers; role: Role; label: string }) {
  const cur = p.chosen(role); const list = (p.devices ?? []).filter((d) => d.kind === 'printer' && d.target).map((d) => ({ name: d.name, target: d.target!, suggested: d.suggested })); if (cur && !list.some((o) => same(o.target, cur))) list.unshift({ name: nameOf(cur), target: cur, suggested: undefined });
  const guess = !cur && list.find((o) => o.suggested === (role === 'label' ? 'label' : 'receipt'));
  if (p.state === null) return <p className="text-sm text-warn">The part of the program that prints is not running on this PC. Close the program completely (the icon beside the clock, Quit) and open it again. <button className="underline" onClick={() => void p.load().then(() => p.find())}>Look again</button></p>;
  return <div className="space-y-1"><label className="block text-sm font-medium">{label}<select className="input mt-1" value={cur ? list.findIndex((o) => same(o.target, cur)) : ''} onChange={(e) => { const v = e.target.value; void attempt(() => p.assign(role, v === '' ? null : list[Number(v)].target)); }}><option value="">{p.devices ? 'No printer chosen' : 'Looking for printers…'}</option>{list.map((o, i) => <option key={i} value={i}>{o.name}</option>)}</select></label>
    {guess && <p className="text-sm">Found <b>{guess.name}</b>. <Button className="ml-1" onClick={() => void attempt(() => p.assign(role, guess.target))}>Use this printer</Button></p>}{p.error && <p className="text-sm text-bad">{p.error}</p>}{p.devices && !list.length && !p.error && <p className="text-sm text-muted">Windows has no receipt or label printer installed. Plug it in, switch it on and install its driver, then <button className="underline" onClick={() => void p.find()}>look again</button>.</p>}</div>;
}
export const Ready = ({ d }: { d: Device }) => (d.ready ? <Badge tone="ok">Ready</Badge> : <Badge tone="warn">Needs a driver</Badge>);
export interface PrinterState { seen: boolean; ready: boolean; waiting: number; note: string }
/** Sent is not printed: a moment after a print, `after` asks Windows whether it is still waiting. */
export function usePrinterState(p: Printers, role: Role) {
  const [state, set] = useState<PrinterState | null>(null); const chosen = JSON.stringify(p.chosen(role) ?? null); const check = async () => set(await printAgent<PrinterState>('GET', `/printer-state?role=${role}`, undefined, 25_000));
  useEffect(() => { set(null); if (chosen !== 'null') void check().catch(() => {}); }, [chosen]); return { state, check, after: async () => { await new Promise((r) => setTimeout(r, 2500)); await check(); } };
}
export function PrinterNote({ state, what }: { state: PrinterState | null; what: 'labels' | 'paper' }) {
  if (!state) return null; const ok = state.ready && !state.waiting;
  return <Note tone={ok ? 'ok' : 'warn'}>{!state.seen ? 'This printer does not answer. Check its cable and that it is switched on, or choose another one.' : state.waiting ? `Windows is holding ${state.waiting} print${state.waiting === 1 ? '' : 's'} for this printer, so nothing comes out. Switch the printer off and on, and check its cable, ${what} and lid.` : !ok ? `Windows sees the printer, but says it is not ready${state.note ? ` (${state.note})` : ''}. Check that it is switched on and plugged in, has ${what} and is closed.` : 'The printer is there and ready.'}</Note>;
}
