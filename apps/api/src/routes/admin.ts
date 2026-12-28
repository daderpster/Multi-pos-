import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { EDITIONS, allowsMode, APPROVAL_ACTIONS, MODULE_KEYS, PERMISSION_KEYS, approvalRequestSchema, can, locationSchema, locationSettingsSchema, onboardingSchema, pinSchema, registerSchema, roleSchema, supportTicketSchema, taxRuleSchema, userSchema, zId, type PermissionSet } from '@pos/shared';
import * as s from '../db/schema.js';
import { hashPassword, hashPin, randomToken, sha256 } from '../lib/crypto.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { emitManagers, emitTenant, emitVendor } from '../lib/realtime.js';
import { verifyPin, type Auth } from '../services/auth.js';
import { assertLocation, getLocation } from '../services/common.js';
import { edition } from '../services/install.js';

const APPROVAL_MINUTES = 10;
/** Stops someone handing out rights they do not have themselves. */
export function assertGrantable(c: Ctx, p: PermissionSet) {
  if (c.auth.role.is_super_admin) return;
  const extra = PERMISSION_KEYS.filter((k) => p[k] && !c.has(k)); if (extra.length || (p.max_discount_pct ?? 0) > (c.auth.permissions.max_discount_pct ?? 0)) throw forbidden('ESCALATION', 'You cannot grant permissions you do not hold.', { extra });
}
const assertMode = (mode: string) => { const e = edition(); if (!allowsMode(e, mode)) throw badRequest('OTHER_EDITION', `This PC has the ${EDITIONS[e!].name} version. Install the other version on the PC of that business, then link the two.`); };
const safeUser = ({ password_hash: _p, pin_hash, failed_logins: _f, hourly_rate: _r, ...u }: typeof s.users.$inferSelect) => ({ ...u, has_pin: !!pin_hash });

async function decide(c: Ctx, id: string, by: Extract<Auth, { kind: 'tenant' }>, approve: boolean, via: 'pin' | 'remote') {
  const [a] = await c.tx.select().from(s.approval_requests).where(eq(s.approval_requests.id, id)).for('update'); if (!a) throw notFound('Approval request');
  if (a.status !== 'pending') throw conflict('ALREADY_DECIDED', `This request was already ${a.status}.`); if (a.expires_at < new Date()) throw conflict('APPROVAL_EXPIRED', 'This request has expired. Ask again.');
  if (a.requested_by === by.user.id) throw forbidden('SELF_APPROVAL', 'You cannot approve your own request.');
  if (!by.role.is_super_admin && by.user.location_ids.length && !by.user.location_ids.includes(a.location_id)) throw forbidden('LOCATION_FORBIDDEN', 'You are not assigned to that location.');
  const need = APPROVAL_ACTIONS[a.action as keyof typeof APPROVAL_ACTIONS]; if (!can(by.permissions, need)) throw forbidden('FORBIDDEN', 'Your role cannot approve this action.', { needs: [need] });
  if (approve && a.action === 'discount_over_limit' && Number(a.context.discount_pct) > (by.permissions.max_discount_pct ?? 0)) throw forbidden('ABOVE_LIMIT', `Your own limit is ${by.permissions.max_discount_pct ?? 0}%.`);
  const [out] = await c.tx.update(s.approval_requests).set({ status: approve ? 'approved' : 'denied', decided_by: by.user.id, decided_via: via, decided_at: new Date() }).where(eq(s.approval_requests.id, id)).returning();
  await audit(c, approve ? 'approval_granted' : 'approval_denied', { entity: a.action, entity_id: a.subject_id ?? undefined, location_id: a.location_id, register_id: a.register_id, approved_by: by.user.id, severity: 'warning', detail: { reason: a.reason, requested_by: a.requested_by_name, decided_by: by.user.name, via, context: a.context } });
  c.after(() => emitTenant(c.tenantId, 'approval_decided', { id, status: out.status, by: by.user.name })); return out;
}

