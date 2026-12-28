import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { desktop } from './desktop.js';
import { env } from './env.js';
import { AppError, badRequest } from './errors.js';

/** Passwords and keys of outside services, encrypted with a key that is not in the database. A restored backup brings that key along. */
const key = Buffer.from(hkdfSync('sha256', env.JWT_SECRET, '', 'integration-secrets', 32));
export function hide(text: string): string { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', key, iv); const d = Buffer.concat([c.update(text, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64'); }
export function reveal(x: string | null): string { try { const b = Buffer.from(x ?? '', 'base64'); const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch { throw badRequest('SECRET_LOST', 'The saved password or key can no longer be read. Enter it again in Settings.'); } }

const inside = new BlockList(); for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]] as const) inside.addSubnet(a, n, 'ipv4'); for (const [a, n] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) inside.addSubnet(a, n, 'ipv6');
/** On a shared server nobody may point us at machines inside our own network. In a store's own PC the network is theirs. */
export async function mayReach(host: string): Promise<void> {
  if (desktop()) return; const h = host.replace(/^\[|\]$/g, ''); const all = isIP(h) ? [{ address: h, family: isIP(h) }] : await lookup(h, { all: true }).catch(() => { throw badRequest('HOST_NOT_FOUND', `${host} could not be found. Check the address.`); });
  for (const a of all) if (inside.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4')) throw badRequest('HOST_NOT_ALLOWED', 'That address is not allowed here.');
}
/** `sure` is true when the other side answered and refused, so nothing can have happened. Without an answer, nobody knows. */
export class OutsideError extends AppError { constructor(message: string, readonly sure: boolean, readonly http = 0) { super(502, 'SERVICE_ERROR', message); } }
export async function ask<T = any>(who: string, method: string, url: string, o: { headers: Record<string, string>; body?: string; timeout?: number }): Promise<T> {
  let r: Response; let text: string; try { r = await fetch(url, { method, headers: o.headers, body: o.body, redirect: 'error', signal: AbortSignal.timeout(o.timeout ?? 20_000) }); text = (await r.text()).slice(0, 200_000); } catch { throw new OutsideError(`${who} did not answer. Check the internet connection.`, false); }
  let j: any = {}; try { j = text ? JSON.parse(text) : {}; } catch { /* handled below */ }
  if (!r.ok) { const m = j.error?.message ?? j.errors?.[0]?.detail ?? j.errors?.detail ?? j.detail ?? j.message; throw new OutsideError(`${who}: ${typeof m === 'string' ? m.slice(0, 300) : `error ${r.status}`}`, r.status < 500 && r.status !== 408 && r.status !== 409, r.status); } return j as T;
}
