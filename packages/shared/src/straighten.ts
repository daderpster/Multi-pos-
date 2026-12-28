/** A word on a photo: left, right, and the height of its middle. One line of print is roughly 17 high here, a word 10. */
export interface Spot { x0: number; x1: number; y: number }
const mid = (s: Spot) => (s.x0 + s.x1) / 2;
/** How much each kind of bend is held back. Paper bends smoothly, so the last two, which can shift a single column, are kept small. */
const STIFF = [1e-3, 1e-3, 1e-3, 1, 1];
/** Solves a small set of equations. */
function solve(m: number[][], v: number[]): number[] {
  const n = v.length; const a = m.map((r, i) => [...r, v[i]]);
  for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r; [a[i], a[p]] = [a[p], a[i]]; for (let r = 0; r < n; r++) if (r !== i) { const f = a[r][i] / a[i][i]; for (let k = i; k <= n; k++) a[r][k] -= f * a[i][k]; } }
  return a.map((r, i) => r[n] / r[i]);
}
/**
 * The row of each word on a photo of paper that was curled or held at an angle, where rows slope differently at the top, the bottom and the sides.
 * Several bends of the page are tried. Each is improved with words that stand side by side, first close together, then across wider gaps.
 * The one with the straightest rows wins. Gives one height per word, the same for all words of a row,
 * and `at(x)`: what to do with the picture in a column to make it flat, as new height = old height * scale + move.
 */
export function straighten(spots: Spot[]): { rows: number[]; at: (x: number) => { scale: number; move: number }; /** how far words had to move, at most */ most: number } {
  if (!spots.length) return { rows: [], at: () => ({ scale: 1, move: 0 }), most: 0 }; const left = Math.min(...spots.map((s) => s.x0)); const top = Math.min(...spots.map((s) => s.y)); const W = Math.max(1, Math.max(...spots.map((s) => s.x1)) - left); const H = Math.max(1, Math.max(...spots.map((s) => s.y)) - top); const none = [0, 0, 0, 0, 0];
  const forms = spots.map((s) => { const x = (mid(s) - left) / W; const y = (s.y - top) / H; return [x, x * y, x * x, x * x * y, x * x * x]; });
  const flatten = (bend: number[]) => spots.map((s, i) => s.y + forms[i][0] * bend[0] + forms[i][1] * bend[1] + forms[i][2] * bend[2] + forms[i][3] * bend[3] + forms[i][4] * bend[4]);
  // For each word, the ones to its right that could be on the same row.
  const order = spots.map((_, i) => i).sort((a, b) => spots[a].y - spots[b].y); const near = spots.map(() => [] as { j: number; gap: number }[]);
  order.forEach((i, k) => { for (let d = -1; d <= 1; d += 2) for (let n = k + d; n >= 0 && n < order.length; n += d) { const j = order[n]; if (Math.abs(spots[j].y - spots[i].y) > 60) break; const gap = spots[j].x0 - spots[i].x1; if (gap >= -3 && gap <= 400 && mid(spots[j]) > mid(spots[i])) near[i].push({ j, gap }); } });
  const pairs = (ys: number[], gap: number, off: number) => { const out: [number, number, number][] = []; near.forEach((l, i) => { let best = -1; let far = Infinity; let dy = 0; for (const x of l) { if (x.gap > gap) continue; const d = Math.abs(ys[x.j] - ys[i]); if (d <= off && x.gap + d * 4 < far) { far = x.gap + d * 4; best = x.j; dy = d; } } if (best >= 0) out.push([i, best, dy]); }); return out; };
  const improve = (from: number[]) => { let bend = from;
    for (const [gap, off] of [[12, 5], [40, 5], [120, 5], [400, 5], [400, 4.5], [400, 4]]) {
      const p = pairs(flatten(bend), gap, off); if (p.length < 8) continue; const m = none.map((_, r) => none.map((_x, k) => (r === k ? STIFF[r] : 0))); const v = none.map((_, r) => (r < 3 ? from[r] * STIFF[r] : 0));
      for (const [i, j] of p) { const q = forms[j].map((x, k) => x - forms[i][k]); const want = spots[i].y - spots[j].y; for (let r = 0; r < 5; r++) { v[r] += q[r] * want; for (let k = 0; k < 5; k++) m[r][k] += q[r] * q[k]; } }
      const next = solve(m, v); if (next.every(Number.isFinite)) bend = next;
    } return bend; };
  const rowsOf = (ys: number[]) => { const rows: { y: number; of: number[] }[] = []; for (const i of ys.map((_, k) => k).sort((a, b) => ys[a] - ys[b])) { const r = rows.at(-1); if (r && ys[i] - r.y <= 5) { r.of.push(i); r.y += (ys[i] - r.y) / r.of.length; } else rows.push({ y: ys[i], of: [i] }); } return rows; };
  /* Straight rows: few of them, words close to the middle of their row, and close neighbours level with each other. */
  const rate = (ys: number[]) => { const rows = rowsOf(ys); let off = 0; for (const r of rows) for (const i of r.of) off += Math.min(25, (ys[i] - r.y) ** 2); const p = pairs(ys, 30, 12); const step = p.reduce((a, x) => a + x[2] ** 2, 0) / Math.max(1, p.length); return off / spots.length + step + (rows.length / spots.length) * 150; };
  let best = none; let low = Infinity; const big = spots.length > 1500; const range = (step: number, n: number) => (big ? [0] : Array.from({ length: n * 2 + 1 }, (_, i) => (i - n) * step));
  for (const tilt of range(10, 3)) for (const lean of range(14, 2)) for (const curl of range(7, 3)) { const bend = improve([tilt - lean / 2 + curl * 4, lean, -curl * 4, 0, 0]); const r = rate(flatten(bend)); if (r < low - 1e-6) { low = r; best = bend; } }
  const ys = flatten(best); const out = [...ys]; for (const r of rowsOf(ys)) for (const i of r.of) out[i] = r.y;
  const at = (px: number) => { const x = Math.max(0, Math.min(1, (px - left) / W)); const k = (x * best[1] + x * x * best[3]) / H; return { scale: 1 + k, move: x * best[0] + x * x * best[2] + x ** 3 * best[4] - k * top }; };
  return { rows: out, at, most: Math.max(...ys.map((y, i) => Math.abs(y - spots[i].y))) };
}
