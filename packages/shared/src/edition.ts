import type { ModuleKey } from './permissions.js';

/** What a PC was installed as. Each one is a complete POS for that kind of business; the other kind's screens are not there. */
export const EDITIONS = {
  retail: { name: 'Retail store', about: 'Shops, supermarkets, boutiques: barcodes, stock, returns, layaways', modes: ['retail'], without: ['restaurant', 'kiosk_qr'] },
  restaurant: { name: 'Restaurant or bar', about: 'Restaurants, bars, cafés: tables, kitchen display, split bills, order numbers', modes: ['full_service', 'qsr'], without: ['layaway'] },
} as const satisfies Record<string, { name: string; about: string; modes: readonly string[]; without: readonly ModuleKey[] }>;
export type Edition = keyof typeof EDITIONS;
export const EDITION_KEYS = Object.keys(EDITIONS) as Edition[];
export const isEdition = (x: unknown): x is Edition => typeof x === 'string' && x in EDITIONS;
export const editionOf = (mode: string): Edition => (mode === 'retail' ? 'retail' : 'restaurant');
/** Without an edition (the hosted service) every type of business is possible. */
export const allowsMode = (e: Edition | null | undefined, mode: string) => !e || (EDITIONS[e].modes as readonly string[]).includes(mode);
export function editionModules(e: Edition | null | undefined, m: Partial<Record<ModuleKey, boolean>>): Partial<Record<ModuleKey, boolean>> {
  return e ? { ...m, ...Object.fromEntries(EDITIONS[e].without.map((k) => [k, false])) } : m;
}
/** Recovery codes are typed by hand, so case, spaces and dashes do not matter. */
export const cleanCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
