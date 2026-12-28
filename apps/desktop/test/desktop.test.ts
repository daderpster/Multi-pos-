import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { backup, extraEnv, freePort, installedAs } from '../src/data.js';
import { checkSource, installerFolder, serveFolder } from '../src/updates.js';
const dir = mkdtempSync(join(tmpdir(), 'pos-desk-')); afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('updates', () => {
  it('takes folders and https, refuses plain http', () => { expect(checkSource('C:\\Updates')).toBe('C:\\Updates'); expect(checkSource('https://x.example/pos/')).toBe('https://x.example/pos'); expect(() => checkSource('http://x.example')).toThrow(/https/); expect(() => checkSource('updates')).toThrow(/full folder/); });
  it('reads the folder the installer noted down', () => { const f = join(dir, 's.txt'); writeFileSync(f, Buffer.from('C:\\Usuários\\POS', 'utf16le')); expect(installerFolder(f)).toBe('C:\\Usuários\\POS'); expect(installerFolder(join(dir, 'none'))).toBeNull(); });
  it('serves update files only, with ranges, and nothing outside the folder', async () => {
    const d = join(dir, 'feed'); mkdirSync(d); writeFileSync(join(d, 'latest.yml'), '0123456789'); writeFileSync(join(d, 'secret.txt'), 'no'); writeFileSync(join(dir, 'up.yml'), 'no'); const s = await serveFolder(d);
    try { expect(await (await fetch(`${s.url}/latest.yml`)).text()).toBe('0123456789'); const r = await fetch(`${s.url}/latest.yml`, { headers: { range: 'bytes=2-4' } }); expect([r.status, await r.text(), r.headers.get('content-range')]).toEqual([206, '234', 'bytes 2-4/10']); for (const p of ['secret.txt', '..%2Fup.yml', '..%5Cup.yml', '', 'none.exe']) expect((await fetch(`${s.url}/${p}`)).status).toBe(404); } finally { s.close(); }
  });
});
describe('data', () => {
  it('copies the database before an update and keeps three copies', () => { const pg = join(dir, 'pg'); const b = join(dir, 'b'); expect(backup(pg, b, '1.0.0')).toBeNull(); mkdirSync(pg); writeFileSync(join(pg, 'PG_VERSION'), '16'); writeFileSync(join(pg, 'postmaster.pid'), '1'); for (let i = 1; i <= 5; i++) backup(pg, b, `1.0.${i}`, new Date(2026, 0, i)); const l = readdirSync(b); expect(l.map((x) => x.split('_v')[1])).toEqual(['1.0.3', '1.0.4', '1.0.5']); expect(existsSync(join(b, l[0], 'postmaster.pid'))).toBe(false); });
  it('skips a port that is in use', async () => { const s = createServer(); await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok)); const p = (s.address() as { port: number }).port; expect(await freePort(p)).not.toBe(p); s.close(); });
  it('reads what the installer was told, and ignores anything else', () => { const f = join(dir, 'edition.txt'); expect(installedAs(f)).toBe(''); writeFileSync(f, 'Restaurant\r\n'); expect(installedAs(f)).toBe('restaurant'); writeFileSync(f, 'bank'); expect(installedAs(f)).toBe(''); });
  it('takes only known extra settings', () => { const f = join(dir, 'server.env'); writeFileSync(f, 'ANTHROPIC_API_KEY = abc\r\nJWT_SECRET=x\nSTRIPE_SECRET_KEY=\n'); expect(extraEnv(f)).toEqual({ ANTHROPIC_API_KEY: 'abc' }); });
});
