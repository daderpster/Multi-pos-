/** One day at one location, as one linked store reports it to another. Money is in cents of the location's own currency. */
export interface DayFigures { sales: number; returns: number; net: number; tax: number; total: number; profit: number; payments: Record<string, number>; products: { name: string; qty: number; net: number }[] }
export interface LinkDay { location: string; location_name: string; currency: string; day: string; data: DayFigures }
/** What the owner copies from the main PC to the other store. */
export interface LinkCode { target: string; key: string; urls: string[]; owner: string }
const PREFIX = 'POSLINK-';
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
export const writeLink = (l: LinkCode) => PREFIX + b64(JSON.stringify([l.target, l.key, l.urls, l.owner]));
export function readLink(text: string): LinkCode | null {
  const s = text.replace(/\s+/g, ''); if (!s.startsWith(PREFIX)) return null;
  try {
    const [target, key, urls, owner] = JSON.parse(unb64(s.slice(PREFIX.length))) as [string, string, string[], string];
    if (!/^[0-9a-f-]{36}\.[0-9a-f-]{36}$/.test(target) || !/^[\w-]{43}$/.test(key) || !Array.isArray(urls) || !urls.length || urls.length > 6 || !urls.every((u) => /^https?:\/\/[^\s/]+$/.test(u))) return null;
    return { target, key, urls, owner: String(owner ?? '').slice(0, 100) };
  } catch { return null; }
}
