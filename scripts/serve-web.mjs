// Serves the built web app for the browser checks and passes /api and /ws on. `vite preview` sometimes crashes inside Node on Windows. Usage: node serve-web.mjs <port> <api address>
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const [port, api] = [Number(process.argv[2]), new URL(process.argv[3])]; const dist = fileURLToPath(new URL('../apps/web/dist', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.gz': 'application/gzip' };
const pass = (q) => ({ host: api.hostname, port: api.port, method: q.method, path: q.url, headers: q.headers });
const server = createServer((q, r) => {
  if (/^\/api(\/|$)/.test(q.url)) { const up = request(pass(q), (a) => { r.writeHead(a.statusCode, a.headers); a.pipe(r); a.on('error', () => r.destroy()); }); up.on('error', () => { if (!r.headersSent) r.writeHead(500); r.end(); }); q.on('error', () => up.destroy()); return q.pipe(up); }
  const file = normalize(join(dist, decodeURIComponent(q.url.split('?')[0]))); const ok = file.startsWith(dist + sep) && existsSync(file) && statSync(file).isFile(); if (!ok && /^\/assets\//.test(q.url)) { r.writeHead(404); return r.end(); }
  const send = ok ? file : join(dist, 'index.html'); r.writeHead(200, { 'content-type': TYPES[extname(send)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }); createReadStream(send).pipe(r);
});
server.on('upgrade', (q, s, head) => { const up = request(pass(q)); const drop = () => { s.destroy(); up.destroy(); }; s.on('error', drop); up.on('error', drop); up.on('response', drop); up.on('upgrade', (a, u, rest) => { u.on('error', drop); s.on('close', () => u.destroy()); u.on('close', () => s.destroy()); s.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(a.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`); if (rest.length) s.write(rest); if (head.length) u.write(head); u.pipe(s); s.pipe(u); }); up.end(); });
server.listen(port, 'localhost');
