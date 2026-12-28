import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import files from '@fastify/static';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { dbPing } from './db/client.js';
import { env, ORIGINS } from './lib/env.js';
import { AppError, pgError } from './lib/errors.js';
import { redis } from './lib/realtime.js';
import { adminRoutes } from './routes/admin.js';
import { assistantRoutes } from './routes/assistant.js';
import { authRoutes } from './routes/auth.js';
import { catalogRoutes } from './routes/catalog.js';
import { installRoutes } from './routes/install.js';
import { serviceRoutes } from './routes/services.js';
import { inventoryRoutes } from './routes/inventory.js';
import { invoiceRoutes } from './routes/invoices.js';
import { bookRoutes } from './routes/books.js';
import { recipeRoutes } from './routes/recipes.js';
import { hoursRoutes } from './routes/hours.js';
import { bookingRoutes } from './routes/bookings.js';
import { quoteRoutes } from './routes/quotes.js';
import { countRoutes } from './routes/counts.js';
import { phoneRoutes } from './routes/phones.js';
import { posRoutes, publicRoutes } from './routes/pos.js';
import { reportRoutes } from './routes/reports.js';
import { startRoutes } from './routes/start.js';
import { syncRoutes } from './routes/sync.js';
import { vendorRoutes } from './routes/vendor.js';

export async function buildApp(o: { logger?: boolean; rateLimit?: boolean; webDir?: string; desktop?: boolean } = {}) {
  const app = Fastify({ logger: o.logger ? { redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-device-token"]'] } : false, bodyLimit: 1024 * 1024, trustProxy: env.NODE_ENV === 'production' ? 'loopback, uniquelocal' : false });
  app.decorateRequest('auth', null);
  await app.register(helmet, { contentSecurityPolicy: false }); await app.register(cors, { origin: ORIGINS, credentials: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] });
  if (o.rateLimit !== false) await app.register(rateLimit, { max: 1200, timeWindow: '1 minute', ...(redis ? { redis } : {}), errorResponseBuilder: () => new AppError(429, 'RATE_LIMITED', 'Too many requests. Wait a moment and try again.') });
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: err.code, message: err.message, ...err.extra });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'VALIDATION', message: err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).slice(0, 5).join('; '), issues: err.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })) });
    const pg = pgError(err);
    if (pg?.code === '23505') { const k = pg.constraint ?? ''; const what = k.includes('pin') ? 'That PIN is already used by someone else.' : k.includes('email') ? 'That email is already in use.' : k.includes('barcode') ? 'That barcode is already linked to a product.' : k.includes('sku') ? 'That SKU already exists.' : k.includes('one_ticket') ? 'That table already has an open ticket.' : 'That already exists.'; return reply.status(409).send({ error: 'DUPLICATE', message: what }); }
    if (pg?.code === '23503') return reply.status(409).send(req.method === 'DELETE' ? { error: 'HAS_HISTORY', message: 'This record has history (sales, stock or orders), so it cannot be deleted. Archive it instead.' } : { error: 'BAD_REFERENCE', message: 'Something this refers to does not exist.' });
    if (pg?.code === '40P01' || pg?.code === '40001') return reply.status(409).send({ error: 'BUSY', message: 'Another register is changing the same items. Try again.' });
    const status = (err as { statusCode?: number }).statusCode; if (status && status < 500) return reply.status(status).send({ error: 'BAD_REQUEST', message: (err as Error).message });
    req.log.error(err); if (!o.logger) console.error(err); return reply.status(500).send({ error: 'INTERNAL', message: 'Something went wrong on our side. Try again.' });
  });
  // The desktop app has no separate web server, so the API also serves the built pages. File names carry a hash; the page itself must never be stale.
  if (o.webDir) await app.register(files, { root: o.webDir, cacheControl: false, setHeaders: (r, path) => { r.header('cache-control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache'); } });
  app.setNotFoundHandler((q, r) => o.webDir && q.method === 'GET' && !/^\/(api|ws|assets)(\/|$)/.test(q.url.split('?')[0]) ? r.sendFile('index.html') : r.status(404).send({ error: 'NOT_FOUND', message: 'No such endpoint.' }));
  app.get('/api/health', async () => { await dbPing(); return { ok: true, at: new Date().toISOString() }; });
  app.get('/api/ping', async () => ({ ok: true }));
  for (const r of [authRoutes, vendorRoutes, adminRoutes, catalogRoutes, inventoryRoutes, invoiceRoutes, bookRoutes, recipeRoutes, hoursRoutes, bookingRoutes, quoteRoutes, countRoutes, phoneRoutes, posRoutes, publicRoutes, reportRoutes, syncRoutes, assistantRoutes, serviceRoutes, installRoutes]) await app.register(r);
  if (o.desktop ?? env.NODE_ENV === 'desktop') await app.register(startRoutes);
  return app;
}
