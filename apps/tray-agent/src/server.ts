import { randomBytes, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
import { WebSocketServer } from 'ws';
import { AgentError, Engine } from './engine.js';
import { detect, installPrinter, printRaw, printerState, type Target } from './hardware.js';
import { Hub } from './hub.js';
import { leaseState } from './lease.js';
import { Store } from './store.js';
import { Sync, lanAddress } from './sync.js';

export interface AgentOptions { file: string; key: string; apiUrl: string; origins: string[]; port?: number; hubPort?: number; syncMs?: number; onStatus?: (s: AgentStatus) => void }
export type AgentStatus = ReturnType<ReturnType<typeof makeStatus>>;
const VERSION = '1.0.0'; /** All that the print token may do. */ const PRINTING = ['/hardware', '/hardware/install', '/printers', '/printer-state', '/print']; type Role = 'receipt' | 'kitchen' | 'bar' | 'label'; const ROLES: Role[] = ['receipt', 'kitchen', 'bar', 'label'];
const makeStatus = (store: Store, sync: Sync, hub: Hub) => () => { const s = store.get<{ register: { id: string; name: string; is_lan_hub: boolean }; business: string }>('snapshot'); return { app: 'pos-tray-agent', version: VERSION, paired: !!store.get('device_token'), register: s?.register ?? null, business: s?.business ?? null, online: sync.online, last_sync: sync.last_sync, error: sync.error, lease: leaseState(store), outbox: store.counts(), hub: { is_hub: hub.isHub, reachable: hub.isHub || hub.reachable, address: hub.isHub ? `http://${lanAddress()}:${hub.port}` : null }, printers: store.get<Partial<Record<Role, Target>>>('printers') ?? {} }; };

export async function startAgent(o: AgentOptions) {
  const store = new Store(o.file, o.key); const hub = new Hub(store, o.hubPort); const engine = new Engine(store, hub); const sockets = new WebSocketServer({ noServer: true });
  const sync = new Sync(store, hub, o.apiUrl.replace(/\/$/, ''), () => push()); const status = makeStatus(store, sync, hub); const push = () => { const s = status(); o.onStatus?.(s); const m = JSON.stringify({ type: 'status', status: s }); for (const c of sockets.clients) if (c.readyState === 1) c.send(m); };
  const allowed = (origin?: string) => !!origin && o.origins.includes(origin); const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const sessions = new Map<string, { user_id: string; until: number }>(); const app = Fastify({ bodyLimit: 8e6 });
  /* Any web page can reach 127.0.0.1, so the page's origin is checked first and a secret token second. The Host check stops DNS rebinding. */
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin; if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) throw new AgentError(403, 'BAD_HOST', 'Unknown host.'); if (!allowed(origin)) throw new AgentError(403, 'BAD_ORIGIN', 'This page is not allowed to use the Tray Agent.');
    reply.header('access-control-allow-origin', origin).header('vary', 'Origin').header('access-control-allow-headers', 'content-type, x-agent-token, x-session').header('access-control-allow-methods', 'GET, POST, OPTIONS').header('access-control-allow-private-network', 'true').header('access-control-max-age', '600'); if (req.method === 'OPTIONS') return reply.status(204).send();
    const path = req.url.split('?')[0]; if (['/status', '/pair', '/connect'].includes(path)) return; if (PRINTING.includes(path) && same(String(req.headers['x-agent-token'] ?? ''), store.get<string>('print_token') ?? '\0')) return; if (!same(String(req.headers['x-agent-token'] ?? ''), store.get<string>('local_token') ?? '\0')) throw new AgentError(401, 'AGENT_TOKEN', 'Pair this PC again from Settings.');
  });
  app.options('/*', async () => ''); app.setErrorHandler((e, _q, r) => { if (e instanceof AgentError) return r.status(e.status).send({ error: e.code, message: e.message, ...e.extra }); if ((e as Error).name === 'ZodError') return r.status(400).send({ error: 'VALIDATION', message: 'Some of the information is missing or not valid.' }); console.error(e); return r.status(500).send({ error: 'AGENT_ERROR', message: 'The Tray Agent had a problem.' }); });
  const who = (req: FastifyRequest) => { const s = sessions.get(String(req.headers['x-session'] ?? '')); if (!s || s.until < Date.now()) throw new AgentError(401, 'BAD_USER', 'Enter your PIN again.'); return s.user_id; }; const body = <T>(req: FastifyRequest) => (req.body ?? {}) as T;

  app.get('/status', async () => status());
  /** Printing works as soon as the program is installed. Pairing is only for offline selling, so this token opens nothing else. */
  app.post('/connect', async () => { let t = store.get<string>('print_token'); if (!t) store.set('print_token', t = randomBytes(32).toString('base64url')); return { print_token: t }; });
  app.post('/pair', async (req) => { const { device_token } = body<{ device_token?: string }>(req); if (!device_token) throw new AgentError(400, 'VALIDATION', 'The pairing token is missing.'); try { await sync.pair(device_token); } catch (e) { throw new AgentError(400, 'PAIR_FAILED', (e as Error).message); } const token = randomBytes(32).toString('base64url'); store.set('local_token', token); return { agent_token: token, status: status() }; });
  app.get('/snapshot', async () => { const { users, pin_key: _p, lan_key: _l, ...s } = engine.snapshot(); const live = store.allStock(); return { ...s, products: s.products.map((p) => ({ ...p, qty: live[p.id] ?? p.qty })), users: users.map(({ pin_hash: _h, ...u }) => u) }; });
  const begin = ({ pin_hash: _h, ...u }: ReturnType<typeof engine.pin>) => { const session = randomBytes(24).toString('base64url'); sessions.set(session, { user_id: u.id, until: Date.now() + 12 * 3600_000 }); return { session, user: u }; };
  app.post('/pin', async (req) => { engine.assertOpen(); return begin(engine.pin(String(body<{ pin?: string }>(req).pin ?? ''))); });
  app.post('/solo', async (req) => { engine.assertOpen(); const { user_id } = body<{ user_id?: string }>(req); return begin(engine.solo(typeof user_id === 'string' ? user_id : undefined)); });
  app.post('/sale', async (req) => { engine.assertOpen(); const b = body<{ sale: unknown; supervisor_pin?: string }>(req); const r = await engine.sale(b.sale, who(req), b.supervisor_pin); push(); void sync.run(); return r; });
  app.post('/cash-movement', async (req) => { engine.assertOpen(); const b = body<{ movement: unknown; supervisor_pin?: string }>(req); return engine.cashMovement(b.movement, who(req), b.supervisor_pin); });
  /** Online sales are mirrored here so that local stock is right the moment the connection drops. */
  app.post('/shadow', async (req) => { const b = body<{ ref: string; deltas: Record<string, number> }>(req); if (typeof b.ref !== 'string' || !b.deltas || Object.values(b.deltas).some((n) => typeof n !== 'number' || !Number.isFinite(n))) throw new AgentError(400, 'VALIDATION', 'Bad stock change.'); await hub.move(b.ref, b.deltas); return { ok: true }; });
  app.get<{ Querystring: { kind?: string } }>('/docs', async (req) => hub.docs(req.query.kind));
  app.post('/docs', async (req) => { engine.assertOpen(); const b = body<{ id: string; kind: string; data: Record<string, unknown>; version: number; deleted?: boolean }>(req); if (!b.id || !['cart', 'tab'].includes(b.kind) || typeof b.version !== 'number') throw new AgentError(400, 'VALIDATION', 'Bad document.'); return hub.put(b); });
  app.post('/sync', async (req) => { await (body<{ fresh?: boolean }>(req).fresh ? sync.refresh() : sync.run()); return status(); });
  app.get<{ Querystring: { lan?: string } }>('/hardware', async (req) => { const devices = await detect(req.query.lan !== '0'); store.set('hardware', { devices, at: new Date().toISOString() }); return { devices }; });
  app.post('/hardware/install', async (req) => { const b = body<{ name: string; host: string }>(req); await installPrinter(b.name, b.host); return { ok: true }; });
  app.post('/printers', async (req) => { const b = body<Record<string, Target | null>>(req); const cur = store.get<Record<string, Target>>('printers') ?? {}; for (const r of ROLES) { const t = b[r]; if (t === null) delete cur[r]; else if (t) { if (!(t.type === 'tcp' ? /^[\w.-]{1,100}$/.test(t.host) && t.port > 0 && t.port < 65536 : typeof t.name === 'string' && t.name.length < 200)) throw new AgentError(400, 'BAD_PRINTER', 'That printer address is not valid.'); cur[r] = t; } } store.set('printers', cur); push(); return cur; });
  app.get<{ Querystring: { role?: string } }>('/printer-state', async (req) => { const t = (store.get<Partial<Record<string, Target>>>('printers') ?? {})[req.query.role ?? '']; if (!t) throw new AgentError(409, 'NO_PRINTER', 'No printer is chosen.'); return printerState(t); });
  app.post('/print', async (req) => { const b = body<{ role: Role; data: string }>(req); const all = store.get<Partial<Record<Role, Target>>>('printers') ?? {}; const t = all[b.role] ?? (b.role === 'bar' ? all.kitchen : undefined); if (!t) throw new AgentError(409, 'NO_PRINTER', `No ${b.role} printer is set up on this PC.`); if (typeof b.data !== 'string' || !b.data) throw new AgentError(400, 'VALIDATION', 'Nothing to print.'); await printRaw(t, b.data); return { ok: true }; });
  app.server.on('upgrade', (req, socket, head) => { const t = new URL(req.url ?? '/', 'http://x').searchParams.get('token') ?? ''; if (!allowed(req.headers.origin) || !same(t, store.get<string>('local_token') ?? '\0')) { socket.destroy(); return; } sockets.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ type: 'status', status: status() }))); });
  await app.listen({ host: '127.0.0.1', port: o.port ?? 8443 }); await sync.start(o.syncMs);
  return { app, store, hub, engine, sync, status, async stop() { await sync.stop(); for (const c of sockets.clients) c.terminate(); await hub.stop(); await app.close(); store.close(); } };
}
