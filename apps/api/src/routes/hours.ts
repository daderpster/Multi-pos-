import type { FastifyInstance } from 'fastify';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { payFor, shiftSchema, workedMinutes, zId } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { getLocation } from '../services/common.js';

type Log = typeof s.timeclock_logs.$inferSelect;
/** The same person cannot be at work twice at the same moment. */
async function noOverlap(c: Ctx, user_id: string, b: { clock_in: string; clock_out: string | null }, id?: string) {
  const [x] = await rows<{ clock_in: Date }>(c.tx, sql`select clock_in from timeclock_logs where user_id = ${user_id} and removed_at is null ${id ? sql`and id <> ${id}` : sql``} and clock_in < coalesce(${b.clock_out}::timestamptz, 'infinity') and coalesce(clock_out, 'infinity') > ${b.clock_in}::timestamptz limit 1`);
  if (x) throw conflict('SHIFT_OVERLAP', 'This overlaps with other hours of the same person.');
}
const future = (b: { clock_in: string; clock_out: string | null }) => { if (Math.max(Date.parse(b.clock_in), b.clock_out ? Date.parse(b.clock_out) : 0) > Date.now() + 60_000) throw badRequest('IN_FUTURE', 'Hours cannot be in the future.'); };
/** Hours from the time clock, and what they cost. Every correction is in the security log. */
export async function hoursRoutes(app: FastifyInstance) {
  const H = { perm: 'can_manage_hours' as const };
  const log = async (c: Ctx, id: string): Promise<Log> => { const [x] = await c.tx.select().from(s.timeclock_logs).where(and(eq(s.timeclock_logs.id, id), isNull(s.timeclock_logs.removed_at))).for('update'); if (!x) throw notFound('Shift'); await getLocation(c, x.location_id); return x; };
  tenantRoute(app, 'GET', '/hours', { ...H, query: z.object({ location_id: zId, from: z.iso.date(), to: z.iso.date() }) }, async (c, r) => {
    const { location_id, from, to } = r.query; const loc = await getLocation(c, location_id);
    const logs = await rows<Record<string, any>>(c.tx, sql`select t.id, t.user_id, u.name, t.clock_in, t.clock_out, t.break_minutes, t.note, t.edited_at, coalesce(t.rate, u.hourly_rate) as rate, ((t.clock_in at time zone lo.timezone)::date)::text as day, e.name as edited_by from timeclock_logs t join users u on u.id = t.user_id join locations lo on lo.id = t.location_id left join users e on e.id = t.edited_by where t.location_id = ${location_id} and t.removed_at is null and (t.clock_in at time zone lo.timezone)::date between ${from}::date and ${to}::date order by t.clock_in`);
    const staff = (await c.tx.select({ id: s.users.id, name: s.users.name, rate: s.users.hourly_rate, active: s.users.is_active, at: s.users.location_ids }).from(s.users).orderBy(s.users.name)).filter((u) => !u.at.length || u.at.includes(location_id)); const people = new Map(staff.map((u) => [u.id, { user_id: u.id, name: u.name, rate: u.rate, active: u.active, minutes: 0, pay: 0, unpaid: 0, shifts: [] as Record<string, any>[] }]));
    for (const l of logs) {
      const minutes = workedMinutes(l as Log); const rate = l.rate === null ? null : Number(l.rate); const p = people.get(l.user_id) ?? { user_id: l.user_id, name: l.name, rate: null, active: false, minutes: 0, pay: 0, unpaid: 0, shifts: [] as Record<string, any>[] }; people.set(l.user_id, p);
      p.minutes += minutes; if (rate === null) p.unpaid += minutes; else p.pay += payFor(minutes, rate); p.shifts.push({ ...l, rate, minutes, pay: rate === null ? null : payFor(minutes, rate) });
    }
    const list = [...people.values()].filter((p) => p.active || p.shifts.length); return { currency: loc.primary_currency, people: list, minutes: list.reduce((a, p) => a + p.minutes, 0), pay: list.reduce((a, p) => a + p.pay, 0) };
  });
  tenantRoute(app, 'POST', '/hours', { ...H, body: shiftSchema.and(z.object({ location_id: zId, user_id: zId })) }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); if (!b.clock_out) throw badRequest('END_REQUIRED', 'Enter when the shift ended.'); future(b); const [u] = await c.tx.select().from(s.users).where(eq(s.users.id, b.user_id)).for('update'); if (!u) throw notFound('Person'); await noOverlap(c, u.id, b);
    const [x] = await c.tx.insert(s.timeclock_logs).values({ tenant_id: c.tenantId, user_id: u.id, location_id: b.location_id, clock_in: new Date(b.clock_in), clock_out: new Date(b.clock_out), break_minutes: b.break_minutes, note: b.note, rate: u.hourly_rate, edited_by: c.user.id, edited_at: new Date() }).returning();
    await audit(c, 'hours_added', { entity: 'timeclock', entity_id: x.id, location_id: b.location_id, severity: 'warning', detail: { person: u.name, from: b.clock_in, to: b.clock_out } }); return x;
  });
  tenantRoute(app, 'PATCH', '/hours/:id', { ...H, body: shiftSchema }, async (c, r) => {
    const b = r.body; const old = await log(c, r.params.id); future(b); if (!b.clock_out && old.clock_out) throw badRequest('END_REQUIRED', 'Enter when the shift ended.'); await noOverlap(c, old.user_id, b, old.id);
    const [x] = await c.tx.update(s.timeclock_logs).set({ clock_in: new Date(b.clock_in), clock_out: b.clock_out ? new Date(b.clock_out) : null, break_minutes: b.break_minutes, note: b.note, edited_by: c.user.id, edited_at: new Date() }).where(eq(s.timeclock_logs.id, old.id)).returning();
    await audit(c, 'hours_changed', { entity: 'timeclock', entity_id: x.id, location_id: x.location_id, severity: 'warning', detail: { user_id: x.user_id, before: [old.clock_in, old.clock_out, old.break_minutes], after: [x.clock_in, x.clock_out, x.break_minutes] } }); return x;
  });
  tenantRoute(app, 'POST', '/hours/:id/remove', H, async (c, r) => { const x = await log(c, r.params.id); await c.tx.update(s.timeclock_logs).set({ removed_at: new Date(), edited_by: c.user.id, edited_at: new Date() }).where(eq(s.timeclock_logs.id, x.id)); await audit(c, 'hours_removed', { entity: 'timeclock', entity_id: x.id, location_id: x.location_id, severity: 'warning', detail: { user_id: x.user_id, from: x.clock_in, to: x.clock_out } }); });
  /** A raise counts from now on: hours already worked keep the pay they had. */
  tenantRoute(app, 'POST', '/hours/rate/:id', { ...H, body: z.object({ hourly_rate: z.number().int().min(0).max(100_000_00).nullable() }) }, async (c, r) => {
    const [u] = await c.tx.select().from(s.users).where(eq(s.users.id, r.params.id)).for('update'); if (!u) throw notFound('Person'); const { hourly_rate } = r.body;
    if (u.hourly_rate !== null) await c.tx.update(s.timeclock_logs).set({ rate: u.hourly_rate }).where(and(eq(s.timeclock_logs.user_id, u.id), isNull(s.timeclock_logs.rate)));
    await c.tx.update(s.users).set({ hourly_rate }).where(eq(s.users.id, u.id)); await audit(c, 'pay_changed', { entity: 'user', entity_id: u.id, severity: 'warning', detail: { person: u.name } }); return { hourly_rate };
  });
}
