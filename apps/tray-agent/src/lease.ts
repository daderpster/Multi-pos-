import { importSPKI, jwtVerify } from 'jose';
import type { Store } from './store.js';

export interface Lease { tid: string; rid: string; status: 'active' | 'grace_period' | 'suspended'; lease_expires_at: string; ver: number; iat: number }
export type LeaseState = { ok: true; status: Lease['status']; expires_at: string } | { ok: false; reason: 'unpaired' | 'suspended' | 'expired' | 'clock'; message: string };
const TOLERANCE = 5 * 60_000;
/** Accepts a lease only if the cloud's key signed it for this register, and never one older than the last seen. */
export async function acceptLease(store: Store, token: string): Promise<Lease> {
  const pem = store.get<string>('public_key'); const reg = store.get<{ id: string; tenant_id: string }>('identity'); if (!pem || !reg) throw new Error('Not paired');
  const { payload } = await jwtVerify(token, await importSPKI(pem, 'EdDSA'), { issuer: 'pos-lease', algorithms: ['EdDSA'], currentDate: new Date(0) }); const l = payload as unknown as Lease;
  if (l.tid !== reg.tenant_id || l.rid !== reg.id) throw new Error('This lease belongs to another register.'); const old = store.get<Lease>('lease'); if (old && l.iat < old.iat) throw new Error('An older lease was replayed.');
  store.set('lease', l); store.set('clock', l.iat * 1000); return l;
}
/** The latest time ever seen. Turning the PC clock back therefore stops sales instead of stretching the lease. */
export function tick(store: Store, now = Date.now()) { if (now > (store.get<number>('clock') ?? 0)) store.set('clock', now); }
export function leaseState(store: Store, now = Date.now()): LeaseState {
  const l = store.get<Lease>('lease'); if (!l) return { ok: false, reason: 'unpaired', message: 'This register is not paired with the cloud yet.' };
  if (l.status === 'suspended') return { ok: false, reason: 'suspended', message: 'This account is suspended. Contact your provider to renew.' };
  if (now < (store.get<number>('clock') ?? 0) - TOLERANCE) return { ok: false, reason: 'clock', message: 'The clock on this PC was set back. Correct it, or connect to the internet to continue.' };
  if (now > Date.parse(l.lease_expires_at)) return { ok: false, reason: 'expired', message: 'The offline licence has expired. Connect to the internet to renew it.' };
  return { ok: true, status: l.status, expires_at: l.lease_expires_at };
}
