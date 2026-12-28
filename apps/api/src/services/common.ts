import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { APPROVAL_ACTIONS, PERMISSIONS, locationSettingsSchema, type ApprovalAction, type LocationSettings } from '@pos/shared';
import * as s from '../db/schema.js';
import type { Ctx } from '../lib/http.js';
import { forbidden, notFound } from '../lib/errors.js';
import { emitManagers } from '../lib/realtime.js';

export type Location = Omit<typeof s.locations.$inferSelect, 'settings'> & { settings: LocationSettings };
const cook = (l: typeof s.locations.$inferSelect): Location => ({ ...l, settings: locationSettingsSchema.parse(l.settings) });
export function assertLocation(c: Ctx, id: string) { const mine = c.user.location_ids; if (!c.auth.role.is_super_admin && mine.length && !mine.includes(id)) throw forbidden('LOCATION_FORBIDDEN', 'You are not assigned to this location.'); }
export async function getLocation(c: Ctx, id: string): Promise<Location> {
  assertLocation(c, id);
  const [l] = await c.tx.select().from(s.locations).where(eq(s.locations.id, id)); if (!l) throw notFound('Location'); return cook(l);
}
export async function getRegister(c: Ctx, id: string) {
  const [r] = await c.tx.select().from(s.registers).where(and(eq(s.registers.id, id), isNull(s.registers.archived_at))); if (!r) throw notFound('Register');
  return { register: r, location: await getLocation(c, r.location_id) };
}
export async function nextCounter(c: Ctx, key: string): Promise<number> {
  const [r] = await c.tx.insert(s.counters).values({ tenant_id: c.tenantId, key, value: 1 }).onConflictDoUpdate({ target: [s.counters.tenant_id, s.counters.key], set: { value: sql`${s.counters.value} + 1` } }).returning();
  return r.value;
}
export const docNumber = async (c: Ctx, prefix: string) => `${prefix}-${String(await nextCounter(c, prefix)).padStart(6, '0')}`;

/** One open drawer session per register; the first activity after a close starts the next one. */
export async function openDrawer(c: Ctx, register: { id: string; location_id: string }, at = new Date()) {
  const where = and(eq(s.register_closures.register_id, register.id), eq(s.register_closures.status, 'open'));
  const [open] = await c.tx.select().from(s.register_closures).where(where).for('share');
  if (open) return open;
  await c.tx.insert(s.register_closures).values({ tenant_id: c.tenantId, location_id: register.location_id, register_id: register.id, opened_by: c.user.id, opened_at: at }).onConflictDoNothing();
  const [made] = await c.tx.select().from(s.register_closures).where(where).for('share'); return made;
}
export async function alert(c: Ctx, kind: string, title: string, detail: Record<string, unknown>, location_id?: string) {
  // One open alert per product: selling the same item again updates it instead of adding a row.
  if (detail.product_id && location_id) { const [same] = await c.tx.update(s.manager_alerts).set({ title, detail }).where(and(eq(s.manager_alerts.kind, kind), eq(s.manager_alerts.location_id, location_id), isNull(s.manager_alerts.resolved_at), sql`${s.manager_alerts.detail}->>'product_id' = ${detail.product_id}`)).returning(); if (same) { c.after(() => emitManagers(c.tenantId, 'alert', same)); return; } }
  const [a] = await c.tx.insert(s.manager_alerts).values({ tenant_id: c.tenantId, kind, title, detail, location_id }).returning();
  c.after(() => emitManagers(c.tenantId, 'alert', a));
}

/**
 * Returns null if the user may do this alone, or the approver's id if a matching supervisor approval is presented.
 * An approval is single-use and bound to the requester, the action, the subject and the approved values.
 */
export async function requireApproval(c: Ctx, action: ApprovalAction, o: { approval_ids?: string[]; subject_id: string; location_id: string; context?: Record<string, unknown>; matches?: (ctx: Record<string, any>) => boolean; force?: boolean; message?: string }): Promise<string | null> {
  if (!o.force && c.has(APPROVAL_ACTIONS[action])) return null;
  const now = new Date();
  for (const id of o.approval_ids ?? []) {
    const [a] = await c.tx.select().from(s.approval_requests).where(and(eq(s.approval_requests.id, id), eq(s.approval_requests.action, action), eq(s.approval_requests.status, 'approved'), eq(s.approval_requests.requested_by, c.user.id), eq(s.approval_requests.subject_id, o.subject_id), isNull(s.approval_requests.consumed_at), gt(s.approval_requests.expires_at, now))).for('update');
    if (a && (!o.matches || o.matches(a.context))) { await c.tx.update(s.approval_requests).set({ consumed_at: now }).where(eq(s.approval_requests.id, a.id)); return a.decided_by; }
  }
  throw forbidden('APPROVAL_REQUIRED', o.message ?? `Supervisor approval needed: ${PERMISSIONS[APPROVAL_ACTIONS[action]]}.`, { action, subject_id: o.subject_id, location_id: o.location_id, context: o.context ?? {} });
}
