import { dotsPerMm, encodeBarcode, fitBarcode, labelText, zplBitmap, type LabelData, type LabelLayout } from '@pos/shared';
import type { LabelPrinter } from './printers';
const FONT = 'Arial, "Liberation Sans", sans-serif';
/** Breaks between words, and inside a word only when it is wider than the box. */
function lines(x: CanvasRenderingContext2D, text: string, w: number): string[] {
  const o: string[] = []; let l = ''; for (const word of text.split(/\s+/).filter(Boolean)) { const t = l ? `${l} ${word}` : word; if (x.measureText(t).width <= w) { l = t; continue; } if (l) o.push(l); l = word; while (x.measureText(l).width > w && l.length > 1) { let n = l.length - 1; while (n > 1 && x.measureText(l.slice(0, n)).width > w) n--; o.push(l.slice(0, n)); l = l.slice(n); } } if (l) o.push(l); return o;
}
/** Draws one label in the printer's own dots, black or white only. Text too large for its box is made smaller, and only then cut. */
export function drawLabel(l: LabelLayout, d: LabelData, p: Pick<LabelPrinter, 'dpi'> & Partial<LabelPrinter>): HTMLCanvasElement {
  const k = dotsPerMm(p.dpi); const c = document.createElement('canvas'); c.width = Math.round(l.w * k); c.height = Math.round(l.h * k); const x = c.getContext('2d', { willReadFrequently: true })!; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#000'; const dx = Math.round((p.dx ?? 0) * k); const dy = Math.round((p.dy ?? 0) * k);
  const text = (t: string, bx: number, by: number, bw: number, bh: number, pt: number, bold: boolean, align: string) => {
    let px = (pt / 72) * 25.4 * k; const least = px * 0.55; let ls: string[]; for (;;) { x.font = `${bold ? 700 : 400} ${px}px ${FONT}`; ls = lines(x, t, bw); if ((ls.length * px * 1.12 <= bh + px * 0.15 && ls.every((s) => x.measureText(s).width <= bw) && !broken(ls, t)) || px <= least) break; px *= 0.96; }
    const room = Math.max(1, Math.floor((bh + px * 0.15) / (px * 1.12))); if (ls.length > room) { ls = ls.slice(0, room); let s = ls[room - 1]; while (s && x.measureText(`${s}…`).width > bw) s = s.slice(0, -1); ls[room - 1] = `${s}…`; }
    const top = by + (bh - ls.length * px * 1.12) / 2; ls.forEach((s, i) => { const w = x.measureText(s).width; x.fillText(s, bx + (align === 'left' ? 0 : align === 'right' ? bw - w : (bw - w) / 2), top + i * px * 1.12 + px * 0.92); });
  };
  for (const i of l.items) {
    const [bx, by, bw, bh] = [Math.round(i.x * k) + dx, Math.round(i.y * k) + dy, Math.round(i.w * k), Math.round(i.h * k)]; const t = labelText(i, d); if (!t) continue; if (i.kind !== 'barcode') { text(t, bx, by, bw, bh, i.size, i.bold, i.align); continue; }
    const b = encodeBarcode(t); if (!b) continue; const f = fitBarcode(b.modules.length, bw, k); const foot = i.digits ? Math.min(bh / 2, Math.round((i.size / 72) * 25.4 * k * 1.15)) : 0; const at = bx + Math.round(i.align === 'left' ? 0 : i.align === 'right' ? bw - f.width : (bw - f.width) / 2);
    for (let m = 0; m < b.modules.length; m++) if (b.modules[m] === '1') x.fillRect(at + m * f.module, by, f.module, Math.round(bh - foot)); if (foot) text(b.text, bx, by + bh - foot, bw, foot, i.size, i.bold, i.align);
  }
  const im = x.getImageData(0, 0, c.width, c.height); for (let n = 0; n < im.data.length; n += 4) { const v = im.data[n] < 150 ? 0 : 255; im.data[n] = im.data[n + 1] = im.data[n + 2] = v; im.data[n + 3] = 255; } x.putImageData(im, 0, 0); return c;
}
const broken = (ls: string[], t: string) => ls.join(' ') !== t.split(/\s+/).filter(Boolean).join(' ');
export function labelZpl(l: LabelLayout, d: LabelData, p: LabelPrinter): string {
  const c = drawLabel(l, d, p); const im = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data; const stride = Math.ceil(c.width / 8); const bits = new Uint8Array(stride * c.height);
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) if (im[(y * c.width + x) * 4] === 0) bits[y * stride + (x >> 3)] |= 128 >> (x & 7); return zplBitmap(bits, c.width, c.height, d.qty, p.dark);
}
