/* Hält Startseite und Spiele für den Offline-Start bereit. Online kommt immer die neueste Version vom Server. */
const CACHE = 'portal-v1', FONTS = 'fonts-v1';
const SHELL = ['/', '/app.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png'];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE && k !== FONTS) await caches.delete(k);
  await self.clients.claim();
  await storeGames().catch(() => {});
})()));
self.addEventListener('message', e => { if (e.data === 'store-games') e.waitUntil(storeGames().catch(() => {})); });

async function storeGames() {
  const c = await caches.open(CACHE), r = await fetch('/api/games');
  if (!r.ok) return;
  const games = await r.clone().json();
  await c.put('/api/games', r);
  for (const g of games) {
    if (g.cover) await c.add(g.cover).catch(() => {});
    if (g.ready) await c.add(`/${g.id}/`).catch(() => {});
  }
}

self.addEventListener('fetch', e => {
  const q = e.request, u = new URL(q.url);
  if (q.method !== 'GET') return;
  // Schriften, die ein Spiel von Google lädt, einmal holen und behalten
  if (/^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) return e.respondWith(font(q));
  if (u.origin !== location.origin || (u.pathname.startsWith('/api/') && u.pathname !== '/api/games')) return;
  e.respondWith(networkFirst(e, q));
});

async function font(q) {
  const c = await caches.open(FONTS), hit = await c.match(q);
  if (hit) return hit;
  const r = await fetch(q);
  if (r.ok || r.type === 'opaque') c.put(q, r.clone());
  return r;
}
async function networkFirst(e, q) {
  const c = await caches.open(CACHE), key = new URL(q.url).pathname;
  const net = fetch(q).then(async r => {
    if (r.ok && r.status === 200 && !r.redirected) await c.put(key, r.clone());
    return r;
  });
  e.waitUntil(net.catch(() => {}));
  const hit = await c.match(key);
  if (!hit) return net;
  // Bei schlechtem Netz nicht ewig warten; Fehler des Servers (5xx) wie offline behandeln
  const slow = new Promise(res => setTimeout(res, 4000, null));
  const r = await Promise.race([net.catch(() => null), slow]);
  return r && r.status < 500 ? r : hit;
}
