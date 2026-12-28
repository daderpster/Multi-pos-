import { sql, type SQL } from 'drizzle-orm';
import { suggestOrder } from '@pos/shared';
import { rows } from '../db/client.js';
import type { Ctx } from '../lib/http.js';
import type { Location } from './common.js';

/** Movements that mean a customer took it. Opening a case uses up the case, and a warehouse is emptied by its transfers. */
export const taken = (a: SQL, warehouse: SQL) => sql`(${a}.type in ('sale', 'recipe') or (${a}.type = 'transfer_out' and (${warehouse} or ${a}.reason = 'Case break')))`;

export async function reorderList(c: Ctx, loc: Location, o: { window: number; cover: number }) {
  const wh = sql`${loc.is_warehouse}::boolean`; const start = sql`(now() - make_interval(days => ${o.window}::int))`;
  const list = await rows<Record<string, any>>(c.tx, sql`
    with m as (
      select a.product_id, a.type, a.reason, a.qty_before, a.qty_delta, a.qty_after, a.created_at, lead(a.created_at) over w as nxt, row_number() over w as n
      from inventory_adjustments a where a.location_id = ${loc.id} and a.created_at >= ${start} window w as (partition by a.product_id order by a.created_at, a.id)
    ), f as (
      select p.id, (select min(a.created_at) from inventory_adjustments a where a.location_id = ${loc.id} and a.product_id = p.id) as first_in from products p where p.track_inventory and p.archived_at is null
    ), u as (
      select m.product_id, -sum(m.qty_delta) filter (where ${taken(sql`m`, wh)} or m.type in ('return', 'layaway_cancel')) as used,
        sum(case when m.qty_after <= 0 then greatest(extract(epoch from coalesce(m.nxt, now()) - m.created_at), 0) else 0 end + case when m.n = 1 and m.qty_before <= 0 and f.first_in < ${start} then extract(epoch from m.created_at - ${start}) else 0 end) / 86400 as days_out
      from m join f on f.id = m.product_id group by m.product_id
    ), po as (
      select i.product_id, sum(i.qty_ordered - i.qty_received - i.qty_cancelled) as qty from po_items i join purchase_orders o on o.id = i.po_id where o.location_id = ${loc.id} and o.status in ('ordered', 'partial') group by 1
    ), tr as (
      select i.product_id, sum(i.qty_sent) as qty from transfer_items i join stock_transfers t on t.id = i.transfer_id where t.to_location_id = ${loc.id} and t.status = 'in_transit' group by 1
    )
    select p.id as product_id, p.name, p.sku, p.unit, p.cost::float as cost, p.supplier_id, su.name as supplier, su.lead_days, coalesce(b.qty_on_hand, 0)::float as on_hand, (coalesce(po.qty, 0) + coalesce(tr.qty, 0))::float as on_order, coalesce(l.min_qty, 0)::float as min_qty, coalesce(l.max_qty, 0)::float as max_qty,
      coalesce(u.used, 0)::float as used, coalesce(u.days_out, 0)::float as days_out, least(${o.window}::float, coalesce(extract(epoch from now() - f.first_in) / 86400, 0))::float as days_known
    from products p join f on f.id = p.id left join suppliers su on su.id = p.supplier_id and su.archived_at is null left join location_product_settings l on l.product_id = p.id and l.location_id = ${loc.id} left join inventory_balances b on b.product_id = p.id and b.location_id = ${loc.id}
      left join u on u.product_id = p.id left join po on po.product_id = p.id left join tr on tr.product_id = p.id
    where coalesce(l.is_active, true) order by su.name nulls last, p.name`);
  const items = list.flatMap(({ days_out, days_known, ...x }) => { const s = suggestOrder({ ...x, days_out, days_known } as never, o.cover); return s ? [{ ...x, supplier_id: x.supplier ? x.supplier_id : null, ...s }] : []; });
  return { ...o, checked: list.length, items };
}

/** On the shelf, there since before the period began, and nobody took one since. */
export async function slowStock(c: Ctx, loc: Location, days: number, today: string) {
  const see = c.has('can_view_cost_margin'); const wh = sql`${loc.is_warehouse}::boolean`; const since = sql`(now() - make_interval(days => ${days}::int))`;
  const [list, [all]] = [await rows<Record<string, any>>(c.tx, sql`
    select x.*, floor(extract(epoch from now() - coalesce(x.last_sold, x.first_in)) / 86400)::int as days from (
      select p.id as product_id, p.name, p.sku, p.unit, p.is_ingredient, ca.name as category, su.name as supplier, b.qty_on_hand::float as on_hand, coalesce(l.price_override, p.price)::float as price, p.cost::float as cost,
        (select coalesce(sum(y.qty_remaining * y.unit_cost), 0) from inventory_cost_layers y where y.location_id = b.location_id and y.product_id = p.id)::float as value,
        (select max(a.created_at) from inventory_adjustments a where a.location_id = b.location_id and a.product_id = p.id and ${taken(sql`a`, wh)}) as last_sold, (select min(a.created_at) from inventory_adjustments a where a.location_id = b.location_id and a.product_id = p.id) as first_in,
        (select m.name from promotions m where m.archived_at is null and m.is_active and m.applies_to = 'products' and m.target_ids ? p.id::text and (m.ends_on is null or m.ends_on >= ${today}::date) and (jsonb_array_length(m.location_ids) = 0 or m.location_ids ? ${loc.id}::text) limit 1) as offer
      from inventory_balances b join products p on p.id = b.product_id left join categories ca on ca.id = p.category_id left join suppliers su on su.id = p.supplier_id left join location_product_settings l on l.product_id = p.id and l.location_id = b.location_id
      where b.location_id = ${loc.id} and b.qty_on_hand > 0 and p.track_inventory and p.archived_at is null) x
    where x.first_in < ${since} and (x.last_sold is null or x.last_sold < ${since}) order by x.value desc, x.name limit 5000`), await rows<{ v: number }>(c.tx, sql`select coalesce(sum(y.qty_remaining * y.unit_cost), 0)::float as v from inventory_cost_layers y join products p on p.id = y.product_id where y.location_id = ${loc.id} and p.archived_at is null`)];
  return { days, today, stock_value: see ? Math.round(all.v) : null, items: list.map((x) => ({ ...x, value: see ? Math.round(x.value) : null, cost: see ? x.cost : null })) };
}
