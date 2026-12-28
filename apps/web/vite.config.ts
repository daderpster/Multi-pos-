import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
/* What reads a scanned invoice: the program and the shapes of English letters. They travel with the app, so nothing is fetched from elsewhere and no invoice leaves the PC. The version is in the path, because browsers keep these files. */
const need = createRequire(import.meta.url); const OCR = `assets/ocr-${need('tesseract.js/package.json').version}`; const core = (n: string) => need.resolve(`tesseract.js-core/${n}`);
const ocrFiles: Record<string, string> = { 'worker.min.js': need.resolve('tesseract.js/dist/worker.min.js'), 'eng.traineddata.gz': need.resolve('@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'), ...Object.fromEntries(['lstm', 'simd-lstm', 'relaxedsimd-lstm'].map((k) => [`tesseract-core-${k}.wasm.js`, core(`tesseract-core-${k}.wasm.js`)])) };
const ocr = (): Plugin => ({ name: 'ocr-files', config: () => ({ define: { __OCR__: JSON.stringify(`/${OCR}`) } }), generateBundle() { for (const [n, p] of Object.entries(ocrFiles)) this.emitFile({ type: 'asset', fileName: `${OCR}/${n}`, source: readFileSync(p) }); }, configureServer(s) { s.middlewares.use(`/${OCR}`, (q, r, next) => { const p = ocrFiles[(q.url ?? '').slice(1).split('?')[0]]; if (!p) return next(); r.setHeader('content-type', p.endsWith('.js') ? 'text/javascript' : 'application/gzip'); r.end(readFileSync(p)); }); } });
const target = process.env.POS_API_URL ?? 'http://127.0.0.1:4000';
const proxy = { '/api': { target }, '/ws': { target, ws: true } };
const port = Number(process.env.WEB_PORT ?? 5173);
export default defineConfig({ plugins: [react(), tailwindcss(), ocr()], server: { port, strictPort: true, proxy }, preview: { port, strictPort: true, proxy }, build: { target: 'es2023', chunkSizeWarningLimit: 900 } });
