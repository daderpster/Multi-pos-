import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { reservationSchema, reservationStatusSchema, zId } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { getLocation } from '../services/common.js';

const told = (c: Ctx, location_id: string) => c.after(() => emitTenant(c.tenantId, 'booking', { location_id }));
/** Refuses a table that is already promised for that time. The table's row is locked, so two people cannot promise it at once. */
async function tableFree(c: Ctx, o: { table_id: string | null; location_id: string; starts_at: string; minutes: number }, id?: string) {
  if (!o.table_id) return; const [t] = await c.tx.select().from(s.restaurant_floor_tables).where(eq(s.restaurant_floor_tables.id, o.table_id)).for('update'); if (!t || t.archived_at || t.location_id !== o.location_id) throw badRequest('NO_TABLE', 'That table is not at this location.');
  const [x] = await rows<{ name: string; at: string }>(c.tx, sql`select r.name, to_char(r.starts_at at time zone lo.timezone, 'HH24:MI') as at from reservations r join locations lo on lo.id = r.location_id where r.table_id = ${o.table_id} and r.status = 'booked' ${id ? sql`and r.id <> ${id}` : sql``} and r.starts_at < ${o.starts_at}::timestamptz + make_interval(mins => ${o.minutes}) and r.starts_at + make_interval(mins => r.minutes) > ${o.starts_at}::timestamptz limit 1`);
  if (x) throw conflict('TABLE_BOOKED', `Table ${t.name} is booked for ${x.name} at ${x.at}. Pick another table or time.`);
}
/** Booked tables and the waiting list. */
export async function bookingRoutes(app: FastifyInstance) {
  const B = { perm: 'can_sell' as const, module: 'restaurant' as const }; const one = async (c: Ctx, id: string) => { const [x] = await c.tx.select().from(s.reservations).where(eq(s.reservations.id, id)).for('update'); if (!x) throw notFound('Reservation'); await getLocation(c, x.location_id); return x; };
  /** One day of bookings, and whoever is waiting now. */
  tenantRoute(app, 'GET', '/reservations', { ...B, query: z.object({ location_id: zId, day: z.iso.date() }) }, async (c, r) => {
    await getLocation(c, r.query.location_id); const list = await rows(c.tx, sql`select r.id, r.status, r.name, r.phone, r.guests, r.starts_at, r.minutes, r.table_id, r.notes, r.waiting, t.name as table_name, t.seats, r.created_at from reservations r join locations lo on lo.id = r.location_id left join restaurant_floor_tables t on t.id = r.table_id where r.location_id = ${r.query.location_id} and ((not r.waiting and (r.starts_at at time zone lo.timezone)::date = ${r.query.day}::date) or (r.waiting and r.status = 'waiting' and r.created_at > now() - interval '12 hours')) order by r.starts_at, r.created_at`);
    return { booked: list.filter((x) => !x.waiting), waiting: list.filter((x) => x.waiting) };
  });
  tenantRoute(app, 'POST', '/reservations', { ...B, body: reservationSchema }, async (c, r) => {
    const b = r.body; await getLocation(c, b.location_id); if (!b.waiting && Date.parse(b.starts_at) < Date.now() - 3600_000) throw badRequest('IN_PAST', 'That time has passed.'); const starts_at = b.waiting ? new Date().toISOString() : b.starts_at; if (!b.waiting) await tableFree(c, b);
    const [x] = await c.tx.insert(s.reservations).values({ ...b, starts_at: new Date(starts_at), table_id: b.waiting ? null : b.table_id, status: b.waiting ? 'waiting' : 'booked', tenant_id: c.tenantId, created_by: c.user.id }).returning(); told(c, b.location_id); return x;
  });
  tenantRoute(app, 'PATCH', '/reservations/:id', { ...B, body: reservationSchema.omit({ location_id: true, waiting: true }) }, async (c, r) => {
    const x = await one(c, r.params.id); if (!['booked', 'waiting'].includes(x.status)) throw conflict('CLOSED', 'This one is finished. Undo that first.'); const b = r.body; if (!x.waiting) await tableFree(c, { ...b, location_id: x.location_id }, x.id);
    const [y] = await c.tx.update(s.reservations).set({ ...b, starts_at: x.waiting ? x.starts_at : new Date(b.starts_at), table_id: x.waiting ? null : b.table_id }).where(eq(s.reservations.id, x.id)).returning(); told(c, x.location_id); return y;
  });
  tenantRoute(app, 'POST', '/reservations/:id/status', { ...B, body: reservationStatusSchema }, async (c, r) => {
    const x = await one(c, r.params.id); const { status, table_id } = r.body; if ((status === 'waiting') !== x.waiting && (status === 'waiting' || status === 'booked')) throw badRequest('WRONG_LIST', 'That does not fit this entry.'); const table = table_id === undefined ? x.table_id : table_id;
    if (status === 'booked') await tableFree(c, { ...x, starts_at: x.starts_at.toISOString(), table_id: table }, x.id); else if (table) { const [t] = await c.tx.select().from(s.restaurant_floor_tables).where(eq(s.restaurant_floor_tables.id, table)); if (!t || t.location_id !== x.location_id) throw badRequest('NO_TABLE', 'That table is not at this location.'); }
    const [y] = await c.tx.update(s.reservations).set({ status, table_id: table, closed_at: status === 'booked' || status === 'waiting' ? null : new Date() }).where(eq(s.reservations.id, x.id)).returning(); if (status === 'cancelled') await audit(c, 'reservation_cancelled', { entity: 'reservation', entity_id: x.id, location_id: x.location_id, detail: { name: x.name } }); told(c, x.location_id); return y;
  });
}
