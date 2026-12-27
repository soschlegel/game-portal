import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, restoreBackup } from '../src/db.js';
import { GameStore } from '../src/games.js';
import { createPortal } from '../src/server.js';

const dir = mkdtempSync(join(tmpdir(), 'portal-')), repo = join(dir, 'repo');
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
const commit = html => { writeFileSync(join(repo, 'index.html'), html); git('add', '-A'); git('commit', '-qm', 'x'); };
mkdirSync(repo); git('init', '-q');
commit('<!DOCTYPE html><html><head><title>A</title></head><body>eins</body></html>');

const games = [{ id: 'spiel', title: 'Spiel', icon: '/icons/x.png', repo, entry: 'index.html', saveKeys: ['s1', 's2'], lockKeys: [] }];
const store = new GameStore(games, join(dir, 'data')), db = openDb(join(dir, 'data'));
let url, server;
test.before(async () => {
  await store.pull('spiel');
  await db.addUser('Anna', 'geheim-anna'); await db.addUser('Ben', 'geheim-ben');
  server = createPortal({ games, store, db });
  await new Promise(r => server.listen(0, r));
  url = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.close(); server.closeAllConnections(); db.close(); rmSync(dir, { recursive: true }); });

async function call(method, path, { body, cookie, uid, ip = '1.1.1.1', portal = '1' } = {}) {
  const r = await fetch(url + path, { method, body: body && JSON.stringify(body), headers: {
    'x-forwarded-for': ip, ...(portal && { 'x-portal': portal }), ...(uid && { 'x-portal-user': String(uid) }),
    ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) } });
  return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie')?.split(';')[0], raw: r.headers.get('set-cookie') };
}
const login = async name => { const r = await call('POST', '/api/login', { body: { name, password: 'geheim-' + name.toLowerCase() } }); return { cookie: r.cookie, uid: r.body.user.id, raw: r.raw }; };
const P = '/api/saves/spiel';

