import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DayFigures, LinkDay } from '@pos/shared';
import { rows, vendorDb, withTenant, type Tx } from '../db/client.js';
import * as s from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { desktop } from '../lib/desktop.js';
import { edition, setSetting, setting } from './install.js';

/* The other store calls the main PC, never the reverse, so only the main PC has to be reachable. Every message is encrypted with the key from the link code,
   which makes it private and proves who sent it, also over plain http inside a building. */
const zip = promisify(gzip); const unzip = promisify(gunzip); const LIMIT = 64 * 1024 * 1024;
export const linkKey = () => randomBytes(32).toString('base64url');
export async function seal(key: string, target: string, data: unknown) { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv); c.setAAD(Buffer.from(target)); const body = await zip(JSON.stringify(data)); return Buffer.concat([iv, c.update(body), c.final(), c.getAuthTag()]).toString('base64'); }
export async function unseal(key: string, target: string, text: string): Promise<unknown> {
  const b = Buffer.from(text, 'base64'); const no = () => new AppError(401, 'LINK_REFUSED', 'This link is not valid any more.'); if (b.length < 30) throw no();
  try { const d = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), b.subarray(0, 12)); d.setAAD(Buffer.from(target)); d.setAuthTag(b.subarray(-16)); return JSON.parse((await unzip(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]), { maxOutputLength: LIMIT })).toString()); } catch { throw no(); }
}
const proof = (key: string, sent: number) => createHmac('sha256', Buffer.from(key, 'base64url')).update(`ok:${sent}`).digest();

/** Figures per location and local day, straight from the sales. The same query feeds this PC's own rows and what it sends. */
export async function dayFigures(tx: Tx, from: string, to: string, only?: string[]): Promise<LinkDay[]> {
  const inLoc = only?.length ? sql`and t.location_id in (${sql.join(only.map((x) => sql`${x}::uuid`), sql`, `)})` : sql``;
  const day = sql`to_char(t.completed_at at time zone lo.timezone, 'YYYY-MM-DD')`; const scope = sql`t.status = 'completed' and not t.is_training and (t.completed_at at time zone lo.timezone)::date between ${from}::date and ${to}::date ${inLoc}`; const join = sql`join locations lo on lo.id = t.location_id`;
  type K = { l: string; d: string }; const out = new Map<string, LinkDay>(); const at = (r: K) => out.get(`${r.l}|${r.d}`)?.data; const n = Number;
  for (const r of await rows<K & { name: string; currency: string; sales: number; returns: number; net: number; tax: number; total: number }>(tx, sql`select t.location_id as l, ${day} as d, lo.name, t.currency, count(*) filter (where t.type = 'sale')::int as sales, coalesce(-sum(t.net) filter (where t.type = 'return'), 0) as returns, sum(t.net) as net, sum(t.tax) as tax, sum(t.total) as total from sales_transactions t ${join} where ${scope} group by 1, 2, 3, 4`))
    out.set(`${r.l}|${r.d}`, { location: r.l, location_name: r.name, currency: r.currency, day: r.d, data: { sales: r.sales, returns: n(r.returns), net: n(r.net), tax: n(r.tax), total: n(r.total), profit: 0, payments: {}, products: [] } });
  for (const r of await rows<K & { profit: number }>(tx, sql`select t.location_id as l, ${day} as d, sum(l.net - l.cogs) as profit from sale_line_items l join sales_transactions t on t.id = l.sale_id ${join} where l.status = 'active' and ${scope} group by 1, 2`)) { const x = at(r); if (x) x.profit = n(r.profit); }
  for (const r of await rows<K & { method: string; amount: number }>(tx, sql`select t.location_id as l, ${day} as d, p.method, sum(p.amount_primary) as amount from sale_payments p join sales_transactions t on t.id = p.sale_id ${join} where ${scope} group by 1, 2, 3`)) { const x = at(r); if (x) x.payments[r.method] = n(r.amount); }
  for (const r of await rows<K & { name: string; qty: number; net: number }>(tx, sql`select t.location_id as l, ${day} as d, l.name, sum(l.qty) as qty, sum(l.net) as net from sale_line_items l join sales_transactions t on t.id = l.sale_id ${join} where l.status = 'active' and ${scope} group by 1, 2, 3 order by 5 desc`)) { const x = at(r); if (x && x.products.length < 500) x.products.push({ name: r.name, qty: n(r.qty), net: n(r.net) }); }
  return [...out.values()].sort((a, b) => a.day.localeCompare(b.day));
}
const num = z.number().finite(); const zDay = z.object({ location: z.string().max(60), location_name: z.string().max(200), currency: z.string().max(3), day: z.string().regex(/^\d{4}-\d\d-\d\d$/), data: z.object({ sales: num, returns: num, net: num, tax: num, total: num, profit: num, payments: z.record(z.string().max(40), num), products: z.array(z.object({ name: z.string().max(300), qty: num, net: num })).max(500) }) });
const zPush = z.object({ sent: z.number().int(), business: z.string().max(200), edition: z.string().max(20).nullable(), version: z.string().max(20), low_stock: z.number().int(), out_of_stock: z.number().int(), from: z.string(), to: z.string(), days: z.array(zDay).max(5000) });

