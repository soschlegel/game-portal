# Spieleportal

Startseite für unsere Browser-Spiele unter https://games.sschlegel.eu, mit Anmeldung, Speicherständen auf dem Server und Offline-Modus.

Die Spiele bleiben in ihren eigenen GitHub-Repos. Der Container holt sie alle 5 Minuten ab und bettet beim Ausliefern `public/sync.js` ein. An den Spielen selbst ändert sich nichts.

## Einrichten in Portainer

GitHub Actions baut bei jedem Push auf `main` das Image `ghcr.io/soschlegel/game-portal` und setzt danach den Branch `deploy` auf diesen Stand. Portainer lädt nur das fertige Image.

1. **Image erreichbar machen:** In GitHub unter *Packages → game-portal → Package settings* die Sichtbarkeit auf öffentlich stellen. Soll es privat bleiben, in Portainer unter *Registries* `ghcr.io` mit GitHub-Name und einem Token mit `read:packages` eintragen.
2. **Stack anlegen:** *Stacks → Add stack*, Name `games`, dann den Inhalt von `docker-compose.yml` in den Web editor einfügen.
3. **Variablen eintragen:** mindestens `ADMIN_USER` und `ADMIN_PASSWORD`, alle weiteren stehen in `stack.env.example`.
4. **Deploy the stack.** Im Log des Containers steht `Admin "…" angelegt` und je Spiel `neue Version …`.

Von Hand aktualisieren: im Stack *Update the stack* mit *Re-pull image*.

**Automatisch aktualisieren** (nur bei einem Stack aus dem Repository): Repository reference `refs/heads/deploy`, *GitOps updates* an, Mechanism *Polling*, Fetch interval `5m`, *Re-pull image* an, *Force redeployment* aus. Nicht `main` beobachten: dort erscheint ein Commit, bevor sein Image fertig ist, und Portainer würde noch das alte laden.

Wer den Stack statt über den Web editor aus dem Repository anlegt, nimmt den Branch `deploy`. Das Repo ist privat, Portainer braucht dafür einen GitHub-Token.

Beim Start wird der Admin aus `ADMIN_USER` und `ADMIN_PASSWORD` angelegt (Passwort mindestens 8 Zeichen). Gibt es das Konto schon, bleibt sein Passwort unverändert, die Variablen setzen es also nicht zurück.

Danach den Reverse Proxy für `games.sschlegel.eu` auf den Port 8095 zeigen lassen. Läuft der Proxy in einem Container (etwa Nginx Proxy Manager), `PORTAL_PORT` auf `8095` setzen, sonst erreicht er das Portal nicht.

