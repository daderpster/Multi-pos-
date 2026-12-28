import type { Server as HttpServer } from 'node:http';
import { buildApp } from './app.js';
import { closeDb } from './db/client.js';
import { env } from './lib/env.js';
import { startRealtime, stopRealtime } from './lib/realtime.js';
import { billingSweep } from './services/billing.js';
import { startLinks } from './services/link.js';
import { startSummaries } from './services/summary.js';

const app = await buildApp({ logger: true });
startRealtime(app.server as unknown as HttpServer);
await app.listen({ host: env.API_HOST, port: env.API_PORT });
const sweep = () => billingSweep().then((r) => app.log.info(r, 'billing sweep')).catch((e) => app.log.error(e, 'billing sweep failed'));
void sweep(); const timer = setInterval(sweep, 6 * 3600_000);
const stopLinks = startLinks(); const stopSummaries = startSummaries(); let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, async () => { if (stopping) return; stopping = true; clearInterval(timer); stopLinks(); stopSummaries(); await stopRealtime(); await app.close(); await closeDb(); process.exit(0); });
