// Welche Spiele es gibt: die festen aus games.json und die über die Oberfläche eingetragenen aus der Datenbank.
import { InputError } from './db.js';

const RESERVED = new Set(['api', 'covers', 'icons', 'screenshots']);

/* Prüft einen Eintrag gegen die übrigen. Alle Spiele teilen sich einen localStorage:
   gleiche Schlüssel würden sich überschreiben, eine fremde Tab-Sperre würde Stände löschen. */
export function checkGame(g, others) {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(g.id || '')) throw new InputError(`Die Adresse "${g.id || ''}" ist ungültig. Erlaubt sind kleine Buchstaben ohne Umlaute, Ziffern und Bindestrich.`);
  if (RESERVED.has(g.id) || others.some(o => o.id === g.id)) throw new InputError(`Die Adresse "${g.id}" ist schon vergeben.`);
  if (!g.title || !g.repo) throw new InputError(`"${g.id}" braucht Titel und Repo.`);
  if (!Array.isArray(g.saveKeys) || !g.saveKeys.length) throw new InputError(`"${g.id}" braucht mindestens einen Schlüssel für den Spielstand.`);
  const lockKeys = g.lockKeys || [], own = [...g.saveKeys, ...lockKeys];
  own.forEach((k, i) => {
    if (typeof k !== 'string' || !k || k.startsWith('portal_')) throw new InputError(`Der Schlüssel "${k}" ist nicht erlaubt.`);
    if (own.indexOf(k) !== i) throw new InputError(`Der Schlüssel "${k}" ist doppelt eingetragen.`);
    const o = others.find(o => o.saveKeys.includes(k) || o.lockKeys.includes(k));
    if (o) throw new InputError(`Den Schlüssel "${k}" benutzt schon ${o.title}. Jedes Spiel braucht eigene, sonst überschreiben sich die Stände.`);
  });
  return { ...g, entry: g.entry || 'index.html', lockKeys };
}

/* games.json geht vor. Passt ein Eintrag aus der Oberfläche nicht mehr dazu (etwa weil das Spiel inzwischen
   auch in games.json steht), bleibt er ohne Wirkung und nennt den Grund, statt das Portal lahmzulegen. */
export function mergeGames(fixed, added) {
  const games = [...fixed], problems = new Map();
  for (const g of added) {
    try { games.push(checkGame(g, games)); } catch (e) { problems.set(g.id, e.message); }
  }
  return { games, problems };
}

const text = (v, max, what) => {
  v = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (v.length > max) throw new InputError(`${what}: höchstens ${max} Zeichen.`);
  return v;
};
const keys = v => {
  if (!Array.isArray(v) || v.length > 20) throw new InputError('Höchstens 20 Schlüssel je Feld.');
  return v.map(k => text(k, 100, 'Schlüssel')).filter(Boolean);
};
export function cleanRepo(v) {
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(String(v ?? '').trim());
  if (!m || /^\.+$/.test(m[2])) throw new InputError('Bitte die Adresse eines GitHub-Repos eintragen, etwa https://github.com/name/spiel.');
  return `https://github.com/${m[1]}/${m[2]}`;
}
export function cleanEntry(v) {
  const e = text(v, 200, 'Startdatei') || 'index.html';
  if (!/\.html?$/i.test(e) || e.includes('\\') || e.split('/').some(p => !p || p.startsWith('.'))) throw new InputError('Die Startdatei muss eine HTML-Datei im Repo sein, etwa index.html.');
  return e;
}
// Eingaben aus der Oberfläche; Unbekanntes fällt weg
export const cleanGame = (id, b) => ({
  id: String(id ?? '').trim(), title: text(b.title, 60, 'Titel'), text: text(b.text, 200, 'Beschreibung'),
  repo: cleanRepo(b.repo), entry: cleanEntry(b.entry), saveKeys: keys(b.saveKeys), lockKeys: keys(b.lockKeys ?? []),
});

export function cleanCover(v) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(String(v));
  const data = m && Buffer.from(m[2], 'base64');
  const ok = data && { png: () => data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', jpeg: () => data.subarray(0, 3).toString('hex') === 'ffd8ff',
    webp: () => data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP' }[m[1]]();
  if (!ok) throw new InputError('Das Titelbild muss ein PNG, JPEG oder WebP sein.');
  if (data.length > 3e6) throw new InputError('Das Titelbild ist zu groß, höchstens 3 MB.');
  return { data, type: 'image/' + m[1] };
}

/* Sucht im Quelltext, unter welchen localStorage-Schlüsseln ein Spiel speichert. Das ist nur ein Vorschlag für
   das Formular: complete ist false, wenn ein Schlüssel erst beim Spielen entsteht und hier nicht zu erkennen ist. */
export function findKeys(src) {
  const vars = new Map(), found = new Set();
  let complete = true;
  for (const [, name, , v] of src.matchAll(/([A-Za-z_$][\w$]*)\s*[:=]\s*(['"`])([^'"`$\\\n]{1,100})\2/g)) vars.set(name, vars.has(name) && vars.get(name) !== v ? null : v);
  const value = t => /^['"]/.test(t) ? t.slice(1, -1)
    : t[0] === '`' ? t.slice(1, -1).replace(/\$\{\s*([\w$.]+)\s*\}/g, (_, n) => value(n) ?? '\0')
    : vars.get(t.split('.').pop()) ?? null;
  const term = '(?:[\\w$.]+|\'[^\'\\n]*\'|"[^"\\n]*"|`[^`\\n]*`)';
  for (const [, arg] of src.matchAll(new RegExp(`(?<!sessionStorage\\??\\.)\\bsetItem\\(\\s*(${term}(?:\\s*\\+\\s*${term})*|)`, 'g'))) {
    const parts = (arg.match(new RegExp(term, 'g')) || [null]).map(t => t && value(t));
    const key = parts.includes(null) ? '\0' : parts.join('');
    if (!key || key.includes('\0') || key.includes('${')) complete = false; else found.add(key);
  }
  if (/\blocalStorage\s*(?:\[[^\]\n]+\]|\.(?!setItem|getItem|removeItem|clear|key\b|length)\w+)\s*=[^=]/.test(src)) complete = false;
  const isLock = k => /lock|sperre/i.test(k), isSave = k => /save|stand|spiel/i.test(k) ? 0 : 1;
  return {
    saveKeys: [...found].filter(k => !isLock(k)).sort((a, b) => isSave(a) - isSave(b) || a.length - b.length),
    lockKeys: [...found].filter(isLock), complete: complete && found.size > 0,
  };
}
