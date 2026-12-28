export class ApiError extends Error { constructor(public status: number, public code: string, message: string, public extra: Record<string, any> = {}) { super(message); } }
/** Thrown when someone closes an approval or confirmation. Callers treat it as "nothing happened". */
export class Cancelled extends Error {}
let access: string | null = null; let pin: string | null = null; let lost: (why: 'login' | 'pin') => void = () => {}; let account: (code: string, message: string) => void = () => {};
export const tokens = { set: (t: string | null) => { access = t; pin = null; }, setPin: (t: string | null) => { pin = t; }, active: () => pin ?? access, device: () => access, onLost: (f: typeof lost) => { lost = f; }, onAccount: (f: typeof account) => { account = f; } };
export const recentErrors: { at: string; what: string }[] = [];
export const remember = (what: string) => { recentErrors.unshift({ at: new Date().toISOString(), what: what.slice(0, 300) }); recentErrors.length = Math.min(recentErrors.length, 20); };
export interface CallOptions { timeout?: number; blob?: boolean; token?: string | null }

/** On a PC the pages come from the store itself. The phone app carries its own pages, so it says where the store is and how it signs in. */
export const server: { url: string; signIn: (() => Promise<any>) | null } = { url: '', signIn: null };
const away = () => new ApiError(0, 'OFFLINE', server.signIn ? 'No connection to the store.' : 'No connection to the cloud.');
async function send(method: string, path: string, body: unknown, o: CallOptions): Promise<Response> {
  const t = o.token === undefined ? tokens.active() : o.token;
  try { return await fetch(`${server.url}/api${path}`, { method, credentials: server.url ? 'omit' : 'same-origin', headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(o.timeout ?? 30_000) }); }
  catch { throw away(); }
}
async function fail(r: Response): Promise<never> {
  const b = (await r.json().catch(() => ({}))) as { error?: string; message?: string }; const { error, message, ...x } = b;
  // A proxy answers 502/504 with no JSON when the API behind it is down. To the register that is the same as being offline.
  if (r.status >= 500 && !error) throw away(); throw new ApiError(r.status, error ?? 'ERROR', message ?? `Request failed (${r.status}).`, x);
}
let busy: Promise<any> | null = null;
/** Refresh tokens rotate, so only one tab may refresh at a time. */
export const refresh = (): Promise<any> => (busy ??= (async () => { const run = async () => { if (server.signIn) { const b = await server.signIn(); access = b.access_token; return b; } const r = await send('POST', '/auth/refresh', undefined, { token: null, timeout: 8000 }); if (!r.ok) return fail(r); const b = await r.json(); access = b.access_token; return b; }; return navigator.locks ? navigator.locks.request('pos-refresh', run) : run(); })().finally(() => { busy = null; }));

export async function api<T = any>(method: string, path: string, body?: unknown, o: CallOptions = {}): Promise<T> {
  let r = await send(method, path, body, o);
  if (r.status === 401 && o.token === undefined && !path.startsWith('/auth/')) {
    if (pin) { pin = null; lost('pin'); return fail(r); }
    try { await refresh(); } catch (e) { if ((e as ApiError).status === 401) lost('login'); throw e; } r = await send(method, path, body, o);
  }
  if (!r.ok) { try { return await fail(r); } catch (e) { const x = e as ApiError; if (/SUSPENDED/.test(x.code)) account(x.code, x.message); remember(`${method} ${path.split('?')[0]}: ${x.code}`); throw x; } }
  return (o.blob ? r.blob() : r.json()) as Promise<T>;
}
export const get = <T = any>(p: string, o?: CallOptions) => api<T>('GET', p, undefined, o);
export const post = <T = any>(p: string, b: unknown = {}, o?: CallOptions) => api<T>('POST', p, b, o);
export const qs = (o: Record<string, string | number | undefined | null>) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); const s = p.toString(); return s ? `?${s}` : ''; };
export const save = (data: Blob | string, name: string, type = 'text/plain') => { const u = URL.createObjectURL(typeof data === 'string' ? new Blob([data], { type }) : data); const a = document.createElement('a'); a.href = u; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 5000); };
