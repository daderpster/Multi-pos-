import { networkInterfaces } from 'node:os';
import type { Snapshot } from './engine.js';
import type { Hub } from './hub.js';
import { acceptLease, tick } from './lease.js';
import type { Store } from './store.js';

/** The address other registers use to reach this PC. Shop networks use private ranges, so VPN adapters come last. */
export const pickLan = (list: string[]) => { const rank = (a: string) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3); return [...list].filter((a) => !a.startsWith('169.254.')).sort((a, b) => rank(a) - rank(b))[0] ?? '127.0.0.1'; };
export const lanAddress = () => pickLan(Object.values(networkInterfaces()).flat().filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n!.address));
export class Sync {
  online = false; last_sync: string | null = null; error: string | null = null; private timer: NodeJS.Timeout | null = null; private busy: Promise<void> | null = null; private next: Promise<void> | null = null; private pulled = 0;
  constructor(private store: Store, private hub: Hub, readonly apiUrl: string, private onChange: () => void = () => {}) {}
  private async api<T>(path: string, o: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
    const token = o.token ?? this.store.get<string>('device_token'); if (!token) throw new Error('Not paired');
    const res = await fetch(`${this.apiUrl}/api/sync${path}`, { method: o.method ?? 'GET', headers: { 'x-device-token': token, ...(o.body ? { 'content-type': 'application/json' } : {}) }, body: o.body ? JSON.stringify(o.body) : undefined, signal: AbortSignal.timeout(o.body ? 30_000 : 10_000) });
    const body = (await res.json().catch(() => ({}))) as T & { message?: string }; if (!res.ok) throw Object.assign(new Error(body.message ?? `HTTP ${res.status}`), { status: res.status }); return body;
  }
  /** The browser hands over the token; the cloud decides whether it is real. */
  async pair(device_token: string) {
    const [tenant_id, id] = device_token.split('.'); const r = await this.api<{ lease: string; public_key: string }>('/lease', { token: device_token }); const old = this.store.get<{ tenant_id: string }>('identity'); if (old && old.tenant_id !== tenant_id) { const keep = ['printers', 'print_token'].map((k) => [k, this.store.get(k)] as const); this.store.reset(); for (const [k, v] of keep) if (v) this.store.set(k, v); /* the printers belong to this PC, whichever store it sells for */ }
    this.store.set('identity', { id, tenant_id }); this.store.set('public_key', r.public_key); this.store.set('device_token', device_token); this.store.db.prepare("delete from kv where key = 'lease'").run(); await acceptLease(this.store, r.lease); this.pulled = 0; await this.run();
  }
  /** A run asked for while another is under way starts right after it, so a sale made meanwhile does not wait for the next heartbeat. */
  run(): Promise<void> { if (this.busy) return (this.next ??= this.busy.then(() => { this.next = null; return this.run(); })); return (this.busy = this.cycle().finally(() => { this.busy = null; this.onChange(); })); }
  /** Fetches prices, people and settings now instead of within a minute. */
  refresh() { this.pulled = 0; return this.run(); }
  private async cycle() {
    if (!this.store.get('device_token')) return; tick(this.store);
    try {
      await acceptLease(this.store, (await this.api<{ lease: string }>('/lease')).lease); this.online = true; this.error = null; await this.flush();
      if (Date.now() - this.pulled > 60_000 || !this.store.get('snapshot')) await this.pull(); else await this.hub.refresh(); this.last_sync = new Date().toISOString();
    } catch (e) { const st = (e as { status?: number }).status; this.online = st !== undefined && st < 500; this.error = (e as Error).message; await this.hub.refresh().catch(() => {}); }
  }
  /** Oldest first. A batch that fails is sent again whole; the cloud ignores what it already has. */
  private async flush() {
    for (;;) {
      const batch = this.store.pending(100); if (!batch.length) return;
      const { results } = await this.api<{ results: { id: string; status: string; error?: string }[] }>('/mutations', { method: 'POST', body: { mutations: batch.map((m) => ({ id: m.id, seq: m.seq, kind: m.kind, user_id: m.user_id, occurred_at: m.occurred_at, payload: JSON.parse(m.payload) })) } });
      for (const r of results) this.store.mark(r.id, r.status === 'failed' ? 'failed' : 'sent', r.error); if (!results.length) throw new Error('The cloud did not confirm the upload.'); this.onChange();
    }
  }
  async pull() {
    const s = await this.api<Snapshot>('/snapshot'); this.store.set('snapshot', s); if (this.store.counts().pending === 0) this.store.replaceStock(Object.fromEntries(s.products.filter((p) => p.track_inventory).map((p) => [p.id, p.qty]))); this.pulled = Date.now();
    if (s.register.is_lan_hub) { await this.hub.start().catch((e: Error) => { this.error = `LAN hub: ${e.message}`; }); this.hub.reachable = true; await this.api('/hardware', { method: 'POST', body: { hub_url: `http://${lanAddress()}:${this.hub.port}`, hardware: this.store.get('hardware') ?? {} } }).catch(() => {}); } else await this.hub.refresh();
  }
  async start(everyMs = 15_000) { if (this.hub.isHub) await this.hub.start().catch((e: Error) => { this.error = `LAN hub: ${e.message}`; }); void this.run(); this.timer = setInterval(() => void this.run(), everyMs); }
  async stop() { if (this.timer) clearInterval(this.timer); await this.next?.catch(() => {}); await this.busy?.catch(() => {}); }
}
