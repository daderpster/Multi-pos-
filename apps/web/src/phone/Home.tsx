import { useEffect, useState } from 'react';
import { get, post } from '../lib/api';
import { money, useApp, useData } from '../lib/app';
import { ApprovalCard, useApprovals } from '../lib/approval';
import { Button, Loaded, Stat, Tabs, attempt } from '../ui';

const iso = (back: number) => { const d = new Date(); d.setDate(d.getDate() - back); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const n1 = (n: unknown) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 });
/** What the owner wants to know away from the counter. */
export function Home() {
  const { has, loc, profile } = useApp(); const { list, load } = useApprovals(); const see = has('can_view_reports');
  return <div className="mx-auto max-w-lg space-y-4 p-4 pb-10"><h1 className="text-2xl font-semibold">Hello {profile.user.name.split(' ')[0]}</h1>
    {list.length > 0 && <section className="space-y-2"><h2 className="font-semibold">Waiting for your answer</h2>{list.map((a) => <ApprovalCard key={a.id} a={a} onDone={load} />)}</section>}
    {see ? <><Today /><Sales key={loc.id} /></> : <p className="card p-5 text-muted">Use Scan to look up a product{has('can_manage_inventory') ? ', and Count to count the shelves' : ''}.</p>}
    {(see || has('can_manage_inventory')) && <Low />}</div>;
}
function Today() {
  const { loc } = useApp(); const q = useData(`/dashboard?location_id=${loc.id}`, ['sale']); const d = q.data; const cur = loc.primary_currency; const pct = d?.last_week ? Math.round(((d.today - d.last_week) / Math.abs(d.last_week)) * 100) : null;
  return <Loaded q={q}>{d && <section className="grid grid-cols-2 gap-3"><div className="col-span-2"><Stat label="Net sales today" value={<span className="text-3xl">{money(d.today, cur)}</span>} note={pct === null ? `${money(d.yesterday, cur)} yesterday` : `${pct > 0 ? '+' : ''}${pct}% against the same day last week`} tone={pct === null ? undefined : pct >= 0 ? 'ok' : 'bad'} /></div><Stat label="Sales" value={d.sales_today} note={d.sales_today ? `${money(Math.round(d.today / d.sales_today))} on average` : undefined} /><Stat label={d.profit_today === null ? 'Returns' : 'Gross profit'} value={money(d.profit_today ?? d.returns_today)} /></section>}</Loaded>;
}
const SPANS = { today: ['Today', 0], week: ['7 days', 6], month: ['30 days', 29] } as const; const BY: [string, string][] = [['product', 'Products'], ['category', 'Categories'], ['user', 'Employees'], ['day', 'Days']];
function Sales() {
  const { loc } = useApp(); const [span, setSpan] = useState<keyof typeof SPANS>('week'); const [by, setBy] = useState('product'); const [r, set] = useState<any>(); const [err, setErr] = useState('');
  useEffect(() => { let on = true; void post('/reports/sales_summary', { from: iso(SPANS[span][1]), to: iso(0), group_by: by, measure: ['revenue', 'items_sold'], location_id: loc.id }).then((x) => { if (on) { set(x); setErr(''); } }, (e) => on && setErr(e.message)); return () => { on = false; }; }, [span, by, loc.id]);
  const rows: any[] = by === 'day' ? [...(r?.rows ?? [])].reverse() : [...(r?.rows ?? [])].sort((a, b) => b.revenue - a.revenue).slice(0, 15); const most = Math.max(1, ...rows.map((x) => x.revenue));
  return <section className="card p-4"><div className="flex items-center justify-between gap-3"><h2 className="font-semibold">Sales</h2><select className="input w-auto" aria-label="Show by" value={by} onChange={(e) => setBy(e.target.value)}>{BY.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div><Tabs value={span} onChange={setSpan} items={Object.entries(SPANS).map(([k, v]) => [k as keyof typeof SPANS, v[0]])} />{err ? <p className="py-4 text-bad">{err}</p> : !r ? <p className="py-6 text-center text-muted">Loading…</p> : rows.length ? <ul className="mt-2 divide-y divide-line" data-testid="sales">{rows.map((x) => <li key={x.key} className="py-2"><div className="flex justify-between gap-3 text-sm"><span className="min-w-0 truncate">{x.key}</span><b className="num shrink-0">{money(x.revenue)}</b></div><div className="mt-1 flex items-center gap-2"><div className="h-1.5 flex-1 rounded-full bg-sunk"><div className="h-full rounded-full bg-brand" style={{ width: `${Math.max(0, (x.revenue / most) * 100)}%` }} /></div><span className="num w-16 text-right text-xs text-muted">{n1(x.items_sold)} sold</span></div></li>)}</ul> : <p className="py-6 text-center text-muted">No sales in this time.</p>}{r && rows.length > 0 && <p className="border-t border-line pt-2 text-right text-sm">Total <b className="num">{money(r.totals.revenue, loc.primary_currency)}</b></p>}</section>;
}
function Low() {
  const { loc } = useApp(); const [list, set] = useState<any[]>(); const [busy, setBusy] = useState(false);
  const look = async () => { setBusy(true); await attempt(async () => set((await get<any[]>(`/products?location_id=${loc.id}&limit=30000`, { timeout: 60_000 })).filter((p) => p.track_inventory && (p.min_qty ?? 0) > 0 && p.qty < p.min_qty).sort((a, b) => a.qty / a.min_qty - b.qty / b.min_qty))); setBusy(false); };
  return <section className="card p-4"><div className="flex items-center justify-between gap-3"><h2 className="font-semibold">Low stock</h2><Button busy={busy} onClick={() => void look()}>{busy ? 'Looking…' : list ? 'Look again' : 'Show'}</Button></div>{list && (list.length ? <ul className="mt-2 divide-y divide-line text-sm">{list.slice(0, 100).map((p) => <li key={p.id} className="flex justify-between gap-3 py-2"><span className="min-w-0 truncate">{p.name}</span><span className="num shrink-0"><b className={p.qty <= 0 ? 'text-bad' : 'text-warn'}>{n1(p.qty)}</b> of {n1(p.min_qty)}</span></li>)}</ul> : <p className="pt-3 text-sm text-muted">Nothing is below its minimum.</p>)}</section>;
}
