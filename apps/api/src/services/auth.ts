import { and, eq, isNull, sql } from 'drizzle-orm';
import { effectivePermissions, uuidv7, type PermissionSet } from '@pos/shared';
import { vendorDb } from '../db/client.js';
import * as s from '../db/schema.js';
import { hashPin, randomToken, sha256, signAccess, verifyAccess, verifyPassword } from '../lib/crypto.js';
import { AppError, forbidden } from '../lib/errors.js';
import { edition, maskModules } from './install.js';

export type User = typeof s.users.$inferSelect;
export type Tenant = typeof s.tenants.$inferSelect;
export type Role = typeof s.roles.$inferSelect;
export type Auth = { kind: 'vendor'; user: User } | { kind: 'tenant'; user: User; tenant: Tenant; role: Role; permissions: PermissionSet; via: 'password' | 'pin' };
const unauthorized = (m = 'Please sign in again.') => new AppError(401, 'UNAUTHORIZED', m);
const REFRESH_DAYS = 14;

export function assertTenantOpen(t: Tenant) {
  if (t.account_status === 'suspended') throw new AppError(402, 'TENANT_SUSPENDED', 'This account is suspended. Contact your provider to restore access.');
}
/** Reads the user, role and tenant on every request, so suspensions and permission changes apply immediately. */
async function loadAuth(userId: string, via: 'password' | 'pin'): Promise<Auth> {
  const [r] = await vendorDb.select({ user: s.users, tenant: s.tenants, role: s.roles }).from(s.users).leftJoin(s.tenants, eq(s.tenants.id, s.users.tenant_id)).leftJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(eq(s.users.id, userId));
  if (!r?.user.is_active) throw unauthorized();
  if (r.user.is_vendor_admin && !r.user.tenant_id) return { kind: 'vendor', user: r.user };
  if (!r.tenant || !r.role) throw unauthorized();
  assertTenantOpen(r.tenant);
  return { kind: 'tenant', user: r.user, tenant: maskModules(r.tenant), role: r.role, permissions: effectivePermissions(r.role, r.user.can_permanent_delete), via };
}
/** The person behind an offline action. A sale rung by someone who has since left still belongs to them. */
export async function offlineActor(tenantId: string, userId: string): Promise<Extract<Auth, { kind: 'tenant' }>> {
  const [r] = await vendorDb.select({ user: s.users, tenant: s.tenants, role: s.roles }).from(s.users).innerJoin(s.tenants, eq(s.tenants.id, s.users.tenant_id)).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(and(eq(s.users.id, userId), eq(s.users.tenant_id, tenantId)));
  if (!r) throw forbidden('UNKNOWN_USER', 'That person does not belong to this business.');
  assertTenantOpen(r.tenant); return { kind: 'tenant', ...r, tenant: maskModules(r.tenant), permissions: effectivePermissions(r.role, r.user.can_permanent_delete), via: 'pin' };
}
export async function authenticate(token: string): Promise<Auth> {
  let c; try { c = await verifyAccess(token); } catch { throw unauthorized(); }
  return loadAuth(c.sub, c.via);
}
async function issue(user: User, family: string = uuidv7()) {
  const refresh = randomToken(48);
  await vendorDb.insert(s.refresh_tokens).values({ user_id: user.id, family, token_hash: sha256(refresh), expires_at: new Date(Date.now() + REFRESH_DAYS * 864e5) });
  return { access_token: await signAccess({ sub: user.id, tid: user.tenant_id, via: 'password' }), refresh_token: refresh };
}
export async function login(email: string, password: string) {
  const [u] = await vendorDb.select().from(s.users).where(sql`lower(${s.users.email}) = ${email.toLowerCase()}`);
  if (u?.locked_until && u.locked_until > new Date()) { await verifyPassword(password, null); throw new AppError(429, 'LOCKED', 'Too many failed attempts. Try again in 15 minutes.'); }
  if (!(await verifyPassword(password, u?.password_hash)) || !u?.is_active) {
    if (u) await vendorDb.update(s.users).set({ failed_logins: sql`${s.users.failed_logins} + 1`, locked_until: sql`case when ${s.users.failed_logins} >= 7 then now() + interval '15 minutes' end` }).where(eq(s.users.id, u.id));
    throw new AppError(401, 'BAD_CREDENTIALS', 'Email or password is incorrect.');
  }
  const auth = await loadAuth(u.id, 'password');
  await vendorDb.update(s.users).set({ failed_logins: 0, locked_until: null }).where(eq(s.users.id, u.id));
  return { ...(await issue(u)), auth };
}
export async function refresh(token: string) {
  const [claimed] = await vendorDb.update(s.refresh_tokens).set({ used_at: new Date() }).where(and(eq(s.refresh_tokens.token_hash, sha256(token)), isNull(s.refresh_tokens.used_at))).returning();
  if (!claimed) {
    // A token presented twice means it was copied. End every session in that family.
    const [old] = await vendorDb.select().from(s.refresh_tokens).where(eq(s.refresh_tokens.token_hash, sha256(token)));
    // Two tabs refreshing together is normal; only treat later reuse as theft.
    if (old && Date.now() - old.used_at!.getTime() > 10_000) await vendorDb.delete(s.refresh_tokens).where(eq(s.refresh_tokens.family, old.family));
    throw unauthorized();
  }
  if (claimed.expires_at < new Date()) throw unauthorized();
  const auth = await loadAuth(claimed.user_id, 'password');
  return { ...(await issue(auth.user, claimed.family)), auth };
}
export async function logout(token: string) {
  const [t] = await vendorDb.select().from(s.refresh_tokens).where(eq(s.refresh_tokens.token_hash, sha256(token)));
  if (t) await vendorDb.delete(s.refresh_tokens).where(eq(s.refresh_tokens.family, t.family));
}

