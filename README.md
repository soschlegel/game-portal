# Spieleportal

Startseite für unsere Browser-Spiele unter https://games.sschlegel.eu, mit Anmeldung, Speicherständen auf dem Server und Offline-Modus.

Die Spiele bleiben in ihren eigenen GitHub-Repos. Der Container holt sie alle 5 Minuten ab und bettet beim Ausliefern `public/sync.js` ein. An den Spielen selbst ändert sich nichts.

## Einrichten

```sh
cp .env.example .env      # Name und Passwort des ersten Admins eintragen
docker compose up -d --build
```

Beim Start wird der Admin aus `ADMIN_USER` und `ADMIN_PASSWORD` angelegt (Passwort mindestens 8 Zeichen). Gibt es das Konto schon, bleibt sein Passwort unverändert, die Werte in `.env` setzen es also nicht zurück.

Danach den Reverse Proxy für `games.sschlegel.eu` auf `127.0.0.1:8095` zeigen lassen.

- **HTTPS ist Pflicht.** Ohne HTTPS gibt es weder Anmeldung (Secure-Cookie) noch Offline-Modus.
- **Uploadgröße:** mindestens 8 MB erlauben, bei nginx `client_max_body_size 8m;`.
- **`X-Forwarded-For`** muss der Proxy setzen, bei nginx `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Danach richtet sich die Bremse bei falschen Passwörtern.
- **Kein zusätzlicher Login davor** (Authelia, Basic Auth): das stört Offline-Start und Abgleich.

## Rollen

| Rolle | Darf |
| --- | --- |
| User | spielen, eigene Stände speichern und zurückholen |
| Admin | dasselbe, dazu Konten anlegen und Passwörter zurücksetzen |

Admins finden auf der Startseite oben den Knopf „Benutzer“. Nach dem Zurücksetzen muss sich die Person auf ihren Geräten neu anmelden, ihre Stände bleiben. Admins sehen im Portal keine fremden Spielstände.

## Verwalten

`docker compose exec portal node src/cli.js` zeigt alle Befehle: Konten anlegen und löschen, Rolle ändern, Passwort zurücksetzen (auch für ausgesperrte Admins), Spiele sofort abholen, auf eine ältere Spielversion zurückgehen.

## Neues Spiel aufnehmen

In `games.json` einen Eintrag ergänzen, dann `docker compose restart portal`.

| Feld | Bedeutung |
| --- | --- |
| `id` | Adresse des Spiels, `reptilia` wird zu `/reptilia/` |
| `repo` | öffentliche Git-Adresse |
| `saveKeys` | localStorage-Schlüssel mit dem Spielstand, der wichtigste zuerst |
| `lockKeys` | Schlüssel einer Tab-Sperre, falls vorhanden |
| `cover` | Bild aus `public/covers/`, danach neu bauen |

Das Spiel muss mit `localStorage.setItem()` speichern (nicht `localStorage.name = …`) und eigene, eindeutige Schlüssel benutzen. Seine Startdatei muss mit `</html>` enden, sonst gilt der Upload als unvollständig und die alte Version bleibt aktiv.

## Speicherstände

- Jeder Stand hat auf dem Server eine fortlaufende Nummer. Baut ein Gerät auf einem älteren auf, fragt das Spiel, welcher weitergehen soll.
- Aufgehoben werden die letzten 20 Stände, dazu einer je Stunde für einen Tag und einer je Tag für 30 Tage.
- Die Datenbank liegt im Volume unter `/data/portal.db`. Täglich entsteht eine Kopie in `/data/backups/`, 14 bleiben. Diese Kopien liegen auf derselben Platte, also in die Server-Sicherung aufnehmen.

## Tests

`npm test` (Node ab 22.13, keine Abhängigkeiten)
