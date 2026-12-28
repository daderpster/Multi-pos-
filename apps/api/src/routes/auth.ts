import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { loginSchema, pinSchema } from '@pos/shared';
import * as s from '../db/schema.js';
import { env } from '../lib/env.js';
import { signAccess } from '../lib/crypto.js';
import { AppError, forbidden } from '../lib/errors.js';
import { desktop, isThisPc } from '../lib/desktop.js';
import { audit, bearer, tenantRoute } from '../lib/http.js';
import { authenticate, login, logout, publicProfile, refresh, verifyPin } from '../services/auth.js';

const COOKIE = 'pos_rt';
const cookieOf = (req: FastifyRequest) => (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
const setCookie = (reply: FastifyReply, v: string, age: number) => reply.header('set-cookie', `${COOKIE}=${v}; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=${age}${env.NODE_ENV === 'production' ? '; Secure' : ''}`);

export async function authRoutes(app: FastifyInstance) {
  const strict = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  app.post('/api/auth/login', strict, async (req, reply) => { const b = loginSchema.parse(req.body); const r = await login(b.email, b.password);
    /* The Windows app comes with a platform owner whose password is in the public README, so it must be out of reach of the store's network. */
    if (desktop() && r.auth.kind === 'vendor' && !isThisPc(req)) { await logout(r.refresh_token); throw forbidden('THIS_PC_ONLY', 'The platform owner can sign in only on the PC where the app is installed.'); }
    setCookie(reply, r.refresh_token, 14 * 86400); return { access_token: r.access_token, profile: publicProfile(r.auth) }; });
  app.post('/api/auth/refresh', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const t = cookieOf(req); if (!t) throw new AppError(401, 'UNAUTHORIZED', 'Please sign in.');
    const r = await refresh(t); setCookie(reply, r.refresh_token, 14 * 86400); return { access_token: r.access_token, profile: publicProfile(r.auth) };
  });
  app.post('/api/auth/logout', async (req, reply) => { const t = cookieOf(req); if (t) await logout(t); setCookie(reply, '', 0); return { ok: true }; });
  app.get('/api/auth/me', async (req) => publicProfile(await authenticate(bearer(req))));
  /** Fast cashier switch. The register must already be signed in, so a PIN alone never opens an account. */
  app.post('/api/auth/pin', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const device = await authenticate(bearer(req)); if (device.kind !== 'tenant') throw forbidden('TENANT_ONLY', 'PINs are for store users.');
    const { pin, location_id } = pinSchema.parse(req.body); const a = await verifyPin(device.tenant.id, pin, `${device.user.id}:${req.ip}`);
    if (location_id && !a.role.is_super_admin && a.user.location_ids.length && !a.user.location_ids.includes(location_id)) throw forbidden('LOCATION_FORBIDDEN', 'This person is not assigned to this location.');
    return { access_token: await signAccess({ sub: a.user.id, tid: a.tenant.id, via: 'pin' }, '12h'), profile: publicProfile(a) };
  });
  tenantRoute(app, 'POST', '/timeclock/:location_id', {}, async (c, r) => {
    const [open] = await c.tx.select().from(s.timeclock_logs).where(and(eq(s.timeclock_logs.user_id, c.user.id), isNull(s.timeclock_logs.clock_out), isNull(s.timeclock_logs.removed_at)));
    if (open) { const [x] = await c.tx.update(s.timeclock_logs).set({ clock_out: new Date() }).where(eq(s.timeclock_logs.id, open.id)).returning(); return { state: 'out', log: x }; }
    const [x] = await c.tx.insert(s.timeclock_logs).values({ tenant_id: c.tenantId, user_id: c.user.id, location_id: r.params.location_id, rate: c.user.hourly_rate }).returning(); await audit(c, 'clock_in', { location_id: r.params.location_id }); return { state: 'in', log: x };
  });
}
