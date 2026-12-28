// One command for development: PostgreSQL 16, migrations, demo data, API and web app. Ctrl+C stops everything it started.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url)); const api = `${root}apps/api`; const web = `${root}apps/web`; const kids = [];
const run = (args, cwd, keep) => new Promise((ok, no) => { const p = spawn(process.execPath, args, { cwd, stdio: 'inherit' }); if (keep) { kids.push(p); p.on('exit', (c) => stop(c ?? 0)); ok(p); } else p.on('exit', (c) => (c ? no(new Error(`${args.at(-1)} failed`)) : ok())); });
let stopping = false; const stop = (code) => { if (stopping) return; stopping = true; for (const k of kids) k.kill(); setTimeout(() => process.exit(code), 500); };
const up = (host, port) => new Promise((ok) => { const s = connect({ host, port }); s.on('connect', () => { s.destroy(); ok(true); }); s.on('error', () => ok(false)); });
process.on('SIGINT', () => stop(0)); process.on('SIGTERM', () => stop(0));
if (!existsSync(`${root}.env`)) await run(['scripts/setup.mjs'], root);
const env = readFileSync(`${root}.env`, 'utf8'); const get = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(env)?.[1].trim(); const db = new URL(get('DATABASE_ADMIN_URL') ?? 'postgres://127.0.0.1:5432/pos'); const port = Number(db.port || 5432);
if (!(await up(db.hostname, port))) { if (get('DB_MODE') === 'external') { console.error(`No PostgreSQL at ${db.host}. Start it with: docker compose up -d`); process.exit(1); } await run(['--import', 'tsx', 'src/db/embedded.ts'], api, true); for (let i = 0; i < 120 && !(await up(db.hostname, port)); i++) await new Promise((r) => setTimeout(r, 500)); await new Promise((r) => setTimeout(r, 1500)); }
if (!existsSync(`${root}packages/shared/dist/index.js`)) { console.error('Build once first: pnpm build'); stop(1); }
else try { await run(['--import', 'tsx', 'src/db/migrate.ts'], api); await run(['--import', 'tsx', 'src/db/seed.ts'], api); await run(['node_modules/tsx/dist/cli.mjs', 'watch', '--clear-screen=false', 'src/index.ts'], api, true); for (let i = 0; i < 120 && !(await up('127.0.0.1', Number(get('API_PORT') || 4000))); i++) await new Promise((r) => setTimeout(r, 250)); await run(['node_modules/vite/bin/vite.js'], web, true); console.log('\nOpen http://localhost:5173\n'); } catch (e) { console.error(e.message); stop(1); }
