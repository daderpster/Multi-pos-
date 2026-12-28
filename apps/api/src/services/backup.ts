import { createCipheriv, createDecipheriv, randomBytes, scrypt, type BinaryLike } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import pg from 'pg';
import { cleanCode } from '@pos/shared';
import { sha256 } from '../lib/crypto.js';
import { env } from '../lib/env.js';
import { badRequest } from '../lib/errors.js';
import { edition, ownStore, setSetting, setting } from './install.js';

/* A backup is every row as JSON, zipped and encrypted. It does not depend on this PC, its passwords or the exact app version, so it opens on a new PC.
   The key is random. A copy of it, locked with the owner's recovery code, travels in the file's first line. */
interface Wrap { salt: string; iv: string; tag: string; data: string }
interface Head { pos_backup: 1; at: string; business: string; edition: string | null; schema: number; key_id: string; iv: string; wrap: Wrap | null }
export interface BackupState { at?: string; file?: string; size?: number; error?: string | null; copy_error?: string | null }
const KEEP = 14; const EXT = '.posbackup'; const SKIP = new Set(['refresh_tokens']);
const key = () => { const k = Buffer.from(process.env.POS_BACKUP_KEY ?? '', 'hex'); if (k.length !== 32) throw new Error('Backups are not set up on this PC.'); return k; };
const keyId = (k: Buffer) => sha256(`backup:${k.toString('hex')}`).slice(0, 16);
export const backupsReady = () => !!process.env.POS_BACKUP_KEY && !!process.env.POS_BACKUP_DIR;
const folder = () => join(process.env.POS_BACKUP_DIR!, 'daily');
const derive = (code: string, salt: BinaryLike) => new Promise<Buffer>((ok, no) => scrypt(cleanCode(code), salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));
async function wrapKey(k: Buffer, code: string): Promise<Wrap> { const salt = randomBytes(16); const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', await derive(code, salt), iv); const data = Buffer.concat([c.update(k), c.final()]); return { salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') }; }
async function unwrapKey(w: Wrap, code: string): Promise<Buffer | null> { try { const d = createDecipheriv('aes-256-gcm', await derive(code, Buffer.from(w.salt, 'base64')), Buffer.from(w.iv, 'base64')); d.setAuthTag(Buffer.from(w.tag, 'base64')); return Buffer.concat([d.update(Buffer.from(w.data, 'base64')), d.final()]); } catch { return null; } }
/** From now on, backups open with this code. Older ones keep the code they were made with. */
export async function lockBackupsWith(code: string) { if (backupsReady()) await setSetting('backup.wrap', await wrapKey(key(), code)); }
export const hasBackupCode = async () => !!(await setting('backup.wrap'));

export const connect = async () => { const c = new pg.Client({ connectionString: env.DATABASE_ADMIN_URL, types: { getTypeParser: () => (v: unknown) => v } as never }); await c.connect(); return c; };
const tablesOf = async (c: pg.Client) => (await c.query(`select tablename::text as t from pg_tables where schemaname = 'public' order by 1`)).rows.map((r: { t: string }) => r.t);
const schemaOf = async (c: pg.Client) => Number((await c.query('select count(*) as n from drizzle.__drizzle_migrations')).rows[0].n);
const id = (n: string) => pg.escapeIdentifier(n);

