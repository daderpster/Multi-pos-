import { eq } from 'drizzle-orm';
import { uuidv7, type PermissionSet } from '@pos/shared';
import { buildApp } from '../src/app.js';
import { vendorDb } from '../src/db/client.js';
import * as s from '../src/db/schema.js';
import { createTenant } from '../src/routes/vendor.js';

export type App = Awaited<ReturnType<typeof buildApp>>;
export const id = () => uuidv7();
export const makeApp = () => buildApp({ rateLimit: false });
export async function call(app: App, method: string, url: string, token?: string, payload?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method: method as 'GET', url: `/api${url}`, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  let body: any = r.body; try { body = JSON.parse(r.body); } catch { /* files */ } return { status: r.statusCode, body, headers: r.headers, raw: r.rawPayload };
}
export async function signIn(app: App, email: string, password: string): Promise<string> { const r = await call(app, 'POST', '/auth/login', undefined, { email, password }); if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.body)}`); return r.body.access_token; }
export const vendorToken = (app: App) => signIn(app, 'vendor@posplatform.local', 'VendorAdmin123!');

/** A fresh, isolated business per test file, so files can run in parallel. */
export async function business(app: App, o: { mode?: 'retail' | 'full_service' | 'qsr'; currency?: string; secondary?: { code: string; rate: number; rounding: string }[]; settings?: object; rounding?: string; tax?: object | null } = {}) {
  const slug = `t-${id().slice(-12)}`; const [plan] = await vendorDb.select().from(s.saas_plans).where(eq(s.saas_plans.name, 'Enterprise Hospitality'));
  const t = await createTenant({ name: `Biz ${slug}`, slug, plan_id: plan.id, billing_method: 'manual', primary_currency: o.currency ?? 'USD', operating_mode: o.mode ?? 'retail', admin_email: `admin@${slug}.test`, admin_name: 'Ada Admin', admin_password: 'Password123!' });
  const admin = await signIn(app, `admin@${slug}.test`, 'Password123!'); const loc = t.location.id; const ok = async (m: string, u: string, b?: unknown, tk = admin) => { const r = await call(app, m, u, tk, b); if (r.status >= 300) throw new Error(`${m} ${u} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  await ok('PUT', `/locations/${loc}`, { name: 'Shop', operating_mode: o.mode ?? 'retail', primary_currency: o.currency ?? 'USD', primary_rounding: o.rounding ?? 'exact', secondary_currencies: o.secondary ?? [{ code: 'XCG', rate: 1.79, rounding: 'nickel' }], settings: o.settings ?? {} });
  if (o.tax !== null) await ok('POST', '/tax-rules', { location_id: loc, name: 'OB', rate: 10, mode: 'exclusive', ...(o.tax ?? {}) }); const reg = await ok('POST', '/registers', { location_id: loc, name: 'R1' });
  let pin = 1000; const staff = async (role: string, extra: object = {}) => { const email = `${role.replace(/\W/g, '').toLowerCase()}${++pin}@${slug}.test`; const rid = t.roles.find((r) => r.name === role)!.id; const u = await ok('POST', '/users', { name: `${role} ${pin}`, email, role_id: rid, password: 'Password123!', pin: String(pin), ...extra }); return { id: u.id as string, pin: String(pin), token: await signIn(app, email, 'Password123!'), email }; };
  const product = (name: string, price: number, qty = 100, extra: object = {}) => ok('POST', '/products', { name, sku: `${name.replace(/\W/g, '')}-${id().slice(-6)}`, price, cost: Math.round(price / 2), ...(qty ? { initial_qty: qty, location_id: loc } : {}), ...extra });
  const sale = (lines: { product_id: string; qty: number; [k: string]: unknown }[], payments: { method: string; amount: number; currency?: string; [k: string]: unknown }[], extra: object = {}) => ({ id: id(), register_id: reg.id, lines: lines.map((l) => ({ id: id(), ...l })), payments: payments.map((p) => ({ id: id(), currency: o.currency ?? 'USD', ...p })), ...extra });
  const stock = async (pid: string, at = loc) => (await ok('GET', `/products?location_id=${at}`)).find((p: { id: string }) => p.id === pid).qty as number;
  const custom = async (permissions: PermissionSet) => { const r = await ok('POST', '/roles', { name: `Role ${++pin}`, permissions }); t.roles.push(r); return staff(r.name); };
  return { ...t, slug, admin, loc, reg: reg.id as string, ok, staff, custom, product, sale, stock, call: (m: string, u: string, tk: string, b?: unknown) => call(app, m, u, tk, b) };
}
export type Biz = Awaited<ReturnType<typeof business>>;
/** Cashier asks, supervisor approves with a PIN; returns the approval id. */
export async function approve(b: Biz, cashier: string, pin: string, refusal: { action: string; subject_id: string; context: object }) { const a = await b.ok('POST', '/approvals', { action: refusal.action, location_id: b.loc, register_id: b.reg, subject_id: refusal.subject_id, reason: 'test reason', context: refusal.context }, cashier); await b.ok('POST', `/approvals/${a.id}/pin`, { pin }, cashier); return a.id as string; }
