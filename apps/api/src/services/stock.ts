import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { roundHalfUp } from '@pos/shared';
import * as s from '../db/schema.js';
import type { Ctx } from '../lib/http.js';
import { badRequest, conflict } from '../lib/errors.js';
import { emitTenant } from '../lib/realtime.js';

export type StockType = 'count' | 'opening' | 'receive' | 'sale' | 'return' | 'damage' | 'spoilage' | 'transfer_out' | 'transfer_in' | 'rtv' | 'layaway_cancel' | 'recipe';
/** Part of a delivery that goes bad on a day. */
export interface Batch { expires_on: string; qty: number }
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Locks balances in a fixed order so two registers selling the same basket cannot deadlock. */
export async function lockBalances(c: Ctx, location_id: string, productIds: string[]) {
  const ids = [...new Set(productIds)].sort();
  if (!ids.length) return new Map<string, typeof s.inventory_balances.$inferSelect>();
  await c.tx.insert(s.inventory_balances).values(ids.map((product_id) => ({ tenant_id: c.tenantId, location_id, product_id }))).onConflictDoNothing();
  const list = await c.tx.select().from(s.inventory_balances).where(and(eq(s.inventory_balances.location_id, location_id), inArray(s.inventory_balances.product_id, ids))).orderBy(asc(s.inventory_balances.product_id)).for('update');
  return new Map(list.map((b) => [b.product_id, b]));
}
/** The single path for every stock movement: balance, FIFO layers, moving average and ledger change together. */
export async function moveStock(c: Ctx, m: { location_id: string; product_id: string; delta: number; type: StockType; unit_cost?: number; reason?: string; reference_id?: string; approved_by?: string | null; allow_negative?: boolean; at?: Date; /** adding: when it expires */ expires?: Batch[]; /** removing: take it from this delivery first */ layer_id?: string }) {
  const bal = (await lockBalances(c, m.location_id, [m.product_id])).get(m.product_id)!;
  const before = bal.qty_on_hand; const delta = r3(m.delta); const after = r3(before + delta);
  if (delta < 0 && after < 0 && !m.allow_negative) throw conflict('INSUFFICIENT_STOCK', `Only ${before} on hand.`, { product_id: m.product_id, on_hand: before });
  let avg = bal.avg_cost; let fifo = 0; let avgCost = 0; const batches: Batch[] = [];
  if (delta > 0) {
    const unit = m.unit_cost ?? avg;
    const held = Math.max(0, before); avg = (held * avg + delta * unit) / (held + delta);
    // Units that only repay an earlier oversell are already gone, so they never become a sellable layer.
    let gone = r3(delta - Math.max(0, Math.min(delta, after))); let rest = delta; const parts: { expires_on: string | null; qty: number }[] = [];
    for (const b of [...(m.expires ?? [])].sort((x, y) => x.expires_on.localeCompare(y.expires_on))) { const n = r3(Math.min(rest, b.qty)); if (n > 0) { parts.push({ expires_on: b.expires_on, qty: n }); rest = r3(rest - n); } }
    if (rest > 0) parts.push({ expires_on: null, qty: rest });
    await c.tx.insert(s.inventory_cost_layers).values(parts.map((p) => { const lost = Math.min(gone, p.qty); gone = r3(gone - lost); return { tenant_id: c.tenantId, location_id: m.location_id, product_id: m.product_id, qty_received: p.qty, qty_remaining: r3(p.qty - lost), unit_cost: roundHalfUp(unit), source: m.type, source_id: m.reference_id, expires_on: p.expires_on }; }));
    fifo = roundHalfUp(delta * unit); avgCost = fifo;
  } else if (delta < 0) {
    let need = -delta; let cost = 0;
    const layers = await c.tx.select().from(s.inventory_cost_layers).where(and(eq(s.inventory_cost_layers.location_id, m.location_id), eq(s.inventory_cost_layers.product_id, m.product_id), gt(s.inventory_cost_layers.qty_remaining, 0))).orderBy(asc(s.inventory_cost_layers.received_at), asc(s.inventory_cost_layers.id)).for('update'); if (m.layer_id) { const i = layers.findIndex((l) => l.id === m.layer_id); if (i < 0) throw badRequest('BATCH_GONE', 'Nothing is left of that delivery.'); layers.unshift(...layers.splice(i, 1)); }
    for (const l of layers) { if (need <= 0) break; const take = Math.min(need, l.qty_remaining); cost += take * l.unit_cost; if (l.expires_on) batches.push({ expires_on: l.expires_on, qty: take }); need = r3(need - take); await c.tx.update(s.inventory_cost_layers).set({ qty_remaining: r3(l.qty_remaining - take) }).where(eq(s.inventory_cost_layers.id, l.id)); }
    if (need > 0) { let fb = avg; if (!fb) { const [p] = await c.tx.select({ cost: s.products.cost }).from(s.products).where(eq(s.products.id, m.product_id)); fb = p?.cost ?? 0; } cost += need * fb; }
    fifo = roundHalfUp(cost); avgCost = roundHalfUp(-delta * avg);
  }
  const now = m.at ?? new Date();
  await c.tx.update(s.inventory_balances).set({ qty_on_hand: after, avg_cost: Math.round(avg * 10000) / 10000, updated_at: now, ...(m.type === 'count' ? { last_counted_at: now } : {}), ...(before > 0 && after <= 0 ? { stockout_at: now } : after > 0 ? { stockout_at: null } : {}) }).where(eq(s.inventory_balances.id, bal.id));
  await c.tx.insert(s.inventory_adjustments).values({ tenant_id: c.tenantId, location_id: m.location_id, product_id: m.product_id, type: m.type, qty_before: before, qty_delta: delta, qty_after: after, unit_cost: delta ? roundHalfUp(fifo / Math.abs(delta)) : 0, cost_value: delta < 0 ? -fifo : fifo, reason: m.reason ?? '', user_id: c.user.id, approved_by: m.approved_by, reference_id: m.reference_id, created_at: now });
  c.after(() => emitTenant(c.tenantId, 'stock', { location_id: m.location_id, product_id: m.product_id, qty: after }));
  return { before, after, fifo, avg: avgCost, batches };
}

