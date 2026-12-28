import { useEffect, useState } from 'react';
import { Act, Button, Modal, Note, attempt, confirmDialog, dialog } from '../ui';
import { Icon } from '../ui/Frame';
import { get, post } from './api';
import { when } from './app';
interface Update { version: string; ready: string; checking: boolean; percent: number | null; last: { at: string; error: string } | null }
const here = () => ['localhost', '127.0.0.1'].includes(location.hostname); const ask = () => get<{ update: Update | null }>('/pc/update', { timeout: 5000 }).then((r) => r.update);
/** Only on the PC with the app. Asked quietly: without an answer there is simply no button. */
function useUpdate(every: number) { const [u, set] = useState<Update | null>(null); useEffect(() => { if (!here()) return; let on = true; const go = () => void ask().then((x) => { if (on) set(x); }, () => {}); go(); const t = setInterval(go, every); return () => { on = false; clearInterval(t); }; }, [every]); return [u, set] as const; }
async function install(u: Update) {
  if (!(await confirmDialog(`Install version ${u.ready}?`, 'Finish or hold the sale you are working on first. The app closes for about a minute and opens again by itself. Your data is copied before anything changes.', 'Restart and update'))) return;
  if (await attempt(() => post('/pc/update/install'))) await dialog<void>(() => <Modal title="Installing the update" onClose={() => {}}><p>The app closes now and comes back in about a minute.</p></Modal>);
}
export function UpdateButton({ full }: { full: boolean }) { const [u] = useUpdate(60_000); if (!u?.ready) return null; return <button type="button" className="btn btn-primary w-full px-2" aria-label="Update ready" title={`Version ${u.ready} is ready to install`} onClick={() => void install(u)}><Icon name="down" />{full && 'Update ready'}</button>; }
/** The version of this PC, with a way to look for a new one now. */
export function VersionBox() {
  const [u, set] = useUpdate(3000); if (!u) return null;
  return <section className="space-y-2"><h2 className="text-lg font-semibold">Version</h2><div className="flex flex-wrap items-center gap-3"><span>This PC has version <b>{u.version}</b>.</span>{u.ready ? <Button kind="primary" onClick={() => void install(u)}>Install version {u.ready}</Button> : <Act disabled={u.checking} run={async () => set((await post<{ update: Update }>('/pc/update/check')).update)}>{u.checking ? (u.percent === null ? 'Looking…' : `Downloading, ${u.percent}%`) : 'Check for updates'}</Act>}</div>
    {!u.ready && !u.checking && u.last && (u.last.error ? <Note>The last check did not work: {u.last.error}</Note> : <p className="text-sm text-muted">Checked {when(u.last.at)}: you have the latest version.</p>)}<p className="text-sm text-muted">New versions are looked for every 15 minutes and downloaded by themselves. They are installed when you choose to, or when the app is closed.</p></section>;
}
