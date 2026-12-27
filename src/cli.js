// Verwaltung: docker compose exec portal node src/cli.js <befehl>
import { randomBytes } from 'node:crypto';
import { DATA, loadGames } from './config.js';
import { openDb } from './db.js';
import { GameStore } from './games.js';

const HELP = `Befehle:
  user list                    Konten anzeigen
  user add <name>              Konto anlegen, zeigt ein neues Passwort
  user reset <name>            neues Passwort, meldet alle Geräte ab
  user remove <name> --ja      Konto samt Spielständen löschen
  games                        Spiele und Versionen anzeigen
  games pull                   jetzt bei GitHub nachsehen
  games pin <spiel> <version>  auf eine ältere Version zurückgehen und dort bleiben
  games unpin <spiel>          wieder der neuesten Version folgen
  backup                       Datenbank jetzt sichern`;

const [a, b, c, d] = process.argv.slice(2);
const db = openDb(DATA), store = new GameStore(loadGames(), DATA);
const pass = () => randomBytes(9).toString('base64url');
const fail = m => { console.error(m); process.exitCode = 1; };

if (a === 'user' && b === 'list') for (const u of db.users()) console.log(u.name);
else if (a === 'user' && b === 'add' && c) {
  const p = pass();
  try { await db.addUser(c.trim(), p); console.log(`Konto "${c.trim()}" angelegt. Passwort: ${p}`); }
  catch (e) { fail(/UNIQUE/.test(e.message) ? `"${c}" gibt es schon.` : e.message); }
} else if (a === 'user' && b === 'reset' && c) {
  const p = pass();
  if (await db.setPassword(c, p)) console.log(`Neues Passwort für "${c}": ${p}`); else fail(`"${c}" gibt es nicht.`);
} else if (a === 'user' && b === 'remove' && c) {
  if (d !== '--ja') fail(`Löscht "${c}" mit allen Spielständen. Zum Bestätigen --ja anhängen.`);
  else if (db.removeUser(c)) console.log('Gelöscht.'); else fail(`"${c}" gibt es nicht.`);
} else if (a === 'games' && !b) {
  for (const id of store.games.keys()) {
    const s = store.state(id);
    console.log(id + (s.pinned ? ' (festgelegt)' : ''));
    for (const v of s.versions) console.log(`  ${v.sha === s.current ? '*' : ' '} ${v.sha.slice(0, 7)}  geholt ${new Date(v.t).toLocaleString('de-DE')}`);
  }
} else if (a === 'games' && b === 'pull') await store.pullAll();
else if (a === 'games' && (b === 'pin' && c && d || b === 'unpin' && c)) {
  if (!store.games.has(c)) fail(`Spiel "${c}" gibt es nicht.`);
  else { const v = store.pin(c, b === 'pin' ? d : null); if (v) console.log(`${c} läuft jetzt mit ${v.slice(0, 7)}`); else fail('Version nicht vorhanden.'); }
} else if (a === 'backup') console.log(db.backup());
else console.log(HELP);
db.close();