async function* dump(c: pg.Client) {
  yield `${JSON.stringify({ secrets: { jwt: env.JWT_SECRET, lease: env.LEASE_PRIVATE_KEY_B64 } })}\n`;
  for (const t of await tablesOf(c)) {
    if (SKIP.has(t)) continue; yield `${JSON.stringify({ table: t })}\n`;
    await c.query(`declare b no scroll cursor for select to_jsonb(whole_row_)::text as r from ${id(t)} whole_row_${t === 'app_settings' ? ` where key not like 'pc.%'` : ''}`);
    for (;;) { const r = (await c.query('fetch 200 from b')).rows as { r: string }[]; if (!r.length) break; if (r.some((x) => !x.r.startsWith('{'))) throw new Error(`Rows of ${t} could not be read whole.`); /* a column with the same name as the alias would win */ yield r.map((x) => `${x.r}\n`).join(''); } await c.query('close b');
  }
  yield `${JSON.stringify({ end: true })}\n`;
}
async function write(label = ''): Promise<string> {
  const k = key(); const dir = folder(); await mkdir(dir, { recursive: true }); for (const f of await readdir(dir)) if (f.endsWith('.part')) await rm(join(dir, f), { force: true });
  const c = await connect(); const iv = randomBytes(12); const at = new Date(); const own = await ownStore(); let part = '';
  try {
    await c.query('begin isolation level repeatable read read only');
    const head: Head = { pos_backup: 1, at: at.toISOString(), business: own?.name ?? 'Sample data', edition: edition(), schema: await schemaOf(c), key_id: keyId(k), iv: iv.toString('base64'), wrap: (await setting<Wrap>('backup.wrap')) ?? null };
    const line = Buffer.from(`${JSON.stringify(head)}\n`); const slug = head.business.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'store';
    const file = join(dir, `${slug}_${head.key_id.slice(0, 6)}_${at.toISOString().slice(0, 19).replace(/[:T]/g, '-')}${label}${EXT}`); part = `${file}.part`;
    const cipher = createCipheriv('aes-256-gcm', k, iv); cipher.setAAD(line); const out = createWriteStream(part); out.write(line);
    await pipeline(Readable.from(dump(c)), createGzip(), cipher, out); await appendFile(part, cipher.getAuthTag()); await c.query('commit');
    let ended = false; for await (const l of read(part, k)) ended = l.includes('"end":true'); if (!ended) throw new Error('The new backup could not be read back.'); // a backup nobody can open is worse than none
    await rename(part, file); return file;
  } catch (e) { if (part) await rm(part, { force: true }).catch(() => {}); throw e; } finally { await c.end().catch(() => {}); }
}
async function headOf(file: string): Promise<{ head: Head; line: Buffer; size: number }> {
  const bad = () => badRequest('NOT_A_BACKUP', 'This is not a POS backup file, or it is damaged.'); const size = await stat(file).then((x) => x.size, () => { throw badRequest('NO_FILE', 'The backup file could not be opened.'); }); const f = await open(file);
  try { const b = Buffer.alloc(Math.min(8192, size)); await f.read(b, 0, b.length, 0); const n = b.indexOf(10); if (n < 0) throw bad(); let head: Head; try { head = JSON.parse(b.subarray(0, n).toString()); } catch { throw bad(); } if (head?.pos_backup !== 1 || size < n + 18) throw bad(); return { head, line: Buffer.from(b.subarray(0, n + 1)), size }; } finally { await f.close(); }
}
/** Lines of the backup. Reaching the end proves that nothing was changed or cut off, so act on the data only after that. */
async function* read(file: string, k: Buffer): AsyncGenerator<string> {
  const { head, line, size } = await headOf(file); const tag = Buffer.alloc(16); const f = await open(file); try { await f.read(tag, 0, 16, size - 16); } finally { await f.close(); }
  const d = createDecipheriv('aes-256-gcm', k, Buffer.from(head.iv, 'base64')); d.setAAD(line); d.setAuthTag(tag); const gunzip = createGunzip(); let failed: unknown;
  const flow = pipeline(createReadStream(file, { start: line.length, end: size - 17 }), d, gunzip).catch((e) => { failed = e; gunzip.destroy(); });
  let whole = false; try { yield* createInterface({ input: gunzip, crlfDelay: Infinity }); whole = true; } catch (e) { failed ??= e; whole = true; } finally { if (!whole) gunzip.destroy(); } // stopped halfway: let go of the file
  await flow; if (failed) throw badRequest('BACKUP_DAMAGED', 'This backup file is damaged or incomplete. Nothing was changed. Try an older one.');
}
const mine = (k: Buffer) => new RegExp(`_${keyId(k).slice(0, 6)}_\\d{4}-[\\d-]+${EXT.replace('.', '\\.')}$`);
async function prune(dir: string) { const list = (await readdir(dir)).filter((f) => mine(key()).test(f)).sort((a, b) => a.slice(-29).localeCompare(b.slice(-29))); for (const f of list.slice(0, -KEEP)) await rm(join(dir, f), { force: true }); }

let running: Promise<BackupState> | null = null;
export const backupNow = (): Promise<BackupState> => (running ??= (async () => {
  const old = (await setting<BackupState>('pc.backup')) ?? {}; let st: BackupState;
  try {
    const file = await write(); st = { at: new Date().toISOString(), file, size: (await stat(file)).size, error: null, copy_error: null }; await prune(folder());
    const copy = await setting<string>('pc.backup_folder');
    if (copy) try { if (!existsSync(copy)) throw new Error('The folder is not there. Is the drive connected?'); const to = join(copy, basename(file)); await copyFile(file, `${to}.part`); await rename(`${to}.part`, to); await prune(copy); } catch (e) { st.copy_error = (e as Error).message; }
  } catch (e) { console.error('backup failed', e); st = { ...old, error: (e as Error).message }; }
  await setSetting('pc.backup', st); return st;
})().finally(() => { running = null; }));
/** Once a day, and soon after start when the PC was off at the time. */
export function startBackups() {
  if (!backupsReady()) return () => {}; const check = async () => { const st = await setting<BackupState>('pc.backup'); if (!st?.at || st.error || Date.now() - Date.parse(st.at) > 20 * 3600_000) await backupNow(); };
  const run = () => void check().catch((e) => console.error('backup check failed', e)); const first = setTimeout(run, 60_000); const every = setInterval(run, 30 * 60_000); return () => { clearTimeout(first); clearInterval(every); };
}
export async function backupStatus() {
  const files = existsSync(folder()) ? (await readdir(folder())).filter((f) => f.endsWith(EXT)) : [];
  return { last: (await setting<BackupState>('pc.backup')) ?? null, copy_folder: (await setting<string>('pc.backup_folder')) ?? null, folder: folder(), count: files.length, has_code: await hasBackupCode() };
}
/** What a chosen file holds, and whether this PC can open it without the recovery code. */
export async function describeBackup(file: string) { const { head } = await headOf(file); return { name: basename(file), at: head.at, business: head.business, edition: head.edition, needs_code: head.key_id !== keyId(key()), has_code: !!head.wrap }; }

