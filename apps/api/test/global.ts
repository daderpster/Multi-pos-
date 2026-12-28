import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
export default async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pos-pg-'));
  const { startEmbedded } = await import('../src/db/embedded.js'); const server = await startEmbedded({ dir: join(dir, 'data'), persistent: false });
  try { const { runMigrations } = await import('../src/db/migrate.js'); const r = await runMigrations(); const { seed } = await import('../src/db/seed.js'); const first = await seed({ history: false }); const again = await seed({ history: false }); if (again.length) throw new Error(`Seed is not idempotent: ${again}`); console.log(`PostgreSQL 16 ready: ${r.tables} tables, ${r.rls_tables} under RLS. Seeded: ${first.join(', ')}`); }
  catch (e) { await server.stop(); throw e; }
  return async () => { const { closeDb } = await import('../src/db/client.js'); await closeDb(); await server.stop(); rmSync(dir, { recursive: true, force: true }); };
}
