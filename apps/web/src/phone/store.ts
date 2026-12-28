import { phoneProof, type PhoneCode } from '@pos/shared';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { ApiError, server } from '../lib/api';

/** Android asks the person once whether the app may reach the store PC on the Wi-Fi. See StoreNetworkPlugin.java. */
const network = registerPlugin<{ allow(): Promise<{ allowed: boolean }> }>('StoreNetwork'); const mayReach = async () => Capacitor.getPlatform() !== 'android' || (await network.allow()).allowed;

/** The store this phone belongs to. Kept in the app's own storage, which other apps cannot read. */
export interface Store extends PhoneCode { device: string; url: string }
const KEY = 'store'; const text = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const load = (): Store | null => { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null') as Store | null; } catch { return null; } };
export const keep = (s: Store) => localStorage.setItem(KEY, JSON.stringify(s));
export const forget = () => { localStorage.removeItem(KEY); server.signIn = null; server.url = ''; };
export const fromCode = (c: PhoneCode): Store => ({ ...c, device: text(crypto.getRandomValues(new Uint8Array(24))), url: c.urls[0] });

async function ask(url: string, path: string, body: object, ms: number) {
  let r: Response; try { r = await fetch(`${url}/api/public/phone/${path}`, { method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) }); } catch { throw new ApiError(0, 'OFFLINE', 'The store PC cannot be reached. Check that this phone is on the store’s Wi-Fi and that the PC is on.'); }
  const b = await r.json().catch(() => null); if (!r.ok || !b) throw new ApiError(b ? r.status : 0, b?.error ?? 'OFFLINE', b?.message ?? 'Something else answered at the address of the store.'); return b;
}
/** Tries the address that worked last, then the others. The key stays here: only an answer made with it is sent. */
export async function signIn(s: Store): Promise<any> {
  if (!(await mayReach())) throw new ApiError(0, 'OFFLINE', 'This phone does not let the app reach the store PC. In the phone’s settings, open this app, then Permissions, and allow it to find devices nearby or on the local network.');
  let err: unknown; for (const url of [...new Set([s.url, ...s.urls])]) {
    let nonce: string; try { ({ nonce } = await ask(url, 'hello', { id: s.id }, 4000)); } catch (e) { err ??= e; continue; }
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(s.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); const proof = text(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(phoneProof(nonce, s.id, s.device))));
    const out = await ask(url, 'session', { id: s.id, device: s.device, nonce, proof }, 8000); s.url = url; server.url = url; return out;
  } throw err;
}
/** From here on every page talks to this store. */
export function use(s: Store) { server.url = s.url; server.signIn = async () => { const was = s.url; const r = await signIn(s); if (s.url !== was || r.profile.tenant.name !== s.name) keep({ ...s, name: r.profile.tenant.name }); return r; }; }
