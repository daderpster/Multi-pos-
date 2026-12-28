import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { env, roleUrl } from '../lib/env.js';
import * as schema from './schema.js';

// bigint cents and numeric quantities stay far below 2^53, so plain numbers are safe and keep JSON simple.
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1700, Number);

const appPool = new pg.Pool({ connectionString: roleUrl('pos_app'), max: 20 });
const vendorPool = new pg.Pool({ connectionString: roleUrl('pos_vendor'), max: 8 });
for (const p of [appPool, vendorPool]) p.on('error', (e) => console.error('idle database client error', e.message));

const appDb = drizzle(appPool, { schema });
/** Control plane and login only. The database grants this role nothing in tenant business tables. */
export const vendorDb = drizzle(vendorPool, { schema });
export type Tx = Parameters<Parameters<typeof appDb.transaction>[0]>[0];

/** The only way business code reaches the database: one transaction pinned to one tenant by RLS. */
export async function withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return appDb.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}
/** Raw rows, for reporting queries. */
export async function rows<T = Record<string, unknown>>(tx: Tx, q: ReturnType<typeof sql>): Promise<T[]> {
  return (await tx.execute(q)).rows as T[];
}
export const closeDb = async () => { await Promise.all([appPool.end(), vendorPool.end()]); };
export const dbPing = async () => { await appPool.query('select 1'); };
void env;
