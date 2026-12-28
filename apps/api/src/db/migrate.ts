import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env } from '../lib/env.js';

export async function runMigrations(url = env.DATABASE_ADMIN_URL) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    for (const [role, pw] of [['pos_app', env.APP_DB_PASSWORD], ['pos_vendor', env.VENDOR_DB_PASSWORD]] as const) {
      const exists = (await c.query('select 1 from pg_roles where rolname = $1', [role])).rowCount;
      await c.query(`${exists ? 'ALTER' : 'CREATE'} ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${c.escapeLiteral(pw)}`);
    }
    await migrate(drizzle(c), { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
    const n = await c.query(`select count(*)::int n from pg_tables where schemaname = 'public'`);
    const r = await c.query(`select count(*)::int n from pg_class where relnamespace = 'public'::regnamespace and relforcerowsecurity`);
    return { tables: n.rows[0].n as number, rls_tables: r.rows[0].n as number };
  } finally { await c.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await runMigrations();
  console.log(`Migrations applied: ${r.tables} tables, ${r.rls_tables} with forced row-level security.`);
}
