import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { can, htmlReceipt, mailList, textReceipt, zCurrencyCode, zId, type PermissionKey } from '@pos/shared';
import * as s from '../db/schema.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { audit, person, runAs, tenantRoute, type Ctx, type TenantAuth } from '../lib/http.js';
import { hide, mayReach, OutsideError, reveal } from '../lib/outside.js';
import { authenticate } from '../services/auth.js';
import { localNow, writeSummary } from '../services/summary.js';
import { getLocation, getRegister } from '../services/common.js';
import { PROVIDERS, type Cfg, type Outcome } from '../services/terminal.js';
import { mailOf, sendMail } from '../services/mail.js';
import { receiptData } from './pos.js';

type Row = typeof s.integrations.$inferSelect; type ChargeRow = typeof s.card_charges.$inferSelect;
const live = (kind: Row['kind']) => and(eq(s.integrations.kind, kind), isNull(s.integrations.archived_at));
const mailIn = z.object({ host: z.string().trim().regex(/^[\w.-]+$/, 'Enter only the server name, such as smtp.gmail.com').max(200), port: z.union([z.literal(25), z.literal(465), z.literal(587), z.literal(2525)], 'Use port 465 or 587'), user: z.string().trim().max(200).default(''), from: z.email('Enter the address the receipts come from'), from_name: z.string().trim().max(100).default(''), password: z.string().max(500).optional() });
const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: '1 minute' } } });


