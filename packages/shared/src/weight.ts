export const UNITS = ['each', 'kg', 'lb'] as const;
export type Unit = (typeof UNITS)[number];
export const byWeight = (p?: { unit?: string } | null) => !!p?.unit && p.unit !== 'each';
/** 2 for counted items, 0.452 kg for weighed ones. */
export const qtyText = (qty: number, unit?: string) => (unit && unit !== 'each' ? `${Number(qty.toFixed(3))} ${unit}` : String(Number(qty.toFixed(3))));

/** Labels from a deli or butcher scale: two digits for the kind, five for the item, five for the weight or price, one check digit. */
export interface ScaleLabel { plu: string; weight?: number; cents?: number }
export function readScaleLabel(code: string, s: { weight_label_prefix?: string; price_label_prefix?: string }): ScaleLabel | null {
  const c = /^\d{12}$/.test(code) ? `0${code}` : code; if (!/^\d{13}$/.test(c)) return null; const kind = c.slice(0, 2); const by = kind === s.weight_label_prefix ? 'weight' : kind === s.price_label_prefix ? 'price' : null; if (!by) return null;
  const sum = [...c.slice(0, 12)].reduce((t, d, i) => t + Number(d) * (i % 2 ? 3 : 1), 0); if ((10 - (sum % 10)) % 10 !== Number(c[12])) return null;
  const v = Number(c.slice(7, 12)); return by === 'weight' ? { plu: c.slice(2, 7), weight: v / 1000 } : { plu: c.slice(2, 7), cents: v };
}
/** Enough decimals that price x quantity gives back the price on the label. */
export const qtyForPrice = (cents: number, unit_price: number) => (unit_price > 0 ? Number((cents / unit_price).toFixed(5)) : 0);

const IN_KG: Record<string, number> = { kg: 1, g: 0.001, lb: 0.45359237, lbs: 0.45359237, oz: 0.028349523125 };
/** Reads one line from a scale, such as "ST,GS,+  0.452kg". A weight that is still moving is marked, so nobody sells it by mistake. */
export function readScaleLine(line: string, want: string): { weight: number; steady: boolean } | null {
  const m = /([+-]?)\s*(\d+(?:\.\d+)?)\s*(kg|lbs?|oz|g)?(?![a-z])/i.exec(line); if (!m) return null; const from = (m[3] ?? want).toLowerCase(); const w = Number(m[2]) * (IN_KG[from] / (IN_KG[want] ?? 1));
  return { weight: Number(((m[1] === '-' ? -1 : 1) * w).toFixed(3)), steady: !/(^|[^a-z])(US|UN|SD|OL|M)([^a-z]|$)|\?/.test(line) };
}
