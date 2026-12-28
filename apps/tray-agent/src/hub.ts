import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { Snapshot } from './engine.js';
import { AgentError } from './engine.js';
import type { Doc, Store } from './store.js';

type Req = { op: 'ping' } | { op: 'reserve'; id: string; want: Record<string, number>; names: Record<string, string> } | { op: 'move'; ref: string; deltas: Record<string, number> } | { op: 'stock' } | { op: 'docs'; kind?: string } | { op: 'put'; doc: { id: string; kind: string; data: Record<string, unknown>; version: number; deleted?: boolean } };
/** Messages between registers are AES-256-GCM sealed with the location's key: unreadable on the store Wi-Fi, and rejected if altered or replayed. */
export function seal(key: string, data: unknown): string { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv); const body = Buffer.concat([c.update(JSON.stringify({ at: Date.now(), nonce: randomBytes(12).toString('hex'), data })), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64'); }
export function open<T>(key: string, text: string): { at: number; nonce: string; data: T } { const b = Buffer.from(text, 'base64'); const d = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString()); }

export class Hub {
  private server: http.Server | null = null; private seen = new Map<string, number>(); reachable = false;
  constructor(private store: Store, readonly port = 8444) {}
  private snap() { return this.store.get<Snapshot>('snapshot'); }
  get isHub() { return !!this.snap()?.register.is_lan_hub; }
  private get url() { return this.snap()?.registers.find((r) => r.is_lan_hub)?.hub_url ?? null; }
  /** Runs on the hub itself, for its own register and for every other one. */
  private handle(r: Req): unknown {
    switch (r.op) {
      case 'ping': return { ok: true };
      case 'reserve': { for (const [id, q] of Object.entries(r.want)) { const on = this.store.stock(id); if (this.store.db.prepare('select 1 from applied where id = ?').get(r.id)) break; if (on <= 0) return { error: 'ZERO_STOCK_FREEZE', message: `${r.names[id]} is at ${on} in stock and is frozen until it is recounted.`, product_id: id, on_hand: on }; if (q > on) return { error: 'INSUFFICIENT_STOCK', message: `Only ${on} of ${r.names[id]} on hand.`, product_id: id, on_hand: on }; } this.store.moveStock(Object.fromEntries(Object.entries(r.want).map(([k, v]) => [k, -v])), r.id); return { ok: true }; }
      case 'move': this.store.moveStock(r.deltas, r.ref); return { ok: true };
      case 'stock': return this.store.allStock();
      case 'docs': return this.store.docs(r.kind);
      case 'put': return this.store.putDoc(r.doc) ?? { error: 'DOC_CHANGED', message: 'Another register changed this meanwhile. It has been reloaded.' };
    }
  }
  async start(): Promise<void> {
    if (this.server) return; const key = this.snap()?.lan_key; if (!key) return;
    this.server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/hub') { res.writeHead(404).end(); return; } const parts: Buffer[] = []; let size = 0; req.on('data', (d: Buffer) => { size += d.length; if (size > 2_000_000) req.destroy(); else parts.push(d); });
      req.on('end', () => { try { const m = open<Req>(this.snap()!.lan_key, Buffer.concat(parts).toString()); const now = Date.now(); if (Math.abs(now - m.at) > 120_000 || this.seen.has(m.nonce)) throw new Error('replay'); this.seen.set(m.nonce, now); if (this.seen.size > 5000) for (const [n, t] of this.seen) if (now - t > 240_000) this.seen.delete(n); res.end(seal(this.snap()!.lan_key, this.handle(m.data))); } catch { res.writeHead(403).end(); } });
    });
    await new Promise<void>((ok, bad) => { this.server!.once('error', bad); this.server!.listen(this.port, '0.0.0.0', ok); });
  }
  private async call<T>(r: Req): Promise<T | null> {
    const s = this.snap(); if (!s || !this.url) return null;
    try { const res = await fetch(`${this.url}/hub`, { method: 'POST', body: seal(s.lan_key, r), signal: AbortSignal.timeout(1500) }); if (!res.ok) throw new Error(String(res.status)); this.reachable = true; return open<T>(s.lan_key, await res.text()).data; } catch { this.reachable = false; return null; }
  }
  /** Ask the hub first. If it is off, the register's own copy decides, so selling never stops. */
  private async ask<T>(r: Req): Promise<T> { const out = (this.isHub ? null : await this.call<T | { error: string; message: string }>(r)) ?? (this.handle(r) as T); if (out && typeof out === 'object' && 'error' in out) { const { error, message, ...x } = out as { error: string; message: string }; throw new AgentError(409, error, message, x); } return out as T; }
  async reserve(id: string, want: Record<string, number>, names: Record<string, string>) { await this.ask({ op: 'reserve', id, want, names }); if (!this.isHub && this.reachable) this.store.moveStock(Object.fromEntries(Object.entries(want).map(([k, v]) => [k, -v])), id); }
  async move(ref: string, deltas: Record<string, number>) { this.store.moveStock(deltas, ref); if (!this.isHub) await this.call({ op: 'move', ref, deltas }); }
  async refresh() { if (this.isHub) { this.reachable = true; return; } const all = await this.call<Record<string, number>>({ op: 'stock' }); if (all) this.store.replaceStock(all); }
  docs(kind?: string): Promise<Doc[]> { return this.ask({ op: 'docs', kind }); }
  put(doc: { id: string; kind: string; data: Record<string, unknown>; version: number; deleted?: boolean }): Promise<Doc> { return this.ask({ op: 'put', doc }); }
  async stop() { await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r())); this.server = null; }
}
