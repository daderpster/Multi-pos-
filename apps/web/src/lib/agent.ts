import { ApiError } from './api';
/** The Tray Agent on this PC. Every call has a short limit, so a missing agent never slows the register down. */
const url = () => localStorage.getItem('agent_url') ?? 'http://127.0.0.1:8443';
export const agentToken = () => localStorage.getItem('agent_token');
let session = '';
export async function agent<T = any>(method: string, path: string, body?: unknown, timeout = 4000): Promise<T> {
  let r: Response; try { r = await fetch(`${url()}${path}`, { method, headers: { 'x-agent-token': agentToken() ?? '', 'x-session': session, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout) }); } catch { throw new ApiError(0, 'NO_AGENT', 'The Tray Agent is not running on this PC.'); }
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