/** Main PC: takes in one message from a linked store. */
export async function receive(target: string, text: string) {
  const m = /^([0-9a-f-]{36})\.([0-9a-f-]{36})$/.exec(target); const no = () => new AppError(401, 'LINK_REFUSED', 'This link is not valid any more.'); if (!m || !z.uuid().safeParse(m[1]).success || !z.uuid().safeParse(m[2]).success) throw no();
  return withTenant(m[1], async (tx) => {
    const [st] = await tx.select().from(s.linked_stores).where(eq(s.linked_stores.id, m[2])).for('update'); if (!st || st.archived_at) throw no();
    const b = zPush.parse(await unseal(st.key, target, text)); if (b.sent <= st.last_sent) throw new AppError(409, 'LINK_REPEATED', 'This message was already received.');
    // A day whose sales were all undone since then has no row any more, so the period is cleared to zero first.
    const zero: DayFigures = { sales: 0, returns: 0, net: 0, tax: 0, total: 0, profit: 0, payments: {}, products: [] }; await tx.update(s.linked_days).set({ data: zero }).where(sql`${s.linked_days.store_id} = ${st.id} and ${s.linked_days.day} between ${b.from} and ${b.to}`);
    for (let i = 0; i < b.days.length; i += 200) await tx.insert(s.linked_days).values(b.days.slice(i, i + 200).map((d) => ({ ...d, tenant_id: m[1], store_id: st.id }))).onConflictDoUpdate({ target: [s.linked_days.tenant_id, s.linked_days.store_id, s.linked_days.location, s.linked_days.day], set: { data: sql`excluded.data`, location_name: sql`excluded.location_name`, currency: sql`excluded.currency`, updated_at: new Date() } });
    await tx.update(s.linked_stores).set({ last_seen_at: new Date(), last_sent: b.sent, info: { business: b.business, edition: b.edition, version: b.version, low_stock: b.low_stock, out_of_stock: b.out_of_stock } }).where(eq(s.linked_stores.id, st.id));
    return { ok: true, proof: proof(st.key, b.sent).toString('base64') };
  });
}
const iso = (back: number) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
type Uplink = typeof s.store_uplinks.$inferSelect;
async function deliver(u: Uplink, data: { sent: number } & Record<string, unknown>) {
  const body = JSON.stringify({ data: await seal(u.key, u.target, data) }); let last: Error = new Error('No address');
  for (const url of u.urls) {
    let r: Response; try { r = await fetch(`${url}/api/link/${u.target}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(20_000), redirect: 'error' }); } catch { last = new Error('The main PC did not answer. Check that it is on, that the POS is running there, and that both are on the same network.'); continue; }
    const a = (await r.json().catch(() => ({}))) as { proof?: string; message?: string }; if (!r.ok) { last = new Error(r.status === 401 ? 'The main PC no longer accepts this link. Ask for a new link code.' : (a.message ?? `The main PC answered ${r.status}.`)); continue; }
    const want = proof(u.key, data.sent); const got = Buffer.from(a.proof ?? '', 'base64'); if (got.length !== want.length || !timingSafeEqual(got, want)) { last = new Error('Something else answered at the main PC’s address.'); continue; } return;
  }
  throw last;
}
/** Other store: sends recent days often, the last weeks once an hour, and everything the first time. */
export async function pushStore(tenantId: string, full = false): Promise<{ ok: boolean; error?: string }> {
  const [t] = await vendorDb.select({ name: s.tenants.name }).from(s.tenants).where(eq(s.tenants.id, tenantId)); const load = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn);
  const [u] = await load((tx) => tx.select().from(s.store_uplinks)); if (!u) return { ok: false, error: 'Not linked' }; const all = full || !u.last_ok_at; const hourly = !u.last_full_at || Date.now() - u.last_full_at.getTime() > 3600_000;
  try {
    const [k] = await load((tx) => rows<{ low: number; none: number }>(tx, sql`select count(*) filter (where b.qty_on_hand <= 0)::int as none, count(*) filter (where b.qty_on_hand > 0 and b.qty_on_hand < coalesce(l.min_qty, 0))::int as low from inventory_balances b join products p on p.id = b.product_id left join location_product_settings l on l.product_id = b.product_id and l.location_id = b.location_id where p.track_inventory and p.archived_at is null`));
    const [first] = all ? await load((tx) => rows<{ d: string | null }>(tx, sql`select to_char(min(completed_at) - interval '1 day', 'YYYY-MM-DD') as d from sales_transactions where status = 'completed'`)) : [null];
    const info = { business: t.name, edition: edition(), version: (await desktop()?.info())?.version ?? 'server', low_stock: k.low, out_of_stock: k.none }; let from = all ? (first?.d ?? iso(1)) : iso(hourly ? 35 : 2); const since = await setting<string>(`link.since.${tenantId}`); if (since && since < from) from = since; /* practice days were cleared here, so they go to zero there too */ const end = iso(-1); let sent = Date.now();
    for (;;) { const to = new Date(Math.min(Date.parse(from) + 45 * 864e5, Date.parse(end))).toISOString().slice(0, 10); const days = await load((tx) => dayFigures(tx, from, to)); await deliver(u, { ...info, sent: (sent = Math.max(Date.now(), sent + 1)), from, to, days }); if (to >= end) break; from = new Date(Date.parse(to) + 864e5).toISOString().slice(0, 10); }
    if (since) await setSetting(`link.since.${tenantId}`, ''); await load((tx) => tx.update(s.store_uplinks).set({ last_ok_at: new Date(), last_error: null, ...(all || hourly ? { last_full_at: new Date() } : {}) }).where(eq(s.store_uplinks.id, u.id))); return { ok: true };
  } catch (e) { const error = (e as Error).message; await load((tx) => tx.update(s.store_uplinks).set({ last_error: error.slice(0, 300) }).where(eq(s.store_uplinks.id, u.id))); return { ok: false, error }; }
}
export function startLinks(every = 5 * 60_000) {
  let busy = false; const run = async () => { if (busy) return; busy = true; try { for (const { t } of await vendorDb.select({ t: s.store_uplinks.tenant_id }).from(s.store_uplinks)) await pushStore(t); } catch (e) { console.error('sending to the main store failed', e); } finally { busy = false; } };
  const first = setTimeout(() => void run(), 20_000); const timer = setInterval(() => void run(), every); return () => { clearTimeout(first); clearInterval(timer); };
}
