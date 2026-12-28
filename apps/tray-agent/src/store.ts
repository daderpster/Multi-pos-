import Database from 'better-sqlite3-multiple-ciphers';

export interface OutboxRow { seq: number; id: string; kind: string; user_id: string; occurred_at: string; payload: string; status: 'pending' | 'sent' | 'failed'; error: string | null }
export interface Doc { id: string; kind: string; data: Record<string, unknown>; version: number; deleted: boolean; updated_at: number }
/** Everything the agent keeps on disk, in one SQLCipher database. Without the key the file is noise. */
export class Store {
  readonly db: Database.Database;
  constructor(file: string, key: string) {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('The store key must be 32 bytes in hex.');
    this.db = new Database(file);
    try { this.open(key); } catch (e) { this.db.close(); throw e; }
  }
  private open(key: string) {
    this.db.pragma("cipher='sqlcipher'"); this.db.pragma(`key="x'${key}'"`); this.db.pragma('journal_mode = WAL'); this.db.pragma('synchronous = FULL');
    this.db.exec(`
      create table if not exists kv (key text primary key, value text not null);
      create table if not exists stock (product_id text primary key, qty real not null);
      create table if not exists outbox (seq integer primary key autoincrement, id text not null unique, kind text not null, user_id text not null, occurred_at text not null, payload text not null, status text not null default 'pending', error text, created_at integer not null default (unixepoch()));
      create table if not exists docs (id text primary key, kind text not null, data text not null, version integer not null, deleted integer not null default 0, updated_at integer not null);
      create table if not exists applied (id text primary key, at integer not null default (unixepoch()));
      create trigger if not exists outbox_no_delete before delete on outbox begin select raise(abort, 'the outbox is append-only'); end;
      create trigger if not exists outbox_no_edit before update of seq, id, kind, user_id, occurred_at, payload on outbox begin select raise(abort, 'the outbox is append-only'); end;`);
  }
  get<T>(key: string): T | null { const r = this.db.prepare('select value from kv where key = ?').get(key) as { value: string } | undefined; return r ? (JSON.parse(r.value) as T) : null; }
  set(key: string, value: unknown) { this.db.prepare('insert into kv (key, value) values (?, ?) on conflict (key) do update set value = excluded.value').run(key, JSON.stringify(value)); }
  tx<T>(fn: () => T): T { return this.db.transaction(fn).immediate(); }

  stock(id: string): number { return (this.db.prepare('select qty from stock where product_id = ?').get(id) as { qty: number } | undefined)?.qty ?? 0; }
  allStock(): Record<string, number> { return Object.fromEntries((this.db.prepare('select product_id, qty from stock').all() as { product_id: string; qty: number }[]).map((r) => [r.product_id, r.qty])); }
  /** `ref` makes a change idempotent: the same sale reported twice moves stock once. */
  moveStock(deltas: Record<string, number>, ref?: string) { this.tx(() => { if (ref && !this.db.prepare('insert or ignore into applied (id) values (?)').run(ref).changes) return; const q = this.db.prepare('insert into stock (product_id, qty) values (?, ?) on conflict (product_id) do update set qty = round(qty + excluded.qty, 3)'); for (const [id, d] of Object.entries(deltas)) q.run(id, d); }); }
  replaceStock(all: Record<string, number>) { this.tx(() => { this.db.exec('delete from stock'); const q = this.db.prepare('insert into stock (product_id, qty) values (?, ?)'); for (const [id, n] of Object.entries(all)) q.run(id, n); this.db.exec("delete from applied where at < unixepoch() - 604800"); }); }

  append(m: { id: string; kind: string; user_id: string; occurred_at: string; payload: unknown }): boolean { return this.db.prepare('insert or ignore into outbox (id, kind, user_id, occurred_at, payload) values (?, ?, ?, ?, ?)').run(m.id, m.kind, m.user_id, m.occurred_at, JSON.stringify(m.payload)).changes > 0; }
  pending(limit = 100): OutboxRow[] { return this.db.prepare("select * from outbox where status = 'pending' order by seq limit ?").all(limit) as OutboxRow[]; }
  counts(): { pending: number; failed: number; sent: number } { const o = { pending: 0, failed: 0, sent: 0 }; for (const r of this.db.prepare('select status, count(*) as n from outbox group by status').all() as { status: keyof typeof o; n: number }[]) o[r.status] = r.n; return o; }
  mark(id: string, status: 'sent' | 'failed', error?: string) { this.db.prepare('update outbox set status = ?, error = ? where id = ?').run(status, error ?? null, id); }

  docs(kind?: string): Doc[] { return (this.db.prepare(`select * from docs where deleted = 0 ${kind ? 'and kind = ?' : ''} order by updated_at desc`).all(...(kind ? [kind] : [])) as (Omit<Doc, 'data' | 'deleted'> & { data: string; deleted: number })[]).map((d) => ({ ...d, data: JSON.parse(d.data), deleted: !!d.deleted })); }
  /** Last writer wins only if it saw the latest version; otherwise the caller must reload, so two servers cannot overwrite each other's table. */
  putDoc(d: { id: string; kind: string; data: Record<string, unknown>; version: number; deleted?: boolean }): Doc | null {
    return this.tx(() => { const cur = this.db.prepare('select version, deleted from docs where id = ?').get(d.id) as { version: number; deleted: number } | undefined; if ((cur?.version ?? 0) !== d.version || cur?.deleted) return null; const next = { ...d, version: d.version + 1, deleted: !!d.deleted, updated_at: Date.now() }; this.db.prepare('insert into docs (id, kind, data, version, deleted, updated_at) values (?, ?, ?, ?, ?, ?) on conflict (id) do update set data = excluded.data, version = excluded.version, deleted = excluded.deleted, updated_at = excluded.updated_at').run(next.id, next.kind, JSON.stringify(next.data), next.version, next.deleted ? 1 : 0, next.updated_at); return next; });
  }
  /** Clears the data of the previous business. Refused while unsent sales exist. */
  reset() { if (this.counts().pending) throw new Error('Unsent sales are still stored here.'); this.tx(() => this.db.exec('delete from kv; delete from stock; delete from docs; delete from applied;')); }
  close() { this.db.close(); }
}