test('liefert das Spiel mit Sync-Script vor dem Spielinhalt aus', async () => {
  const h = await (await fetch(url + '/spiel/')).text();
  assert.ok(h.indexOf('__PORTAL_GAME') < h.indexOf('<title>A') && h.includes('eins'));
  assert.equal((await fetch(url + '/spiel', { redirect: 'manual' })).status, 301);
});
test('PWA: Manifest mit Spielen, Kennung des Stands überall gleich, auch im Spiel installierbar', async () => {
  const m = await (await fetch(url + '/manifest.webmanifest')).json();
  assert.deepEqual(m.shortcuts, [{ name: 'Spiel', url: '/spiel/', icons: [{ src: '/icons/x.png', sizes: '192x192', type: 'image/png' }] }]);
  for (const f of [...m.icons, ...m.screenshots]) assert.equal((await fetch(url + f.src)).status, 200, f.src);
  const { build } = (await call('GET', '/api/me')).body;
  assert.match(build, /^[0-9a-f]{12}$/);
  assert.ok((await (await fetch(url + '/')).text()).includes(`data-build="${build}"`));
  assert.ok((await (await fetch(url + '/sw.js')).text()).includes(build));
  assert.match(await (await fetch(url + '/spiel/')).text(), /<head><link rel="manifest"/);
});
test('gibt keine Dateien außerhalb des Spiels heraus', async () => {
  symlinkSync('/etc/passwd', join(store.current('spiel').dir, 'leak.txt'));
  for (const p of ['/spiel/leak.txt', '/spiel/..%2f..%2fstate.json', '/spiel/%2e%2e/state.json', '/spiel/.git/config', '/..%2fpackage.json'])
    assert.equal((await fetch(url + p)).status, 404, p);
});
test('unvollständiger Upload lässt die alte Version aktiv, danach Update und Rückkehr', async () => {
  const v1 = store.current('spiel').version;
  commit('<!DOCTYPE html><html><head></head><body>halb');
  await assert.rejects(store.pull('spiel'), /unvollständig/);
  assert.equal(store.current('spiel').version, v1);
  commit('<!DOCTYPE html><html><head></head><body>zwei</body></html>');
  assert.equal(await store.pull('spiel'), true);
  assert.match(await (await fetch(url + '/spiel/')).text(), /zwei/);
  assert.equal(store.pin('spiel', v1.slice(0, 7)), v1);
  assert.match(await (await fetch(url + '/spiel/')).text(), /eins/);
  store.pin('spiel', null);
  assert.equal(await store.pull('spiel'), false);
});
test('Anmeldung: Cookie geschützt, falsches Passwort, Bremse', async () => {
  const a = await login('Anna');
  assert.match(a.raw, /HttpOnly; Secure; SameSite=Lax/);
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/login', { ip: '9.9.9.9', body: { name: 'Anna', password: 'x' } })).status, 401);
  assert.equal((await call('POST', '/api/login', { ip: '9.9.9.9', body: { name: 'Anna', password: 'geheim-anna' } })).status, 429);
  assert.equal((await call('POST', '/api/login', { portal: '', body: { name: 'Anna', password: 'geheim-anna' } })).status, 403);
  await call('POST', '/api/logout', a);
  assert.equal((await call('GET', P, a)).status, 401);
});
test('Stände: Nummern, Konflikt, Trennung der Nutzer, Zurückholen', async () => {
  const a = await login('Anna'), b = await login('Ben');
  const put = (who, base, v) => call('PUT', P, { ...who, body: { base, data: { s1: v, fremd: 'x' }, device: 'D', token: 't' + v } });
  assert.equal((await call('GET', P)).status, 401);
  assert.deepEqual((await put(a, 0, 'A1')).body.rev, 1);
  assert.equal((await put(a, 0, 'A2')).status, 409);
  assert.equal((await put(a, 1, 'A2')).body.rev, 2);
  const g = (await call('GET', P, a)).body;
  assert.deepEqual([g.rev, g.data, g.token], [2, { s1: 'A2' }, 'tA2']);
  assert.equal((await call('GET', P, b)).body.rev, 0);
  assert.equal((await call('GET', P, { ...b, uid: a.uid })).status, 403);
  assert.equal((await call('PUT', P, { ...a, body: { base: 2, data: {} } })).status, 400);
  await call('POST', P + '/archive', { ...a, body: { data: { s1: 'weg' } } });
  const h = (await call('GET', P + '/history', a)).body;
  assert.deepEqual(h.map(x => x.rev), [null, 2, 1]);
  assert.equal((await call('POST', P + '/restore', { ...b, body: { id: h[2].id } })).status, 404);
  assert.equal((await call('POST', P + '/restore', { ...a, body: { id: h[0].id } })).body.rev, 3);
  assert.equal((await call('GET', P, a)).body.data.s1, 'weg');
});
test('Rollen: nur Admins verwalten Konten, Zurücksetzen meldet ab', async () => {
  assert.equal(await db.ensureAdmin('Chef', 'geheim-chef'), 'angelegt');
  assert.equal(await db.ensureAdmin('Chef', 'anderes-passwort'), null);
  const chef = await login('Chef'), anna = await login('Anna');
  for (const who of [anna, {}]) {
    const code = who.uid ? 403 : 401;
    assert.equal((await call('GET', '/api/users', who)).status, code);
    assert.equal((await call('POST', '/api/users', { ...who, body: { name: 'X', role: 'admin' } })).status, code);
    assert.equal((await call('POST', `/api/users/${chef.uid}/password`, { ...who, body: { password: 'uebernommen' } })).status, code);
  }
  const add = b => call('POST', '/api/users', { ...chef, body: b });
  const neu = await add({ name: ' Cleo ', role: 'user' });
  assert.equal(neu.status, 201);
  assert.ok(neu.body.name === 'Cleo' && neu.body.password.length >= 12);
  assert.equal((await add({ name: 'cleo', role: 'user' })).status, 400);
  assert.equal((await add({ name: 'Dora', role: 'boss' })).status, 400);
  assert.equal((await add({ name: 'Dora', role: 'user', password: 'kurz' })).status, 400);
  const l = await call('GET', '/api/users', chef);
  assert.ok(l.body.length === 4 && !JSON.stringify(l.body).includes('pass'));
  const inn = p => call('POST', '/api/login', { body: { name: 'Anna', password: p } });
  assert.equal((await call('POST', `/api/users/${anna.uid}/password`, { ...chef, body: { password: 'neu-fuer-anna' } })).status, 200);
  assert.equal((await call('GET', P, anna)).status, 401);
  assert.equal((await inn('geheim-anna')).status, 401);
  assert.equal((await inn('neu-fuer-anna')).status, 200);
  // Eigenes Passwort ändern meldet das eigene Gerät nicht ab
  await call('POST', `/api/users/${chef.uid}/password`, { ...chef, body: { password: 'neu-fuer-chef' } });
  assert.equal((await call('GET', '/api/users', chef)).status, 200);
  db.setRole(chef.uid, 'user');
  assert.equal((await call('GET', '/api/users', chef)).status, 403);
});
test('Selbst registrieren: sofort angemeldet, immer User, mit Bremse', async () => {
  const reg = (body, o) => call('POST', '/api/register', { ip: '2.2.2.2', body, ...o });
  const r = await reg({ name: ' Emil ', password: 'geheim-emil', role: 'admin' });
  assert.equal(r.status, 201);
  assert.match(r.raw, /HttpOnly; Secure; SameSite=Lax/);
  assert.deepEqual([r.body.user.name, r.body.user.role], ['Emil', 'user']);
  assert.equal((await call('GET', P, { cookie: r.cookie, uid: r.body.user.id })).body.rev, 0);
  assert.equal((await call('GET', '/api/users', { cookie: r.cookie })).status, 403);
  assert.equal((await login('Emil')).uid, r.body.user.id);
  assert.equal((await reg({ name: 'emil', password: 'uebernommen' })).status, 400);
  assert.equal((await reg({ name: 'Fritz', password: 'kurz' })).status, 400);
  assert.equal((await reg({ name: 'Fritz' })).status, 400);
  assert.equal((await reg({ name: 'Fritz', password: 'geheim-fritz' }, { portal: '' })).status, 403);
  // Ein selbst registrierter Name wird beim Start nicht zum Admin
  await assert.rejects(db.ensureAdmin('Emil', 'geheim-emil'), /selbst registriert/);
  assert.equal(db.findUser('Emil').role, 'user');
  for (let i = 0; i < 6; i++) await reg({ name: 'emil', password: 'uebernommen' });
  assert.equal((await reg({ name: 'Fritz', password: 'geheim-fritz' })).status, 429);
  // Tagesgrenze über alle Absender
  for (let i = db.registeredSince(0); i < 30; i++) db.raw.prepare("INSERT INTO users(name,pass,created,self) VALUES(?,'',?,1)").run('voll' + i, Date.now());
  assert.equal((await reg({ name: 'Fritz', password: 'geheim-fritz' }, { ip: '3.3.3.3' })).status, 429);
  db.raw.exec("DELETE FROM users WHERE name LIKE 'voll%'");
});
test('Registrierung lässt sich ausschalten', async () => {
  const s = createPortal({ games, store, db, registration: false });
  await new Promise(r => s.listen(0, r));
  const u = 'http://127.0.0.1:' + s.address().port;
  assert.equal((await (await fetch(u + '/api/me')).json()).registration, false);
  const r = await fetch(u + '/api/register', { method: 'POST', headers: { 'x-portal': '1', 'content-type': 'application/json' }, body: '{"name":"Gast","password":"geheim-gast"}' });
  assert.equal(r.status, 403); await r.text();
  assert.equal(db.findUser('Gast'), null);
  s.close(); s.closeAllConnections();
});
test('Datenbank ohne Rollen wird übernommen', async () => {
  const d = join(dir, 'alt'), old = openDb(d);
  await old.addUser('Anna', 'geheim-anna');
  old.raw.exec('ALTER TABLE users DROP COLUMN role; ALTER TABLE users DROP COLUMN self'); old.close();
  const now = openDb(d);
  assert.equal(now.findUser('Anna').role, 'user');
  assert.equal(await now.ensureAdmin('anna', ''), 'zum Admin gemacht');
  now.close();
});
test('Verlauf wird ausgedünnt, der aktuelle Stand bleibt', () => {
  const id = db.users().find(u => u.name === 'Ben').id, t0 = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 2000; i++) db.push(id, 'spiel', i, '{}', 'D', '', t0 + i * 30 * 60e3);
  const h = db.history(id, 'spiel');
  assert.equal(h[0].rev, 2000);
  assert.ok(h.length > 40 && h.length < 80, String(h.length));
});
test('Sichern und Wiederherstellen', async () => {
  const d = join(dir, 'r'), out = join(dir, 'host'), restore = join(out, 'restore.db');
  let x = openDb(d); const epoch = x.epoch;
  await x.addUser('Anna', 'geheim-anna'); x.push(1, 'spiel', 0, 'alt', 'D');
  for (let i = 1; i < 20; i++) writeFileSync(join(mkdirSync(out, { recursive: true }) || out, `portal-2020-01-${String(i).padStart(2, '0')}.db`), '');
  const f = x.backup(out, 14);
  assert.equal(readdirSync(out).length, 14);
  x.push(1, 'spiel', 1, 'neu', 'D'); x.close();

  assert.equal(restoreBackup(d, out), null);
  writeFileSync(restore, 'kaputt');
  assert.throws(() => restoreBackup(d, out), /bleibt wie es war/);
  x = openDb(d); assert.equal(x.head(1, 'spiel').data, 'neu'); assert.equal(x.epoch, epoch); x.close();

  copyFileSync(f, restore);
  assert.match(restoreBackup(d, out), /eingespielt/);
  assert.equal(existsSync(restore), false);
  x = openDb(d); assert.equal(x.head(1, 'spiel').data, 'alt'); assert.notEqual(x.epoch, epoch);
  assert.ok(await x.checkLogin('Anna', 'geheim-anna')); x.close();
  assert.ok(readdirSync(out).some(n => n.startsWith('vor-restore-')));
});
test('nach dem Einspielen einer Sicherung wird nichts still überschrieben', async () => {
  const b = await login('Ben'), rev = (await call('GET', P, b)).body.rev;
  assert.equal((await call('PUT', P, { ...b, body: { base: rev, epoch: 'alt', data: { s1: 'x' } } })).status, 409);
  assert.equal((await call('PUT', P, { ...b, body: { base: rev, epoch: db.epoch, data: { s1: 'x' } } })).status, 200);
});
