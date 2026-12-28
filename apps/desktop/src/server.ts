import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { backup } from './data.js';

/* Runs apart from the window, so a busy screen never slows a register down. The settings arrive as environment variables. */
const port = (process as unknown as { parentPort: { on(e: 'message', f: (m: { data: any }) => void): void; postMessage(m: unknown): void } }).parentPort;
const say = (step: string, extra: object = {}) => port.postMessage({ step, ...extra });
const load = (path: string): Promise<any> => import(`@pos/api/dist/${path}`); // built JavaScript, without type files
const pgDir = process.env.PG_DIR!;
const pgCtl = () => { const req = createRequire(import.meta.resolve('embedded-postgres')); return join(dirname(req.resolve('@embedded-postgres/windows-x64')), '..', 'native', 'bin', 'pg_ctl.exe'); };
const run = promisify(execFile);
const stopDb = () => run(pgCtl(), ['-D', pgDir, 'stop', '-m', 'fast', '-w', '-t', '30'], { windowsHide: true }).then(() => {}, () => {});

let close = async () => {};
let ending: Promise<void> | undefined;
const end = () => (ending ??= (async () => { await close().catch(() => {}); await stopDb(); say('stopped'); process.exit(0); })());
const waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>(); let asked = 0;
const ask = (what: string, arg?: unknown) => new Promise<any>((ok, no) => { const id = ++asked; waiting.set(id, { ok, no }); port.postMessage({ ask: what, id, arg }); });
port.on('message', (m) => { if (m.data === 'stop') return void end(); const w = waiting.get(m.data?.id); if (!w) return; waiting.delete(m.data.id); if (m.data.error) w.no(new Error(m.data.error)); else w.ok(m.data.value); });
try {
  say('Starting the database');
  if (existsSync(join(pgDir, 'postmaster.pid'))) await stopDb(); // left over after a power cut or a killed app
  if (process.env.POS_BACKUP_FROM) { say('Saving a copy of your data before the update'); console.log(`Backup: ${backup(pgDir, process.env.POS_BACKUP_DIR!, process.env.POS_BACKUP_FROM)}`); }
  const { startEmbedded } = await load('db/embedded.js'); await startEmbedded({ dir: pgDir });
  say('Updating the database'); const { runMigrations } = await load('db/migrate.js'); await runMigrations();
  const { loadEdition } = await load('services/install.js'); const only = await loadEdition(process.env.POS_EDITION);
  if (process.env.POS_SAMPLE === '1') { say('Adding sample data'); const { seed } = await load('db/seed.js'); await seed({ only }); }
  say('Starting the server');
  const [{ buildApp }, { startRealtime, stopRealtime }, { closeDb }, { billingSweep }, { env }, { setDesktop }, { startBackups }, { startLinks }, { startSummaries }] = await Promise.all([load('app.js'), load('lib/realtime.js'), load('db/client.js'), load('services/billing.js'), load('lib/env.js'), load('lib/desktop.js'), load('services/backup.js'), load('services/link.js'), load('services/summary.js')]);
  setDesktop({ pickFolder: () => ask('pickFolder'), pickFile: () => ask('pickFile'), openFolder: (p: string) => ask('openFolder', p), info: () => ask('info'), allowLan: () => ask('allowLan'), update: () => ask('update'), checkUpdate: () => ask('checkUpdate'), installUpdate: () => ask('installUpdate'), restored: (x: unknown) => ask('restored', x) });
  const app = await buildApp({ webDir: process.env.POS_WEB_DIR }); startRealtime(app.server as Server);
  await app.listen({ host: env.API_HOST, port: env.API_PORT });
  const sweep = () => void billingSweep().catch(console.error); sweep(); const timer = setInterval(sweep, 6 * 3600_000);
  const stopBackups = startBackups(); const stopLinks = startLinks(); const stopSummaries = startSummaries();
  close = async () => { clearInterval(timer); stopBackups(); stopLinks(); stopSummaries(); await stopRealtime(); await app.close(); await closeDb(); };
  say('ready');
} catch (e) { console.error(e); say('failed', { message: (e as Error).message ?? String(e) }); await stopDb(); process.exit(1); }
