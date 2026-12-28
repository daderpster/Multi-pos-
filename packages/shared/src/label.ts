import { z } from 'zod';

/* A label is drawn once, as the printer's own dots. The same dots are shown on screen and sent to the printer, so what you see is what is printed. */
export const LABEL_KINDS = ['name', 'price', 'price2', 'price3', 'barcode', 'sku', 'business', 'text'] as const;
export type LabelKind = (typeof LABEL_KINDS)[number];
const mm = z.number().min(0).max(300);
/** Positions and sizes in millimetres from the top left corner; text size in points. */
export const labelItemSchema = z.object({ id: z.string().min(1).max(40), kind: z.enum(LABEL_KINDS), x: mm, y: mm, w: mm.min(1), h: mm.min(1), size: z.number().min(3).max(120).default(9), bold: z.boolean().default(false), align: z.enum(['left', 'center', 'right']).default('center'), text: z.string().max(120).default(''), /** barcode: the number below the bars */ digits: z.boolean().default(true) });
export const labelLayoutSchema = z.object({ id: z.string().min(1).max(40), name: z.string().trim().min(1).max(60), w: z.number().min(10).max(220), h: z.number().min(8).max(300), items: z.array(labelItemSchema).max(20) });
export type LabelItem = z.output<typeof labelItemSchema>; export type LabelLayout = z.output<typeof labelLayoutSchema>;
export interface LabelData { name: string; barcode: string; sku: string; business: string; prices: { code: string; cents: number }[]; qty: number }

const r1 = (n: number) => Math.round(n * 10) / 10;
/** A tidy label for any size: name, one price per currency, barcode and SKU. */
export function defaultLabel(w = 57.2, h = 31.8, currencies = 1, id = 'standard', name = 'Standard label'): LabelLayout {
  const m = Math.min(2, w * 0.04); const inner = w - 2 * m; const n = Math.max(1, Math.min(3, currencies)); const pt = (mmHigh: number) => Math.max(4, Math.round(mmHigh * 2.835 * 2) / 2); const each = inner / n;
  const it = (kind: LabelKind, x: number, y: number, iw: number, ih: number, size: number, bold = false): LabelItem => ({ id: kind, kind, x: r1(x), y: r1(y), w: r1(iw), h: r1(ih), size, bold, align: 'center', text: '', digits: true });
  return { id, name, w, h, items: [it('name', m, h * 0.04, inner, h * 0.25, pt(h * 0.1), true), ...Array.from({ length: n }, (_, i) => it((['price', 'price2', 'price3'] as const)[i], m + i * each, h * 0.3, each, h * 0.18, pt(h * (n === 1 ? 0.16 : n === 2 ? 0.115 : 0.08)), true)), it('barcode', m, h * 0.5, inner, h * 0.36, pt(h * 0.075)), it('sku', m, h * 0.87, inner, h * 0.1, pt(h * 0.075))] };
}
/** The store's own layouts, or the standard one while there are none. */
export const labelLayouts = (own: LabelLayout[] | undefined, currencies: number): LabelLayout[] => (own?.length ? own : [defaultLabel(undefined, undefined, currencies)]);

