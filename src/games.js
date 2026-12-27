// Holt die Spiele aus ihren Repos. Jede Version liegt in einem eigenen Ordner; "current" nennt die ausgelieferte.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const run = promisify(execFile);
const KEEP = 5;

export class GameStore {
  constructor(games, dataDir) {
    this.games = new Map(games.map(g => [g.id, g]));
    this.dir = join(dataDir, 'games');
    this.running = new Map();
  }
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
    const opt = { timeout: 120e3, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };
    if (!existsSync(git)) await run('git', ['init', '-q', '--bare', git], opt);
    await run('git', ['-C', git, 'fetch', '-q', '--depth', '1', '--', g.repo, g.branch || 'HEAD'], opt);
    const sha = (await run('git', ['-C', git, 'rev-parse', 'FETCH_HEAD'], opt)).stdout.trim();
    const s = this.state(id);
    if (s.versions.some(v => v.sha === sha)) return false;

    const dir = join(base, 'v', sha), tmp = dir + '.tmp', tar = join(base, 'tmp.tar');
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp);
    await run('git', ['-C', git, 'archive', '-o', tar, sha], opt);
    await run('tar', ['-xf', tar, '-C', tmp], opt);
    rmSync(tar);
    // Halb hochgeladene Dateien nicht ausliefern
    let html = '';
    try { html = readFileSync(join(tmp, g.entry), 'utf8'); } catch {}
    if (!/<\/html>\s*$/i.test(html)) {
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
    for (const id of this.games.keys()) {
      try { if (await this.pull(id)) log.log(`${id}: neue Version ${this.state(id).versions[0].sha.slice(0, 7)}`); }
      catch (e) { log.error(`${id}: Abholen fehlgeschlagen: ${(e.stderr || e.message).trim()}`); }
    }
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
