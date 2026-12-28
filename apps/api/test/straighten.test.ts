import { describe, expect, it } from 'vitest';
import { scanRows } from '../src/lib/invoiceread.js';
/** 40 close lines of a printed invoice, as word boxes on a photo that is bent by `by` (in line heights at most). Letters differ in height, as in print. */
const photo = (by: (x: number, y: number) => number) => { const words: any[] = []; const want: string[][] = []; let s = 7; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let r = 0; r < 40; r++) { const row = [`IT-${100 + r}`, ...['Scented', 'candle', 'large'].slice(0, 1 + (r % 3)), String(r + 1), `${r + 2}.50`, `${(r + 1) * (r + 2)}.25`]; want.push(row); const y = 600 + r * 50; let x = 100;
    row.forEach((w, i) => { const n = row.length - i; const width = w.length * 15; const at = n === 3 ? 1300 : n === 2 ? 1600 : n === 1 ? 2000 : x; x = at + width + 12; const top = y + by((at + width / 2) / 2200, r / 40) * 50 + (rnd() - 0.5) * 8; words.push({ text: w, x0: at, x1: at + width, y0: top - 14 - rnd() * 2, y1: top + 14 + (/[gp]/.test(w) ? 5 : 0) }); }); }
  return { words, want }; };
describe('rows on a photo that is not flat', () => {
  for (const [name, by] of Object.entries({ flat: () => 0, 'still tilted': (x: number) => x * 1.4, 'held at an angle': (x: number, y: number) => x * (1.3 - 2.6 * y), 'curled paper': (x: number) => Math.sin(x * Math.PI) * 1.1, 'curled the other way': (x: number) => -Math.sin(x * Math.PI) * 1.2, 'one corner lifted': (x: number, y: number) => x * x * y * 1.8, 'curled and at an angle': (x: number, y: number) => x * (0.8 - 1.8 * y) + Math.sin(x * Math.PI) * 0.8 }))
    it(name, () => { const { words, want } = photo(by); const got = scanRows([words]).map((r) => r.cells.map((c) => c.text).join(' ')); expect(got).toEqual(want.map((w) => w.join(' '))); });
});
