import { asc, eq, inArray } from 'drizzle-orm';
import * as s from '../db/schema.js';
import type { Ctx } from '../lib/http.js';

type Item = typeof s.recipe_items.$inferSelect; type P = Pick<typeof s.products.$inferSelect, 'id' | 'name' | 'cost' | 'track_inventory'>;
export interface Part { product_id: string; name: string; qty: number; tracked: boolean; cost: number }
const DEPTH = 6;
/**
 * Recipes of these products and of everything inside them. An ingredient that counts its own stock is taken from stock.
 * One that does not, such as a sauce made in the kitchen, is worked out from its own recipe.
 */
export async function loadRecipes(c: Ctx, ids: string[]) {
  const items = new Map<string, Item[]>(); const info = new Map<string, P>(); let todo = [...new Set(ids)]; const seen = new Set<string>();
  for (let d = 0; d < DEPTH && todo.length; d++) {
    todo.forEach((x) => seen.add(x)); const list = await c.tx.select({ i: s.recipe_items, p: { id: s.products.id, name: s.products.name, cost: s.products.cost, track_inventory: s.products.track_inventory } }).from(s.recipe_items).innerJoin(s.products, eq(s.products.id, s.recipe_items.ingredient_id)).where(inArray(s.recipe_items.product_id, todo)).orderBy(asc(s.recipe_items.sort));
    for (const { i, p } of list) { items.set(i.product_id, [...(items.get(i.product_id) ?? []), i]); info.set(p.id, p); }
    todo = [...new Set(list.filter((x) => !x.p.track_inventory).map((x) => x.p.id))].filter((x) => !seen.has(x));
  }
  /** What `qty` of a product takes, with the choices the customer made. Empty when it has no recipe. */
  const expand = (product_id: string, qty: number, modifiers: { name: string }[] = []): Part[] => {
    const out = new Map<string, Part>();
    const walk = (id: string, n: number, d: number) => { for (const i of items.get(id) ?? []) {
      const times = i.option === null ? 1 : modifiers.filter((m) => m.name === i.option).length; if (!times) continue; const p = info.get(i.ingredient_id)!; const q = n * i.qty * times;
      if (!p.track_inventory && items.has(p.id) && d < DEPTH) { walk(p.id, q, d + 1); continue; }
      const x = out.get(p.id) ?? { product_id: p.id, name: p.name, qty: 0, tracked: p.track_inventory, cost: p.cost }; x.qty += q; out.set(p.id, x);
    } };
    walk(product_id, qty, 0); return [...out.values()].map((x) => ({ ...x, qty: Math.round(x.qty * 1000) / 1000 })).filter((x) => x.qty > 0).sort((a, b) => a.product_id.localeCompare(b.product_id));
  };
  return { items, expand };
}
