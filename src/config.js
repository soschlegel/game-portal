import { chownSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ROOT = new URL('..', import.meta.url).pathname;
export const DATA = process.env.DATA_DIR || join(ROOT, 'data');
export const BACKUPS = process.env.BACKUP_DIR || join(DATA, 'backups');
export const BACKUP_DAYS = Number(process.env.BACKUP_KEEP_DAYS || 14);
export const PORT = Number(process.env.PORT || 8080);
export const REGISTRATION = !/^(off|false|0|no|nein|aus)$/i.test((process.env.REGISTRATION || '').trim());
export const PULL_MINUTES = Number(process.env.PULL_MINUTES || 5);

/* Der Container startet als root, weil Docker den Sicherungsordner auf dem Host als root anlegt.
   Hier wird er übergeben, danach läuft alles als unprivilegierter Nutzer "node" (1000). */
export function dropRoot() {
  if (!process.env.DROP_ROOT || process.getuid?.() !== 0) return;
  for (const d of [DATA, BACKUPS]) {
    try { mkdirSync(d, { recursive: true }); chownSync(d, 1000, 1000); }
    catch (e) { console.error(`${d}: ${e.message}`); }
  }
  process.setgroups([1000]); process.setgid(1000); process.setuid(1000);
}

const RESERVED = new Set(['api', 'covers', 'icons', 'screenshots']);

export function loadGames(file = process.env.GAMES_FILE || join(ROOT, 'games.json')) {
  const games = JSON.parse(readFileSync(file, 'utf8'));
  const ids = new Set(), keys = new Set();
  for (const g of games) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(g.id || '') || RESERVED.has(g.id) || ids.has(g.id))
      throw new Error(`games.json: ungültige oder doppelte id "${g.id}"`);
    ids.add(g.id);
    if (!g.title || !g.repo) throw new Error(`games.json: ${g.id} braucht title und repo`);
    if (!Array.isArray(g.saveKeys) || !g.saveKeys.length) throw new Error(`games.json: ${g.id} braucht saveKeys`);
    // Alle Spiele teilen sich einen localStorage: gleiche Schlüssel würden sich überschreiben.
    for (const k of g.saveKeys) {
      if (keys.has(k)) throw new Error(`games.json: Speicher-Schlüssel "${k}" ist doppelt vergeben`);
      keys.add(k);
    }
    g.entry ||= 'index.html';
    g.lockKeys ||= [];
  }
  return games;
}
