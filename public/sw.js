/* Hält Startseite und Spiele für den Offline-Start bereit. Online kommt immer die neueste Version vom Server. */
const CACHE = 'portal-v1', FONTS = 'fonts-v1';
const SHELL = ['/', '/app.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/apple-touch-icon.png'];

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
    if (g.ready) await c.add(`/${g.id}/`).then(() => storeFonts(c, `/${g.id}/`)).catch(() => {});
  }
}

/* Google-Schriften eines Spiels vorab holen, damit es auch dann richtig aussieht, wenn es zum ersten Mal offline startet */
async function storeFonts(c, page) {
  const html = await (await c.match(page)).text();
  const urls = new Set((html.match(/https:\/\/fonts\.googleapis\.com\/css[^"'<>\s)]+/g) || []).map(u => u.replaceAll('&amp;', '&')));
  for (const u of urls) {
    const css = await (await font(new Request(u))).text();
    // Google liefert je Schriftsystem eine Datei, gebraucht wird nur "latin"
    for (const [, block] of css.matchAll(/\/\* latin \*\/\s*@font-face\s*{([^}]*)}/g)) {
      const file = /url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/.exec(block)?.[1];
      if (file) await font(new Request(file));
    }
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
  const c = await caches.open(FONTS), hit = await c.match(q, { ignoreVary: true });
  if (hit) return hit;
  const r = await fetch(q);
  if (r.ok || r.type === 'opaque') await c.put(q, r.clone()).catch(() => {});
  return r;
}
async function networkFirst(e, q) {
  const c = await caches.open(CACHE), key = new URL(q.url).pathname;
  const net = fetch(q).then(async r => {
    if (r.ok && r.status === 200 && !r.redirected) await c.put(key, r.clone()).catch(() => {}); // voller Speicher darf das Laden nicht verhindern
    return r;
  });
  e.waitUntil(net.catch(() => {}));
  const hit = await c.match(key);
  if (!hit) return q.mode === 'navigate' ? net.catch(offlinePage) : net;
  // Bei schlechtem Netz nicht ewig warten; Fehler des Servers (5xx) wie offline behandeln
  const slow = new Promise(res => setTimeout(res, 2500, null));
  const r = await Promise.race([net.catch(() => null), slow]);
  return r && r.status < 500 ? r : hit;
}
function offlinePage() {
  return new Response(`<!DOCTYPE html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title>
<link rel="stylesheet" href="/app.css"><header><h1>Du bist offline</h1></header><main><p>Diese Seite ist auf diesem Gerät noch nicht für offline geladen. Öffne die Startseite einmal mit Internet, danach geht es auch ohne.</p><a class="play" href="/">Zur Startseite</a></main></html>`,
  { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
