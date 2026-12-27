import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const sha = t => createHash('sha256').update(t).digest('hex');
const HOUR = 3600e3, DAY = 24 * HOUR;
export const SESSION_MS = 365 * DAY;

export function openDb(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'portal.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, pass TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, seen INTEGER NOT NULL);
    -- rev ist die fortlaufende Nummer; NULL = bei einem Konflikt verworfener Stand, nur zum Zurückholen
    CREATE TABLE IF NOT EXISTS saves(
      id INTEGER PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      game TEXT NOT NULL, rev INTEGER, data TEXT NOT NULL, device TEXT NOT NULL, t INTEGER NOT NULL, token TEXT NOT NULL DEFAULT '');
    CREATE UNIQUE INDEX IF NOT EXISTS saves_rev ON saves(user, game, rev);
  `);
  const q = {
    head: db.prepare('SELECT * FROM saves WHERE user=? AND game=? AND rev IS NOT NULL ORDER BY rev DESC LIMIT 1'),
    add: db.prepare('INSERT INTO saves(user,game,rev,data,device,t,token) VALUES(?,?,?,?,?,?,?)'),
    list: db.prepare('SELECT id,rev,device,t,length(data) AS size FROM saves WHERE user=? AND game=? ORDER BY id DESC'),
    one: db.prepare('SELECT * FROM saves WHERE id=? AND user=? AND game=?'),
    del: db.prepare('DELETE FROM saves WHERE id=?'),
  };

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  // Behalten: die letzten 20, dazu einer je Stunde (1 Tag) und einer je Tag (30 Tage)
  function prune(user, game, now) {
    const slots = new Set();
    q.list.all(user, game).forEach((s, i) => {
      const age = now - s.t, hour = 'h' + Math.floor(s.t / HOUR), day = 'd' + Math.floor(s.t / DAY);
      let keep = i < 20;
      if (age < DAY && !slots.has(hour)) keep = true;
      if (age < 30 * DAY && !slots.has(day)) keep = true;
      if (s.rev === null && age < 30 * DAY) keep = true;
      slots.add(hour).add(day);
      if (!keep) q.del.run(s.id);
    });
  }

  return {
    raw: db,
    async addUser(name, password) {
      db.prepare('INSERT INTO users(name,pass,created) VALUES(?,?,?)').run(name, await hash(password), Date.now());
    },
    async setPassword(name, password) {
      const u = db.prepare('SELECT id FROM users WHERE name=?').get(name);
      if (!u) return false;
      db.prepare('UPDATE users SET pass=? WHERE id=?').run(await hash(password), u.id);
      db.prepare('DELETE FROM sessions WHERE user=?').run(u.id);
      return true;
    },
    removeUser: name => db.prepare('DELETE FROM users WHERE name=?').run(name).changes > 0,
    users: () => db.prepare('SELECT id,name,created FROM users ORDER BY name').all(),
    async checkLogin(name, password) {
      const u = db.prepare('SELECT * FROM users WHERE name=?').get(name);
      // Auch ohne Treffer rechnen, damit die Antwortzeit keine Namen verrät
      const ok = await verify(password, u ? u.pass : DUMMY);
      return u && ok ? { id: u.id, name: u.name } : null;
    },
    newSession(user) {
      const token = randomBytes(32).toString('base64url');
      db.prepare('DELETE FROM sessions WHERE seen<?').run(Date.now() - SESSION_MS);
      db.prepare('INSERT INTO sessions(token,user,seen) VALUES(?,?,?)').run(sha(token), user, Date.now());
      return token;
    },
    session(token) {
      const s = db.prepare('SELECT s.seen,u.id,u.name FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=?').get(sha(token));
      if (!s || s.seen < Date.now() - SESSION_MS) return null;
      const renew = Date.now() - s.seen > DAY;
      if (renew) db.prepare('UPDATE sessions SET seen=? WHERE token=?').run(Date.now(), sha(token));
      return { id: s.id, name: s.name, renew };
    },
    endSession: token => db.prepare('DELETE FROM sessions WHERE token=?').run(sha(token)),

    head: (user, game) => q.head.get(user, game) || null,
    history: (user, game) => q.list.all(user, game),
    // Speichert nur, wenn das Gerät auf dem aktuellen Stand aufbaut
    push: (user, game, base, data, device, token = '', now = Date.now()) => tx(() => {
      const h = q.head.get(user, game), rev = h ? h.rev : 0;
      if (base !== rev) return { conflict: true, rev, t: h ? h.t : 0, device: h ? h.device : '' };
      q.add.run(user, game, rev + 1, data, device, now, token);
      prune(user, game, now);
      return { rev: rev + 1, t: now };
    }),
    archive: (user, game, data, device, now = Date.now()) => tx(() => {
      q.add.run(user, game, null, data, device, now, '');
      prune(user, game, now);
    }),
    restore: (user, game, id, now = Date.now()) => tx(() => {
      const s = q.one.get(id, user, game);
      if (!s) return null;
      const rev = (q.head.get(user, game)?.rev || 0) + 1;
      q.add.run(user, game, rev, s.data, s.device, now, '');
      prune(user, game, now);
      return { rev };
    }),
    backup(keep = 14) {
      const out = join(dir, 'backups');
      mkdirSync(out, { recursive: true });
      const file = join(out, `portal-${new Date().toISOString().slice(0, 10)}.db`);
      rmSync(file, { force: true });
      db.prepare('VACUUM INTO ?').run(file);
      const old = readdirSync(out).filter(f => /^portal-.*\.db$/.test(f)).sort().slice(0, -keep);
      for (const f of old) rmSync(join(out, f));
      return file;
    },
    close: () => db.close(),
  };
}

async function hash(password) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await scryptAsync(password, salt, 64)).toString('hex');
}
async function verify(password, stored) {
  const [salt, key] = stored.split(':').map(x => Buffer.from(x, 'hex'));
  return timingSafeEqual(await scryptAsync(password, salt, 64), key);
}
const DUMMY = '00'.repeat(16) + ':' + '00'.repeat(64);
