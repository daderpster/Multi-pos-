import { asc, eq, notInArray } from 'drizzle-orm';
import { editionModules, editionOf, isEdition, type Edition } from '@pos/shared';
import { vendorDb } from '../db/client.js';
import * as s from '../db/schema.js';

export const SAMPLES = [
  { slug: 'island-duty-free', edition: 'retail' as Edition, business: 'Island Duty-Free Retail', pin: '9001', name: 'Sample shop', email: 'admin@islanddutyfree.local', password: 'IslandAdmin123!' },
  { slug: 'harbor-bistro', edition: 'restaurant' as Edition, business: 'Harbor Bistro & Bar', pin: '9002', name: 'Sample restaurant', email: 'admin@harborbistro.local', password: 'HarborAdmin123!' },
];
export async function setting<T>(key: string): Promise<T | undefined> { const [r] = await vendorDb.select().from(s.app_settings).where(eq(s.app_settings.key, key)); return r?.value as T | undefined; }
export async function setSetting(key: string, value: unknown) { await vendorDb.insert(s.app_settings).values({ key, value }).onConflictDoUpdate({ target: s.app_settings.key, set: { value, updated_at: new Date() } }); }
/** The business this PC was set up for, not counting the samples. */
export async function ownStore() { const [t] = await vendorDb.select().from(s.tenants).where(notInArray(s.tenants.slug, SAMPLES.map((x) => x.slug))).orderBy(asc(s.tenants.created_at)).limit(1); return t; }

let current: Edition | null = null;
export const edition = () => current;
export const maskModules = <T extends { modules: Parameters<typeof editionModules>[1] }>(t: T): T => (current ? { ...t, modules: editionModules(current, t.modules) } : t);
export async function setEdition(e: Edition) { await setSetting('edition', e); current = e; }
/** The store already here decides first, then what was chosen before, then what the installer was told. */
export async function loadEdition(fromInstaller?: string): Promise<Edition | null> {
  const own = await ownStore(); let e: unknown = await setting('edition');
  if (own) { const [l] = await vendorDb.select({ mode: s.locations.operating_mode }).from(s.locations).where(eq(s.locations.tenant_id, own.id)).orderBy(asc(s.locations.created_at)).limit(1); if (own.onboarded_at && l) e = editionOf(l.mode); }
  if (!isEdition(e)) e = fromInstaller; if (isEdition(e)) await setEdition(e); else current = null; return current;
}
