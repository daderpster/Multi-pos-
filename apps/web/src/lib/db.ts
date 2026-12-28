import { openDB } from 'idb';
/** Cart recovery and the last product list, kept in the browser so a power cut loses nothing. */
const db = openDB('pos', 1, { upgrade: (d) => { d.createObjectStore('kv'); } });
export const kv = { get: async <T>(k: string): Promise<T | undefined> => (await db).get('kv', k).catch(() => undefined), set: async (k: string, v: unknown) => { await (await db).put('kv', v, k).catch(() => {}); }, del: async (k: string) => { await (await db).delete('kv', k).catch(() => {}); } };