/* A 4-digit PIN has 10,000 values, so guesses are capped per signed-in device and per tenant. */
const attempts = new Map<string, { n: number; until: number }>();
function limit(key: string, max: number) {
  const now = Date.now(); const a = attempts.get(key);
  if (a && a.until > now && a.n >= max) throw new AppError(429, 'PIN_LOCKED', 'Too many wrong PINs. Wait a minute and try again.');
  if (!a || a.until <= now) attempts.set(key, { n: 0, until: now + 60_000 });
}
export async function verifyPin(tenantId: string, pin: string, deviceKey: string): Promise<Extract<Auth, { kind: 'tenant' }>> {
  const keys: [string, number][] = [[`d:${deviceKey}`, 5], [`t:${tenantId}`, 40]];
  for (const [k, m] of keys) limit(k, m);
  const [u] = await vendorDb.select().from(s.users).where(and(eq(s.users.tenant_id, tenantId), eq(s.users.pin_hash, hashPin(tenantId, pin)), eq(s.users.is_active, true)));
  if (!u) { for (const [k] of keys) attempts.get(k)!.n++; throw new AppError(401, 'BAD_PIN', 'That PIN is not recognised.'); }
  attempts.delete(keys[0][0]);
  const a = await loadAuth(u.id, 'pin');
  if (a.kind !== 'tenant') throw forbidden('FORBIDDEN', 'Not a store user.');
  return a;
}
export function publicProfile(a: Auth) {
  const user = { id: a.user.id, name: a.user.name, email: a.user.email, language: a.user.language, location_ids: a.user.location_ids, commission_pct: undefined };
  return a.kind === 'vendor' ? { kind: a.kind, user } : { kind: a.kind, user, edition: edition(), role: { id: a.role.id, name: a.role.name, is_super_admin: a.role.is_super_admin }, permissions: a.permissions,
    tenant: { id: a.tenant.id, name: a.tenant.name, account_status: a.tenant.account_status, modules: a.tenant.modules, branding: a.tenant.branding, onboarded: !!a.tenant.onboarded_at, loyalty: a.tenant.loyalty, subscription_ends_at: a.tenant.subscription_ends_at } };
}
