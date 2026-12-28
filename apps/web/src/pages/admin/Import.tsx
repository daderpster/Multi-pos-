import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { post } from '../../lib/api';
import { money, useApp } from '../../lib/app';
import { Act, Note, Page, Table, Tabs, toast } from '../../ui';

type List = 'products' | 'customers';
const FIELDS: Record<List, [string, string][]> = {
  products: [['name', 'Name'], ['price', 'Price'], ['sku', 'Item code (SKU)'], ['barcode', 'Barcode'], ['cost', 'Cost'], ['category', 'Category'], ['supplier', 'Supplier'], ['qty', 'Quantity'], ['size', 'Size'], ['color', 'Color'], ['group', 'Same product (keeps sizes together)'], ['description', 'Description']],
  customers: [['first_name', 'First name'], ['last_name', 'Last name'], ['name', 'Full name'], ['phone', 'Phone'], ['email', 'Email'], ['company', 'Company'], ['points', 'Points']],
};
const base64 = (f: File) => new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] ?? ''); r.onerror = () => no(new Error('This file could not be opened.')); r.readAsDataURL(f); });

/** Products and customers from another system. */
export function Import() {
  const { has } = useApp(); const [params, setParams] = useSearchParams(); const items = ([['products', 'Products', has('can_manage_catalog')], ['customers', 'Customers', has('can_manage_customers')]] as [List, string, boolean][]).filter((x) => x[2]).map(([k, l]) => [k, l] as [List, string]); const want = params.get('list') as List; const list = items.some(([k]) => k === want) ? want : items[0]?.[0]; if (!list) return null;
  return <Page title="Import" sub="Bring in a list from another system or from Excel. Export it there as CSV, or use an Excel (.xlsx) file."><Tabs value={list} onChange={(k) => setParams({ list: k }, { replace: true })} items={items} /><FromFile key={list} list={list} /></Page>;
}
function FromFile({ list }: { list: List }) {
  const { loc, has } = useApp(); const products = list === 'products'; const cur = loc.primary_currency; const [data, setData] = useState(''); const [file, setFile] = useState(''); const [stock, setStock] = useState(true); const [res, set] = useState<any>(); const [err, setErr] = useState<any>(); const [map, setMap] = useState<Record<string, string>>({});
  const run = async (dry_run: boolean, d = data, mapping = map) => { setErr(undefined); try { set(await post(`/import/${list}`, { data: d, location_id: products && stock ? loc.id : null, dry_run, mapping }, { timeout: 600_000 })); if (!dry_run) toast('Import finished.'); } catch (e) { set(undefined); setErr(e); } };
  const pick = async (f?: File) => { set(undefined); setErr(undefined); setMap({}); setData(''); setFile(''); if (!f) return; if (f.size > 8 * 1024 * 1024) return setErr(new Error('The file is too large. 8 MB at most. Split it in two.')); const d = await base64(f); setFile(f.name); setData(d); await run(true, d, {}); };
  const header: string[] = res?.header ?? err?.extra?.columns ?? []; const noun = products ? 'product' : 'customer'; const n = res ? res.created + res.updated : 0;
  return <div className="card max-w-4xl space-y-4 p-5">
    <input type="file" accept=".csv,.tsv,.txt,.xlsx,text/csv" aria-label="File to import" className="input" onChange={(e) => void pick(e.target.files?.[0]).catch(setErr)} />
    {products ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={stock} onChange={(e) => { setStock(e.target.checked); set(undefined); }} />Use the quantity column as opening stock at {loc.name}, for new products</label> : <p className="text-sm text-muted">Points are taken in for new customers only. If you still want to press “Start for real”, do that first, because it sets all points to zero.</p>}
    {file && <div className="flex flex-wrap gap-2"><Act run={() => run(true)}>Check the file</Act><Act kind="primary" disabled={!res?.dry_run || !n} run={() => run(false)}>{res?.dry_run && n ? `Import ${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}` : 'Import'}</Act></div>}
    {err && <Note tone="bad">{err.message}</Note>}
    {res && <Note tone="ok">{res.dry_run ? 'Nothing is saved yet. ' : 'Saved. '}{res.created.toLocaleString()} new, {res.updated.toLocaleString()} {res.dry_run ? 'to update' : 'updated'}, {res.skipped.length.toLocaleString()} skipped.{res.groups ? ` ${res.groups} product${res.groups === 1 ? ' comes' : 's come'} in sizes or colors.` : ''}</Note>}
    {header.length > 0 && <details open={!!err}><summary className="text-sm font-medium">Match columns by hand</summary><div className="mt-2 grid gap-2 sm:grid-cols-2">{FIELDS[list].map(([k, label]) => <label key={k} className="text-sm">{label}<select className="input mt-1" value={map[k] ?? res?.columns?.[k] ?? err?.extra?.detected?.[k] ?? ''} onChange={(e) => setMap({ ...map, [k]: e.target.value })}><option value="">Not in the file</option>{[...new Set(header.filter(Boolean))].map((h) => <option key={h} value={h}>{h}</option>)}</select></label>)}</div><Act className="mt-2" run={() => run(true)}>Check again</Act></details>}
    {res?.dry_run && res.sample.length > 0 && <section className="space-y-2"><h2 className="text-sm font-semibold">The first ones, as they will be saved</h2><Table rows={res.sample.map((x: any, i: number) => ({ ...x, id: i }))} cols={products ? [{ key: 'name', label: 'Product' }, { key: 'sizes', label: 'Size or color' }, { key: 'sku', label: 'SKU' }, { key: 'barcode', label: 'Barcode' }, { key: 'price', label: 'Price', right: true, render: (x: any) => money(x.price, cur) }, ...(has('can_view_cost_margin') ? [{ key: 'cost', label: 'Cost', right: true, render: (x: any) => (x.cost === null ? '' : money(x.cost, cur)) }] : []), { key: 'category', label: 'Category' }, { key: 'qty', label: 'Stock', right: true, render: (x: any) => x.qty ?? '' }] : [{ key: 'name', label: 'Customer' }, { key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email' }, { key: 'company', label: 'Company' }, { key: 'points', label: 'Points', right: true, render: (x: any) => x.points ?? '' }]} /></section>}
    {res?.notes.length > 0 && <section className="space-y-2"><h2 className="text-sm font-semibold">Please look at these</h2><Table rows={res.notes.map((x: any, i: number) => ({ ...x, id: i }))} limit={50} cols={[{ key: 'row', label: 'Row', right: true }, { key: 'reason', label: 'What was found' }]} /></section>}
    {res?.skipped.length > 0 && <section className="space-y-2"><h2 className="text-sm font-semibold">Skipped</h2><Table rows={res.skipped.map((x: any, i: number) => ({ ...x, id: i }))} limit={50} cols={[{ key: 'row', label: 'Row', right: true }, { key: 'reason', label: 'Why it was skipped' }]} /></section>}
  </div>;
}
