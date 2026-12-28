import type { FastifyInstance } from 'fastify';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RECIPE_UNITS, recipeQty, recipeSchema, roundHalfUp, zId, type RecipeUnit } from '@pos/shared';
import { rows } from '../db/client.js';
import * as s from '../db/schema.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit, tenantRoute, type Ctx } from '../lib/http.js';
import { emitTenant } from '../lib/realtime.js';
import { getLocation } from '../services/common.js';
import { loadRecipes } from '../services/recipes.js';

type Priced = { id: string; name: string; sku: string; unit: string; price: number; cost: number; avg: number; qty: number; track_inventory: boolean; is_ingredient: boolean };
/** Every product with what one of it costs here: the average paid for what is in stock, or else the cost on the product. */
const priced = async (c: Ctx, location_id: string) => new Map((await rows<Priced>(c.tx, sql`select p.id, p.name, p.sku, p.unit, p.track_inventory, p.is_ingredient, coalesce(l.price_override, p.price)::float as price, p.cost::float as cost, coalesce(b.avg_cost, 0)::float as avg, coalesce(b.qty_on_hand, 0)::float as qty from products p left join location_product_settings l on l.product_id = p.id and l.location_id = ${location_id} left join inventory_balances b on b.product_id = p.id and b.location_id = ${location_id} where not p.is_open_price`)).map((p) => [p.id, p]));
export async function recipeRoutes(app: FastifyInstance) {
  const M = { module: 'restaurant' as const };
  tenantRoute(app, 'GET', '/recipes', { ...M, perm: ['can_manage_catalog', 'can_view_reports'], query: z.object({ location_id: zId }) }, async (c, r) => {
    await getLocation(c, r.query.location_id); const all = await priced(c, r.query.location_id); const see = c.has('can_view_cost_margin'); const dishes = await c.tx.select({ id: s.products.id }).from(s.products).where(and(isNull(s.products.archived_at), eq(s.products.track_inventory, false), eq(s.products.is_open_price, false)));
    const book = await loadRecipes(c, dishes.map((d) => d.id)); const each = (id: string, own: number) => all.get(id)!.avg || own;
    return dishes.map(({ id }) => {
      const p = all.get(id)!; const items = book.items.get(id) ?? []; const parts = book.expand(id, 1); const cost = parts.length ? roundHalfUp(parts.reduce((a, x) => a + x.qty * each(x.product_id, x.cost), 0)) : null; const stocked = parts.filter((x) => x.tracked);
      return { id, name: p.name, sku: p.sku, price: p.price, is_ingredient: p.is_ingredient, cost: see ? cost : null, margin: see && cost !== null && p.price > 0 ? Math.round(((p.price - cost) / p.price) * 1000) / 10 : null, can_make: stocked.length ? Math.max(0, Math.floor(Math.min(...stocked.map((x) => all.get(x.product_id)!.qty / x.qty)) + 1e-6)) : null, short: stocked.filter((x) => all.get(x.product_id)!.qty < x.qty).map((x) => x.name),
        items: items.map((i) => { const g = all.get(i.ingredient_id)!; const inner = !g.track_inventory && book.items.has(g.id) ? book.expand(g.id, 1).reduce((a, x) => a + x.qty * each(x.product_id, x.cost), 0) : each(g.id, g.cost); return { ingredient_id: g.id, name: g.name, stock_unit: g.unit, amount: i.amount, unit: i.unit, option: i.option, cost: see ? roundHalfUp(inner * i.qty) : null }; }) };
    }).sort((a, b) => a.name.localeCompare(b.name));
  });
  /** Things a recipe can use, with what one stock unit costs. */
  tenantRoute(app, 'GET', '/recipes/ingredients', { ...M, perm: 'can_manage_catalog', query: z.object({ location_id: zId }) }, async (c, r) => { await getLocation(c, r.query.location_id); const see = c.has('can_view_cost_margin'); const live = new Set((await c.tx.select({ id: s.products.id }).from(s.products).where(and(isNull(s.products.archived_at), eq(s.products.is_serialized, false)))).map((x) => x.id)); return [...(await priced(c, r.query.location_id)).values()].filter((p) => live.has(p.id)).map(({ id, name, sku, unit, avg, cost, qty, track_inventory, is_ingredient }) => ({ id, name, sku, unit, qty, track_inventory, is_ingredient, cost: see ? avg || cost : null })).sort((a, b) => a.name.localeCompare(b.name)); });
  tenantRoute(app, 'PUT', '/recipes/:product_id', { ...M, perm: 'can_manage_catalog', body: recipeSchema }, async (c, r) => {
    const id = r.params.product_id; const [dish] = await c.tx.select().from(s.products).where(and(eq(s.products.id, id), isNull(s.products.archived_at))).for('update'); if (!dish || dish.is_open_price) throw notFound('Product'); const items = r.body.items;
    if (dish.is_serialized) throw badRequest('SERIALIZED', 'A product with serial numbers cannot have a recipe.');
    const used = new Map((items.length ? await c.tx.select().from(s.products).where(inArray(s.products.id, items.map((i) => i.ingredient_id))) : []).map((p) => [p.id, p])); const options = new Set<string>(); const walk = (g: typeof dish.modifier_groups) => { for (const x of g) for (const o of x.options) { options.add(o.name); if (o.groups) walk(o.groups); } }; walk(dish.modifier_groups);
    const values = items.map((i, sort) => {
      const p = used.get(i.ingredient_id); if (!p || p.archived_at) throw badRequest('NO_INGREDIENT', 'One of the ingredients no longer exists.'); if (p.id === id) throw badRequest('RECIPE_LOOP', 'A dish cannot be an ingredient of itself.'); if (p.is_serialized) throw badRequest('SERIALIZED', `${p.name} has serial numbers, so it cannot be an ingredient.`);
      if (!(RECIPE_UNITS[p.unit as 'each'] as readonly (readonly [string, string])[]).some(([u]) => u === i.unit)) throw badRequest('WRONG_UNIT', `${p.name} is stocked by ${p.unit === 'each' ? 'the piece' : p.unit}. Choose a matching unit.`);
      if (i.option && !options.has(i.option)) throw badRequest('NO_OPTION', `${dish.name} has no choice called ${i.option}.`); const qty = recipeQty(i.amount, i.unit as RecipeUnit); if (qty < 0.0005) throw badRequest('TOO_LITTLE', `The amount of ${p.name} is too small to count.`);
      return { tenant_id: c.tenantId, product_id: id, ingredient_id: p.id, qty, amount: i.amount, unit: i.unit, option: i.option, sort };
    });
    if (new Set(values.map((v) => `${v.ingredient_id}|${v.option ?? ''}`)).size !== values.length) throw badRequest('DUPLICATE_ITEM', 'The same ingredient is listed twice. Add the amounts together.');
    /* a sauce inside a burger may have its own recipe, but nothing may lead back to the burger */
    if (values.length && (await rows(c.tx, sql`with recursive r(id, d) as (select id, 0 from products where id in (${sql.join(values.map((v) => sql`${v.ingredient_id}::uuid`), sql`, `)}) union select i.ingredient_id, r.d + 1 from recipe_items i join r on i.product_id = r.id where r.d < 20) select 1 from r where id = ${id} limit 1`)).length) throw badRequest('RECIPE_LOOP', 'One of the ingredients is itself made with this dish.');
    await c.tx.delete(s.recipe_items).where(eq(s.recipe_items.product_id, id)); if (values.length) await c.tx.insert(s.recipe_items).values(values);
    // The ingredients are counted from now on, not the dish.
    if (values.length && dish.track_inventory) await c.tx.update(s.products).set({ track_inventory: false }).where(eq(s.products.id, id));
    await audit(c, 'recipe_changed', { entity: 'product', entity_id: id, detail: { name: dish.name, ingredients: values.length } }); c.after(() => emitTenant(c.tenantId, 'catalog', {})); return { ingredients: values.length, stopped_counting: values.length > 0 && dish.track_inventory };
  });
}
