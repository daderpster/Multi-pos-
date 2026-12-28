import { straighten, type ScanWords } from '@pos/shared';
declare const __OCR__: string;
type Page = ScanWords[number];
const PAGES = 10; const LONG = 3300; // about 300 dots per inch on a letter or A4 page
const canvas = (w: number, h: number) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };

/** Grey, sharp enough, and with shadows taken out: each spot is compared with the paper around it. */
function clean(src: CanvasImageSource, w: number, h: number, turn = 0): HTMLCanvasElement {
  const k = Math.min(2.5, LONG / Math.max(w, h)); const flip = turn % 180 !== 0; const c = canvas((flip ? h : w) * k, (flip ? w : h) * k); const x = c.getContext('2d', { willReadFrequently: true })!; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.imageSmoothingQuality = 'high'; x.translate(c.width / 2, c.height / 2); x.rotate((turn * Math.PI) / 180); x.drawImage(src, (-w * k) / 2, (-h * k) / 2, w * k, h * k); x.setTransform(1, 0, 0, 1, 0, 0);
  const cell = 40; const gw = Math.ceil(c.width / cell); const gh = Math.ceil(c.height / cell); const im = x.getImageData(0, 0, c.width, c.height); const d = im.data; const grey = new Uint8Array(c.width * c.height); for (let i = 0; i < grey.length; i++) grey[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
  // The paper's brightness in each cell: brighter than nine tenths of the dots there, so ink does not count.
  const paper = new Float32Array(gw * gh); for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) { const hist = new Uint32Array(256); let n = 0; for (let y = gy * cell; y < Math.min(c.height, (gy + 1) * cell); y += 2) for (let xx = gx * cell; xx < Math.min(c.width, (gx + 1) * cell); xx += 2) { hist[grey[y * c.width + xx]]++; n++; } let left = n * 0.1; let v = 255; while (v > 0 && (left -= hist[v]) > 0) v--; paper[gy * gw + gx] = Math.max(40, v); }
  // A dark cell between light ones is a printed bar, not a shadow, so it takes the light of its neighbours.
  const wide = new Float32Array(paper); for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) { let m = 0; for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const X = gx + i; const Y = gy + j; if (X >= 0 && Y >= 0 && X < gw && Y < gh) m = Math.max(m, paper[Y * gw + X]); } wide[gy * gw + gx] = m; }
  const at = (X: number, Y: number) => wide[Math.max(0, Math.min(gh - 1, Y)) * gw + Math.max(0, Math.min(gw - 1, X))];
  for (let y = 0; y < c.height; y++) { const fy = y / cell - 0.5; const y0 = Math.floor(fy); const ty = fy - y0; for (let xx = 0; xx < c.width; xx++) { const fx = xx / cell - 0.5; const x0 = Math.floor(fx); const tx = fx - x0; const p = (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty; const i = y * c.width + xx; const v = Math.min(255, (grey[i] / p) * 262); d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255; } }
  x.putImageData(im, 0, 0); return c;
}
/** The same page made flat, when the paper was curled or held at an angle. Null when it already is flat enough. */
async function flatten(words: Page, picture: string): Promise<HTMLCanvasElement | null> {
  if (words.length < 12) return null; const hs = words.map((w) => w.y1 - w.y0).sort((a, b) => a - b); const k = 10 / (hs[Math.floor(hs.length * 0.6)] || 10); // print of the same size as the server uses
  const bend = straighten(words.map((w) => ({ x0: w.x0 * k, x1: w.x1 * k, y: ((w.y0 + w.y1) / 2) * k }))); if (bend.most < 4) return null;
  const im = new Image(); im.src = picture; await im.decode(); const c = canvas(im.width, im.height); const x = c.getContext('2d')!; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.imageSmoothingQuality = 'high';
  for (let i = 0; i < c.width; i += 2) { const { scale, move } = bend.at(i * k); if (!(scale > 0.5 && scale < 2)) return null; x.drawImage(im, i, 0, 2, c.height, i, move / k, 2, c.height * scale); } return c;
}
/** The pages of a scanned PDF, one picture at a time. */
async function* pdfPages(file: File): AsyncGenerator<{ n: number; of: number; src: HTMLCanvasElement }> {
  const [pdf, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]); pdf.GlobalWorkerOptions.workerSrc = worker.default; const task = pdf.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  try { const doc = await task.promise.catch(() => { throw new Error('This PDF could not be read. It may be damaged or locked with a password.'); }); const of = Math.min(PAGES, doc.numPages); for (let n = 1; n <= of; n++) { const p = await doc.getPage(n); const v1 = p.getViewport({ scale: 1 }); const viewport = p.getViewport({ scale: LONG / Math.max(v1.width, v1.height) }); const c = canvas(viewport.width, viewport.height); await p.render({ canvas: c, viewport, background: '#fff' }).promise; p.cleanup(); yield { n, of, src: c }; } } finally { await task.destroy(); }
}
/** Reads the words on a photo or a scanned PDF, with their places on the page. Everything happens on this computer. */
export async function readScan(file: File, step: (s: string) => void): Promise<ScanWords> {
  step('Getting ready…'); const { createWorker, PSM } = await import('tesseract.js'); let label = 'Reading…';
  const worker = await createWorker('eng', 1, { workerPath: `${__OCR__}/worker.min.js`, corePath: __OCR__, langPath: __OCR__, workerBlobURL: false, cacheMethod: 'none', logger: (m) => { if (m.status === 'recognizing text') step(`${label} ${Math.round(m.progress * 100)}%`); } });
  const read = async (c: HTMLCanvasElement): Promise<{ words: Page; sure: number; picture: string | null }> => { const { data } = await worker.recognize(c, { rotateAuto: true }, { blocks: true, text: false, imageColor: true }); const words = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words))).filter((w) => w.text.trim() && w.confidence > 20); const good = words.filter((w) => w.confidence > 70 && /\w{2}/.test(w.text)).length; return { words: words.map((w) => ({ text: w.text.trim().slice(0, 200), x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1 })).slice(0, 6000), sure: good, picture: data.imageColor }; };
  /* A bent page is made flat and read again, at most twice. */
  const better = async (r: Awaited<ReturnType<typeof read>>): Promise<Page> => { for (let n = 0; n < 2 && r.picture; n++) { const flat = await flatten(r.words, r.picture); if (!flat) break; const a = await read(flat); if (a.sure < r.sure * 0.9) break; r = a; } return r.words; };
  let turn = 0; const page = async (src: CanvasImageSource, w: number, h: number): Promise<Page> => {
    let best = await read(clean(src, w, h, turn)); if (best.sure >= 15) return better(best); // hardly any real words: the picture may lie on its side or upside down
    for (const t of [90, 270, 180]) { const a = await read(clean(src, w, h, turn + t)); if (a.sure > best.sure) { best = a; if (a.sure >= 15) { turn = (turn + t) % 360; break; } } } return better(best);
  };
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK, preserve_interword_spaces: '1', user_defined_dpi: '300' }); const out: ScanWords = [];
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') { for await (const p of pdfPages(file)) { label = p.of > 1 ? `Reading page ${p.n} of ${p.of}…` : 'Reading…'; out.push(await page(p.src, p.src.width, p.src.height)); } }
    else { const b = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be opened. Use a JPG, PNG or WebP file.'); }); out.push(await page(b, b.width, b.height)); b.close(); }
    return out;
  } finally { await worker.terminate(); }
}
