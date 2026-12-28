import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { phoneCode, phoneProof, readPhoneCode } from '@pos/shared';
import { rows, withTenant } from '../src/db/client.js';
import { business, call, makeApp, type App, type Biz } from './helpers.js';

let app: App; let b: Biz; beforeAll(async () => { app = await makeApp(); b = await business(app); }); afterAll(() => app.close());
const DEVICE = 'device-one-0123456789abcd'; const pub = (path: string, body: object) => call(app, 'POST', `/public/phone/${path}`, undefined, body);
const proofOf = (key: string, nonce: string, id: string, device: string) => createHmac('sha256', key).update(phoneProof(nonce, id, device)).digest('base64url');
const open = async (x: { id: string; key: string }, device = DEVICE) => { const { nonce } = (await pub('hello', { id: x.id })).body; return pub('session', { id: x.id, device, nonce, proof: proofOf(x.key, nonce, x.id, device) }); };
const make = (user_id: string, name = 'Phone', token = b.admin) => b.call('POST', '/phones', token, { user_id, name }); const me = async () => (await b.ok('GET', '/auth/me')).user.id as string;

describe('the phone app', () => {
  it('reads its own code back, and nothing else', () => { const c = { id: '0190a000-0000-7000-8000-000000000001', key: 'k'.repeat(43), urls: ['http://192.168.1.5:4780', 'http://shop-pc:4780'], name: 'Café Ñandú' }; expect(readPhoneCode(phoneCode(c))).toEqual(c); for (const t of ['', 'http://x', 'POSPHONE1:zzz', phoneCode({ ...c, urls: ['javascript:alert(1)'] }), phoneCode({ ...c, urls: [] })]) expect(readPhoneCode(t)).toBeNull(); });
  it('connects one phone, works as its person, and stops when removed', async () => {
    const x = (await make(await me(), 'Owner phone')).body; const s = await open(x); expect(s.status).toBe(200); expect(s.body.profile.user.id).toBe(await me()); expect((await b.call('GET', '/products', s.body.access_token)).status).toBe(200);
    expect((await open(x, 'another-device-0123456789')).body.error).toBe('CODE_USED'); expect((await open(x)).status).toBe(200); expect((await b.ok('GET', '/phones')).find((p: any) => p.id === x.id)).toMatchObject({ name: 'Owner phone', paired_at: expect.any(String), last_seen_at: expect.any(String) }); expect(JSON.stringify(await b.ok('GET', '/phones'))).not.toContain(x.key);
    await b.ok('POST', `/phones/${x.id}/remove`); expect((await open(x)).body.error).toBe('PHONE_REMOVED'); expect((await b.ok('GET', '/phones')).some((p: any) => p.id === x.id)).toBe(false); expect((await b.ok('GET', '/audit-log')).map((l: any) => l.action)).toEqual(expect.arrayContaining(['phone_connected', 'phone_removed']));
  });
  it('gives a code to only one of two phones that scan it at the same moment', async () => { const x = (await make(await me())).body; const r = await Promise.all([1, 2, 3, 4].map((n) => open(x, `racing-device-000000000${n}`))); expect(r.filter((y) => y.status === 200)).toHaveLength(1); });
  it('refuses a wrong key, an old answer and an old code; a new code replaces the old one', async () => {
    const x = (await make(await me())).body; expect((await open({ ...x, key: 'x'.repeat(43) })).body.error).toBe('PHONE_REMOVED'); const at = Date.now() - 120_000; expect((await pub('session', { id: x.id, device: DEVICE, nonce: `${at}.abc`, proof: 'x' })).body.error).toBe('NONCE'); expect((await pub('session', { id: x.id, device: DEVICE, nonce: `${Date.now()}.abc`, proof: 'x' })).body.error).toBe('NONCE');
    const other = (await make(await me())).body; const { nonce } = (await pub('hello', { id: other.id })).body; expect((await pub('session', { id: x.id, device: DEVICE, nonce, proof: proofOf(x.key, nonce, x.id, DEVICE) })).body.error).toBe('NONCE');
    await withTenant(b.tenant.id, (tx) => rows(tx, sql`update phones set code_at = now() - interval '16 minutes' where id = ${x.id} returning id`)); expect((await open(x)).body.error).toBe('CODE_OLD'); const y = await b.ok('POST', `/phones/${x.id}/code`); expect(y.key).not.toBe(x.key); expect((await open(x)).status).toBe(401); expect((await open(y)).status).toBe(200);
  });
  it('lets people connect their own phone, and never one that may do more than they may', async () => {
    const clerk = await b.staff('Warehouse Clerk'); const mgr = await b.staff('Store Manager'); const clerkId = (await b.call('GET', '/auth/me', clerk.token)).body.user.id; const x = (await make(clerkId, 'Clerk', clerk.token)).body; expect(x.key).toHaveLength(43); expect((await make(await me(), 'Sneaky', clerk.token)).status).toBe(403); expect((await make(await me(), 'Sneaky', mgr.token)).status).toBe(403);
    expect((await b.call('GET', '/phones', clerk.token)).body.map((p: any) => p.name)).toEqual(['Clerk']); const owners = (await make(await me(), 'Mine')).body; expect((await b.call('POST', `/phones/${owners.id}/code`, clerk.token)).status).toBe(404); expect((await b.call('POST', `/phones/${owners.id}/remove`, clerk.token)).status).toBe(404); expect((await b.call('POST', `/phones/${owners.id}/code`, mgr.token)).status).toBe(403);
    const s = await open(x); expect((await b.call('GET', '/users', s.body.access_token)).status).toBe(403); await withTenant(b.tenant.id, (tx) => rows(tx, sql`update users set is_active = false where id = ${clerkId} returning id`)); expect((await open(x)).status).toBe(401); expect((await b.call('GET', '/products', s.body.access_token)).status).toBe(401);
  });
  it('is out of reach of another business, and lets the app in but no other website', async () => {
    const o = await business(app); const x = (await make(await me())).body; expect((await o.call('POST', `/phones/${x.id}/remove`, o.admin)).status).toBe(404); expect((await o.call('POST', '/phones', o.admin, { user_id: await me(), name: 'x' })).status).toBe(404);
    const from = async (origin: string) => (await app.inject({ method: 'OPTIONS', url: '/api/public/phone/hello', headers: { origin, 'access-control-request-method': 'POST' } })).headers['access-control-allow-origin']; expect(await from('http://localhost')).toBe('http://localhost'); expect(await from('http://evil.example')).toBeUndefined();
  });
});
