// Verwaltung: docker compose exec portal node src/cli.js <befehl>
import { BACKUPS, BACKUP_DAYS, DATA, dropRoot, loadGames } from './config.js';
import { newPassword, openDb } from './db.js';
import { mergeGames } from './catalog.js';
import { GameStore } from './games.js';

const HELP = `Befehle:
  user list                    Konten anzeigen
  user add <name> [--admin]    Konto anlegen, zeigt ein neues Passwort
  user role <name> <rolle>     Rolle ändern: admin, contributor oder user
  user reset <name>            neues Passwort, meldet alle Geräte ab
  user remove <name> --ja      Konto samt Spielständen löschen
  games                        Spiele und Versionen anzeigen
  games pull                   jetzt bei GitHub nachsehen
  games pin <spiel> <version>  auf eine ältere Version zurückgehen und dort bleiben
  games unpin <spiel>          wieder der neuesten Version folgen
  backup                       Datenbank jetzt sichern`;

const [a, b, c, d] = process.argv.slice(2);
dropRoot();
const db = openDb(DATA), store = new GameStore(mergeGames(loadGames(), db.games()).games, DATA);
const fail = m => { console.error(m); process.exitCode = 1; };

if (a === 'user' && b === 'list') for (const u of db.users()) console.log(`${u.name} (${u.role}${u.self ? ', selbst registriert' : ''})`);
else if (a === 'user' && b === 'add' && c) {
  const p = newPassword();
  try { console.log(`Konto "${await db.addUser(c, p, d === '--admin' ? 'admin' : 'user')}" angelegt. Passwort: ${p}`); }
  catch (e) { fail(e.message); }
} else if (a === 'user' && b === 'role' && c && d) {
  const u = db.findUser(c);
  if (!u) fail(`"${c}" gibt es nicht.`);
  else try { db.setRole(u.id, d); console.log(`${u.name} ist jetzt ${d}.`); } catch (e) { fail(e.message); }
} else if (a === 'user' && b === 'reset' && c) {
  const p = newPassword(), u = db.findUser(c);
  if (u && await db.setPassword(u.id, p)) console.log(`Neues Passwort für "${c}": ${p}`); else fail(`"${c}" gibt es nicht.`);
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
} else if (a === 'backup') {
  try { console.log(db.backup(BACKUPS, BACKUP_DAYS)); } catch (e) { fail(`Sicherung nach ${BACKUPS} fehlgeschlagen: ${e.message}`); }
}
else console.log(HELP);
db.close();