export async function adminRoutes(app: FastifyInstance) {
  /* roles and users */
  tenantRoute(app, 'GET', '/roles', { perm: ['can_manage_users', 'can_manage_settings'] }, (c) => c.tx.select().from(s.roles).where(isNull(s.roles.archived_at)).orderBy(desc(s.roles.is_super_admin), asc(s.roles.name)));
  const cleanRole = (c: Ctx, b: z.output<typeof roleSchema>) => { if (b.permissions.can_permanent_delete) throw badRequest('DELETE_IS_PER_USER', 'Permanent deletion is granted per user by the Super Admin, not through a role.'); assertGrantable(c, b.permissions); return b; };
  tenantRoute(app, 'POST', '/roles', { perm: 'can_manage_users', body: roleSchema }, async (c, r) => { const b = cleanRole(c, r.body); const [x] = await c.tx.insert(s.roles).values({ ...b, tenant_id: c.tenantId }).returning(); await audit(c, 'role_created', { entity: 'role', entity_id: x.id, detail: { name: x.name } }); return x; });
  tenantRoute(app, 'PUT', '/roles/:id', { perm: 'can_manage_users', body: roleSchema }, async (c, r) => {
    const [old] = await c.tx.select().from(s.roles).where(eq(s.roles.id, r.params.id)); if (!old) throw notFound('Role'); if (old.is_super_admin) throw forbidden('SUPER_ADMIN_LOCKED', 'The Super Admin role cannot be edited.');
    if (old.id === c.auth.role.id) throw forbidden('OWN_ROLE', 'You cannot edit your own role.'); assertGrantable(c, old.permissions);
    const [x] = await c.tx.update(s.roles).set(cleanRole(c, r.body)).where(eq(s.roles.id, old.id)).returning(); await audit(c, 'role_updated', { entity: 'role', entity_id: x.id, severity: 'warning', detail: { before: old.permissions, after: x.permissions } }); return x;
  });
  tenantRoute(app, 'POST', '/roles/:id/archive', { perm: 'can_manage_users' }, async (c, r) => { const [u] = await c.tx.select({ id: s.users.id }).from(s.users).where(and(eq(s.users.role_id, r.params.id), eq(s.users.is_active, true))).limit(1); if (u) throw conflict('ROLE_IN_USE', 'Move its users to another role first.'); const [x] = await c.tx.update(s.roles).set({ archived_at: new Date() }).where(and(eq(s.roles.id, r.params.id), eq(s.roles.is_super_admin, false))).returning(); if (!x) throw notFound('Role'); return x; });
  tenantRoute(app, 'GET', '/users', { perm: ['can_manage_users', 'can_view_reports', 'can_manage_settings'] }, async (c) => (await c.tx.select().from(s.users).orderBy(asc(s.users.name))).map(safeUser));
  tenantRoute(app, 'GET', '/staff', {}, (c) => c.tx.select({ id: s.users.id, name: s.users.name, discount: s.users.employee_discount_pct }).from(s.users).where(eq(s.users.is_active, true)).orderBy(asc(s.users.name)));
  const userValues = async (c: Ctx, b: Partial<z.output<typeof userSchema>>) => {
    const { password, pin, ...rest } = b;
    if (b.role_id) { const [role] = await c.tx.select().from(s.roles).where(eq(s.roles.id, b.role_id)); if (!role) throw notFound('Role'); if (role.is_super_admin && !c.auth.role.is_super_admin) throw forbidden('ESCALATION', 'Only a Super Admin can assign the Super Admin role.'); assertGrantable(c, role.permissions); }
    for (const l of b.location_ids ?? []) { const [x] = await c.tx.select({ id: s.locations.id }).from(s.locations).where(eq(s.locations.id, l)); if (!x) throw notFound('Location'); }
    return { ...rest, ...(rest.email ? { email: rest.email.toLowerCase() } : {}), ...(password ? { password_hash: await hashPassword(password) } : {}), ...(pin ? { pin_hash: hashPin(c.tenantId, pin) } : {}) };
  };
  tenantRoute(app, 'POST', '/users', { perm: 'can_manage_users', body: userSchema }, async (c, r) => { const v = await userValues(c, r.body); const [x] = await c.tx.insert(s.users).values({ ...v, email: v.email!, name: v.name!, tenant_id: c.tenantId }).returning(); await audit(c, 'user_created', { entity: 'user', entity_id: x.id, detail: { name: x.name } }); return safeUser(x); });
  tenantRoute(app, 'PATCH', '/users/:id', { perm: 'can_manage_users', body: userSchema.partial() }, async (c, r) => {
    // zod fills defaults even on partial(), so keep only what was actually sent.
    const sent = Object.fromEntries(Object.entries(r.body).filter(([k]) => k in ((r.req.body as object) ?? {}))) as typeof r.body;
    const [old] = await c.tx.select({ u: s.users, role: s.roles }).from(s.users).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(eq(s.users.id, r.params.id)); if (!old) throw notFound('User');
    if (old.role.is_super_admin && !c.auth.role.is_super_admin) throw forbidden('ESCALATION', 'Only a Super Admin can edit a Super Admin.'); assertGrantable(c, old.role.is_super_admin ? {} : old.role.permissions);
    const v = await userValues(c, sent);
    if (old.role.is_super_admin && (sent.is_active === false || (sent.role_id && sent.role_id !== old.role.id))) { const [n] = await c.tx.select({ n: sql<number>`count(*)::int` }).from(s.users).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(and(eq(s.roles.is_super_admin, true), eq(s.users.is_active, true))); if (n.n <= 1) throw conflict('LAST_SUPER_ADMIN', 'This is the last active Super Admin.'); }
    const [x] = await c.tx.update(s.users).set(v).where(eq(s.users.id, old.u.id)).returning(); await audit(c, 'user_updated', { entity: 'user', entity_id: x.id, severity: 'warning', detail: { fields: Object.keys(sent) } }); return safeUser(x);
  });
  tenantRoute(app, 'POST', '/users/:id/permanent-delete', { body: z.object({ allow: z.boolean() }) }, async (c, r) => {
    if (!c.auth.role.is_super_admin) throw forbidden('SUPER_ADMIN_ONLY', 'Only the Tenant Super Admin can grant or revoke permanent deletion.');
    const [x] = await c.tx.update(s.users).set({ can_permanent_delete: r.body.allow }).where(eq(s.users.id, r.params.id)).returning(); if (!x) throw notFound('User'); await audit(c, r.body.allow ? 'delete_right_granted' : 'delete_right_revoked', { entity: 'user', entity_id: x.id, severity: 'critical', detail: { name: x.name } }); return safeUser(x);
  });
  tenantRoute(app, 'DELETE', '/users/:id', {}, async (c, r) => { if (r.params.id === c.user.id) throw badRequest('SELF_DELETE', 'You cannot delete yourself.'); const [t] = await c.tx.select({ sa: s.roles.is_super_admin }).from(s.users).innerJoin(s.roles, eq(s.roles.id, s.users.role_id)).where(eq(s.users.id, r.params.id)); if (!t) throw notFound('User'); if (t.sa && !c.auth.role.is_super_admin) throw forbidden('ESCALATION', 'Only a Super Admin can delete a Super Admin.'); await c.tx.delete(s.users).where(eq(s.users.id, r.params.id)); await audit(c, 'user_deleted', { entity: 'user', entity_id: r.params.id, severity: 'critical' }); });

  /* locations, registers, taxes */
  tenantRoute(app, 'GET', '/locations', {}, async (c) => { const mine = c.user.location_ids; const all = await c.tx.select().from(s.locations).where(isNull(s.locations.archived_at)).orderBy(asc(s.locations.name)); const regs = await c.tx.select().from(s.registers).where(isNull(s.registers.archived_at)).orderBy(asc(s.registers.name)); return all.filter((l) => c.auth.role.is_super_admin || !mine.length || mine.includes(l.id)).map((l) => ({ ...l, settings: locationSettingsSchema.parse(l.settings), registers: regs.filter((g) => g.location_id === l.id).map(({ device_token_hash, ...g }) => ({ ...g, paired: !!device_token_hash })) })); });
  tenantRoute(app, 'POST', '/locations', { perm: 'can_manage_settings', body: locationSchema }, async (c, r) => { assertMode(r.body.operating_mode); return (await c.tx.insert(s.locations).values({ ...r.body, tenant_id: c.tenantId }).returning())[0]; });
  tenantRoute(app, 'PUT', '/locations/:id', { perm: 'can_manage_settings', body: locationSchema }, async (c, r) => {
    const old = await getLocation(c, r.params.id); if (r.body.operating_mode !== old.operating_mode) assertMode(r.body.operating_mode); if (old.primary_currency !== r.body.primary_currency) { const [x] = await c.tx.select({ id: s.sales_transactions.id }).from(s.sales_transactions).where(eq(s.sales_transactions.location_id, old.id)).limit(1); if (x) throw conflict('CURRENCY_LOCKED', 'The primary currency cannot change once sales exist.'); }
    if (r.body.secondary_currencies.some((x) => x.code === r.body.primary_currency)) throw badRequest('CURRENCY_DUPLICATE', 'A secondary currency cannot match the primary one.');
    const [x] = await c.tx.update(s.locations).set({ ...r.body, settings: { ...old.settings, ...r.body.settings } }).where(eq(s.locations.id, old.id)).returning(); await audit(c, 'location_updated', { entity: 'location', entity_id: x.id, location_id: x.id, detail: { rates: x.secondary_currencies } }); c.after(() => emitTenant(c.tenantId, 'catalog', { location_id: x.id })); return x;
  });
  /** Pulls a live rate from the ECB-based Frankfurter service. Pegged currencies it does not carry use their official peg. */
  tenantRoute(app, 'POST', '/locations/:id/refresh-rates', { perm: 'can_manage_settings' }, async (c, r) => {
    const loc = await getLocation(c, r.params.id); const PEG: Record<string, number> = { XCG: 1.79, ANG: 1.79, AWG: 1.79 };
    const usdPer = async (code: string): Promise<number> => { if (code === 'USD') return 1; if (PEG[code]) return PEG[code]; const res = await fetch(`https://api.frankfurter.dev/v1/latest?base=USD&symbols=${code}`, { signal: AbortSignal.timeout(5000) }).catch(() => null); const v = res?.ok ? ((await res.json()) as { rates?: Record<string, number> }).rates?.[code] : undefined; if (!v || !(v > 0)) throw new AppError(502, 'RATE_UNAVAILABLE', `No live rate for ${code} right now. The current rate was kept.`); return v; };
    const base = await usdPer(loc.primary_currency); const next = []; for (const x of loc.secondary_currencies) next.push(x.rate_mode === 'live' ? { ...x, rate: Math.round(((await usdPer(x.code)) / base) * 1e6) / 1e6 } : x);
    const [out] = await c.tx.update(s.locations).set({ secondary_currencies: next }).where(eq(s.locations.id, loc.id)).returning(); return out;
  });
  tenantRoute(app, 'POST', '/registers', { perm: 'can_manage_settings', body: registerSchema }, async (c, r) => { await getLocation(c, r.body.location_id); if (r.body.is_lan_hub) await c.tx.update(s.registers).set({ is_lan_hub: false }).where(eq(s.registers.location_id, r.body.location_id)); return (await c.tx.insert(s.registers).values({ ...r.body, tenant_id: c.tenantId }).returning())[0]; });
  tenantRoute(app, 'PATCH', '/registers/:id', { perm: 'can_manage_settings', body: z.object({ name: z.string().min(1).max(100), is_lan_hub: z.boolean(), hub_url: z.union([z.string().regex(/^http:\/\/[\w.-]+:\d{2,5}$/), z.literal('')]), archived: z.boolean() }).partial() }, async (c, r) => {
    const [g] = await c.tx.select().from(s.registers).where(eq(s.registers.id, r.params.id)); if (!g) throw notFound('Register'); if (r.body.is_lan_hub) await c.tx.update(s.registers).set({ is_lan_hub: false }).where(eq(s.registers.location_id, g.location_id));
    const { archived, ...v } = r.body; const [{ device_token_hash: _d, ...x }] = await c.tx.update(s.registers).set({ ...v, ...(archived === undefined ? {} : { archived_at: archived ? new Date() : null }) }).where(eq(s.registers.id, g.id)).returning(); return x;
  });
  /** One-time pairing secret for the Tray Agent on this register's PC. Pairing again replaces it. */
  tenantRoute(app, 'POST', '/registers/:id/pair', { perm: 'can_manage_settings' }, async (c, r) => { const token = randomToken(); const [g] = await c.tx.update(s.registers).set({ device_token_hash: sha256(token) }).where(eq(s.registers.id, r.params.id)).returning(); if (!g) throw notFound('Register'); await audit(c, 'register_paired', { entity: 'register', entity_id: g.id, location_id: g.location_id, register_id: g.id, severity: 'warning' }); return { register_id: g.id, device_token: `${c.tenantId}.${g.id}.${token}` }; });
  tenantRoute(app, 'GET', '/tax-rules', {}, (c) => c.tx.select().from(s.tax_rules).where(isNull(s.tax_rules.archived_at)).orderBy(asc(s.tax_rules.priority)));
  tenantRoute(app, 'POST', '/tax-rules', { perm: 'can_manage_settings', body: taxRuleSchema }, async (c, r) => { assertLocation(c, r.body.location_id); return (await c.tx.insert(s.tax_rules).values({ ...r.body, tenant_id: c.tenantId }).returning())[0]; });
  tenantRoute(app, 'POST', '/tax-rules/:id/archive', { perm: 'can_manage_settings' }, async (c, r) => { const [x] = await c.tx.update(s.tax_rules).set({ archived_at: new Date() }).where(eq(s.tax_rules.id, r.params.id)).returning(); if (!x) throw notFound('Tax rule'); return x; });
  tenantRoute(app, 'PUT', '/loyalty', { perm: 'can_manage_settings', body: z.object({ mode: z.enum(['off', 'points', 'vip_discount', 'punch_card']), points_per_unit: z.number().min(0).max(1000), point_value: z.number().int().min(1).max(10000), vip_tiers: z.array(z.object({ name: z.string().min(1).max(40), min_spend: z.number().int().min(0), discount_pct: z.number().min(0).max(100) })).max(10), punches_required: z.number().int().min(1).max(100), punch_category_id: zId.nullish() }) }, async (c, r) => { await c.tx.update(s.tenants).set({ loyalty: r.body }).where(eq(s.tenants.id, c.tenantId)); return r.body; });

  /* onboarding */
  tenantRoute(app, 'POST', '/onboarding', { perm: 'can_manage_settings', body: onboardingSchema }, async (c, r) => {
    const b = r.body; assertMode(b.location.operating_mode); const loc = await getLocation(c, b.location_id); if (b.location.secondary_currencies.some((x) => x.code === b.location.primary_currency)) throw badRequest('CURRENCY_DUPLICATE', 'A secondary currency cannot match the primary one.');
    if (b.pin) await c.tx.update(s.users).set({ pin_hash: hashPin(c.tenantId, b.pin) }).where(eq(s.users.id, c.user.id));
    else if (b.location.settings.accountability === 'shared_pin' && !(await c.tx.select({ p: s.users.pin_hash }).from(s.users).where(eq(s.users.id, c.user.id)))[0]?.p) throw badRequest('PIN_REQUIRED', 'Choose a four-digit PIN for yourself, or choose to work without PINs.');
    const defaults = b.location.operating_mode === 'full_service' ? { require_table: true, auto_gratuity_pct: 15 } : {};
    await c.tx.update(s.locations).set({ ...b.location, settings: { ...loc.settings, ...defaults, ...b.location.settings }, onboarded_at: new Date() }).where(eq(s.locations.id, loc.id));
    await c.tx.update(s.tax_rules).set({ archived_at: new Date() }).where(and(eq(s.tax_rules.location_id, loc.id), isNull(s.tax_rules.archived_at)));
    if (b.taxes.length) await c.tx.insert(s.tax_rules).values(b.taxes.map((t) => ({ ...t, tenant_id: c.tenantId, location_id: loc.id })));
    const have = new Set((await c.tx.select().from(s.registers).where(eq(s.registers.location_id, loc.id))).map((g) => g.name)); const add = b.registers.filter((n) => !have.has(n));
    if (add.length) await c.tx.insert(s.registers).values(add.map((name, i) => ({ name, tenant_id: c.tenantId, location_id: loc.id, is_lan_hub: !have.size && i === 0 })));
    // A client may switch off what its plan includes, but cannot switch on what it does not.
    const modules = { ...c.auth.tenant.modules }; for (const k of MODULE_KEYS) if (b.modules[k] === false) modules[k] = false;
    await c.tx.update(s.tenants).set({ onboarded_at: new Date(), modules }).where(eq(s.tenants.id, c.tenantId)); await audit(c, 'onboarding_completed', { location_id: loc.id, detail: { mode: b.location.operating_mode } }); return { ok: true, modules };
  });

  /* approvals: cashier asks, supervisor answers by PIN at the register or remotely */
  tenantRoute(app, 'POST', '/approvals', { body: approvalRequestSchema }, async (c, r) => { assertLocation(c, r.body.location_id); const [a] = await c.tx.insert(s.approval_requests).values({ ...r.body, tenant_id: c.tenantId, requested_by: c.user.id, requested_by_name: c.user.name, expires_at: new Date(Date.now() + APPROVAL_MINUTES * 60_000) }).returning(); c.after(() => emitManagers(c.tenantId, 'approval_requested', a)); return a; });
  tenantRoute(app, 'GET', '/approvals', {}, (c) => c.tx.select().from(s.approval_requests).where(and(eq(s.approval_requests.status, 'pending'), gt(s.approval_requests.expires_at, new Date()))).orderBy(asc(s.approval_requests.created_at)));
  tenantRoute(app, 'GET', '/approvals/:id', {}, async (c, r) => { const [a] = await c.tx.select().from(s.approval_requests).where(eq(s.approval_requests.id, r.params.id)); if (!a) throw notFound('Approval request'); return a; });
  tenantRoute(app, 'POST', '/approvals/:id/pin', { body: pinSchema }, async (c, r) => decide(c, r.params.id, await verifyPin(c.tenantId, r.body.pin, `${c.user.id}:${c.ip}`), true, 'pin'));
  tenantRoute(app, 'POST', '/approvals/:id/decide', { body: z.object({ approve: z.boolean() }) }, (c, r) => decide(c, r.params.id, c.auth, r.body.approve, 'remote'));

  tenantRoute(app, 'GET', '/alerts', { perm: ['can_view_reports', 'can_manage_inventory'] }, (c) => c.tx.select().from(s.manager_alerts).where(isNull(s.manager_alerts.resolved_at)).orderBy(desc(s.manager_alerts.created_at)).limit(100));
  tenantRoute(app, 'POST', '/alerts/:id/resolve', { perm: ['can_view_reports', 'can_manage_inventory'] }, async (c, r) => { const [a] = await c.tx.update(s.manager_alerts).set({ resolved_at: new Date(), resolved_by: c.user.id }).where(eq(s.manager_alerts.id, r.params.id)).returning(); if (!a) throw notFound('Alert'); return a; });
  tenantRoute(app, 'GET', '/audit-log', { perm: 'can_manage_users' }, (c) => c.tx.select().from(s.security_audit_logs).orderBy(desc(s.security_audit_logs.created_at)).limit(300));

  /* support */
  tenantRoute(app, 'GET', '/support', {}, (c) => c.tx.select().from(s.support_tickets).orderBy(desc(s.support_tickets.updated_at)).limit(100));
  tenantRoute(app, 'POST', '/support', { body: supportTicketSchema, bodyLimit: 4 * 1024 * 1024 }, async (c, r) => { const [t] = await c.tx.insert(s.support_tickets).values({ ...r.body, tenant_id: c.tenantId, user_id: c.user.id, user_name: c.user.name }).returning(); c.after(() => emitVendor('ticket', { id: t.id, subject: t.subject })); return t; });
  tenantRoute(app, 'POST', '/support/:id/reply', { body: z.object({ body: z.string().trim().min(1).max(5000) }) }, async (c, r) => { const [t] = await c.tx.select().from(s.support_tickets).where(eq(s.support_tickets.id, r.params.id)); if (!t) throw notFound('Ticket'); const [x] = await c.tx.update(s.support_tickets).set({ status: 'open', updated_at: new Date(), replies: [...t.replies, { from: c.user.name, body: r.body.body, at: new Date().toISOString() }] }).where(eq(s.support_tickets.id, t.id)).returning(); return x; });
  tenantRoute(app, 'GET', '/billing', { perm: 'can_manage_settings' }, (c) => c.tx.select().from(s.saas_invoices).orderBy(desc(s.saas_invoices.created_at)).limit(50));
}