- **HTTPS ist Pflicht.** Ohne HTTPS gibt es weder Anmeldung (Secure-Cookie) noch Offline-Modus.
- **Uploadgröße:** mindestens 8 MB erlauben, bei nginx `client_max_body_size 8m;`.
- **`X-Forwarded-For`** muss der Proxy setzen, bei nginx `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Danach richtet sich die Bremse bei falschen Passwörtern und beim Registrieren.
- **Kein zusätzlicher Login davor** (Authelia, Basic Auth): das stört Offline-Start und Abgleich.

## Als App installieren

- **Android, Chrome und Edge:** auf der Startseite unten *Installieren*. Langes Drücken auf das Symbol (am PC Rechtsklick) startet ein Spiel direkt.
- **iPhone und iPad:** *Teilen → Zum Home-Bildschirm*, die Startseite zeigt die Schritte. Die App hat dort einen eigenen Speicher, getrennt von Safari. Vorher im Browser anmelden und die Spiele einmal öffnen, danach in der App anmelden, dann sind die Stände da.
- **Mac mit Safari:** *Ablage → Zum Dock hinzufügen*.

Startseite und Spiele werden beim ersten Öffnen mit Internet für offline geladen. Ein neuer Stand des Portals kommt von selbst an, auch wenn die App offen bleibt. Laufende Spiele lädt er nicht neu.

## Rollen

| Rolle | Darf |
| --- | --- |
| User | spielen, eigene Stände speichern und zurückholen |
| Contributor | dasselbe, dazu Spiele eintragen, ändern und entfernen |
| Admin | dasselbe, dazu Konten anlegen und löschen, Rollen ändern und Passwörter zurücksetzen |

Spieler können sich auf der Startseite unter *Anmelden → Konto erstellen* mit Name und Passwort selbst registrieren und sind danach sofort angemeldet. Solche Konten sind immer User und in der Benutzerliste als „selbst registriert“ gekennzeichnet. Je Internetanschluss sind 10 Versuche möglich, danach ist eine Stunde Pause. Insgesamt entstehen so höchstens 30 Konten in 24 Stunden.

Mit `REGISTRATION=off` in den Stack-Variablen verschwindet „Konto erstellen“, dann legt nur noch ein Admin Konten an. Steht in `ADMIN_USER` ein Name, den jemand selbst registriert hat, wird das Konto aus Sicherheitsgründen nicht zum Admin. Das geht dann nur mit `node src/cli.js user role`.

**Contributor nur an Leute vergeben, denen du vertraust.** Der Code eines Spiels läuft unter derselben Adresse wie das Portal und könnte dort alles tun, was die Person darf, die es gerade spielt, bei einem Admin also auch Konten verwalten.

Admins finden auf der Startseite oben den Knopf „Benutzer“. Die eigene Rolle kann nur ein anderer Admin ändern. Das Konto aus `ADMIN_USER` wird bei jedem Start wieder Admin. Nach dem Zurücksetzen muss sich die Person auf ihren Geräten neu anmelden, ihre Stände bleiben. Admins sehen im Portal keine fremden Spielstände.

*Löschen* entfernt ein Konto samt allen Spielständen auf dem Server, zurück geht es nur über eine Datensicherung. Das eigene Konto kann nur ein anderer Admin löschen. Das Konto aus `ADMIN_USER` wird beim nächsten Start neu und leer angelegt, solange die Variablen gesetzt sind.

## Verwalten

In Portainer unter *Containers → games-portal-1 → Console* mit `/bin/sh` verbinden. `node src/cli.js` zeigt alle Befehle: Konten anlegen und löschen, Rolle ändern, Passwort zurücksetzen (auch für ausgesperrte Admins), Spiele sofort abholen, auf eine ältere Spielversion zurückgehen.

## Neues Spiel aufnehmen

Contributor und Admins klicken auf der Startseite auf *Spiele verwalten → Neues Spiel*, tragen die GitHub-Adresse ein und wählen *Prüfen und ausfüllen*. Das Portal holt das Repo, prüft die Startdatei und schlägt Titel und Schlüssel vor. Nach dem Speichern ist das Spiel sofort da, ohne neues Image.

- Das Repo muss öffentlich auf GitHub liegen.
- Die Einträge und Titelbilder stehen in der Datenbank, überstehen also Updates und sind in der Datensicherung enthalten.
- Beim Entfernen bleiben die Spielstände. Mit derselben Adresse neu eingetragen, sind sie wieder da.
- Gibt es schon Spielstände, lassen sich Schlüssel nur noch ergänzen.

### Über games.json

Die Spiele aus `games.json` sind fest eingebaut und in der Oberfläche nur zu sehen. Steht ein Spiel an beiden Stellen, gilt `games.json`.

In `games.json` einen Eintrag ergänzen und auf `main` pushen. Nach dem Build übernimmt Portainer den neuen Stand, von selbst oder über *Re-pull image*.

| Feld | Bedeutung |
| --- | --- |
| `id` | Adresse des Spiels, `reptilia` wird zu `/reptilia/` |
| `repo` | öffentliche Git-Adresse |
| `saveKeys` | localStorage-Schlüssel mit dem Spielstand, der wichtigste zuerst |
| `lockKeys` | Schlüssel einer Tab-Sperre, falls vorhanden |
| `cover` | Bild aus `public/covers/` |
| `icon` | quadratisches PNG, 192 × 192, aus `public/icons/` für den Kurzbefehl am App-Symbol (freiwillig) |

Das Spiel muss mit `localStorage.setItem()` speichern (nicht `localStorage.name = …`) und eigene, eindeutige Schlüssel benutzen. Seine Startdatei muss mit `</html>` enden, sonst gilt der Upload als unvollständig und die alte Version bleibt aktiv.

## Speicherstände

- Jeder Stand hat auf dem Server eine fortlaufende Nummer. Baut ein Gerät auf einem älteren auf, fragt das Spiel, welcher weitergehen soll.
- Aufgehoben werden die letzten 20 Stände, dazu einer je Stunde für einen Tag und einer je Tag für 30 Tage.
- Die Datenbank liegt im Volume `games_data` unter `/data/portal.db`.

## Datensicherung

Beim Start und danach täglich schreibt das Portal eine vollständige Kopie der Datenbank (Konten, Passwort-Hashes, alle Spielstände) als `portal-JJJJ-MM-TT.db` in den Ordner `BACKUP_PATH` auf dem Host, Standard `/opt/game-portal/backups`. 14 Tagessicherungen bleiben (`BACKUP_KEEP_DAYS`). Schlägt eine Sicherung fehl, sehen Admins das auf der Startseite.

Der Ordner liegt auf demselben Server. Gegen einen Plattenausfall hilft er nur, wenn er auch in der Sicherung des Servers steckt oder auf ein anderes Gerät kopiert wird.

Wiederherstellen, auch auf einem neuen Server:

1. Die gewünschte Datei im Ordner kopieren und die Kopie `restore.db` nennen.
2. Den Container neu starten. Im Log steht `Sicherung restore.db eingespielt`.

Der Stand davor liegt danach als `vor-restore-….db` im selben Ordner. Ist die Datei beschädigt, bleibt alles unverändert. Geräte, die andere Spielstände haben als die Sicherung, fragen beim nächsten Öffnen, welcher weitergehen soll.

## Tests

`npm test` (Node ab 22.13, keine Abhängigkeiten)