export async function serviceRoutes(app: FastifyInstance) {
  /* ---- receipts by email and message ---- */
  const mail = mailOf;
  tenantRoute(app, 'GET', '/mail', {}, async (c) => { const m = await mail(c); return { ready: !!m, settings: m && c.has('can_manage_settings') ? m.config : null }; });
  tenantRoute(app, 'PUT', '/mail', { perm: 'can_manage_settings', body: mailIn }, async (c, r) => {
    const { password, ...config } = r.body; const old = await mail(c); if (config.user && !password && (!old || old.config.host !== config.host || old.config.user !== config.user)) throw badRequest('PASSWORD_REQUIRED', 'Enter the password of this email account.'); await mayReach(config.host);
    const v = { config, secret: password ? hide(password) : (old?.secret ?? null), name: config.from, provider: 'smtp' }; if (old) await c.tx.update(s.integrations).set(v).where(eq(s.integrations.id, old.id)); else await c.tx.insert(s.integrations).values({ ...v, tenant_id: c.tenantId, kind: 'email' }); await audit(c, 'mail_settings_changed', { severity: 'warning', detail: { host: config.host, from: config.from } }); return { ready: true };
  });
  tenantRoute(app, 'POST', '/mail/remove', { perm: 'can_manage_settings' }, async (c) => { await c.tx.update(s.integrations).set({ archived_at: new Date(), secret: null }).where(live('email')); await audit(c, 'mail_settings_removed', { severity: 'warning' }); });
  app.post('/api/mail/test', limit(5), async (req) => { const a = await person(req, 'can_manage_settings'); const { to } = z.object({ to: z.email() }).parse(req.body); const m = await runAs(a, req.ip, mail); if (!m) throw badRequest('MAIL_OFF', 'Save the email settings first.'); await sendMail(m, { to, subject: `Test from ${a.tenant.name}`, text: 'Receipts by email work.', html: '<p>Receipts by email work.</p>' }); return { ok: true }; });
  /** What went out lately, and one sent now to see what it looks like. */
  tenantRoute(app, 'GET', '/summary/:location_id', { perm: 'can_manage_settings' }, async (c, r) => { await getLocation(c, r.params.location_id); return c.tx.select({ id: s.daily_summaries.id, day: s.daily_summaries.day, status: s.daily_summaries.status, error: s.daily_summaries.error }).from(s.daily_summaries).where(eq(s.daily_summaries.location_id, r.params.location_id)).orderBy(desc(s.daily_summaries.day)).limit(7); });
  app.post<{ Params: { location_id: string } }>('/api/summary/:location_id/test', limit(5), async (req) => {
    const a = await person(req, 'can_manage_settings'); const { to } = z.object({ to: z.string().max(500) }).parse(req.body); const list = mailList(to); if (!list?.length) throw badRequest('BAD_EMAIL', 'Enter one or more complete email addresses, with a comma between them.'); const id = zId.parse(req.params.location_id);
    const { m, d } = await runAs(a, req.ip, async (c) => { const l = await getLocation(c, id); return { m: await mail(c), d: await writeSummary(c.tx, l, localNow(l.timezone).day) }; }); if (!m) throw badRequest('MAIL_OFF', 'Save the email settings first.'); await sendMail(m, { to: list.join(', '), ...d }); return { ok: true };
  });
  tenantRoute(app, 'GET', '/sales/:id/text', { perm: 'can_sell' }, async (c, r) => ({ text: textReceipt(await receiptData(c, r.params.id)) }));
  app.post<{ Params: { id: string } }>('/api/sales/:id/email', limit(30), async (req) => {
    const a = await person(req, 'can_sell'); const id = zId.parse(req.params.id); const { to } = z.object({ to: z.email('Enter a complete email address').max(200) }).parse(req.body);
    const { m, d } = await runAs(a, req.ip, async (c) => ({ m: await mail(c), d: await receiptData(c, id) })); if (!m) throw badRequest('MAIL_OFF', 'Receipts by email are not set up. A manager can do it under Setup, Settings, Email.');
    await sendMail(m, { to, subject: `Your receipt ${d.receipt_no} from ${d.business}`, text: textReceipt(d), html: htmlReceipt(d) }); await runAs(a, req.ip, (c) => audit(c, 'receipt_emailed', { entity: 'sale', entity_id: id })); return { ok: true };
  });

  /* ---- card terminals ---- */
  const cfg = (t: Row): Cfg => ({ config: t.config, secret: PROVIDERS[t.provider].secret ? reveal(t.secret) : '' });
  const show = ({ secret: _s, ...t }: Row) => ({ ...t, provider_name: PROVIDERS[t.provider]?.name ?? t.provider });
  tenantRoute(app, 'GET', '/terminals', { perm: 'can_manage_settings' }, async (c) => ({ providers: Object.entries(PROVIDERS).map(([key, p]) => ({ key, name: p.name, about: p.about, fields: p.fields, secret: p.secret })), terminals: (await c.tx.select().from(s.integrations).where(live('terminal')).orderBy(asc(s.integrations.name))).map(show) }));
  const terminalIn = z.object({ provider: z.string().refine((k) => Object.hasOwn(PROVIDERS, k), 'Choose a terminal'), name: z.string().trim().min(1).max(100), config: z.record(z.string().max(40), z.string().trim().max(300)).default({}), secret: z.string().trim().max(500).optional(), register_ids: z.array(zId).max(100).default([]) });
  const keep = async (c: Ctx, b: z.output<typeof terminalIn>, old?: Row) => {
    const p = PROVIDERS[b.provider]; const config: Record<string, string> = {}; for (const f of p.fields) { if (!b.config[f.key]) throw badRequest('FIELD_REQUIRED', `Enter the ${f.label.toLowerCase()}.`); config[f.key] = b.config[f.key]; }
    if (config.url) { let u: URL; try { u = new URL(config.url); } catch { throw badRequest('BAD_URL', 'Enter an address that starts with http:// or https://'); } if (!/^https?:$/.test(u.protocol)) throw badRequest('BAD_URL', 'Enter an address that starts with http:// or https://'); await mayReach(u.hostname); if (old && old.config.url !== config.url && !b.secret) throw badRequest('FIELD_REQUIRED', 'Enter the connector key again for a new address.'); } // a saved key never goes to another address
    if (p.secret && !b.secret && (!old || old.provider !== b.provider)) throw badRequest('FIELD_REQUIRED', `Enter the ${p.secret.toLowerCase()}.`);
    for (const o of await c.tx.select().from(s.integrations).where(live('terminal'))) if (o.id !== old?.id && o.register_ids.some((x) => b.register_ids.includes(x))) await c.tx.update(s.integrations).set({ register_ids: o.register_ids.filter((x) => !b.register_ids.includes(x)) }).where(eq(s.integrations.id, o.id)); // one terminal per register
    return { provider: b.provider, name: b.name, config, register_ids: b.register_ids, secret: p.secret ? (b.secret ? hide(b.secret) : old!.secret) : null };
  };
  tenantRoute(app, 'POST', '/terminals', { perm: 'can_manage_settings', body: terminalIn }, async (c, r) => { const [t] = await c.tx.insert(s.integrations).values({ ...(await keep(c, r.body)), tenant_id: c.tenantId, kind: 'terminal' }).returning(); await audit(c, 'terminal_added', { entity: 'terminal', entity_id: t.id, severity: 'warning', detail: { name: t.name, provider: t.provider } }); return show(t); });
  tenantRoute(app, 'PUT', '/terminals/:id', { perm: 'can_manage_settings', body: terminalIn }, async (c, r) => { const [old] = await c.tx.select().from(s.integrations).where(and(eq(s.integrations.id, r.params.id), live('terminal'))); if (!old) throw notFound('Terminal'); if (old.provider !== r.body.provider) throw badRequest('OTHER_PROVIDER', 'Add a new terminal instead.'); const [t] = await c.tx.update(s.integrations).set(await keep(c, r.body, old)).where(eq(s.integrations.id, old.id)).returning(); await audit(c, 'terminal_changed', { entity: 'terminal', entity_id: t.id, severity: 'warning', detail: { name: t.name } }); return show(t); });
  // The key stays while a payment is unsettled: without it, nobody could look that payment up.
  tenantRoute(app, 'POST', '/terminals/:id/archive', { perm: 'can_manage_settings' }, async (c, r) => { const [busy] = await c.tx.select({ id: s.card_charges.id }).from(s.card_charges).where(and(eq(s.card_charges.terminal_id, r.params.id), loose)).limit(1); if (busy) throw conflict('CHARGES_OPEN', 'This terminal still has card payments without a sale. Settle those first.'); const [t] = await c.tx.update(s.integrations).set({ archived_at: new Date(), register_ids: [] }).where(and(eq(s.integrations.id, r.params.id), live('terminal'))).returning(); if (!t) throw notFound('Terminal'); await audit(c, 'terminal_removed', { entity: 'terminal', entity_id: t.id, severity: 'warning', detail: { name: t.name } }); return show(t); });
  const load = (a: TenantAuth, ip: string, id: string) => runAs(a, ip, async (c) => { const [t] = await c.tx.select().from(s.integrations).where(and(eq(s.integrations.id, id), eq(s.integrations.kind, 'terminal'))); if (!t) throw notFound('Terminal'); return t; });
  app.post<{ Params: { id: string } }>('/api/terminals/:id/test', limit(20), async (req) => { const a = await person(req, 'can_manage_settings'); const t = await load(a, req.ip, zId.parse(req.params.id)); return { message: await PROVIDERS[t.provider].test(cfg(t)) }; });

  /* ---- charges ---- */
  const loose = and(isNull(s.card_charges.payment_id), inArray(s.card_charges.status, ['pending', 'approved']));
  const out = (x: ChargeRow) => ({ id: x.id, amount: x.amount, currency: x.currency, status: x.status, card: x.card, message: x.message, used: !!x.payment_id, created_at: x.created_at, sale_id: x.sale_id });
  const find = (a: TenantAuth, ip: string, id: string) => runAs(a, ip, async (c) => { const [x] = await c.tx.select({ x: s.card_charges, t: s.integrations }).from(s.card_charges).innerJoin(s.integrations, eq(s.integrations.id, s.card_charges.terminal_id)).where(eq(s.card_charges.id, id)); if (!x) throw notFound('Card payment'); return x; });
  /** An answer that arrives late never overwrites a final one. */
  const put = (a: TenantAuth, ip: string, x: ChargeRow, o: Partial<Outcome> & { ref?: string }) => runAs(a, ip, async (c) => {
    if (o.status === 'approved' && o.amount !== undefined && o.amount !== x.amount) { await audit(c, 'card_amount_differs', { entity: 'card_charge', entity_id: x.id, location_id: x.location_id, severity: 'critical', detail: { asked: x.amount, taken: o.amount } }); o = { ...o, message: `The terminal took ${(o.amount / 100).toFixed(2)} ${x.currency}, not ${(x.amount / 100).toFixed(2)}.` }; }
    const [n] = await c.tx.update(s.card_charges).set({ ...(o.status ? { status: o.status } : {}), ...(o.ref ? { provider_ref: o.ref } : {}), ...(o.card !== undefined ? { card: o.card } : {}), ...(o.message !== undefined ? { message: o.message } : {}), ...(o.status === 'approved' && o.amount !== undefined ? { amount: o.amount } : {}), updated_at: new Date() }).where(and(eq(s.card_charges.id, x.id), eq(s.card_charges.status, 'pending'))).returning(); return n ?? (await c.tx.select().from(s.card_charges).where(eq(s.card_charges.id, x.id)))[0];
  });
  const check = async (a: TenantAuth, ip: string, id: string) => { const { x, t } = await find(a, ip, id); if (x.status !== 'pending') return x; if (!x.provider_ref && t.provider !== 'practice') return x; return put(a, ip, x, await PROVIDERS[t.provider].status(cfg(t), x)); };
  tenantRoute(app, 'GET', '/card/terminal/:register_id', { perm: 'can_sell' }, async (c, r) => { const t = (await c.tx.select().from(s.integrations).where(live('terminal'))).find((x) => x.register_ids.includes(r.params.register_id)); return { terminal: t ? { id: t.id, name: t.name, practice: t.provider === 'practice' } : null }; });
  app.post('/api/card/charges', limit(60), async (req) => {
    const a = await person(req, 'can_sell'); const b = z.object({ id: zId, register_id: zId, sale_id: zId, amount: z.number().int().positive().max(1e9), currency: zCurrencyCode }).parse(req.body);
    const { x, t, fresh } = await runAs(a, req.ip, async (c) => {
      const { location } = await getRegister(c, b.register_id); const t = (await c.tx.select().from(s.integrations).where(live('terminal'))).find((k) => k.register_ids.includes(b.register_id)); if (!t) throw badRequest('NO_TERMINAL', 'This register has no card terminal.');
      const [made] = await c.tx.insert(s.card_charges).values({ ...b, tenant_id: c.tenantId, location_id: location.id, terminal_id: t.id, user_id: c.user.id }).onConflictDoNothing().returning(); if (made) return { x: made, t, fresh: true };
      const [old] = await c.tx.select().from(s.card_charges).where(eq(s.card_charges.id, b.id)); if (!old || old.amount !== b.amount || old.currency !== b.currency) throw conflict('CHARGE_EXISTS', 'This card payment was already started.'); return { x: old, t, fresh: false };
    });
    if (!fresh) return out(x); // a repeated request never charges twice
    try { const o = await PROVIDERS[t.provider].start(cfg(t), x, async (ref) => { await put(a, req.ip, x, { ref }); }); return out(await put(a, req.ip, x, o)); }
    catch (e) { const sure = e instanceof OutsideError ? e.sure : e instanceof AppError; /* anything unexpected may have happened after the card was asked */ return out(await put(a, req.ip, x, { status: sure ? 'declined' : 'pending', message: e instanceof AppError ? e.message : 'The terminal could not be started.' })); }
  });
  app.get<{ Params: { id: string } }>('/api/card/charges/:id', async (req) => out(await check(await person(req, 'can_sell'), req.ip, zId.parse(req.params.id))));
  app.post<{ Params: { id: string } }>('/api/card/charges/:id/cancel', async (req) => { const a = await person(req, 'can_sell'); const id = zId.parse(req.params.id); const { x, t } = await find(a, req.ip, id); if (x.status !== 'pending') return out(x); if (t.provider === 'practice') return out(await put(a, req.ip, x, { status: 'cancelled' })); if (x.provider_ref) await PROVIDERS[t.provider].cancel(cfg(t), x).catch((e) => { if (!(e instanceof OutsideError)) throw e; }); return out(await check(a, req.ip, id)); }); // the customer may have tapped just before
  app.post<{ Params: { id: string } }>('/api/card/charges/:id/refund', async (req) => {
    const a = await person(req, 'can_sell'); const id = zId.parse(req.params.id); await check(a, req.ip, id); const { t } = await find(a, req.ip, id);
    // Locked while refunding, so it cannot be used for a sale at the same moment.
    return runAs(a, req.ip, async (c) => { const [x] = await c.tx.select().from(s.card_charges).where(eq(s.card_charges.id, id)).for('update'); if (x.status === 'refunded') return out(x); if (x.payment_id) throw conflict('CHARGE_USED', 'This payment belongs to a finished sale. Use Receipts and returns.'); if (x.status !== 'approved') throw conflict('NOT_APPROVED', 'Nothing was charged.'); await PROVIDERS[t.provider].refund(cfg(t), x); const [n] = await c.tx.update(s.card_charges).set({ status: 'refunded', updated_at: new Date() }).where(eq(s.card_charges.id, id)).returning(); await audit(c, 'card_refund_unused', { entity: 'card_charge', entity_id: id, location_id: x.location_id, register_id: x.register_id, severity: 'warning', detail: { amount: x.amount, currency: x.currency } }); return out(n); });
  });
  /** When the terminal never answered: a manager looks at the terminal and says that nothing was taken. */
  tenantRoute(app, 'POST', '/card/charges/:id/not-taken', { perm: 'can_manage_settings' }, async (c, r) => { const [x] = await c.tx.update(s.card_charges).set({ status: 'cancelled', message: 'Marked as not taken', updated_at: new Date() }).where(and(eq(s.card_charges.id, r.params.id), eq(s.card_charges.status, 'pending'))).returning(); if (!x) throw conflict('NOT_PENDING', 'This payment already has an outcome.'); await audit(c, 'card_marked_not_taken', { entity: 'card_charge', entity_id: x.id, location_id: x.location_id, severity: 'warning', detail: { amount: x.amount } }); return out(x); });
  tenantRoute(app, 'GET', '/card/charges', { perm: ['can_sell', 'can_view_reports'], query: z.object({ sale_id: zId.optional() }) }, async (c, r) => (await c.tx.select().from(s.card_charges).where(and(loose, r.query.sale_id ? eq(s.card_charges.sale_id, r.query.sale_id) : sql`${s.card_charges.created_at} < now() - interval '3 minutes'`)).orderBy(asc(s.card_charges.created_at)).limit(100)).map(out));
}