/** Moves serialized units between states, refusing any that are not where the caller claims. */
export async function moveSerials(c: Ctx, o: { product_id: string; location_id: string; serials: string[]; expected: number; from: 'new' | 'in_stock' | 'in_transit' | 'sold'; to: 'in_stock' | 'in_transit' | 'sold' | 'returned_to_vendor' | 'written_off' | 'returned_damaged'; to_location_id?: string; sale_id?: string | null }) {
  const list = o.serials.map((x) => x.trim()).filter(Boolean);
  if (list.length !== o.expected || new Set(list).size !== list.length) throw badRequest('SERIALS_REQUIRED', `Enter ${o.expected} different serial number(s) for this item.`, { product_id: o.product_id });
  for (const serial_number of list) {
    if (o.from === 'new') {
      // A unit bought back from a vendor return may legitimately come in again.
      const r = await c.tx.insert(s.serialized_units).values({ tenant_id: c.tenantId, product_id: o.product_id, location_id: o.location_id, serial_number, status: o.to }).onConflictDoUpdate({ target: [s.serialized_units.tenant_id, s.serialized_units.product_id, s.serialized_units.serial_number], set: { status: o.to, location_id: o.location_id, updated_at: new Date() }, setWhere: sql`${s.serialized_units.status} in ('returned_to_vendor')` }).returning();
      if (!r.length) throw conflict('SERIAL_EXISTS', `Serial ${serial_number} is already recorded.`);
    } else {
      const r = await c.tx.update(s.serialized_units).set({ status: o.to, location_id: o.to_location_id ?? o.location_id, updated_at: new Date(), ...(o.sale_id !== undefined ? { sale_id: o.sale_id } : {}) }).where(and(eq(s.serialized_units.product_id, o.product_id), eq(s.serialized_units.serial_number, serial_number), eq(s.serialized_units.status, o.from), ...(o.from === 'in_stock' ? [eq(s.serialized_units.location_id, o.location_id)] : []))).returning();
      if (!r.length) throw conflict('SERIAL_NOT_AVAILABLE', `Serial ${serial_number} is not ${o.from.replace('_', ' ')} here.`, { serial_number });
    }
  }
}
