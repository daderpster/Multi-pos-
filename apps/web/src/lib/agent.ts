import { ApiError } from './api';
/** The Tray Agent on this PC. Every call has a short limit, so a missing agent never slows the register down. */
const url = () => localStorage.getItem('agent_url') ?? 'http://127.0.0.1:8443';
export const agentToken = () => localStorage.getItem('agent_token');
let session = '';
/* Printing needs no pairing. The page asks this PC once for a token that only prints. */
const PRINT = 'print_token'; const connect = async () => { const t = (await agent('POST', '/connect', undefined, 4000, null)).print_token as string; localStorage.setItem(PRINT, t); return t; };
export async function printAgent<T = any>(method: string, path: string, body?: unknown, timeout = 4000): Promise<T> { const t = localStorage.getItem(PRINT); try { return await agent<T>(method, path, body, timeout, t ?? (await connect())); } catch (e) { if ((e as ApiError).code !== 'AGENT_TOKEN' || !t) throw e; return agent<T>(method, path, body, timeout, await connect()); } }
/** False on a phone or tablet that never had a printer, so it is not looked for at every sale. */
export const mayPrint = () => !!localStorage.getItem(PRINT) || !!agentToken() || ['localhost', '127.0.0.1'].includes(location.hostname);
export async function agent<T = any>(method: string, path: string, body?: unknown, timeout = 4000, token = agentToken()): Promise<T> {
  let r: Response; try { r = await fetch(`${url()}${path}`, { method, headers: { 'x-agent-token': token ?? '', 'x-session': session, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout) }); } catch { throw new ApiError(0, 'NO_AGENT', 'The Tray Agent is not running on this PC.'); }
  const b = await r.json().catch(() => ({})); if (!r.ok) { const { error, message, ...x } = b; throw new ApiError(r.status, error ?? 'AGENT', message ?? 'The Tray Agent refused.', x); } return b as T;
}
export async function agentPin(pin: string) { const r = await agent('POST', '/pin', { pin }); session = r.session; return r.user; }
/** For stores without PINs. Without an id, the agent uses the last person who was signed in on this PC. */
export async function agentSolo(user_id?: string) {
  const ask = () => agent('POST', '/solo', { user_id }); let r;
  // The agent's copy can be a minute old: from before PINs were turned off, or before this person was added.
  try { r = await ask(); } catch (e) { if (!user_id || !['PIN_REQUIRED', 'BAD_USER', 'NO_SNAPSHOT'].includes((e as ApiError).code)) throw e; await agent('POST', '/sync', { fresh: true }, 30_000); r = await ask(); }
  session = r.session; return r.user;
}
export async function pairAgent(device_token: string) { const r = await agent('POST', '/pair', { device_token }, 30_000); localStorage.setItem('agent_token', r.agent_token); return r.status; }
export const agentStatus = () => agent('GET', '/status', undefined, 1500).catch(() => null);
