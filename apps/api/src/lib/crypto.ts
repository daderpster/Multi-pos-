import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { env } from './env.js';

const N = 2 ** 15;
const derive = (pw: string, salt: Buffer) => new Promise<Buffer>((res, rej) => scrypt(pw, salt, 32, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
export async function hashPassword(pw: string) { const salt = randomBytes(16); return `scrypt$${salt.toString('base64')}$${(await derive(pw, salt)).toString('base64')}`; }
const DUMMY = `scrypt$${randomBytes(16).toString('base64')}$${randomBytes(32).toString('base64')}`;
/** Always does the full hash, so an unknown email takes as long as a wrong password. */
export async function verifyPassword(pw: string, stored: string | null | undefined) {
  const [, salt, hash] = (stored ?? DUMMY).split('$');
  const ok = timingSafeEqual(await derive(pw, Buffer.from(salt, 'base64')), Buffer.from(hash, 'base64'));
  return ok && !!stored;
}
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
/** Each tenant has its own PIN key. The Tray Agent receives only its own tenant's key, inside its encrypted store. */
export const pinKey = (tenantId: string) => createHmac('sha256', env.JWT_SECRET).update(`pin:${tenantId}`).digest('hex');
export const hashPin = (tenantId: string, pin: string) => createHmac('sha256', pinKey(tenantId)).update(pin).digest('hex');
/** Human-typeable barcode without look-alike characters. */
export const voucherCode = (prefix: string) => { const a = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; return prefix + Array.from(randomBytes(12), (b) => a[b % a.length]).join(''); };

const secret = new TextEncoder().encode(env.JWT_SECRET);
export interface Claims { sub: string; tid: string | null; via: 'password' | 'pin' }
export const signAccess = (c: Claims, ttl = '15m') => new SignJWT({ tid: c.tid, via: c.via }).setProtectedHeader({ alg: 'HS256' }).setSubject(c.sub).setIssuedAt().setIssuer('pos-api').setAudience('pos').setExpirationTime(ttl).sign(secret);
export async function verifyAccess(token: string): Promise<Claims> {
  const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'], issuer: 'pos-api', audience: 'pos' });
  return { sub: payload.sub!, tid: (payload.tid as string | null) ?? null, via: payload.via as Claims['via'] };
}
const leaseKey = createPrivateKey(Buffer.from(env.LEASE_PRIVATE_KEY_B64, 'base64').toString());
export const leasePublicKey = createPublicKey(leaseKey).export({ type: 'spki', format: 'pem' }).toString();
/** Signed with a private key that never leaves the cloud, so an agent can check a lease but cannot extend one. */
export const signLease = (t: { id: string; account_status: string; offline_lease_expires_at: Date; lease_version: number }, registerId: string) =>
  new SignJWT({ tid: t.id, rid: registerId, status: t.account_status, lease_expires_at: t.offline_lease_expires_at.toISOString(), ver: t.lease_version }).setProtectedHeader({ alg: 'EdDSA' }).setIssuedAt().setIssuer('pos-lease').sign(leaseKey);
/** Shared by the agents of one location, so registers on the store network can trust each other and nobody else. */
export const lanKey = (tenantId: string, locationId: string) => createHmac('sha256', env.JWT_SECRET).update(`lan:${tenantId}:${locationId}`).digest('hex');
