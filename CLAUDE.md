# heybelle.ch

Statische Website (Cloudflare Pages, Auto-Deploy bei Push auf `main`) plus ein kleiner API-Worker (`admin-worker/`, Cloudflare Workers + KV). Kein Build-Schritt, keine Frameworks. Dieses Repo ist **öffentlich**: keine Secrets, keine Kundendaten, keine internen Adressen oder Konto-IDs committen.

## Aufbau
- `index.html`, `impressum.html`, `datenschutz.html`, `admin.html`, `css/`, `js/`, `assets/`
- `_headers`: Security-Header und CSP der Website (Cloudflare Pages)
- `admin-worker/src/index.js`: API (`/api/content`, `/api/contact`, `/api/login`), `wrangler.toml`: Konfiguration
- `admin-worker/src/default-content.json`: Startinhalt, falls im KV nichts liegt (Kaltstart-Kopie, nicht die Live-Daten)
- Die API läuft nur über `api.heybelle.ch` (Custom Domain des Workers). Die workers.dev-Adresse und Preview-URLs des Workers sind abgeschaltet, weil sie ausserhalb der Zonen-Regeln (WAF, Under-Attack) lägen.
- Live-Inhalte (Preise, Zeiten) liegen im Worker-KV und werden im Backoffice bearbeitet, nicht im Repo.

## Secrets (nur Namen, Werte nie in Chat, Repo oder Logs)
Setzen mit `cd admin-worker && npx wrangler secret put NAME` (oder im Cloudflare-Dashboard unter Variables and secrets, Typ Secret):
- `ADMIN_PASSWORD`: Backoffice-Passwort
- `RESEND_API_KEY`: nur Berechtigung «Sending access», auf die Domain heybelle.ch beschränkt
- `TURNSTILE_SECRET_KEY`: Secret des Turnstile-Widgets für das Kontaktformular
Der Site Key von Turnstile ist öffentlich und steht in `js/data.js`. Lokal: `admin-worker/.dev.vars` (ist in `.gitignore`, nur Test-Schlüssel).

## Schutz und Limits (Entscheidungen)
- Formular: Turnstile serverseitig geprüft (fehlt das Secret, wird blockiert), Honeypot, Eingabeprüfung, 3 Anfragen/Minute pro IP, Obergrenze `DAILY_MAIL_CAP` Mails pro Tag. Die Mail geht immer nur an das Studio, nie an Adressen aus dem Formular.
- API: Origin-Allowlist statt `*`, Methoden-/Typ-/Grössenprüfung, Rate-Limits pro Route, Passwortvergleich zeitkonstant, Inhalte werden vor dem Speichern strikt validiert.
- Backups: Beim Speichern bleibt die vorherige Version als `content:prev` und je Tag ein Schnappschuss `content:snap:JJJJ-MM-TT` (30 Tage) im KV.
- Zone: SSL Full (strict), Always Use HTTPS, TLS ab 1.2, HSTS 6 Monate (ohne Subdomains/Preload), DNSSEC aktiv (DS-Eintrag muss beim Registrar stehen). Eine WAF-Rate-Limit-Regel auf `api.heybelle.ch` (Free-Plan erlaubt nur 1 Regel, 10-Sekunden-Fenster). Bot Fight Mode ist bewusst aus (könnte API-Abrufe der Besucher stören; das Formular schützt Turnstile).
- Mail-DNS (SPF, DKIM, Microsoft 365) nicht anfassen, Mail läuft über Microsoft 365, das Formular über Resend.
- Kosten: Die Zone heybelle.ch ist auf dem Free-Plan. Ob der Cloudflare-Account Workers Paid hat, ist **nicht geprüft** (Dashboard, Workers & Pages, Plans). Auf Free führen erreichte Limits zu Fehlern statt Kosten, auf Paid gibt es kein hartes Ausgabenlimit. Vor jeder neuen Funktion klären: Was kostet ein Aufruf, was passiert bei 1 Million?
- Bekannte Grenze: Fällt die API aus oder wird sie überlastet, zeigt die Seite die zuletzt im Browser gespeicherte Preisliste, neue Besucher sehen dann keine Preise.

## Notfall
- **Spam oder Angriff**: Cloudflare-Dashboard, Zone heybelle.ch, Security, Settings, Security Level auf «I'm Under Attack» (danach zurück auf «Medium»). Gilt auch für `api.heybelle.ch`.
- **Formular sofort abschalten**: `npx wrangler secret delete TURNSTILE_SECRET_KEY` (Formular blockiert dann). Wieder einschalten mit `secret put`.
- **Schlüssel kompromittiert**: im jeweiligen Dienst widerrufen (Resend: API Keys; Cloudflare: Profil, API Tokens; GitHub: Settings), neu erstellen, mit `wrangler secret put` setzen. Backoffice-Passwort: `wrangler secret put ADMIN_PASSWORD`.
- **Website zurückrollen**: Cloudflare, Workers & Pages, Projekt `tobiasmahrer-heybelle`, Deployments, frühere Version «Rollback».
- **Worker zurückrollen**: `cd admin-worker && npx wrangler rollback`.
- **Inhalte wiederherstellen**: `npx wrangler kv key get content:prev --binding HEYBELLE_CONTENT --remote` ansehen, dann mit `kv key put content ... --remote` zurückschreiben (Schnappschüsse analog). Ganz zurück auf den Startinhalt: `default-content.json`.
- Spam-Mails prüfen: Resend-Dashboard (Bounces, Beschwerden).

## Tests
Worker lokal prüfen (Fehlverhalten, nicht nur Normalfall): `cd admin-worker && npx wrangler dev --port 8787`, dann `node test/smoke.mjs`. Läuft gegen `.dev.vars` mit Cloudflares Turnstile-Testschlüsseln und einem Mock für Resend. Varianten für fehlende Secrets stehen im Kopf der Datei.
