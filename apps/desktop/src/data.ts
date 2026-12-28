import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

export interface Config { web_port: number; db_port: number; lan: boolean; sample: boolean; update_source?: string; last_version?: string; scale?: string }
export const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; } };
/** Written beside and then swapped in, so a power cut never leaves half a file. */
export const writeSafe = (file: string, data: string | Buffer) => { writeFileSync(`${file}.new`, data); renameSync(`${file}.new`, file); };
export const isFree = (port: number) => new Promise<boolean>((ok) => { const s = createServer(); s.once('error', () => ok(false)); s.listen(port, '127.0.0.1', () => s.close(() => ok(true))); });
export async function freePort(from: number) { for (let p = from; p < from + 200; p++) if (await isFree(p)) return p; throw new Error('No free network port was found on this PC.'); }

/** Copies the stopped database before a new version changes it. The last three copies are kept. */
export function backup(pgDir: string, backups: string, version: string, now = new Date()): string | null {
  if (!existsSync(join(pgDir, 'PG_VERSION'))) return null; mkdirSync(backups, { recursive: true });
  for (const n of readdirSync(backups)) if (n.endsWith('.part')) rmSync(join(backups, n), { recursive: true, force: true });
  const to = join(backups, `${now.toISOString().replace(/[:.]/g, '-')}_v${version}`); cpSync(pgDir, `${to}.part`, { recursive: true, filter: (f) => !f.endsWith('postmaster.pid') }); renameSync(`${to}.part`, to);
  for (const n of readdirSync(backups).filter((x) => /^\d{4}-.*_v/.test(x)).sort().slice(0, -3)) rmSync(join(backups, n), { recursive: true, force: true }); return to;
}
/** What the installer was told this PC is for. */
export function installedAs(file: string): string { try { const v = readFileSync(file, 'utf8').trim().toLowerCase(); return ['retail', 'restaurant'].includes(v) ? v : ''; } catch { return ''; } }
/** Extra server settings, one KEY=value per line, for things like an Anthropic or Stripe key. Settings the app manages itself are ignored. */
const ALLOWED = ['ANTHROPIC_API_KEY', 'ASSISTANT_LOGIN', 'ASSISTANT_MODEL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'];
export function extraEnv(file: string): Record<string, string> { if (!existsSync(file)) return {}; return Object.fromEntries(readFileSync(file, 'utf8').split(/\r?\n/).map((l) => /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l)).filter((m) => m && ALLOWED.includes(m[1]) && m[2]).map((m) => [m![1], m![2]])); }