/** Replaces everything in one transaction: either the whole backup is in, or nothing changed. */
export async function restore(file: string, code?: string) {
  const { head } = await headOf(file); let k: Buffer | null = key();
  if (head.key_id !== keyId(k)) { if (!head.wrap) throw badRequest('NO_CODE_IN_BACKUP', 'This backup was made before a recovery code existed, so it opens only on the PC that made it.'); if (!code) throw badRequest('CODE_NEEDED', 'Type the recovery code of this store.'); k = await unwrapKey(head.wrap, code); if (!k || keyId(k) !== head.key_id) throw badRequest('WRONG_CODE', 'That recovery code does not open this backup.'); }
  const c = await connect(); let secrets: { jwt: string; lease: string } | undefined;
  try {
    if (head.schema > (await schemaOf(c))) throw badRequest('BACKUP_NEWER', 'This backup comes from a newer version of the app. Update the app, then try again.');
    const cols = new Map<string, Set<string>>(); for (const r of (await c.query(`select table_name::text as t, column_name::text as c from information_schema.columns where table_schema = 'public'`)).rows as { t: string; c: string }[]) cols.set(r.t, (cols.get(r.t) ?? new Set()).add(r.c));
    await c.query('begin'); await c.query(`set local lock_timeout = '20s'`); await c.query('set local session_replication_role = replica'); // rows arrive in any order; they were consistent when copied
    const keep = (await c.query(`select key, value::text as value from app_settings where key like 'pc.%'`)).rows as { key: string; value: string }[];
    await c.query(`truncate ${(await tablesOf(c)).map(id).join(', ')}`);
    let table = ''; let batch: string[] = []; let size = 0; let ended = false;
    const flush = async () => { if (!batch.length) return; const use = Object.keys(JSON.parse(batch[0])).filter((x) => cols.get(table)!.has(x)).map(id).join(', '); await c.query(`insert into ${id(table)} (${use}) select ${use} from jsonb_populate_recordset(null::${id(table)}, $1::jsonb)`, [`[${batch.join(',')}]`]); batch = []; size = 0; };
    for await (const l of read(file, k)) {
      if (!l) continue; if (!table && !secrets) { secrets = JSON.parse(l).secrets; continue; }
      if (l.length < 200 && /^\{"(table|end)":/.test(l)) { const m = JSON.parse(l) as { table?: string; end?: boolean }; if (Object.keys(m).length === 1) { await flush(); if (m.end) { ended = true; continue; } table = cols.has(m.table!) ? m.table! : ''; if (!table) throw badRequest('BACKUP_NEWER', 'This backup holds data this version does not know. Update the app, then try again.'); continue; } }
      batch.push(l); size += l.length; if (batch.length >= 500 || size > 4e6) await flush();
    }
    if (!ended || !secrets?.jwt || !secrets.lease) throw badRequest('BACKUP_DAMAGED', 'This backup file is incomplete. Nothing was changed. Try an older one.');
    for (const x of keep) await c.query('insert into app_settings (key, value) values ($1, $2::jsonb) on conflict (key) do nothing', [x.key, x.value]);
    // Running numbers go on after the highest one that was put back.
    for (const q of (await c.query(`select table_name::text as t, column_name::text as c, pg_get_serial_sequence(quote_ident(table_name), column_name) as q from information_schema.columns where table_schema = 'public' and column_default like 'nextval(%'`)).rows as { t: string; c: string; q: string | null }[]) if (q.q) await c.query(`select setval($1::regclass, coalesce(max(${id(q.c)}), 0) + 1, false) from ${id(q.t)}`, [q.q]);
    await c.query('commit');
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { await c.end().catch(() => {}); }
  return { ...secrets, backup_key: k.toString('hex'), business: head.business, at: head.at };
}
/** A copy of what is here now, made just before it is replaced. */
export const safetyCopy = (label = '-before-restore') => write(label);
