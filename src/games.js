// Holt die Spiele aus ihren Repos. Jede Version liegt in einem eigenen Ordner; "current" nennt die ausgelieferte.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { findKeys } from './catalog.js';
import { InputError } from './db.js';

const run = promisify(execFile);
const KEEP = 5;
const gitOpt = () => ({ timeout: 120e3, maxBuffer: 30e6, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
const complete = html => /<\/html>\s*$/i.test(html);

export class GameStore {
  constructor(games, dataDir) {
    this.setGames(games);
    this.dir = join(dataDir, 'games');
    this.running = new Map();
    this.errors = new Map(); // letzter Fehler beim Abholen je Spiel
  }
  setGames(games) { this.games = new Map(games.map(g => [g.id, g])); }
  base(id) { return join(this.dir, id); }
  state(id) {
    try { return JSON.parse(readFileSync(join(this.base(id), 'state.json'), 'utf8')); } catch { return { current: null, pinned: false, versions: [] }; }
  }
  save(id, s) {
    const f = join(this.base(id), 'state.json');
    writeFileSync(f + '.tmp', JSON.stringify(s));
    renameSync(f + '.tmp', f);
  }
  current(id) {
    const s = this.state(id);
    return s.current ? { version: s.current, dir: join(this.base(id), 'v', s.current) } : null;
  }
  // Datei der aktuellen Version; nichts außerhalb des Spielordners, auch nicht über Symlinks aus dem Repo
  file(id, path) {
    const cur = this.current(id);
    if (!cur || path.split('/').some(p => p.startsWith('.'))) return null;
    try {
      const root = realpathSync(cur.dir), f = realpathSync(join(root, path));
      return f.startsWith(root + sep) && statSync(f).isFile() ? f : null;
    } catch { return null; }
  }
  pull(id) {
    if (!this.running.has(id)) this.running.set(id, this.#pull(id).finally(() => this.running.delete(id)));
    return this.running.get(id);
  }
  async #pull(id) {
    const g = this.games.get(id), base = this.base(id), git = join(base, 'repo.git');
    mkdirSync(join(base, 'v'), { recursive: true });
    const opt = gitOpt();
    if (!existsSync(git)) await run('git', ['init', '-q', '--bare', git], opt);
    await run('git', ['-C', git, 'fetch', '-q', '--depth', '1', '--', g.repo, g.branch || 'HEAD'], opt);
    const sha = (await run('git', ['-C', git, 'rev-parse', 'FETCH_HEAD'], opt)).stdout.trim();
    const s = this.state(id);
    const known = s.versions.find(v => v.sha === sha);
    if (known) {
      if (s.versions[0] === known) return false;
      // Das Repo steht wieder auf einem früheren Stand
      s.versions = [known, ...s.versions.filter(v => v !== known)];
      if (!s.pinned) s.current = sha;
      this.save(id, s);
      return true;
    }

    const dir = join(base, 'v', sha), tmp = dir + '.tmp', tar = join(base, 'tmp.tar');
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp);
    await run('git', ['-C', git, 'archive', '-o', tar, sha], opt);
    await run('tar', ['-xf', tar, '-C', tmp], opt);
    rmSync(tar);
    // Halb hochgeladene Dateien nicht ausliefern
    let html = '';
    try { html = readFileSync(join(tmp, g.entry), 'utf8'); } catch {}
    if (!complete(html)) {
      rmSync(tmp, { recursive: true, force: true });
      throw new Error(`${g.entry} fehlt oder ist unvollständig (${sha.slice(0, 7)}), alte Version bleibt aktiv`);
    }
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    s.versions.unshift({ sha, t: Date.now() });
    if (!s.pinned) s.current = sha;
    const drop = s.versions.slice(KEEP).filter(v => v.sha !== s.current);
    s.versions = s.versions.filter(v => !drop.includes(v));
    this.save(id, s);
    for (const v of drop) rmSync(join(base, 'v', v.sha), { recursive: true, force: true });
    return true;
  }
  async pullAll(log = console) {
    for (const id of [...this.games.keys()]) await this.update(id, log);
  }
  async update(id, log = console) {
    if (!this.games.has(id)) return; // inzwischen entfernt
    try {
      if (await this.pull(id)) log.log(`${id}: neue Version ${this.state(id).versions[0].sha.slice(0, 7)}`);
      this.errors.delete(id);
    } catch (e) {
      const msg = (e.stderr || e.message).trim();
      this.errors.set(id, msg);
      log.error(`${id}: Abholen fehlgeschlagen: ${msg}`);
    }
  }
  // Löscht die geholten Dateien eines Spiels, das es nicht mehr gibt
  async remove(id) {
    await this.running.get(id)?.catch(() => {});
    if (this.games.has(id)) return;
    this.errors.delete(id);
    rmSync(this.base(id), { recursive: true, force: true });
  }
  // Sieht sich ein Repo an, bevor es eingetragen wird: Startdatei vollständig? Welcher Titel, welche Schlüssel?
  async inspect(repo, entry) {
    const git = mkdtempSync(join(tmpdir(), 'pruefen-')), opt = gitOpt();
    const out = async (...a) => (await run('git', ['-C', git, ...a], opt)).stdout;
    try {
      await run('git', ['init', '-q', '--bare', git], opt);
      try { await out('fetch', '-q', '--depth', '1', '--', repo, 'HEAD'); }
      catch (e) {
        console.error(`${repo}: ${(e.stderr || e.message).trim()}`);
        throw new InputError('Das Repo lässt sich nicht abholen. Stimmt die Adresse, ist es öffentlich und liegt schon etwas darin?');
      }
      // Nur echte Dateien, keine Verknüpfungen (Modus 120000)
      const files = (await out('ls-tree', '-r', '-l', '-z', 'FETCH_HEAD')).split('\0')
        .map(l => /^100\d+ blob \S+ +(\d+)\t(.*)$/s.exec(l)).filter(Boolean).map(m => ({ size: Number(m[1]), path: m[2] }));
      if (!files.some(f => f.path === entry)) {
        const html = files.filter(f => /\.html?$/i.test(f.path)).slice(0, 5).map(f => f.path);
        throw new InputError(`Im Repo fehlt die Startdatei ${entry}.${html.length ? ` Vorhanden: ${html.join(', ')}` : ''}`);
      }
      const html = await out('show', `FETCH_HEAD:${entry}`);
      if (!complete(html)) throw new InputError(`${entry} ist unvollständig: Die Datei muss mit </html> enden.`);
      let src = html;
      for (const f of files.filter(f => /\.m?js$/i.test(f.path) && f.size < 3e6).slice(0, 40)) src += '\n' + await out('show', `FETCH_HEAD:${f.path}`);
      const title = (/<title[^>]*>([^<]*)/i.exec(html)?.[1] || '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 60);
      return { title, ...findKeys(src) };
    } finally { rmSync(git, { recursive: true, force: true }); }
  }
  // Auf eine ältere Version festlegen (sha) oder wieder der neuesten folgen (null)
  pin(id, sha) {
    const s = this.state(id), v = sha ? s.versions.find(x => x.sha.startsWith(sha)) : s.versions[0];
    if (!v) return null;
    s.current = v.sha; s.pinned = !!sha;
    this.save(id, s);
    return v.sha;
  }
}
