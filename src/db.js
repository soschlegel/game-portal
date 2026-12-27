import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const sha = t => createHash('sha256').update(t).digest('hex');
const HOUR = 3600e3, DAY = 24 * HOUR;
export const SESSION_MS = 365 * DAY;

/* Liegt im Sicherungsordner eine restore.db, wird sie beim Start eingespielt. Der bisherige Stand
   kommt vorher als eigene Datei in den Ordner. Gibt eine Meldung zurück oder null. */
export function restoreBackup(dir, backups) {
  const src = join(backups, 'restore.db');
  if (!existsSync(src)) return null;
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-'), cur = join(dir, 'portal.db'), tmp = cur + '.neu';
  mkdirSync(dir, { recursive: true });
  try {
    copyFileSync(src, tmp);
    const t = new DatabaseSync(tmp);
    try {
      if (t.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Datei ist beschädigt');
      t.prepare('SELECT count(*) FROM users').get(); t.prepare('SELECT count(*) FROM saves').get();
      // Neue Kennung: daran merken die Geräte, dass der Server zurückgesetzt wurde
      t.exec('CREATE TABLE IF NOT EXISTS info(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      t.prepare("INSERT OR REPLACE INTO info VALUES('epoch',?)").run(randomBytes(6).toString('hex'));
    } finally { t.close(); }
    if (existsSync(cur)) {
      const old = new DatabaseSync(cur);
      try { old.prepare('VACUUM INTO ?').run(join(backups, `vor-restore-${stamp}.db`)); } finally { old.close(); }
    }
    // Zuerst umbenennen: klappt das nicht, würde sonst jeder Neustart erneut zurücksetzen
    renameSync(src, join(backups, `eingespielt-${stamp}.db`));
    for (const x of ['-wal', '-shm']) rmSync(cur + x, { force: true });
    renameSync(tmp, cur);
    return 'Sicherung restore.db eingespielt';
  } catch (e) {
    for (const x of ['', '-wal', '-shm', '-journal']) rmSync(tmp + x, { force: true });
    throw new Error(`restore.db nicht eingespielt, alles bleibt wie es war: ${e.message}`);
  }
}

export function openDb(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'portal.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, pass TEXT NOT NULL, created INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'user', self INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions(
      token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, seen INTEGER NOT NULL);
    -- rev ist die fortlaufende Nummer; NULL = bei einem Konflikt verworfener Stand, nur zum Zurückholen
    CREATE TABLE IF NOT EXISTS saves(
      id INTEGER PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      game TEXT NOT NULL, rev INTEGER, data TEXT NOT NULL, device TEXT NOT NULL, t INTEGER NOT NULL, token TEXT NOT NULL DEFAULT '');
    CREATE UNIQUE INDEX IF NOT EXISTS saves_rev ON saves(user, game, rev);
    -- Über die Oberfläche eingetragene Spiele; def hat dieselben Felder wie ein Eintrag in games.json
    CREATE TABLE IF NOT EXISTS games(
      id TEXT PRIMARY KEY, def TEXT NOT NULL, by TEXT NOT NULL, created INTEGER NOT NULL,
      cover BLOB, cover_type TEXT, cover_t INTEGER);
  `);
  // Datenbanken aus der Zeit vor den Rollen und vor der Selbstregistrierung (self = selbst registriert)
  const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!cols.includes('role')) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
  if (!cols.includes('self')) db.exec('ALTER TABLE users ADD COLUMN self INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE TABLE IF NOT EXISTS info(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare("INSERT OR IGNORE INTO info VALUES('epoch',?)").run(randomBytes(6).toString('hex'));
  const epoch = db.prepare("SELECT value FROM info WHERE key='epoch'").get().value;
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
    epoch,
    async addUser(name, password, role = 'user', self = false) {
      name = checkName(name); checkPassword(password); checkRole(role);
      const pass = await hash(password);
      if (db.prepare('SELECT 1 FROM users WHERE name=?').get(name)) throw new InputError(`"${name}" gibt es schon.`);
      // Nummern gelöschter Konten nie neu vergeben: auf Geräten liegen noch deren Stände unter dieser Nummer
      const last = Number(db.prepare("SELECT value FROM info WHERE key='last_user'").get()?.value || 0);
      const id = Math.max(last, db.prepare('SELECT max(id) AS n FROM users').get().n || 0) + 1;
      db.prepare('INSERT INTO users(id,name,pass,created,role,self) VALUES(?,?,?,?,?,?)').run(id, name, pass, Date.now(), role, self ? 1 : 0);
      return name;
    },
    // Meldet alle Geräte dieser Person ab, außer dem, auf dem gerade geändert wird
    async setPassword(id, password, keepToken = '') {
      checkPassword(password);
      const pass = await hash(password);
      if (!db.prepare('UPDATE users SET pass=? WHERE id=?').run(pass, id).changes) return false;
      db.prepare('DELETE FROM sessions WHERE user=? AND token<>?').run(id, sha(keepToken));
      return true;
    },
    setRole(id, role) { checkRole(role); return db.prepare('UPDATE users SET role=? WHERE id=?').run(role, id).changes > 0; },
    registeredSince: t => db.prepare('SELECT count(*) AS n FROM users WHERE self=1 AND created>?').get(t).n,
    findUser: name => db.prepare('SELECT id,name,role,self FROM users WHERE name=?').get(String(name).trim()) || null,
    getUser: id => db.prepare('SELECT id,name,role FROM users WHERE id=?').get(id) || null,
    // Admin aus den Docker-Einstellungen. Ein vorhandenes Passwort bleibt, damit ein Neustart keine Änderung zurückdreht.
    async ensureAdmin(name, password) {
      const u = this.findUser(name);
      if (!u) { await this.addUser(name, password, 'admin'); return 'angelegt'; }
      // Den Namen kann sich auch ein Fremder registriert haben, er würde sonst beim nächsten Start Admin
      if (u.role !== 'admin' && u.self) throw new InputError(`"${u.name}" hat sich selbst registriert. Anderen Namen wählen oder die Rolle mit "node src/cli.js user role" vergeben.`);
      if (u.role !== 'admin') { this.setRole(u.id, 'admin'); return 'zum Admin gemacht'; }
      return null;
    },
    // Löscht auch Anmeldungen und Spielstände dieser Person
    removeUser: name => tx(() => {
      const u = db.prepare('SELECT id FROM users WHERE name=?').get(name);
      if (!u) return false;
      db.prepare("INSERT INTO info VALUES('last_user',?) ON CONFLICT(key) DO UPDATE SET value=max(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER))").run(String(u.id));
      return db.prepare('DELETE FROM users WHERE id=?').run(u.id).changes > 0;
    }),
    users: () => db.prepare('SELECT id,name,role,created,self FROM users ORDER BY name').all(),
    async checkLogin(name, password) {
      const u = db.prepare('SELECT * FROM users WHERE name=?').get(name);
      // Auch ohne Treffer rechnen, damit die Antwortzeit keine Namen verrät
      const ok = await verify(password, u ? u.pass : DUMMY);
      return u && ok ? { id: u.id, name: u.name, role: u.role } : null;
    },
    newSession(user) {
      const token = randomBytes(32).toString('base64url');
      db.prepare('DELETE FROM sessions WHERE seen<?').run(Date.now() - SESSION_MS);
      db.prepare('INSERT INTO sessions(token,user,seen) VALUES(?,?,?)').run(sha(token), user, Date.now());
      return token;
    },
    session(token) {
      const s = db.prepare('SELECT s.seen,u.id,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=?').get(sha(token));
      if (!s || s.seen < Date.now() - SESSION_MS) return null;
      const renew = Date.now() - s.seen > DAY;
      if (renew) db.prepare('UPDATE sessions SET seen=? WHERE token=?').run(Date.now(), sha(token));
      return { id: s.id, name: s.name, role: s.role, renew };
    },
    endSession: token => db.prepare('DELETE FROM sessions WHERE token=?').run(sha(token)),

    games: () => db.prepare('SELECT id,def,by,cover_t FROM games ORDER BY created,id').all()
      .map(r => ({ ...JSON.parse(r.def), id: r.id, by: r.by, cover: r.cover_t ? `/covers/spiel/${r.id}/${r.cover_t}` : '' })),
    // Ohne neues Titelbild bleibt das bisherige; "by" ist, wer das Spiel zuerst eingetragen hat
    saveGame({ id, ...def }, cover, by) {
      const now = Date.now();
      db.prepare('INSERT INTO games(id,def,by,created) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET def=excluded.def').run(id, JSON.stringify(def), by, now);
      if (cover) db.prepare('UPDATE games SET cover=?,cover_type=?,cover_t=max(?,coalesce(cover_t,0)+1) WHERE id=?').run(cover.data, cover.type, now, id);
    },
    removeGame: id => db.prepare('DELETE FROM games WHERE id=?').run(id).changes > 0,
    gameCover: (id, t) => db.prepare('SELECT cover,cover_type AS type FROM games WHERE id=? AND cover_t=?').get(id, t) || null,
    hasSaves: game => !!db.prepare('SELECT 1 FROM saves WHERE game=? LIMIT 1').get(game),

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
    // Erst fertig schreiben, dann umbenennen: eine abgebrochene Sicherung ersetzt nie eine gute
    backup(out = join(dir, 'backups'), keep = 14) {
      mkdirSync(out, { recursive: true });
      const file = join(out, `portal-${new Date().toISOString().slice(0, 10)}.db`), tmp = join(out, `portal-${process.pid}.tmp`);
      rmSync(tmp, { force: true });
      db.prepare('VACUUM INTO ?').run(tmp);
      renameSync(tmp, file);
      const old = readdirSync(out).filter(f => /^portal-.*\.db$/.test(f)).sort().slice(0, -keep);
      for (const f of old) rmSync(join(out, f));
      return file;
    },
    close: () => db.close(),
  };
}

export class InputError extends Error {}
export const newPassword = () => randomBytes(9).toString('base64url');
function checkName(n) {
  n = String(n ?? '').trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(n)) throw new InputError('Der Name darf Buchstaben, Ziffern, Leerzeichen, Punkt und Strich enthalten, höchstens 40 Zeichen.');
  return n;
}
function checkPassword(p) {
  if (typeof p !== 'string' || p.length < 8 || p.length > 500) throw new InputError('Das Passwort braucht mindestens 8 Zeichen.');
}
function checkRole(r) { if (!['admin', 'contributor', 'user'].includes(r)) throw new InputError('Die Rolle muss admin, contributor oder user sein.'); }

async function hash(password) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await scryptAsync(password, salt, 64)).toString('hex');
}
async function verify(password, stored) {
  const [salt, key] = stored.split(':').map(x => Buffer.from(x, 'hex'));
  return timingSafeEqual(await scryptAsync(password, salt, 64), key);
}
const DUMMY = '00'.repeat(16) + ':' + '00'.repeat(64);
