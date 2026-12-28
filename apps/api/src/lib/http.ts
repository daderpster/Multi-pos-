import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { can, MODULES, PERMISSIONS, uuidv7, type ModuleKey, type PermissionKey } from '@pos/shared';
import { withTenant, type Tx } from '../db/client.js';
import * as s from '../db/schema.js';
import { authenticate, type Auth } from '../services/auth.js';
import { AppError, forbidden } from './errors.js';

export type TenantAuth = Extract<Auth, { kind: 'tenant' }>;
declare module 'fastify' { interface FastifyRequest { auth: Auth | null } }

/** Everything a service needs: the RLS-pinned transaction, who is acting, and work to run only after commit. */
export interface Ctx { tx: Tx; tenantId: string; auth: TenantAuth; user: TenantAuth['user']; ip: string; after: (fn: () => void | Promise<void>) => void; has: (p: PermissionKey) => boolean }

export function bearer(req: FastifyRequest) { const h = req.headers.authorization; if (!h?.startsWith('Bearer ')) throw new AppError(401, 'UNAUTHORIZED', 'Please sign in.'); return h.slice(7); }

export async function runAs<T>(auth: TenantAuth, ip: string, fn: (c: Ctx) => Promise<T>): Promise<T> {
  const after: (() => void | Promise<void>)[] = [];
  const out = await withTenant(auth.tenant.id, (tx) => fn({ tx, tenantId: auth.tenant.id, auth, user: auth.user, ip, after: (f) => after.push(f), has: (p) => can(auth.permissions, p) }));
  for (const f of after) await f();
  return out;
}
/** Written in its own transaction so refused attempts are recorded even though the request fails. */
export async function auditDenied(auth: TenantAuth, ip: string, action: string, detail: Record<string, unknown>) {
  await withTenant(auth.tenant.id, async (tx) => { await tx.insert(s.security_audit_logs).values({ tenant_id: auth.tenant.id, user_id: auth.user.id, user_name: auth.user.name, action, severity: 'warning', detail, ip }); });
}
export const moduleOn = (auth: TenantAuth, m: ModuleKey) => auth.tenant.modules[m] === true;
export function requireModule(auth: TenantAuth, m: ModuleKey) { if (!moduleOn(auth, m)) throw forbidden('MODULE_DISABLED', `${MODULES[m]} is not enabled for this account.`, { module: m }); }

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
interface Opts<B extends z.ZodType, Q extends z.ZodType> { perm?: PermissionKey | PermissionKey[]; module?: ModuleKey; body?: B; query?: Q; bodyLimit?: number }
export interface Req<B, Q> { body: B; query: Q; params: Record<string, string>; req: FastifyRequest; reply: FastifyReply }

/** Registers a tenant route. Auth, status, module, permission and zero-delete checks all happen here, so no handler can forget them. */
export function tenantRoute<B extends z.ZodType = z.ZodUnknown, Q extends z.ZodType = z.ZodUnknown>(app: FastifyInstance, method: Method, url: string, o: Opts<B, Q>, fn: (c: Ctx, r: Req<z.output<B>, z.output<Q>>) => Promise<unknown>) {
  app.route({ method, url: `/api${url}`, bodyLimit: o.bodyLimit, handler: async (req, reply) => {
    const auth = await authenticate(bearer(req));
    if (auth.kind !== 'tenant') throw forbidden('TENANT_ONLY', 'Sign in as a store user to use this.');
    req.auth = auth;
    if (method === 'DELETE' && !can(auth.permissions, 'can_permanent_delete')) {
      await auditDenied(auth, req.ip, 'permanent_delete_denied', { url: req.url });
      throw forbidden('ZERO_DELETE', 'Records cannot be permanently deleted. Archive it instead, or ask the Tenant Super Admin for the permanent-delete permission.');
    }
    if (o.module) requireModule(auth, o.module);
    const perms = o.perm ? [o.perm].flat() : [];
    if (perms.length && !perms.some((p) => can(auth.permissions, p))) { await auditDenied(auth, req.ip, 'permission_denied', { url: req.url, method, needs: perms }); throw forbidden('FORBIDDEN', `Your role does not include: ${perms.map((p) => PERMISSIONS[p]).join(' or ')}.`, { needs: perms }); }
    for (const [k, v] of Object.entries((req.params as Record<string, string>) ?? {})) if (/id$/.test(k)) z.uuid(`${k} is not valid`).parse(v);
    const body = (o.body ? o.body.parse(req.body ?? {}) : undefined) as z.output<B>;
    const query = (o.query ? o.query.parse(req.query) : undefined) as z.output<Q>;
    const out = await runAs(auth, req.ip, (c) => fn(c, { body, query, params: req.params as Record<string, string>, req, reply }));
    return reply.sent ? reply : (out ?? { ok: true });
  } });
}
export function vendorRoute<B extends z.ZodType = z.ZodUnknown>(app: FastifyInstance, method: Method, url: string, body: B | null, fn: (r: Req<z.output<B>, unknown> & { user: Auth['user'] }) => Promise<unknown>) {
  app.route({ method, url: `/api/vendor${url}`, handler: async (req, reply) => {
    const auth = await authenticate(bearer(req));
    if (auth.kind !== 'vendor') throw forbidden('VENDOR_ONLY', 'Only the platform vendor can use this.');
    req.auth = auth;
    for (const [k, v] of Object.entries((req.params as Record<string, string>) ?? {})) if (/id$/.test(k)) z.uuid().parse(v);
    return (await fn({ body: (body ? body.parse(req.body ?? {}) : undefined) as z.output<B>, query: req.query, params: req.params as Record<string, string>, req, reply, user: auth.user })) ?? { ok: true };
  } });
}
export async function audit(c: Ctx, action: string, o: { entity?: string; entity_id?: string; location_id?: string | null; register_id?: string | null; approved_by?: string | null; severity?: 'info' | 'warning' | 'critical'; detail?: Record<string, unknown>; at?: Date } = {}) {
  await c.tx.insert(s.security_audit_logs).values({ id: uuidv7(), tenant_id: c.tenantId, user_id: c.user.id, user_name: c.user.name, action, entity: o.entity ?? '', entity_id: o.entity_id, location_id: o.location_id, register_id: o.register_id, approved_by: o.approved_by, severity: o.severity ?? 'info', detail: o.detail ?? {}, ip: c.ip, ...(o.at ? { created_at: o.at } : {}) });
}

/** Talks to another company, so it runs outside any database transaction: a slow answer must not hold up the store. */
export async function person(req: FastifyRequest, perm: PermissionKey): Promise<TenantAuth> { const a = await authenticate(bearer(req)); if (a.kind !== 'tenant') throw forbidden('TENANT_ONLY', 'Sign in as a store user to use this.'); if (!can(a.permissions, perm)) throw forbidden('FORBIDDEN', 'Your role does not include this.'); return a; }
