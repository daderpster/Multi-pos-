import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { startAgent } from './server.js';

/* The agent without its tray icon, for development and tests. The packaged app keeps the key in Windows DPAPI; here it is a file. */
const dir = process.env.TRAY_DIR ?? join(homedir(), '.pos-tray-agent'); mkdirSync(dir, { recursive: true }); const kf = join(dir, 'store.key'); if (!existsSync(kf)) { writeFileSync(kf, randomBytes(32).toString('hex'), { mode: 0o600 }); try { chmodSync(kf, 0o600); } catch { /* Windows uses the profile's own permissions */ } }
const a = await startAgent({ file: join(dir, 'agent.db'), key: readFileSync(kf, 'utf8').trim(), apiUrl: process.env.POS_API_URL ?? 'http://127.0.0.1:4000', origins: (process.env.POS_WEB_ORIGINS ?? 'http://localhost:5173').split(','), port: Number(process.env.TRAY_PORT ?? 8443), hubPort: Number(process.env.TRAY_HUB_PORT ?? 8444) });
console.log(`Tray Agent on http://127.0.0.1:${process.env.TRAY_PORT ?? 8443} (headless)`); for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => void a.stop().then(() => process.exit(0)));
