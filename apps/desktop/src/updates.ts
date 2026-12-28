import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, isAbsolute, join } from 'node:path';

/** Updates come from a folder (local, shared or synced) or from a web address. Plain http is refused: anyone on the network could swap the file. */
export function checkSource(s: string): string {
  const v = s.trim();
  if (/^https?:/i.test(v)) { const u = new URL(v); if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error('The update address must start with https://'); return u.toString().replace(/\/$/, ''); }
  if (!isAbsolute(v)) throw new Error('Choose a full folder path or an https:// address.');
  return v;
}
/** The installer writes down the folder it ran from, in UTF-16. */
export function installerFolder(file: string): string | null {
  if (!existsSync(file)) return null; const b = readFileSync(file); const text = (b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString('utf16le') : b.toString('utf16le')).replace(/\0/g, '').trim(); return isAbsolute(text) ? text : null;
}
/** The updater only speaks HTTP, so a folder is served to this PC alone. Only file names directly inside the folder are answered. */
export async function serveFolder(dir: string): Promise<{ url: string; close: () => void }> {
  const s: Server = createServer((req, res) => {
    let name = ''; try { name = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.slice(1)); } catch { /* answered as missing */ }
    const file = join(dir, name); if (req.method !== 'GET' || !name || basename(name) !== name || !/\.(yml|exe|blockmap)$/.test(name) || !existsSync(file)) { res.writeHead(404).end(); return; }
    const size = statSync(file).size; const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? ''); const from = m ? Number(m[1]) : 0; const to = m?.[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (from > to && size) { res.writeHead(416, { 'content-range': `bytes */${size}` }).end(); return; }
    res.writeHead(m ? 206 : 200, { 'content-length': size ? to - from + 1 : 0, 'accept-ranges': 'bytes', 'cache-control': 'no-store', ...(m ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}) });
    if (!size) { res.end(); return; } createReadStream(file, { start: from, end: to }).on('error', () => res.destroy()).pipe(res);
  });
  await new Promise<void>((ok, no) => { s.once('error', no); s.listen(0, '127.0.0.1', ok); }); s.unref();
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => { s.close(); s.closeAllConnections(); } };
}
