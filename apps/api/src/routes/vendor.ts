import type { FastifyInstance } from 'fastify';
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DEFAULT_LOYALTY, DEFAULT_ROLES, createTenantSchema, leaseSchema, planSchema, tenantStatusSchema, updateTenantSchema, uuidv7 } from '@pos/shared';
import { vendorDb } from '../db/client.js';
import * as s from '../db/schema.js';
import { hashPassword } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { vendorRoute } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { GRACE_DAYS, billingSweep, generateInvoice, markPaid, quote, setStatus, stripeCheckout, stripeWebhook } from '../services/billing.js';

export async function createTenant(b: z.output<typeof createTenantSchema>, o: { id?: string; days?: number } = {}) {
  const [plan] = await vendorDb.select().from(s.saas_plans).where(eq(s.saas_plans.id, b.plan_id)); if (!plan) throw notFound('Plan');
  const password_hash = await hashPassword(b.admin_password); const ends = new Date(Date.now() + (o.days ?? 30) * 864e5);
  return vendorDb.transaction(async (tx) => {
    const [t] = await tx.insert(s.tenants).values({ id: o.id ?? uuidv7(), name: b.name, slug: b.slug, plan_id: plan.id, billing_method: b.billing_method, modules: plan.features, loyalty: DEFAULT_LOYALTY, subscription_ends_at: ends, offline_lease_expires_at: new Date(ends.getTime() + GRACE_DAYS * 864e5) }).returning();
    const roles = await tx.insert(s.roles).values(DEFAULT_ROLES.map((r) => ({ ...r, tenant_id: t.id }))).returning();
    const [location] = await tx.insert(s.locations).values({ tenant_id: t.id, name: 'Main Location', operating_mode: b.operating_mode, primary_currency: b.primary_currency }).returning();
    const [admin] = await tx.insert(s.users).values({ tenant_id: t.id, role_id: roles.find((r) => r.is_super_admin)!.id, email: b.admin_email.toLowerCase(), name: b.admin_name, password_hash, can_permanent_delete: true }).returning();
    return { tenant: t, roles, location, admin: { id: admin.id, email: admin.email } };
  });
}
export async function vendorRoutes(app: FastifyInstance) {
  const log = (tenant_id: string, u: { id: string; name: string }, action: string, detail: Record<string, unknown>) => vendorDb.insert(s.security_audit_logs).values({ tenant_id, user_id: u.id, user_name: `Vendor: ${u.name}`, action, severity: 'warning', detail });
  vendorRoute(app, 'GET', '/overview', null, async () => {
    const list = await vendorDb.select().from(s.tenants); let mrr = 0;
    for (const t of list) if (t.account_status !== 'suspended') { const q = await quote(t.id); mrr += q.plan.billing_cycle === 'yearly' ? Math.round(q.amount / 12) : q.amount; }
    const [inv] = await vendorDb.select({ open: sql<number>`count(*) filter (where status = 'open')::int`, due: sql<number>`coalesce(sum(amount) filter (where status = 'open'), 0)`, overdue: sql<number>`count(*) filter (where status = 'open' and due_at < now())::int`, paid_30d: sql<number>`coalesce(sum(amount) filter (where paid_at > now() - interval '30 days'), 0)` }).from(s.saas_invoices);
    const [tk] = await vendorDb.select({ open: sql<number>`count(*) filter (where status <> 'closed')::int`, urgent: sql<number>`count(*) filter (where status <> 'closed' and priority in ('urgent','high'))::int` }).from(s.support_tickets);
    const [rg] = await vendorDb.select({ total: sql<number>`count(*)::int`, online: sql<number>`count(*) filter (where last_seen_at > now() - interval '5 minutes')::int` }).from(s.registers); const [lc] = await vendorDb.select({ n: sql<number>`count(*)::int` }).from(s.locations);
    const by = (x: string) => list.filter((t) => t.account_status === x).length;
    return { tenants: { total: list.length, active: by('active'), grace_period: by('grace_period'), suspended: by('suspended') }, mrr, invoices: { open: inv.open, due: Number(inv.due), overdue: inv.overdue, paid_30d: Number(inv.paid_30d) }, tickets: tk, registers: rg, locations: lc.n, expiring: list.filter((t) => t.subscription_ends_at.getTime() < Date.now() + 14 * 864e5).map((t) => ({ id: t.id, name: t.name, ends: t.subscription_ends_at })) };
  });
  vendorRoute(app, 'GET', '/plans', null, () => vendorDb.select().from(s.saas_plans).orderBy(s.saas_plans.base_price));
  vendorRoute(app, 'POST', '/plans', planSchema, async (r) => (await vendorDb.insert(s.saas_plans).values(r.body).returning())[0]);
  vendorRoute(app, 'PUT', '/plans/:id', planSchema, async (r) => { const [p] = await vendorDb.update(s.saas_plans).set(r.body).where(eq(s.saas_plans.id, r.params.id)).returning(); if (!p) throw notFound('Plan'); return p; });
  vendorRoute(app, 'DELETE', '/plans/:id', null, async (r) => { const [u] = await vendorDb.select({ id: s.tenants.id }).from(s.tenants).where(eq(s.tenants.plan_id, r.params.id)).limit(1); if (u) throw badRequest('PLAN_IN_USE', 'Tenants are on this plan. Deactivate it instead.'); await vendorDb.delete(s.saas_plans).where(eq(s.saas_plans.id, r.params.id)); });

  vendorRoute(app, 'GET', '/tenants', null, async () => (await vendorDb.select({ tenant: s.tenants, plan: s.saas_plans.name, locations: sql<number>`(select count(*) from locations l where l.tenant_id = ${s.tenants.id})::int`, registers: sql<number>`(select count(*) from registers r where r.tenant_id = ${s.tenants.id})::int`, users: sql<number>`(select count(*) from users u where u.tenant_id = ${s.tenants.id})::int` }).from(s.tenants).innerJoin(s.saas_plans, eq(s.saas_plans.id, s.tenants.plan_id)).orderBy(s.tenants.name)).map(({ tenant, ...x }) => ({ ...tenant, ...x })));
  vendorRoute(app, 'POST', '/tenants', createTenantSchema, (r) => createTenant(r.body));
  vendorRoute(app, 'PATCH', '/tenants/:id', updateTenantSchema, async (r) => {
    const { modules, branding, ...rest } = r.body; const [t] = await vendorDb.select().from(s.tenants).where(eq(s.tenants.id, r.params.id)); if (!t) throw notFound('Tenant');
    const [out] = await vendorDb.update(s.tenants).set({ ...rest, ...(modules ? { modules: { ...t.modules, ...modules } } : {}), ...(branding ? { branding: { ...t.branding, ...branding } } : {}) }).where(eq(s.tenants.id, t.id)).returning();
    await log(t.id, r.user, 'vendor_update', r.body); emitTenant(t.id, 'account', { status: out.account_status, modules: out.modules, branding: out.branding }); return out;
  });
  vendorRoute(app, 'POST', '/tenants/:id/status', tenantStatusSchema, async (r) => { const t = await setStatus(r.params.id, r.body.status, r.body.reason); await log(t.id, r.user, `account_${r.body.status}`, { reason: r.body.reason }); return t; });
  vendorRoute(app, 'POST', '/tenants/:id/lease', leaseSchema, async (r) => { const [t] = await vendorDb.update(s.tenants).set({ offline_lease_expires_at: new Date(r.body.offline_lease_expires_at), lease_version: sql`${s.tenants.lease_version} + 1` }).where(eq(s.tenants.id, r.params.id)).returning(); if (!t) throw notFound('Tenant'); await log(t.id, r.user, 'lease_changed', r.body); return t; });
  vendorRoute(app, 'POST', '/tenants/:id/invoice', null, async (r) => (await generateInvoice(r.params.id)).invoice);

  vendorRoute(app, 'GET', '/invoices', null, async () => (await vendorDb.select({ i: s.saas_invoices, tenant: s.tenants.name }).from(s.saas_invoices).innerJoin(s.tenants, eq(s.tenants.id, s.saas_invoices.tenant_id)).orderBy(desc(s.saas_invoices.created_at)).limit(500)).map(({ i, tenant }) => ({ ...i, tenant })));
  vendorRoute(app, 'POST', '/invoices/:id/paid', z.object({ reference: z.string().max(100).optional() }), async (r) => { const i = await markPaid(r.params.id, 'manual', r.body.reference); await log(i.tenant_id, r.user, 'invoice_paid', { number: i.number }); return i; });
  vendorRoute(app, 'POST', '/invoices/:id/void', null, async (r) => { const [i] = await vendorDb.update(s.saas_invoices).set({ status: 'void' }).where(sql`${s.saas_invoices.id} = ${r.params.id} and status = 'open'`).returning(); if (!i) throw badRequest('INVOICE_CLOSED', 'Only an open invoice can be voided.'); return i; });
  vendorRoute(app, 'POST', '/invoices/:id/stripe', null, (r) => stripeCheckout(r.params.id));
  vendorRoute(app, 'POST', '/billing/sweep', null, () => billingSweep());

  vendorRoute(app, 'GET', '/tickets', null, async () => (await vendorDb.select({ t: s.support_tickets, tenant: s.tenants.name }).from(s.support_tickets).innerJoin(s.tenants, eq(s.tenants.id, s.support_tickets.tenant_id)).orderBy(desc(s.support_tickets.updated_at)).limit(300)).map(({ t, tenant }) => ({ ...t, tenant })));
  vendorRoute(app, 'POST', '/tickets/:id/reply', z.object({ body: z.string().trim().max(5000).default(''), status: z.enum(['open', 'in_progress', 'closed']) }), async (r) => {
    const [t] = await vendorDb.select().from(s.support_tickets).where(eq(s.support_tickets.id, r.params.id)); if (!t) throw notFound('Ticket');
    const [out] = await vendorDb.update(s.support_tickets).set({ status: r.body.status, updated_at: new Date(), replies: r.body.body ? [...t.replies, { from: `Support: ${r.user.name}`, body: r.body.body, at: new Date().toISOString() }] : t.replies }).where(eq(s.support_tickets.id, t.id)).returning(); emitTenant(t.tenant_id, 'support', { id: t.id }); return out;
  });
  await app.register(async (sub) => {
    sub.removeAllContentTypeParsers(); sub.addContentTypeParser('*', { parseAs: 'buffer' }, (_q, b, done) => done(null, b));
    sub.post('/api/webhooks/stripe', async (req) => stripeWebhook(req.body as Buffer, String(req.headers['stripe-signature'] ?? '')));
  });
}
