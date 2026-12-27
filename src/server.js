import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { BACKUPS, BACKUP_DAYS, DATA, PORT, PULL_MINUTES, REGISTRATION, ROOT, dropRoot, loadGames } from './config.js';
import { InputError, SESSION_MS, newPassword, openDb, restoreBackup } from './db.js';
import { GameStore } from './games.js';
import { cleanCover, cleanEntry, cleanGame, cleanRepo, checkGame, mergeGames } from './catalog.js';

const COOKIE = 'games_session';
const MAX_BODY = 8e6;
const REGISTER_PER_DAY = 30; // neue Konten am Tag insgesamt, das Portal steht offen im Internet
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

export function createPortal({ games: fixed, store, db, registration = true, backupError = () => '' }) {
  const pub = join(ROOT, 'public');
  const pubFiles = new Set(readdirSync(pub, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile()).map(f => join(f.parentPath, f.name).slice(pub.length)));
  // Kennung dieses Portal-Stands: offene Seiten und der Service Worker merken daran, dass es ein Update gibt
  const pubHash = createHash('sha1');
  for (const f of [...pubFiles].sort()) pubHash.update(f).update(readFileSync(join(pub, f)));
  const cache = new Map(); // fertige Antworten, damit nicht jedes Mal neu gepackt wird
  let games, byId, problems, build;
  function refresh() {
    ({ games, problems } = mergeGames(fixed, db.games()));
    byId = new Map(games.map(g => [g.id, g]));
    build = pubHash.copy().update(JSON.stringify(games)).digest('hex').slice(0, 12);
    store.setGames(games);
    cache.clear();
  }
  refresh();
  const fails = new Map(), signups = new Map(); // Versuche je Absender: Anmelden und Registrieren

  function sendFile(req, res, key, type, make) {
    let c = cache.get(key);
    if (!c) {
      const body = make();
      c = { body, etag: '"' + createHash('sha1').update(body).digest('base64url') + '"', gz: /text|json|javascript|svg/.test(type) ? gzipSync(body) : null };
      if (cache.size > 300) cache.clear();
      cache.set(key, c);
    }
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Vary', 'Accept-Encoding');
    const gz = c.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const etag = gz ? c.etag.slice(0, -1) + '-gz"' : c.etag;
    res.setHeader('ETag', etag);
    // Manche Reverse Proxies machen aus dem ETag ein schwaches W/"..."
    if ((req.headers['if-none-match'] || '').replace(/^W\//, '') === etag) { res.statusCode = 304; return res.end(); }
    if (gz) res.setHeader('Content-Encoding', 'gzip');
    const out = gz ? c.gz : c.body;
    res.setHeader('Content-Length', out.length);
    res.end(req.method === 'HEAD' ? undefined : out);
  }

  function pubFile(p) {
    const raw = readFileSync(join(pub, p));
    if (p === '/index.html') return Buffer.from(raw.toString().replace('<html ', `<html data-build="${build}" `));
    // Der Browser richtet einen Service Worker nur neu ein, wenn sich dessen Datei ändert
    if (p === '/sw.js') return Buffer.from(`/* Stand ${build} */\n${raw}`);
    if (p === '/manifest.webmanifest') return Buffer.from(JSON.stringify({ ...JSON.parse(raw), shortcuts: games.map(g => ({
      name: g.title, url: `/${g.id}/`, ...(g.icon && { icons: [{ src: g.icon, sizes: '192x192', type: 'image/png' }] }) })) }));
    return raw;
  }
  function gamePage(g, file) {
    const cfg = JSON.stringify({ id: g.id, title: g.title, saveKeys: g.saveKeys, lockKeys: g.lockKeys }).replace(/</g, '\\u003c');
    // Direkt eingebettet: das Script muss fertig sein, bevor das Spiel seinen Stand liest
    // Das Manifest steht vor einem eigenen des Spiels: auch von hier aus wird das ganze Portal installiert
    const tag = `<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png"><script>window.__PORTAL_GAME=${cfg};\n${readFileSync(join(pub, 'sync.js'), 'utf8')}</script>`;
    const html = readFileSync(file, 'utf8');
    const at = /<head(\s[^>]*)?>/i.exec(html);
    if (at) return Buffer.from(html.slice(0, at.index + at[0].length) + tag + html.slice(at.index + at[0].length));
    const doc = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] || '';
    return Buffer.from(doc + tag + html.slice(doc.length));
  }

  async function body(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'JSON erwartet');
    let size = 0; const parts = [];
    for await (const p of req) { if ((size += p.length) > MAX_BODY) throw new HttpError(413, 'Zu groß'); parts.push(p); }
    try {
      const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (v && typeof v === 'object') return v;
    } catch {}
    throw new HttpError(400, 'Ungültiges JSON');
  }
  const cookieOf = req => (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  const setCookie = (res, v, ms) => res.setHeader('Set-Cookie', `${COOKIE}=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}`);
  const json = (res, v, code = 200) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(v));
  };
  const cleanDevice = d => String(d || 'Gerät').slice(0, 60);
  function cleanData(g, d) {
    if (!d || typeof d !== 'object' || typeof d[g.saveKeys[0]] !== 'string') throw new HttpError(400, 'Kein Spielstand');
    const out = {};
    for (const k of g.saveKeys) if (typeof d[k] === 'string') out[k] = d[k];
    return JSON.stringify(out);
  }

  // Zählt einen Versuch und bremst, wenn es zu viele werden. Gibt den Absender zurück.
  function attempt(map, req, max, minutes, msg) {
    const ip = (req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress, now = Date.now();
    for (const [k, f] of map) if (f.until < now) map.delete(k);
    const f = map.get(ip) || { n: 0, until: 0 };
    if (f.n >= max) throw new HttpError(429, msg);
    f.n++; f.until = now + minutes * 60e3; map.set(ip, f);
    return ip;
  }

  async function users(req, res, path, user, token) {
    if (!user) throw new HttpError(401, 'Bitte anmelden');
    if (user.role !== 'admin') throw new HttpError(403, 'Nur für Admins');
    if (path === '/api/users' && req.method === 'GET') return json(res, db.users());
    if (path === '/api/users' && req.method === 'POST') {
      const b = await body(req), password = b.password || newPassword();
      return json(res, { name: await db.addUser(b.name, password, b.role), password }, 201);
    }
    const id = Number(/^\/api\/users\/(\d+)\/password$/.exec(path)?.[1]);
    if (id && req.method === 'POST') {
      const password = (await body(req)).password || newPassword(), u = db.getUser(id);
      if (!u || !await db.setPassword(id, password, id === user.id ? token : '')) throw new HttpError(404, 'Dieses Konto gibt es nicht mehr');
      return json(res, { name: u.name, password });
    }
    const did = Number(/^\/api\/users\/(\d+)$/.exec(path)?.[1]);
    if (did && req.method === 'DELETE') {
      const u = db.getUser(did);
      if (did === user.id) throw new HttpError(400, 'Das eigene Konto kann nur ein anderer Admin löschen.');
      if (!u || !db.removeUser(u.name)) throw new HttpError(404, 'Dieses Konto gibt es nicht mehr');
      return json(res, { name: u.name });
    }
    const rid = Number(/^\/api\/users\/(\d+)\/role$/.exec(path)?.[1]);
    if (rid && req.method === 'POST') {
      const { role } = await body(req), u = db.getUser(rid);
      // So bleibt immer mindestens ein Admin übrig, auch wenn sich zwei gleichzeitig herabstufen
      if (rid === user.id) throw new HttpError(400, 'Die eigene Rolle kann nur ein anderer Admin ändern.');
      if (db.getUser(user.id)?.role !== 'admin') throw new HttpError(403, 'Nur für Admins');
      if (!u) throw new HttpError(404, 'Dieses Konto gibt es nicht mehr');
      db.setRole(rid, role);
      return json(res, { name: u.name, role });
    }
    throw new HttpError(404, 'Nicht gefunden');
  }

  // Spiele eintragen und ändern. Die aus games.json sind hier nur zu sehen.
  async function manage(req, res, path, user) {
    const m = req.method;
    if (!user) throw new HttpError(401, 'Bitte anmelden');
    if (user.role !== 'admin' && user.role !== 'contributor') throw new HttpError(403, 'Nur für Contributor und Admins');
    if (path === '/api/manage/check' && m === 'POST') {
      const b = await body(req), repo = cleanRepo(b.repo), entry = cleanEntry(b.entry);
      const id = repo.split('/').pop().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      return json(res, { repo, entry, id, ...await store.inspect(repo, entry) });
    }
    if (path === '/api/manage/games' && m === 'GET') {
      const info = g => ({ ready: !!store.current(g.id), error: store.errors.get(g.id) || '' });
      return json(res, [...fixed.map(g => ({ ...g, fixed: true, ...info(g) })),
        ...db.games().map(g => ({ ...g, ...(problems.has(g.id) ? { problem: problems.get(g.id) } : info(g)) }))]);
    }
    const [, sub] = /^\/api\/manage\/games(?:\/([^/]+))?$/.exec(path) || [];
    const old = sub && db.games().find(g => g.id === sub);
    if (sub && !old) throw new HttpError(404, byId.has(sub) ? 'Dieses Spiel steht in games.json und lässt sich nur dort ändern.' : 'Dieses Spiel gibt es nicht mehr');
    if (sub ? m === 'PUT' : path === '/api/manage/games' && m === 'POST') {
      const b = await body(req), g = cleanGame(sub || b.id, b), cover = b.cover ? cleanCover(b.cover) : null;
      const check = () => {
        checkGame(g, mergeGames(fixed, db.games().filter(x => x.id !== sub)).games);
        if (sub && db.hasSaves(sub) && (g.saveKeys[0] !== old.saveKeys[0] || old.saveKeys.some(k => !g.saveKeys.includes(k))))
          throw new HttpError(400, 'Es gibt schon Spielstände. Vorhandene Schlüssel müssen bleiben, der erste an erster Stelle. Neue kannst du ergänzen.');
      };
      check();
      if (!old || old.repo !== g.repo || old.entry !== g.entry) {
        await store.inspect(g.repo, g.entry);
        // Das Abholen dauert: inzwischen kann jemand anderes etwas eingetragen oder entfernt haben
        check();
        if (sub && !db.games().some(x => x.id === sub)) throw new HttpError(404, 'Dieses Spiel gibt es nicht mehr');
      }
      db.saveGame(g, cover, user.name);
      refresh();
      await store.running.get(g.id)?.catch(() => {}); // holt vielleicht noch von der alten Adresse
      await store.update(g.id);
      return json(res, { id: g.id, title: g.title, ready: !!store.current(g.id) }, sub ? 200 : 201);
    }
    if (sub && m === 'DELETE') {
      // Die Spielstände bleiben in der Datenbank: wird das Spiel wieder eingetragen, sind sie da
      db.removeGame(sub);
      refresh();
      await store.remove(sub);
      return json(res, { title: old.title });
    }
    throw new HttpError(404, 'Nicht gefunden');
  }

  async function api(req, res, path) {
    const m = req.method, token = cookieOf(req);
    // Schreibende Aufrufe nur von der eigenen Seite: fremde Seiten können diesen Header nicht setzen
    if (m !== 'GET' && req.headers['x-portal'] !== '1') throw new HttpError(403, 'Nicht erlaubt');

    if (path === '/api/health' && m === 'GET') return json(res, { ok: true });
    if (path === '/api/games' && m === 'GET')
      return json(res, games.map(g => ({ id: g.id, title: g.title, text: g.text || '', cover: g.cover || '', saveKeys: g.saveKeys, ready: !!store.current(g.id) })));
    if (path === '/api/login' && m === 'POST') {
      const b = await body(req);
      const ip = attempt(fails, req, 10, 15, 'Zu viele Versuche. Bitte in 15 Minuten noch einmal.');
      const u = await db.checkLogin(String(b.name || '').trim(), String(b.password || '').slice(0, 500));
      if (!u) throw new HttpError(401, 'Name oder Passwort stimmt nicht.');
      fails.delete(ip);
      setCookie(res, db.newSession(u.id), SESSION_MS);
      return json(res, { user: u });
    }
    if (path === '/api/register' && m === 'POST') {
      if (!registration) throw new HttpError(403, 'Die Registrierung ist ausgeschaltet.');
      const b = await body(req);
      attempt(signups, req, 10, 60, 'Zu viele Versuche. Bitte in einer Stunde noch einmal.');
      if (db.registeredSince(Date.now() - 24 * 3600e3) >= REGISTER_PER_DAY) throw new HttpError(429, 'Heute gibt es keine neuen Konten mehr. Bitte morgen noch einmal.');
      // Die Rolle steht fest, egal was der Aufruf mitschickt
      const u = db.findUser(await db.addUser(b.name, b.password, 'user', true));
      setCookie(res, db.newSession(u.id), SESSION_MS);
      return json(res, { user: { id: u.id, name: u.name, role: u.role } }, 201);
    }
    const s = token ? db.session(token) : null;
    if (s?.renew) setCookie(res, token, SESSION_MS);
    const user = s && { id: s.id, name: s.name, role: s.role };
    if (path === '/api/me' && m === 'GET') return json(res, { user, build, registration, ...(user?.role === 'admin' && backupError() && { backupError: backupError() }) });
    if (path === '/api/logout' && m === 'POST') { if (token) db.endSession(token); setCookie(res, '', 0); return json(res, {}); }

    if (path === '/api/users' || path.startsWith('/api/users/')) return users(req, res, path, user, token);
    if (path.startsWith('/api/manage/')) return manage(req, res, path, user);
    if (!path.startsWith('/api/saves')) throw new HttpError(404, 'Nicht gefunden');
    if (!user) throw new HttpError(401, 'Bitte anmelden');
    if (path === '/api/saves' && m === 'GET') {
      const out = {};
      for (const g of games) { const h = db.head(user.id, g.id); if (h) out[g.id] = { rev: h.rev, t: h.t, device: h.device, token: h.token }; }
      return json(res, { user, saves: out });
    }
    const [, id, sub] = /^\/api\/saves\/([^/]+)(?:\/(history|archive|restore))?$/.exec(path) || [];
    const g = byId.get(id);
    if (!g) throw new HttpError(404, 'Spiel nicht gefunden');
    // Das Gerät sagt, für wen es speichert. Passt das nicht zur Anmeldung, würde ein fremder Stand überschrieben.
    if (Number(req.headers['x-portal-user']) !== user.id) throw new HttpError(403, 'Anderer Nutzer angemeldet');
    if (!sub && m === 'GET') {
      const h = db.head(user.id, id);
      return json(res, h ? { epoch: db.epoch, rev: h.rev, t: h.t, device: h.device, token: h.token, data: JSON.parse(h.data) } : { epoch: db.epoch, rev: 0 });
    }
    if (!sub && m === 'PUT') {
      const b = await body(req);
      // Seit dem letzten Abgleich wurde eine Sicherung eingespielt: die Nummern sind nicht mehr vergleichbar
      if (b.epoch && b.epoch !== db.epoch) return json(res, { conflict: true }, 409);
      const r = db.push(user.id, id, b.base, cleanData(g, b.data), cleanDevice(b.device), String(b.token || '').slice(0, 40));
      return json(res, { ...r, epoch: db.epoch }, r.conflict ? 409 : 200);
    }
    if (sub === 'history' && m === 'GET') return json(res, db.history(user.id, id));
    if (sub === 'archive' && m === 'POST') {
      const b = await body(req);
      db.archive(user.id, id, cleanData(g, b.data), cleanDevice(b.device));
      return json(res, {});
    }
    if (sub === 'restore' && m === 'POST') {
      const r = db.restore(user.id, id, Number((await body(req)).id));
      if (!r) throw new HttpError(404, 'Diesen Stand gibt es nicht mehr');
      return json(res, r);
    }
    throw new HttpError(405, 'Nicht erlaubt');
  }

  return createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      let path;
      try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { throw new HttpError(400, 'Ungültige Adresse'); }
      if (path.includes('\0')) throw new HttpError(400, 'Ungültige Adresse');
      if (path.startsWith('/api/')) return await api(req, res, path);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Nicht erlaubt');

      const p = path === '/' ? '/index.html' : path;
      if (pubFiles.has(p)) return sendFile(req, res, p, TYPES[extname(p)] || 'application/octet-stream', () => pubFile(p));

      const [, cid, ct] = /^\/covers\/spiel\/([^/]+)\/(\d+)$/.exec(path) || [];
      if (cid) {
        const c = db.gameCover(cid, Number(ct));
        if (!c) throw new HttpError(404, 'Nicht gefunden');
        return sendFile(req, res, path, c.type, () => Buffer.from(c.cover));
      }

      const [, id, rest] = /^\/([^/]+)(?:\/(.*))?$/s.exec(path) || [];
      const g = byId.get(id);
      if (!g) throw new HttpError(404, 'Nicht gefunden');
      if (rest === undefined) { res.writeHead(301, { Location: `/${id}/` }); return res.end(); }
      const name = rest || g.entry, file = store.file(id, name);
      if (!file) throw new HttpError(404, rest ? 'Nicht gefunden' : 'Das Spiel wird gerade geholt. Bitte gleich noch einmal versuchen.');
      const version = store.current(id).version;
      sendFile(req, res, `${id}@${version}/${name}`, TYPES[extname(name).toLowerCase()] || 'application/octet-stream',
        () => name === g.entry ? gamePage(g, file) : readFileSync(file));
    } catch (e) {
      if (e instanceof InputError) e = new HttpError(400, e.message);
      if (!(e instanceof HttpError)) console.error(e);
      if (res.headersSent) return res.destroy();
      const code = e.code >= 400 && e.code < 600 ? e.code : 500, error = code === 500 ? 'Interner Fehler' : e.message;
      if (req.url.startsWith('/api/')) return json(res, { error }, code);
      res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(error);
    }
  });
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  dropRoot();
  try { const r = restoreBackup(DATA, BACKUPS); if (r) console.log(r); } catch (e) { console.error(e.message); }
  const games = loadGames(), store = new GameStore(games, DATA), db = openDb(DATA);
  const { ADMIN_USER, ADMIN_PASSWORD } = process.env;
  if (ADMIN_USER) {
    try { const r = await db.ensureAdmin(ADMIN_USER, ADMIN_PASSWORD); if (r) console.log(`Admin "${ADMIN_USER}" ${r}`); }
    catch (e) { console.error(`Admin aus ADMIN_USER/ADMIN_PASSWORD nicht angelegt: ${e.message}`); }
  }
  if (!db.users().some(u => u.role === 'admin')) console.warn('Es gibt noch keinen Admin. ADMIN_USER und ADMIN_PASSWORD setzen und neu starten.');
  let backupError = '';
  const server = createPortal({ games, store, db, registration: REGISTRATION, backupError: () => backupError }).listen(PORT, () => console.log(`Spieleportal läuft auf Port ${PORT}`));
  const pull = () => store.pullAll().finally(() => setTimeout(pull, PULL_MINUTES * 60e3).unref());
  pull();
  const backup = () => { 
    try { console.log(`Gesichert: ${db.backup(BACKUPS, BACKUP_DAYS)}`); backupError = ''; }
    catch (e) { backupError = e.message; console.error(`Sicherung nach ${BACKUPS} fehlgeschlagen: ${e.message}`); }
  };
  backup();
  setInterval(backup, 24 * 3600e3).unref();
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(() => { db.close(); process.exit(0); }); server.closeAllConnections(); });
}
