import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { quoteHtml, quoteSchema, quoteText, zId, type QuoteDoc } from '@pos/shared';
import * as s from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit, person, runAs, tenantRoute, type Ctx } from '../lib/http.js';
import { todayAt } from '../services/books.js';
import { docNumber, getLocation, getRegister } from '../services/common.js';
import { mailOf, sendMail } from '../services/mail.js';
import { addLines, createDraft, getLines, getSale, loadPriced, recompute } from '../services/sales.js';

/*
 * A quote is priced by the same code as a sale and kept as a sale row with the status "quote", which no report counts and which takes no stock.
 * Selling it fills the register with the quoted prices. Until the last day those need no approval, for at most the quoted quantity.
 */
const get = async (c: Ctx, id: string) => { const [q] = await c.tx.select().from(s.quotes).where(eq(s.quotes.id, id)); if (!q) throw notFound('Quote'); return { q, loc: await getLocation(c, q.location_id), sale: await getSale(c, q.sale_id), lines: (await getLines(c, q.sale_id)).filter((l) => l.status === 'active') }; };
async function doc(c: Ctx, id: string): Promise<QuoteDoc> {
  const { q, loc, sale, lines } = await get(c, id);
  return { business: c.auth.tenant.name, address: loc.address, location: loc.name, number: q.number, date: q.created_at.toLocaleDateString('en-CA', { timeZone: loc.timezone }), valid_until: q.valid_until, name: q.name, currency: sale.currency, notes: q.notes, lines: lines.map((l) => ({ name: l.name, qty: l.qty, unit: l.unit, unit_price: l.unit_price + l.modifiers.reduce((a, m) => a + m.price, 0), total: l.gross, modifiers: l.modifiers.map((m) => m.name) })), subtotal: sale.subtotal, discount: sale.discount, taxes: sale.taxes, total: sale.total };
}
export async function quoteRoutes(app: FastifyInstance) {
  const Q = { perm: 'can_sell' as const };
  tenantRoute(app, 'GET', '/quotes', { ...Q, query: z.object({ location_id: zId }) }, async (c, r) => {
    await getLocation(c, r.query.location_id); const today = await todayAt(c, r.query.location_id);
    return (await c.tx.select({ q: s.quotes, total: s.sales_transactions.total, currency: s.sales_transactions.currency, by: s.users.name }).from(s.quotes).innerJoin(s.sales_transactions, eq(s.sales_transactions.id, s.quotes.sale_id)).leftJoin(s.users, eq(s.users.id, s.quotes.created_by)).where(eq(s.quotes.location_id, r.query.location_id)).orderBy(desc(s.quotes.created_at)).limit(300)).map(({ q, ...x }) => ({ ...q, ...x, state: q.status === 'open' && q.valid_until < today ? 'expired' : q.status }));
  });
  tenantRoute(app, 'POST', '/quotes', { ...Q, body: quoteSchema }, async (c, r) => {
    const b = r.body; const [same] = await c.tx.select().from(s.quotes).where(eq(s.quotes.id, b.id)); if (same) return same; const { register, location } = await getRegister(c, b.register_id); if (b.valid_until < (await todayAt(c, location.id))) throw badRequest('IN_PAST', 'The last day must be today or later.');
    const cu = b.customer_id ? (await c.tx.select().from(s.customers).where(eq(s.customers.id, b.customer_id)))[0] : null; if (b.customer_id && !cu) throw notFound('Customer');
    // Without the customer on it, no points or member discount are worked in. Those are added when it is really sold.
    const draft = await createDraft(c, register, location, { id: b.id, status: 'quote', ticket_discount_pct: b.ticket_discount_pct, tax_exempt: !!cu?.tax_exempt }); await addLines(c, draft, b.lines, { approval_ids: b.approval_ids, ticket_discount_pct: b.ticket_discount_pct, quote: true }); const sale = await recompute(c, draft.id, location);
    const [q] = await c.tx.insert(s.quotes).values({ id: b.id, tenant_id: c.tenantId, location_id: location.id, sale_id: sale.id, number: await docNumber(c, 'Q'), customer_id: b.customer_id, name: b.name, email: b.email, valid_until: b.valid_until, notes: b.notes, created_by: c.user.id }).returning();
    await audit(c, 'quote_made', { entity: 'quote', entity_id: q.id, location_id: location.id, detail: { number: q.number, total: sale.total } }); return { ...q, total: sale.total };
  });
  tenantRoute(app, 'GET', '/quotes/:id/print', Q, async (c, r) => { const d = await doc(c, r.params.id); return { html: quoteHtml(d), text: quoteText(d), number: d.number }; });
  /** The cart to put on the register. After the last day the prices are today's. */
  tenantRoute(app, 'GET', '/quotes/:id/cart', Q, async (c, r) => {
    const { q, loc, lines } = await get(c, r.params.id); if (q.status !== 'open') throw conflict('QUOTE_CLOSED', q.status === 'sold' ? 'This quote was already sold.' : 'This quote was cancelled.'); const expired = q.valid_until < (await todayAt(c, loc.id)); const now = await loadPriced(c, loc.id, lines.map((l) => l.product_id));
    const [customer] = q.customer_id ? await c.tx.select().from(s.customers).where(eq(s.customers.id, q.customer_id)) : [];
    return { quote_id: q.id, number: q.number, expired, customer: customer ?? null, name: q.name, lines: lines.map((l) => { const p = now.get(l.product_id); const open = !!p?.is_open_price; return { product_id: l.product_id, qty: l.qty, modifiers: l.modifiers, notes: l.notes, course: 1, ...(open ? { name: l.name } : {}), ...(open || (!expired && p?.price !== l.unit_price) ? { price_override: l.unit_price } : {}), ...(!expired && l.discount ? { discount_amount: l.discount } : {}) }; }) };
  });
  tenantRoute(app, 'POST', '/quotes/:id/cancel', Q, async (c, r) => { const { q } = await get(c, r.params.id); const [x] = await c.tx.update(s.quotes).set({ status: 'cancelled' }).where(and(eq(s.quotes.id, q.id), eq(s.quotes.status, 'open'))).returning(); if (!x) throw conflict('QUOTE_CLOSED', 'This quote is already closed.'); await audit(c, 'quote_cancelled', { entity: 'quote', entity_id: q.id, location_id: q.location_id, detail: { number: q.number } }); });
  app.post<{ Params: { id: string } }>('/api/quotes/:id/email', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const a = await person(req, 'can_sell'); const id = zId.parse(req.params.id); const { to } = z.object({ to: z.email('Enter a complete email address').max(200) }).parse(req.body);
    const { m, d } = await runAs(a, req.ip, async (c) => ({ m: await mailOf(c), d: await doc(c, id) })); if (!m) throw badRequest('MAIL_OFF', 'Email is not set up. A manager can do it under Setup, Settings, Email.');
    await sendMail(m, { to, subject: `Quote ${d.number} from ${d.business}`, text: quoteText(d), html: quoteHtml(d) }); await runAs(a, req.ip, (c) => audit(c, 'quote_emailed', { entity: 'quote', entity_id: id })); return { ok: true };
  });
}
