import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { env, ROOT } from '../lib/env.js';

/** Real PostgreSQL 16 binaries from npm, for machines without Docker. */
export async function startEmbedded(opts: { dir?: string; url?: string; persistent?: boolean } = {}) {
  const u = new URL(opts.url ?? env.DATABASE_ADMIN_URL);
  const dir = opts.dir ?? process.env.PG_DIR ?? `${ROOT}.data/postgres`;
  const server = new EmbeddedPostgres({
    databaseDir: dir, port: Number(u.port || 5432), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), authMethod: 'scram-sha-256', persistent: opts.persistent ?? true, autoRehydrateSymlinks: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'listen_addresses=127.0.0.1'], onLog: () => {}, onError: (e) => { if (String(e).includes('FATAL')) console.error(String(e)); },
  });
  if (!existsSync(`${dir}/PG_VERSION`)) await server.initialise();
  await server.start();
  const c = server.getPgClient(); await c.connect();
  const name = u.pathname.slice(1);
  const has = await c.query('select 1 from pg_database where datname = $1', [name]);
  await c.end();
  if (!has.rowCount) await server.createDatabase(name);
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startEmbedded();
  console.log(`PostgreSQL 16 is running on ${new URL(env.DATABASE_ADMIN_URL).host}. Press Ctrl+C to stop.`);
}
