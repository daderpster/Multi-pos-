import type { FastifyInstance } from 'fastify';
import { and, asc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { reportQuerySchema, zId } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import { tenantRoute } from '../lib/http.js';
import { getLocation } from '../services/common.js';
import { REPORTS, dashboard, exportReport, matrix, runReport } from '../services/reports.js';

export async function reportRoutes(app: FastifyInstance) {
  const p = { perm: 'can_view_reports' as const };
  tenantRoute(app, 'GET', '/dashboard', { ...p, query: z.object({ location_id: zId }) }, async (c, r) => { await getLocation(c, r.query.location_id); return dashboard(c, r.query.location_id); });
  tenantRoute(app, 'GET', '/reports', p, async (c) => Object.entries(REPORTS).filter(([, d]) => (!d.cost || c.has('can_view_cost_margin')) && (!d.money || c.has('can_manage_money'))).map(([key, d]) => ({ key, title: d.title, group: d.group })));
  tenantRoute(app, 'POST', '/reports/:name', { ...p, body: reportQuerySchema }, (c, r) => runReport(c, r.params.name, r.body));
  tenantRoute(app, 'POST', '/reports/:name/export/:format', { ...p, body: reportQuerySchema }, async (c, r) => { const f = z.enum(['csv', 'xlsx', 'pdf']).parse(r.params.format); const rep = await runReport(c, r.params.name, r.body); const x = await exportReport(rep, f); r.reply.header('content-type', x.type).header('content-disposition', `attachment; filename="${rep.report}_${rep.query.from}_${rep.query.to}.${f}"`).send(x.body); });
  tenantRoute(app, 'GET', '/variant-groups', p, (c) => rows(c.tx, sql`select variant_group as name, count(*)::int as variants from products where variant_group is not null and archived_at is null group by 1 order by 1`));
  tenantRoute(app, 'GET', '/variant-matrix', { ...p, query: z.object({ group: z.string().max(100), location_id: zId }) }, async (c, r) => { await getLocation(c, r.query.location_id); return matrix(c, r.query.group, r.query.location_id); });
  /** Exact times for matching against camera footage. */
  tenantRoute(app, 'GET', '/users/:id/events', p, (c, r) => rows(c.tx, sql`select a.created_at, a.action, a.severity, a.detail, a.entity_id, rg.name as register from security_audit_logs a left join registers rg on rg.id = a.register_id where a.user_id = ${r.params.id} order by a.created_at desc limit 200`));
  tenantRoute(app, 'GET', '/saved-reports', p, (c) => c.tx.select().from(s.saved_reports).where(or(eq(s.saved_reports.created_by, c.user.id), eq(s.saved_reports.is_shared, true))).orderBy(asc(s.saved_reports.name)));
  tenantRoute(app, 'POST', '/saved-reports', { ...p, body: z.object({ name: z.string().trim().min(1).max(100), report: z.string().refine((x) => x in REPORTS, 'Unknown report'), query: reportQuerySchema, is_shared: z.boolean().default(false) }) }, async (c, r) => (await c.tx.insert(s.saved_reports).values({ ...r.body, tenant_id: c.tenantId, created_by: c.user.id }).returning())[0]);
  tenantRoute(app, 'POST', '/saved-reports/:id/remove', p, async (c, r) => { const [x] = await c.tx.delete(s.saved_reports).where(and(eq(s.saved_reports.id, r.params.id), eq(s.saved_reports.created_by, c.user.id))).returning(); if (!x) throw notFound('Saved report'); });
}
