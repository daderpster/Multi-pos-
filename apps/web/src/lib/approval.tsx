import { useEffect, useState } from 'react';
import { APPROVAL_ACTIONS, PERMISSIONS, can, type ApprovalAction } from '@pos/shared';
import { Act, Button, Modal, PinPad, dialog, toast } from '../ui';
import { ApiError, Cancelled, get, post } from './api';
import { money, useApp, when, words } from './app';
import { useLive } from './live';

function Ask({ e, register_id, close }: { e: ApiError; register_id?: string; close: (id?: string) => void }) {
  const [id, setId] = useState<string>(); const [err, setErr] = useState('');
  useEffect(() => { let on = true; post('/approvals', { action: e.extra.action, location_id: e.extra.location_id, register_id, reason: e.message.slice(0, 300), subject_id: e.extra.subject_id, context: e.extra.context ?? {} }).then((a) => on && setId(a.id), (x) => on && setErr(x.message)); return () => { on = false; }; }, []);
  const answer = (s: string, by?: string) => { if (s === 'approved') close(id); else if (s === 'denied') { toast(`${by ?? 'A manager'} declined the request.`, 'bad'); close(); } };
  useLive('approval_decided', (d) => { if (d.id === id) answer(d.status, d.by); });
  useEffect(() => { if (!id) return; const t = setInterval(() => void get(`/approvals/${id}`).then((a) => answer(a.status), () => {}), 4000); return () => clearInterval(t); }, [id]);
  return <Modal title="Supervisor approval" onClose={() => close()}><p className="mb-1">{e.message}</p><p className="mb-5 text-sm text-muted">Enter a supervisor PIN here, or wait for a manager to approve it from their screen.</p><PinPad error={err} onPin={async (pin) => { if (!id) return; setErr(''); try { await post(`/approvals/${id}/pin`, { pin }); close(id); } catch (x) { setErr((x as Error).message); } }} /></Modal>;
}
/** Runs a locked action. When the server asks for a supervisor, it collects the approval and runs the action again. */
export async function withApproval<T>(run: (ids: string[]) => Promise<T>, register_id?: string): Promise<T> {
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) try { return await run(ids); } catch (e) { if (!(e instanceof ApiError) || e.code !== 'APPROVAL_REQUIRED' || e.extra.offline) throw e; const id = await dialog<string>((close) => <Ask e={e} register_id={register_id} close={close} />); if (!id) throw new Cancelled(); ids.push(id); }
  throw new Error('The approval did not match this action. Start again.');
}
export const describeApproval = (a: any) => { const c = a.context ?? {}; return [c.item ?? c.product, c.qty && `quantity ${c.qty}`, c.counted_qty !== undefined && `count ${c.previous_count ?? '?'} → ${c.counted_qty}`, c.discount_pct && `${c.discount_pct}% off`, typeof c.amount === 'number' && c.amount > 0 && money(c.amount, c.currency), typeof c.total === 'number' && money(c.total), c.prices && `new price ${Object.values(c.prices).map((v) => money(v as number)).join(', ')}`].filter(Boolean).join(' · '); };
export function useApprovals() { const { profile } = useApp(); const [list, set] = useState<any[]>([]); const load = () => void get<any[]>('/approvals').then((l) => set(l.filter((a) => a.requested_by !== profile.user.id && can(profile.permissions, APPROVAL_ACTIONS[a.action as ApprovalAction]))), () => {}); useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, [profile.user.id]); useLive(['approval_requested', 'approval_decided'], load); return { list, load }; }
export function ApprovalCard({ a, onDone }: { a: any; onDone: () => void }) { return <div className="card p-3"><div className="font-medium">{words(a.action)} <span className="font-normal text-muted">requested by {a.requested_by_name}</span></div><div className="text-sm">{describeApproval(a) || a.reason}</div><div className="mt-0.5 text-xs text-muted">{when(a.created_at)} · needs “{PERMISSIONS[APPROVAL_ACTIONS[a.action as ApprovalAction]]}”</div><div className="mt-2 flex gap-2"><Act kind="primary" run={async () => { await post(`/approvals/${a.id}/decide`, { approve: true }); onDone(); }} done="Approved.">Approve</Act><Act run={async () => { await post(`/approvals/${a.id}/decide`, { approve: false }); onDone(); }} done="Declined.">Decline</Act></div></div>; }
/** The live popup in the back office. */
export function ApprovalPopup() { const { list, load } = useApprovals(); const [hide, setHide] = useState<string[]>([]); const show = list.filter((a) => !hide.includes(a.id)).slice(0, 3); if (!show.length) return null; return <div role="alert" className="fixed bottom-4 left-4 z-40 w-[min(92vw,24rem)] space-y-2 rounded-2xl border border-line bg-sunk p-3 shadow-2xl"><div className="flex items-center justify-between"><b>Approval needed</b><Button kind="quiet" onClick={() => setHide([...hide, ...show.map((a) => a.id)])}>Later</Button></div>{show.map((a) => <ApprovalCard key={a.id} a={a} onDone={load} />)}</div>; }
