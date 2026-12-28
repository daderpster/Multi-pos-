import type { FastifyInstance, FastifyRequest } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { EDITIONS, EDITION_KEYS } from '@pos/shared';
import { vendorDb } from '../db/client.js';
import * as s from '../db/schema.js';
import { isThisPc } from '../lib/desktop.js';
import { badRequest, conflict, forbidden } from '../lib/errors.js';
import { backupsReady } from '../services/backup.js';
import { SAMPLES, edition, ownStore, setEdition } from '../services/install.js';
import { createTenant } from './vendor.js';

const body = z.object({ business: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(100), email: z.email(), password: z.string().min(10, 'Use at least 10 characters').max(200), edition: z.enum(EDITION_KEYS).optional() });
/** First run of the Windows app: whoever sits at this PC makes their own store. Never open to other devices or websites, and closed once a store exists. */
export async function startRoutes(app: FastifyInstance) {
  const here = (req: FastifyRequest) => { if (!isThisPc(req)) throw forbidden('THIS_PC_ONLY', 'Do this on the PC where the app is installed.'); }; const own = async () => !!(await ownStore()); const rl = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  app.get('/api/start', async (req) => { here(req); const have = new Set((await vendorDb.select({ slug: s.tenants.slug }).from(s.tenants)).map((t) => t.slug)); return { has_store: await own(), edition: edition(), can_restore: backupsReady(), samples: SAMPLES.filter((x) => have.has(x.slug) && (!edition() || x.edition === edition())).map(({ slug: _, ...x }) => x) }; });
  let busy = false;
  app.post('/api/start', rl, async (req) => {
    here(req); const b = body.parse(req.body); if (busy || (await own())) throw conflict('STORE_EXISTS', 'This PC already has a store. Sign in instead.'); const kind = edition() ?? b.edition; if (!kind) throw badRequest('EDITION_NEEDED', 'Choose what kind of business this PC is for.'); busy = true;
    try {
      const [plan] = await vendorDb.select().from(s.saas_plans).where(eq(s.saas_plans.is_active, true)).orderBy(sql`${s.saas_plans.name} = 'Enterprise Hospitality' desc`).limit(1); if (!plan) throw conflict('NO_PLAN', 'The app is not fully set up yet. Restart it and try again.');
      const base = b.business.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'store'; const slug = `${base}-${Date.now().toString(36)}`;
      const t = await createTenant({ name: b.business, slug, plan_id: plan.id, billing_method: 'manual', primary_currency: 'USD', operating_mode: EDITIONS[kind].modes[0], admin_email: b.email, admin_name: b.name, admin_password: b.password }, { days: 36500 }); // their own copy, so it never runs out
      await vendorDb.update(s.locations).set({ name: b.business }).where(eq(s.locations.id, t.location.id)); await setEdition(kind); return { ok: true };
    } finally { busy = false; }
  });
}
