/* The code a phone scans once to belong to a store. It carries the phone's own key, so that key is never sent over the network: afterwards the phone only shows that it knows it. */
export interface PhoneCode { id: string; key: string; urls: string[]; name: string }
const PREFIX = 'POSPHONE1:';
const b64 = (t: string) => btoa(String.fromCharCode(...new TextEncoder().encode(t))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); const unb64 = (t: string) => new TextDecoder().decode(Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
export const phoneCode = (c: PhoneCode) => PREFIX + b64(JSON.stringify([c.id, c.key, c.urls, c.name]));
export function readPhoneCode(text: string): PhoneCode | null {
  const t = text.replace(/\s+/g, ''); if (!t.startsWith(PREFIX)) return null;
  try { const [id, key, urls, name] = JSON.parse(unb64(t.slice(PREFIX.length))) as [string, string, string[], string]; return /^[0-9a-f-]{36}$/.test(id) && /^[\w-]{43}$/.test(key) && Array.isArray(urls) && urls.length > 0 && urls.length <= 6 && urls.every((u) => /^https?:\/\/[^\s/]+$/.test(u)) && typeof name === 'string' ? { id, key, urls, name: name.slice(0, 200) } : null; } catch { return null; }
}
/** What a phone signs with its key. The nonce comes from the store and lasts a minute, so a copied answer is worth nothing later. */
export const phoneProof = (nonce: string, id: string, device: string) => `${nonce}|${id}|${device}`;
