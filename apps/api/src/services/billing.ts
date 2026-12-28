import { and, eq, isNull, lt, ne, sql } from 'drizzle-orm';
import Stripe from 'stripe';
import { formatMoney } from '@pos/shared';
import { vendorDb } from '../db/client.js';
import * as s from '../db/schema.js';
import { env } from '../lib/env.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { emitVendor, kickTenant } from '../lib/realtime.js';

export const stripe = env.STRIPE_SECRET_KEY ? new Stripe(env.STRIPE_SECRET_KEY) : null;
export const GRACE_DAYS = 7;
const addPeriod = (d: Date, cycle: string) => { const x = new Date(d); const day = x.getUTCDate(); x.setUTCDate(1); if (cycle === 'yearly') x.setUTCFullYear(x.getUTCFullYear() + 1); else x.setUTCMonth(x.getUTCMonth() + 1); x.setUTCDate(Math.min(day, new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate())); return x; };

async function usage(tenant_id: string) {
  const [l] = await vendorDb.select({ n: sql<number>`count(*)::int` }).from(s.locations).where(and(eq(s.locations.tenant_id, tenant_id), isNull(s.locations.archived_at)));
  const [r] = await vendorDb.select({ n: sql<number>`count(*)::int` }).from(s.registers).where(and(eq(s.registers.tenant_id, tenant_id), isNull(s.registers.archived_at)));
  return { locations: l.n, registers: r.n };
}
export async function quote(tenant_id: string) {
  const [t] = await vendorDb.select({ t: s.tenants, p: s.saas_plans }).from(s.tenants).innerJoin(s.saas_plans, eq(s.saas_plans.id, s.tenants.plan_id)).where(eq(s.tenants.id, tenant_id)); if (!t) throw notFound('Tenant');
  const u = await usage(tenant_id);
  const items = [{ label: `${t.p.name} (${t.p.billing_cycle})`, qty: 1, unit: t.p.base_price, amount: t.p.base_price }, { label: 'Locations', qty: u.locations, unit: t.p.price_per_location, amount: u.locations * t.p.price_per_location }, { label: 'Registers', qty: u.registers, unit: t.p.price_per_register, amount: u.registers * t.p.price_per_register }];
  return { tenant: t.t, plan: t.p, usage: u, items, amount: items.reduce((a, i) => a + i.amount, 0) };
}
/** One invoice per tenant and period; calling it again returns the existing one. */
export async function generateInvoice(tenant_id: string) {
  const q = await quote(tenant_id); const start = q.tenant.subscription_ends_at; const end = addPeriod(start, q.plan.billing_cycle);
  const number = `INV-${start.toISOString().slice(0, 10).replaceAll('-', '')}-${tenant_id.slice(-6).toUpperCase()}`;
  const [made] = await vendorDb.insert(s.saas_invoices).values({ tenant_id, number, period_start: start, period_end: end, currency: q.plan.currency, amount: q.amount, line_items: q.items, due_at: start }).onConflictDoNothing().returning();
  const inv = made ?? (await vendorDb.select().from(s.saas_invoices).where(and(eq(s.saas_invoices.tenant_id, tenant_id), eq(s.saas_invoices.period_start, start))))[0];
  if (!inv) throw conflict('INVOICE_CONFLICT', 'An invoice with this number already exists.');
  return { invoice: inv, created: !!made };
}
/** Paying extends the subscription and lease from the later of today and the current end, and lifts a billing suspension. */
export async function markPaid(id: string, via: 'manual' | 'stripe', reference?: string) {
  return vendorDb.transaction(async (tx) => {
    const [inv] = await tx.select().from(s.saas_invoices).where(eq(s.saas_invoices.id, id)).for('update'); if (!inv) throw notFound('Invoice');
    if (inv.status === 'paid') return inv; if (inv.status === 'void') throw badRequest('INVOICE_VOID', 'A void invoice cannot be paid.');
    const [paid] = await tx.update(s.saas_invoices).set({ status: 'paid', paid_at: new Date(), paid_via: via, payment_reference: reference }).where(eq(s.saas_invoices.id, id)).returning();
    const [t] = await tx.select().from(s.tenants).where(eq(s.tenants.id, inv.tenant_id)).for('update');
    const ends = new Date(Math.max(inv.period_end.getTime(), t.subscription_ends_at.getTime()));
    const reopen = t.account_status !== 'suspended' || t.status_reason === 'billing';
    await tx.update(s.tenants).set({ subscription_ends_at: ends, ...(reopen ? { account_status: 'active', status_reason: null, offline_lease_expires_at: new Date(ends.getTime() + GRACE_DAYS * 864e5), lease_version: t.lease_version + 1 } : {}) }).where(eq(s.tenants.id, t.id));
    return paid;
  });
}
export async function setStatus(id: string, status: 'active' | 'grace_period' | 'suspended', reason?: string) {
  const [t] = await vendorDb.select().from(s.tenants).where(eq(s.tenants.id, id)); if (!t) throw notFound('Tenant');
  const now = new Date(); const lease = status === 'suspended' ? now : new Date(Math.max(t.subscription_ends_at.getTime() + GRACE_DAYS * 864e5, now.getTime() + GRACE_DAYS * 864e5));
  const [out] = await vendorDb.update(s.tenants).set({ account_status: status, status_reason: reason ?? null, offline_lease_expires_at: lease, lease_version: t.lease_version + 1 }).where(eq(s.tenants.id, id)).returning();
  if (status === 'suspended') kickTenant(id, 'suspended'); emitVendor('tenant', { id, status }); return out;
}
/** Daily job: invoice ahead of renewal, then active → grace period → suspended as the unpaid period runs out. */
export async function billingSweep(now = new Date()) {
  const out = { invoiced: 0, grace: 0, suspended: 0 };
  for (const t of await vendorDb.select().from(s.tenants).where(ne(s.tenants.account_status, 'suspended'))) {
    const left = (t.subscription_ends_at.getTime() - now.getTime()) / 864e5;
    if (left <= 7 && (await generateInvoice(t.id)).created) out.invoiced++;
    if (left <= -GRACE_DAYS) { await setStatus(t.id, 'suspended', 'billing'); out.suspended++; } else if (left <= 0 && t.account_status === 'active') { await setStatus(t.id, 'grace_period', 'billing'); out.grace++; }
  }
  await vendorDb.delete(s.refresh_tokens).where(lt(s.refresh_tokens.expires_at, now)); return out;
}
export async function stripeCheckout(id: string) {
  if (!stripe) throw new AppError(503, 'STRIPE_NOT_CONFIGURED', 'Set STRIPE_SECRET_KEY to take card payments. You can still mark invoices as paid.');
  const [inv] = await vendorDb.select().from(s.saas_invoices).where(eq(s.saas_invoices.id, id)); if (!inv) throw notFound('Invoice'); if (inv.status !== 'open') throw badRequest('INVOICE_CLOSED', `This invoice is ${inv.status}.`);
  const ses = await stripe.checkout.sessions.create({ mode: 'payment', client_reference_id: inv.id, line_items: [{ quantity: 1, price_data: { currency: inv.currency.toLowerCase(), unit_amount: inv.amount, product_data: { name: `Subscription ${inv.number} (${formatMoney(inv.amount, inv.currency)})` } } }], success_url: `${env.WEB_ORIGIN}/?paid=1`, cancel_url: `${env.WEB_ORIGIN}/` }, { idempotencyKey: `inv-${inv.id}` });
  await vendorDb.update(s.saas_invoices).set({ stripe_session_id: ses.id }).where(eq(s.saas_invoices.id, id)); return { url: ses.url };
}
export async function stripeWebhook(raw: Buffer, sig: string, secret = env.STRIPE_WEBHOOK_SECRET) {
  if (!secret) throw new AppError(503, 'STRIPE_NOT_CONFIGURED', 'Stripe webhooks are not configured.');
  let ev: Stripe.Event; try { ev = (stripe ?? new Stripe('sk_test_unused')).webhooks.constructEvent(raw, sig, secret); } catch { throw badRequest('BAD_SIGNATURE', 'Invalid Stripe signature.'); }
  if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') { const o = ev.data.object; if (o.payment_status === 'paid' && o.client_reference_id) await markPaid(o.client_reference_id, 'stripe', String(o.payment_intent ?? o.id)); }
  return { received: true };
}