const SIGN: Record<string, string> = { USD: '$', EUR: '€', GBP: '£' };
export const labelPrice = (p: { code: string; cents: number }) => { const n = (p.cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return SIGN[p.code] ? `${SIGN[p.code]}${n}` : `${p.code} ${n}`; };
export function labelText(i: LabelItem, d: LabelData): string {
  const price = (n: number) => (d.prices[n] ? labelPrice(d.prices[n]) : '');
  switch (i.kind) { case 'name': return d.name; case 'sku': return d.sku; case 'business': return d.business; case 'text': return i.text; case 'price': return price(0); case 'price2': return price(1); case 'price3': return price(2); case 'barcode': return d.barcode; }
}

/* ---- barcodes ---- */
const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011']; const PAR = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
const flip = (s: string) => s.replace(/./g, (c) => (c === '1' ? '0' : '1')); const back = (s: string) => [...s].reverse().join('');
const eanCheck = (d12: string) => (10 - ([...d12].reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0) % 10)) % 10;
const ean13 = (d: string) => `101${[...d.slice(1, 7)].map((c, i) => (PAR[Number(d[0])][i] === 'L' ? L[Number(c)] : back(flip(L[Number(c)])))).join('')}01010${[...d.slice(7)].map((c) => flip(L[Number(c)])).join('')}101`;
const C128 = '212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112'.split(' ');
const bars = (s: string) => [...s].map((c, i) => (i % 2 ? '0' : '1').repeat(Number(c))).join('');
/** Code 128: pairs of digits share one symbol, so a code made of digits is about half as wide. */
function code128(s: string): string {
  const run = (i: number) => /^\d*/.exec(s.slice(i))![0].length; const out: number[] = []; let set: 'B' | 'C' = run(0) >= 4 || (run(0) === s.length && s.length % 2 === 0) ? 'C' : 'B'; out.push(set === 'C' ? 105 : 104);
  for (let i = 0; i < s.length;) {
    if (set === 'C') { if (run(i) >= 2) { out.push(Number(s.slice(i, i + 2))); i += 2; } else { set = 'B'; out.push(100); } }
    else { const n = run(i); if (n % 2 === 0 && (n >= 6 || (n >= 4 && i + n === s.length))) { set = 'C'; out.push(99); } else { out.push(s.charCodeAt(i) - 32); i++; } }
  }
  out.push(out.reduce((a, v, i) => a + v * Math.max(1, i), 0) % 103, 106); return out.map((v) => bars(C128[v])).join('');
}
export interface Barcode { type: 'EAN-13' | 'Code 128'; modules: string; text: string }
/** Store codes (12 or 13 digits with a correct check digit) as EAN-13, anything else as Code 128. Null when it cannot be a barcode. */
export function encodeBarcode(code: string): Barcode | null {
  const t = code.trim(); if (!t || t.length > 60 || /[^\x20-\x7e]/.test(t)) return null; const d = /^\d{12,13}$/.test(t) ? t.padStart(13, '0') : '';
  return d && eanCheck(d.slice(0, 12)) === Number(d[12]) ? { type: 'EAN-13', modules: ean13(d), text: t } : { type: 'Code 128', modules: code128(t), text: t };
}
/** The thinnest bar that ordinary scanners read well, and the widest that still looks neat. */
const THIN = 0.165; const WIDE = 0.34; const QUIET = 10;
/** Whole dots per bar, so every bar is sharp. Bars never grow past a neat size, and shrink to stay inside their box. */
export function fitBarcode(modules: number, box: number, dpmm: number): { module: number; width: number; ok: boolean } {
  const cap = Math.max(1, Math.floor(WIDE * dpmm)); const least = Math.ceil(THIN * dpmm); let m = Math.min(cap, Math.floor(box / (modules + 2 * QUIET))); if (m < least) m = Math.min(least, Math.floor(box / (modules + 6))); m = Math.max(1, m);
  return { module: m, width: m * modules, ok: m >= least && m * modules <= box };
}
export const DPI = [203, 300, 600] as const; /** Printers count in whole dots per millimetre: 203 dpi is 8, 300 is 12 (11.8), 600 is 24 (23.6). */
export const dotsPerMm = (dpi: number) => (dpi >= 600 ? 23.6 : dpi >= 300 ? 11.8 : 8);
/** What would go wrong on paper, in words for the person at the printer. */
export function labelProblems(l: LabelLayout, d: LabelData, dpi: number): string[] {
  const o: string[] = []; for (const i of l.items) {
    if (i.x + i.w > l.w + 0.05 || i.y + i.h > l.h + 0.05) o.push(`${i.kind === 'barcode' ? 'The barcode' : 'Something'} sticks out over the edge of the label.`);
    if (i.kind !== 'barcode') continue; if (l.items.some((o2) => o2 !== i && labelText(o2, d) && o2.x < i.x + i.w - 0.05 && i.x < o2.x + o2.w - 0.05 && o2.y < i.y + i.h - 0.05 && i.y < o2.y + o2.h - 0.05)) o.push('Something overlaps the barcode, so scanners may not read it. Move them apart.'); const b = encodeBarcode(d.barcode); if (!b) { o.push(`${d.name}: the code “${d.barcode}” cannot be printed as a barcode.`); continue; }
    if (!fitBarcode(b.modules.length, Math.round(i.w * dotsPerMm(dpi)), dotsPerMm(dpi)).ok) o.push(`${d.name}: the code ${d.barcode} is too long for this width, so scanners may not read it. Make the barcode box or the label wider, or use a shorter code.`);
  }
  return [...new Set(o)];
}

/* ---- to the printer ---- */
const REP = (n: number) => { let o = ''; while (n > 419) { o += 'z'; n -= 400; } if (n >= 20) { o += String.fromCharCode(102 + Math.floor(n / 20)); n %= 20; } return n ? o + String.fromCharCode(70 + n) : o; };
/** Zebra's own compression: a letter for a repeat count, "," for blank to the end of the line, "!" for black, ":" for the same line again. */
export function zplPack(bytes: Uint8Array, stride: number): string {
  let out = ''; let last = ''; for (let y = 0; y < bytes.length; y += stride) {
    const hex = [...bytes.subarray(y, y + stride)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase(); if (hex === last) { out += ':'; continue; } last = hex;
    const end = /(0+|F+)$/.exec(hex); const body = end ? hex.slice(0, end.index) : hex; out += body.replace(/(.)\1*/g, (r, c: string) => (r.length > 2 ? REP(r.length) + c : r)) + (end ? (end[0][0] === '0' ? ',' : '!') : '');
  }
  return out;
}
/** One label as ZPL. `bits` holds one bit per dot, 1 is black. The shifts are cleared, because another program may have left its own in the printer. */
export function zplBitmap(bits: Uint8Array, w: number, h: number, qty = 1, darkness = 0): string {
  const stride = Math.ceil(w / 8); const n = stride * h; if (bits.length !== n) throw new Error('The picture does not have the size of the label.');
  return `^XA^PW${w}^LL${h}^LH0,0^LS0^LT0${darkness ? `^MD${Math.max(-30, Math.min(30, Math.round(darkness)))}` : ''}^FO0,0^GFA,${n},${n},${stride},${zplPack(bits, stride)}^FS^PQ${Math.max(1, Math.min(500, Math.floor(qty)))}^XZ`;
}
