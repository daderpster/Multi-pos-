// Keeps the app's own files so a register can still open without internet. API answers are never cached here, except product pictures, which never change.
const C = 'pos-shell-v1'; const IMG = 'pos-images-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C && k !== IMG).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
const keep = (key, res, box = C) => { if (res.ok) { const copy = res.clone(); caches.open(box).then((c) => c.put(key, copy)); } return res; };
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url); if (e.request.method === 'GET' && u.origin === location.origin && u.pathname.startsWith('/api/images/')) return e.respondWith(caches.match(e.request).then((hit) => hit ?? fetch(e.request).then((r) => keep(e.request, r, IMG))));
  if (e.request.method !== 'GET' || u.origin !== location.origin || /^\/(api|ws)(\/|$)/.test(u.pathname)) return;
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).then((r) => keep('/', r)).catch(() => caches.match('/')));
  else e.respondWith(caches.match(e.request).then((hit) => hit ?? fetch(e.request).then((r) => keep(e.request, r))));
});
