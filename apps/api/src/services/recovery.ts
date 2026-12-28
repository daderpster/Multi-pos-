import { randomInt } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { cleanCode } from '@pos/shared';
import { vendorDb } from '../db/client.js';
import * as s from '../db/schema.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { lockBackupsWith } from './backup.js';
import { ownStore } from './install.js';

const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newCode = () => Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => LETTERS[randomInt(LETTERS.length)]).join('')).join('-');
export const hasRecovery = async (tenantId: string) => (await vendorDb.select({ t: s.tenant_recovery.tenant_id }).from(s.tenant_recovery).where(eq(s.tenant_recovery.tenant_id, tenantId))).length > 0;
/** Shown once. Only a hash is kept, so nobody can look it up later. */
export async function makeRecoveryCode(tenantId: string): Promise<string> {
  const code = newCode(); const code_hash = await hashPassword(cleanCode(code)); if ((await ownStore())?.id === tenantId) await lockBackupsWith(code);
  await vendorDb.insert(s.tenant_recovery).values({ tenant_id: tenantId, code_hash }).onConflictDoUpdate({ target: s.tenant_recovery.tenant_id, set: { code_hash, created_at: new Date() } }); return code;
}
/** Only owners: everyone else is given a new password by an owner or manager. The answer never says which part was wrong. */
export async function resetWithCode(email: string, code: string, password: string, ip: string) {
  const [r] = await vendorDb.select({ user: s.users, hash: s.tenant_recovery.code_hash }).from(s.users).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).innerJoin(s.tenant_recovery, eq(s.tenant_recovery.tenant_id, s.users.tenant_id)).where(and(sql`lower(${s.users.email}) = ${email.toLowerCase()}`, eq(s.roles.is_super_admin, true), eq(s.users.is_active, true)));
  if (!(await verifyPassword(cleanCode(code), r?.hash)) || !r) throw new AppError(401, 'BAD_RECOVERY', 'That email and recovery code do not belong together. Only the owner of the store has a recovery code.');
  await vendorDb.update(s.users).set({ password_hash: await hashPassword(password), failed_logins: 0, locked_until: null }).where(eq(s.users.id, r.user.id)); await vendorDb.delete(s.refresh_tokens).where(eq(s.refresh_tokens.user_id, r.user.id));
  await vendorDb.insert(s.security_audit_logs).values({ tenant_id: r.user.tenant_id!, user_id: r.user.id, user_name: r.user.name, action: 'password_recovered', severity: 'critical', ip });
}
