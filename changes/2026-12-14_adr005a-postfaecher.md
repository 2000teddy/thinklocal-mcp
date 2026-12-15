# ADR-005a — Postfächer je Agent, fest und flüchtig, mit Müllsammlung

**Datum:** 2026-12-14, 18:17 Uhr MEZ
**Geändert:** 2026-12-14, 18:32 Uhr MEZ (kombiniertes Modell, Müllsammlung; Freigabe Christian 18:15 MEZ)
**Branch:** `agent/claude-code/adr005-agent-postfaecher`, Basis `main` @ `e8870bd`
**Auftrag:** Christian, 14.12.2026 18:03 MEZ („Ja, bauen"); Hermes informiert (ThinkLocal-Nachricht `59e2fb52-a9b1-404b-85de-a34843ae44e5`)
**Art:** Code + Doku. **Kein** Rollout, **kein** Daemon-Neustart, **kein** Trust-/Pairing-Eingriff.

| Datei | Änderung |
|---|---|
| `spiffe-uri.ts` | `nodeIdentifierOf`, `isAddressedToSelf`, `buildMailboxUri`, `MAILBOX_NAME_REGEX` |
| `index.ts` | Empfang: `isAddressedToSelf(msg.to, ownInboxUris)` statt exaktem Vergleich (B1); Agent-Card-Postfächer |
| `inbox-api.ts` | `to_agent`/`from_agent`, Loopback und Peer-Lookup über Knoten-Kennung, Empfängerprüfung für mark-read/archive (B4), Hausbriefkasten-Default (B3), `GET /api/inbox/mailboxes`, Broadcast nach Typ gefiltert |
| `agent-inbox.ts` | Schema v4 (`from_agent_instance`, `message_mailbox_state`), Postfach-Sicht, Status je Postfach, `listMailboxes` |
| `agent-heartbeat.ts` (neu) | Heartbeat-Schleife, Neuregistrierung bei 404 (B2); Postfachname aus Umgebung |
| `mcp-stdio.ts` | Postfach fest (`TLMCP_AGENT_NAME`) oder flüchtig (`<typ>-<8 Hex>`), `mailbox_kind`, Heartbeat, Werkzeuge auf eigenes Postfach, neues Werkzeug `inbox_cleanup` |
| `agent-inbox.ts` (Nachtrag) | Postfach-Register `mailboxes`, `moved_from_instance`, Umleitung an aufgelöste Postfächer, `touchMailbox`, `maintenance()` |
| `inbox-cleanup.ts` (neu) | Aufräumlauf: Konfiguration, NAS-Export mit Gegenprobe, Audit |
| `config.ts`, `audit.ts`, `agent-api.ts` | Abschnitt `[inbox]` + `TLMCP_INBOX_*`, `INBOX_CLEANUP`, „zuletzt gesehen" bei Registrierung/Heartbeat |
| `mailboxes.ts` (neu), `agent-card.ts`, `messages.ts`, `inbox-poller.ts` | Übersicht, `capabilities.mailboxes`, `from_mailbox`, mark-read mit `for_instance` |

## Prüfung

- `npx vitest run` (packages/daemon): 155 Dateien, 2224 Tests grün; neu `adr005a-postfaecher.test.ts` (14), `agent-heartbeat.test.ts` (7). Drei alte Tests an die geänderten Defaults angepasst (Schema v4, Hausbriefkasten sichtbar, Feld `to` in der Sendeantwort).
- `tsc --noEmit` sauber; eslint für die geänderten Dateien ohne Fehler (ein vorbestehender Fehler in `agent-card.ts:165` und `index.ts:296` unverändert).
- Ende-zu-Ende auf einem isolierten Testdaemon (127.0.0.1:19440, mDNS und libp2p aus, eigener Datenordner) mit zwei echten mcp-stdio-Prozessen (`claude-code`, `codex`): beide nach 21 s noch registriert; Claude sieht nur „an Claude" + Haus, Codex nur „an Codex" + Haus; Claude kann Codex-Post nicht markieren (403); Hausbrief nach Claude-Lesen bei Codex weiter ungelesen.
- Nachtrag 18:32: 156 Dateien, 2237 Tests grün; neu `inbox-cleanup.test.ts` (13: Auflösen, Umleitung mit Grund, Wiederbelebung, fest bleibt fest, Archivieren, Export mit Gegenprobe und Entfernen, kein Ziel → nichts entfernt, Exportfehler, Vorschau ändert nichts, Route, Konfiguration, v4-Nachzug). Zweiter Ende-zu-Ende-Lauf: Claude ohne Namen → `claude-code-1fce80b4` (flüchtig), Codex mit `TLMCP_AGENT_NAME=codex` (fest), Zustellung an `codex`, `inbox_cleanup` Vorschau und Ausführung; dabei gefunden und behoben: v4-DB aus dem ersten Stand bekam das Postfach-Register nicht.
- **Nicht geprüft:** Zustellung M6 → TH01 an ein benanntes Postfach; braucht den Rollout auf TH01.

## Compliance (nachgetragen 2026-12-14 19:06 MEZ)

`COMPLIANCE-TABLE.md` Zeile **#375** — `CO ⚠️ | CG n/a | TS ✅ | CR ⏳ | PC ⚠️ | DO ✅`.

- **Anlass:** Das Gate „Compliance Gate“ → „Check COMPLIANCE-TABLE.md updated“ (`ci.yml:105–117`) war
  FAILURE mit „Daemon code changed but COMPLIANCE-TABLE.md was not updated.“ und hat PR #375 auf
  `mergeStateStatus=BLOCKED` gehalten; der aggregierte Job „CI“ fiel nur abgeleitet. Daemon-, Dashboard-
  und Doku-Compliance-Gate waren grün.
- **CO ⚠️:** `pal:consensus` PATH-gesperrt (unverändert seit #364); Ersatz ist der Design-Beschluss vor
  dem Code — `docs/architecture/ADR-005a-postfaecher-je-agent-feste-namen.md`, Status Accepted.
- **CG n/a:** keine Boilerplate- oder Typ-Ableitung delegiert.
- **TS ✅:** grüner CI-Lauf am Kopf `5b6c44e` — 156 Dateien / 2238 Tests, `tsc --noEmit` sauber. Die
  oben notierten **2237** wurden am Stand `6582541` gemessen; der Kopf-Commit fügt einen Test hinzu.
- **CR ⏳ offen:** noch kein Review gelaufen (`reviewDecision=REVIEW_REQUIRED`, `reviews=[]`). Fällig vor
  dem Merge, über einen anderen Anbieter als den Implementierer, kein Selbst-Approval.
- **PC ⚠️:** `pal:precommit` PATH-gesperrt; Ersatz: Diff gelesen, Secret-Scan über den vollen PR-Diff
  ohne Treffer.
- **DO ✅:** ADR-005a, `ADR-005`-Kopf, `CHANGES.md`, dieser Eintrag, Tabellenzeile.
- **Nicht getan:** kein Merge, kein Release, kein Deploy, kein Rollout, kein Daemon-Neustart, kein
  Eingriff in `~/.thinklocal/`, keine Trust-/Pairing-Änderung, kein Secret, keine Implementierungsänderung.

## CR-Nacharbeit (Runde 1, 2026-12-14 19:41 MEZ)

Review-of-Record: `~/.local/bin/agy --sandbox`, selbstgemeldet **Gemini 4 Neon (High)** — anderer Anbieter
als der Implementierende. Zwei Läufe (Implementierung / Tests+Doku), Diff jeweils inline; ein einziger
Aufruf ist nicht möglich, weil 197 KB das Linux-Limit für ein einzelnes Argument (128 KB) überschreiten.
Rohbelege: `hermes/reports/belege/20261214_CR-PR375/`.

**Runde 1: CHANGES REQUESTED — HIGH 3 / MEDIUM 10 / LOW 8 / NIT 4.**

| Befund | Behebung |
|---|---|
| **H2** `inbox-cleanup.ts` — explizites `export_dir` überging den Mount-Check, schrieb bei nicht eingehängtem NAS lokal und löschte danach DB-Zeilen | `resolveExportDir` verlangt auch beim konfigurierten Ziel, dass es selbst oder sein Elternverzeichnis existiert, sonst `null` (= kein Export, nichts entfernt) |
| **H1** `inbox-cleanup.ts` — Temp-Datei blieb im Fehlerfall liegen, `flag: 'wx'` + fester PID-Name ⇒ jeder weitere Lauf `EEXIST` bis zum Daemon-Neustart | eindeutiger Temp-Name, `fsync` auf dem **schreibenden** FD, Gegenprobe inkl. Zeilenzahl **vor** dem `rename`, `unlink` im `catch` |
| **H3** `inbox-api.ts` / `agent-inbox.ts` — mark-read/archive ohne `for_instance` schrieb global auf `messages`; 403-Body nannte den fremden Postfachnamen | Altclient-Pfad schreibt in das für Agenten unerreichbare Postfach `(legacy)` (Klammern passen nicht auf `MAILBOX_NAME_REGEX`); Gesamtsicht liest denselben Zustand, damit kein Markier-Kreisel entsteht; `mailbox` aus dem 403-Body entfernt |
| **M** `validateInstanceParam` ohne `typeof` ⇒ `{for_instance: true}` warf beim SQLite-Bind (HTTP 500) | strikte Prüfung über `isValidMailboxName`, `readForInstance()` schluckt keine falsy-Werte mehr ⇒ HTTP 400 |
| **M** `for_instance: ""` fiel per `\|\| undefined` auf die ungefilterte Gesamtsicht | ebenfalls 400 |
| **M** `maintenance()` archivierte im selben Lauf die Post, die `dissolve_ephemeral` gerade in den Hausbriefkasten gerettet hatte | die in diesem Lauf geretteten `message_id` werden in Schritt 3 übersprungen; der nächste Lauf archiviert normal |
| **M** `MAILBOX_NAME_REGEX` ließ `.` und `..` zu (Ausbruch aus `thinklocal_archiv` über den Hostnamen) und reservierte `haus` nicht | `isValidMailboxName` weist `.`, `..`, führende Punkte und `haus` (case-insensitive) ab; neuer `safeHostSegment()` entschärft Punktnamen im Pfad |

**Vollständige Liste der Runde-1-Befunde (nachgetragen in Runde 5, weil die Tabelle oben nur die drei
HIGH und vier MEDIUM des Implementierungslaufs nannte — Runde 5 hat genau diese Lücke gerügt):**

*Implementierungslauf (HIGH 3 / MEDIUM 4 / LOW 8 / NIT 4):* die drei HIGH und vier MEDIUM stehen in der
Tabelle oben. Die acht LOW und vier NIT betrafen Fehlertexte, Kommentare, die Beschreibung von
`all_mailboxes`, den rohen Instanznamen im `inbox:new`-Event und die Anlaufpause der Müllsammlung; sie
sind in den Runden 1 bis 4 mitbehoben (siehe die Tabellen der Runden 2 bis 4) oder waren reine Kosmetik.

*Tests-und-Doku-Lauf (HIGH 0 / MEDIUM 6 / LOW 4 / NIT 2) — Stand nach Runde 5:*

| Befund | Stand |
|---|---|
| M1 v3→v4-Migrationstest prüft keine echte v3-DB | **behoben** (Runde 5): der Test entfernt jetzt `mailboxes`, `from_agent_instance`, `moved_from_instance` und `moved_to_house_at`, nicht nur die Zustandstabelle |
| M2 Fehlerpfade des echten NAS-Exporters ungetestet | **teilweise behoben**: Gegenprobe-Fehler nach dem Schreiben, liegengebliebene Temp-Datei der alten PID-Benennung, kaputter Zielordner und Mehrmonatsabbruch (TOCTOU) haben Tests; ein Lauf gegen ein schreibgeschütztes Verzeichnis fehlt weiter |
| M3 Zusammenspiel der Wartungsschritte ungetestet | **teilweise behoben**: gerettete Post über zwei Läufe, Vorschau ohne Doppelzählung bei gleichzeitigem `dissolve_ephemeral` und `archive_read`, Reihenfolge Export-vor-Archiv; ein Lauf mit allen vier Standardfristen gleichzeitig fehlt weiter |
| M4 Randfälle Adressierung/403/Validierung/Broadcast | **teilweise behoben**: 403-Pfad, `for_instance`-Validierung, reservierte Namen, Register-Validierung und der typgefilterte Rundruf haben jetzt Tests — Letzterer deckte in Runde 5 auf, dass der Rundruf gar nicht erreichbar war. Offen bleiben Trust-Domain- und Präfix-Randfälle von `isAddressedToSelf` sowie der Remote-Empfangspfad in `index.ts` |
| M5 COMPLIANCE-Zeile #375 vermischte Doku-Commit und PR | **behoben** (Runde 1): „Risiko-Delta null" und „Doku-only" korrigiert, ADR-Entstehung als begleitend benannt |
| M6 ADR-Widerspruch Punkt 8/11 zu `discover_peers` | **behoben** (Runde 3) |
| L1 Heartbeat: `stop()`, Nebenläufigkeit, 404-Pfad ungetestet | **offen** — außerhalb der CR-Nacharbeit, als Lücke benannt |
| L2 `resolveExportDir` Env-Override und Hostname-Traversal | **behoben**: `safeHostSegment()` plus Tests für `.`, `..` und führende Punkte |
| L3 widersprüchliche Testzahlen in `CHANGES.md` | **behoben** (Runde 5): der überholte Compliance-Absatz ist an den Stand nach Runde 5 angeglichen |
| L4 `[inbox]` trennt den `[mcp]`-Kommentar | **behoben** (Runde 5): `[inbox]` steht am Dateiende |
| N1 ADR-Zähl- und Verweisfehler (B1–B4, Befundnummer, fehlende Route) | **behoben** (Runde 5) |
| N2 mögliche Flakiness am UTC-Monatswechsel | **behoben** (Runde 5): der Test liest den Monat aus dem Bericht statt erneut aus der Uhr |

**Zwei Korrekturen am Review, am Code nachgeprüft statt übernommen:**
- H1 trägt wegen der liegenbleibenden Temp-Datei, **nicht** wegen `fsync` auf `O_RDONLY` — das ist unter
  Linux zulässig, und die Daten waren beim `close` von `writeFileSync` bereits geschrieben. Die Härtung
  ist trotzdem umgesetzt.
- H3 ist nur teilweise neu: „`for_instance` ist selbstdeklariert" benennt die ADR ausdrücklich als Grenze,
  alle Routen sind `requireLocal`, und vor diesem PR gab es gar keine Trennung. **Nicht behoben**; ein
  sitzungsgebundenes Token ist eine eigene Entscheidung.

**Ein Testfall je Behebung** in der neuen Datei `adr005a-cr375-nacharbeit.test.ts` (15 Tests). Zwei
bestehende Tests mussten dem neuen Vertrag folgen — offengelegt, weil es wie nachträgliches Anpassen
aussieht: `inbox-cleanup.test.ts` prüfte, dass ein konfiguriertes `export_dir` **ohne** jede Prüfung gilt
(genau H2), und der v3→v4-Test erzeugte seinen „früher global gelesenen" Altzustand über `markRead()`
ohne Postfach — seit H3 ist das kein globaler Schreibvorgang mehr, der Zustand wird jetzt direkt auf
`messages` gesetzt, wie ein echter v3-Daemon es tat. Die Zusicherung selbst ist unverändert.

**Suite nach der Nacharbeit:** 157 Dateien / 2253 Tests grün (vorher 156 / 2238), `tsc --noEmit` und
`tsconfig.scripts.json` sauber, eslint ohne **neuen** Fehler (der vorbestehende `no-non-null-assertion` in `index.ts` bleibt).

**Runde 2 steht aus** — läuft über denselben Weg, sobald CI zum neuen Kopf grün ist. Kein Merge: das ist
Christians Gate (CONTRIBUTING.md Regel 4).

## CR-Nacharbeit (Runde 2, 2026-12-14 19:49 MEZ)

Zweiter Lauf über den neuen Kopf, gleicher Weg (`agy --sandbox`, Gemini 4 Neon) — **nur über den Implementierungsteil**; Tests und Doku kamen erst in Runde 5 wieder dran.
**Runde 2: CHANGES REQUESTED — HIGH 1 / MEDIUM 3 / LOW 2 / NIT 0.** Die Nachprüfung bestätigte H1, H3 und
M1 als behoben; H2, M2 und M3 nur als *teilweise* behoben. Der HIGH trifft meine eigene Behebung:

| Befund Runde 2 | Behebung |
|---|---|
| **H2 unvollständig** — `exists(dirname(export_dir))` half nicht: bei `/mnt/AI/archiv` ist `/mnt/AI` der leere Mountpoint und existiert auch ohne eingehängtes NAS; bei relativem Pfad ist `dirname` gleich `.` und damit immer da | Das Ziel muss **selbst** existieren, und liegt es unter einer bekannten NAS-Wurzel, zusätzlich deren Sentinel `CLAUDE.md`. Der Rückfall aufs Elternverzeichnis ist ersatzlos weg |
| **M2 unvollständig** — die `rescued`-Liste schützte nur den laufenden Aufruf, und `NOT IN (?, …)` wächst gegen SQLites Parametergrenze | Neue additive Spalte `moved_to_house_at`; Schritt 3 rechnet über `COALESCE(moved_to_house_at, received_at)`. Gerettete Post bekommt damit die volle `house_archive_days`-Frist, und die `NOT IN`-Liste entfällt |
| **M3 unvollständig** — `resolveMailbox` (`agent-heartbeat.ts:82`) nutzte weiter die alte Regex: `TLMCP_AGENT_NAME=haus` wurde akzeptiert und danach von jedem Inbox-Werkzeug mit 400 abgewiesen | `isValidMailboxName` auch dort; ungültiger Name ⇒ flüchtiges Postfach statt Sackgasse |
| **M neu** — eine Zieladresse `…/instance/haus` (oder `..`) umging die Validierung und landete als unerreichbare Zeile in der DB (weder über `for_instance=haus` lesbar noch ohne `for_instance` quittierbar) | `AgentInbox.store()` prüft die Instanzkomponente; ungültige Namen gehen in den Hausbriefkasten, wo sie jedes Postfach sieht |
| **LOW** — `setInterval` lief parallel zur 10-Minuten-Anlaufpause und feuerte bei `cleanup_interval_minutes < 10` zu früh | Intervall startet erst im Callback der Schonfrist |
| **LOW** — das Zod-Schema für `to_agent` in `mcp-stdio.ts` erlaubte noch `haus`/Punktnamen | `.refine(isValidMailboxName, …)` |

**Suite:** 157 Dateien / 2258 Tests grün, `tsc --noEmit` sauber, eslint auf den geänderten Dateien ohne
neuen Fehler (der eine Fehler in `index.ts:297` ist vorbestehend, nur die Zeilennummer verschob sich).
Die Regressionsdatei wuchs auf 20 Tests; zwei Erwartungen mussten dem schärferen Vertrag folgen und sind
hier offengelegt: ein vorhandenes Elternverzeichnis zählt nicht mehr, und der zweite Wartungslauf
archiviert gerettete Post nicht mehr (erst 91 Tage nach der Rettung).

**Runde 3 steht aus.** Kein Merge — Christians Gate.

## CR-Nacharbeit (Runde 3, 2026-12-14 20:01 MEZ)

**Runde 3: CHANGES REQUESTED — HIGH 0 / MEDIUM 3 / LOW 3 / NIT 2.** Kein HIGH mehr; die drei MEDIUM
trafen wieder Teile meiner eigenen Nacharbeit.

| Befund Runde 3 | Behebung |
|---|---|
| **M** `resolveExportDir` — unnormalisierte `startsWith`-Prüfung (`AI_ROOT` mit Schrägstrich am Ende, `//`, `.`-Segmente) umging den Sentinel, und ein konfigurierter Mountpoint **außerhalb** der NAS-Wurzeln (z. B. `/mnt/Wissen/archiv`) existiert ungemountet als leerer Ordner | Pfad-Heuristik ersatzlos gestrichen. Ein konfiguriertes `export_dir` gilt nur noch, wenn darin die Markerdatei `.thinklocal-archiv` liegt. Eine Regel, unabhängig von Pfadform und Wurzel; der Default-Pfad behält den `CLAUDE.md`-Sentinel |
| **M** `maintenance()` — Schritt 4 lagerte im selben Lauf die Post aus, die Schritt 1–3 gerade archiviert hatten; die Vorschau hatte sie nie genannt | Das Auslagern läuft jetzt **vor** den Archivschritten (A → B → C → D). Vorschau und Ausführung stimmen überein, frisch archivierte Post bleibt mindestens bis zum nächsten Lauf |
| **M** `store()` — eine Zieladresse mit ungültiger Instanz (`…/instance/haus`) wurde still in den Hausbriefkasten umgeleitet, der Absender bekam `delivered` | Wird jetzt mit `rejected` abgelehnt. Die Umleitung aus Runde 2 war die falsche Antwort auf den richtigen Befund |
| **LOW** `inbox:new` meldete den rohen Instanznamen aus der Zieladresse, auch wenn die Nachricht in den Hausbriefkasten umgeleitet wurde | `StoreResult.to_agent_instance` gibt das tatsächlich gespeicherte Postfach zurück; der Loopback-Pfad nutzt es |
| **LOW** `POST /api/agent/register` prüfte `instance_id` nicht gegen `isValidMailboxName` | ergänzt — sonst stand `haus` in Registry, Agent-Card und Postfach-Übersicht und wurde danach von jeder Inbox-Route mit 400 abgewiesen |
| **LOW** `moved_to_house_at` fehlte in `legacyView()`, `mailboxView()` und `InboxMessage` | ergänzt |
| **NIT** Kommentare und Tool-Beschreibung sprachen weiter von „globalem Status" / „globales Altverhalten" | auf den `(legacy)`-Zustand aktualisiert |
| **NIT** Fehlermeldung für `to_agent`/`from_agent` nannte nur die Regex, nicht die reservierten Namen | an `validateInstanceParam` angeglichen |

**Nachgezogene Doku:** `config/daemon.toml` erklärt die Markerdatei, die ADR bekommt drei Nachträge zur
Müllsammlung, einen neuen Punkt 12 zu reservierten Namen, und der von Runde 1 gemeldete Widerspruch
zwischen ADR-Punkt 8 („ohne Zähler") und Punkt 11 („zeigt ungelesene Nachrichten") ist aufgelöst.

**Suite:** 157 Dateien / 2260 Tests grün; die Regressionsdatei trägt 22 Fälle, darunter zwei neue für die
geänderte Schrittfolge (frisch archivierte Post wird nicht im selben Lauf ausgelagert; Vorschau und
Ausführung nennen dieselben Kandidaten). Drei Erwartungen folgen dem schärferen Vertrag — offengelegt:
Marker statt bloßer Ordnerexistenz (zwei Stellen) und `rejected` statt Umleitung in den Hausbriefkasten.

**Runde 4 steht aus.** Kein Merge — Christians Gate.

## CR-Nacharbeit (Runde 4, 2026-12-14 20:11 MEZ)

**Runde 4: CHANGES REQUESTED — HIGH 0 / MEDIUM 1 / LOW 3 / NIT 1.** Der MEDIUM ist eine direkte Folge der
Runde-3-Behebung und damit selbst verschuldet.

| Befund Runde 4 | Behebung |
|---|---|
| **M** Seit Runde 3 lehnt `store()` eine ungültige Instanzkomponente ab — `POST /api/inbox/send` meldete aber weiter HTTP 200 `status: 'sent'` und schrieb `AGENT_MESSAGE_TX` ins Audit; remote wurde dieselbe Adresse sogar signiert und verschickt | Die Instanzkomponente von `to` wird jetzt **vor** dem Senden geprüft (400, Broadcast `/instance/*` ausgenommen), und ein `rejected` aus `store()` ergibt 400 statt `sent` — ohne `onSent`-Haken |
| **LOW** Die Vorschau zählte gelesene Post eines gerade aufzulösenden Postfachs doppelt (einmal `dissolve_ephemeral → archiv`, einmal `archive_read`), Ausführung und Vorschau wichen ab | Schritt C nimmt die in Schritt B aufgelösten Postfächer aus |
| **LOW** Die Audit-Summenzeile zählte Exportkandidaten als bewegt, auch wenn der Export übersprungen wurde oder im zweiten Monat abbrach; `export_skipped` feuerte auch bei null Kandidaten (stündliche Leermeldung auf Knoten ohne NAS) | `export_archive` in `steps` gilt ausdrücklich als Kandidatenliste; auditiert wird nur noch, was in `exported_files` steht. `export_skipped` wird nur bei mindestens einem Kandidaten gesetzt |
| **LOW** TOCTOU: bricht der Mount zwischen `resolveExportDir()` und dem Schreiben weg (oder zwischen zwei Monaten eines Mehrmonatslaufs), legte `mkdirSync(..., { recursive: true })` den Pfad lokal neu an | `makeFileExporter` bekommt einen `stillReachable()`-Haken und fragt ihn vor **jedem** Schreibvorgang; `runInboxCleanup` löst dafür das Ziel erneut auf |
| **NIT** Nach der schärferen Prüfung waren die nachfolgenden Regex-Blöcke in `agent-api.ts` und `validateInstanceParam` unerreichbar, und eine Fehlermeldung nannte noch `<=128 chars` | entfernt bzw. korrigiert. **Mit einer Einschränkung:** der tote Block in `validateInstanceParam` war die 2026-04-09 als HIGH gemeldete Kopplung an `SPIFFE_COMPONENT_REGEX`. Ersatzlos streichen hätte diese Absicherung aufgegeben, deshalb prüft jetzt `assertMailboxSubsetOfSpiffe()` beim Laden des Moduls, dass die Postfach-Regel ein echter Teilbereich der URI-Regel bleibt |

**Suite:** 157 Dateien / 2262 Tests grün; Regressionsdatei 24 Fälle (zwei neue für den Sendepfad). `tsc`
sauber, eslint auf den geänderten Dateien ohne neuen Fehler — der eine verbleibende (`index.ts:297`,
`no-non-null-assertion`) ist vorbestehend und wurde nicht angefasst.

**Noch nicht geprüft:** Der Tests-und-Doku-Teil des Diffs war seit Runde 1 nicht mehr im Review (die
Runden 2 bis 4 liefen aus Platzgründen nur über den Implementierungsteil). Dieser Teil läuft als
Nächstes, bevor etwas als abgenommen gelten kann.

## CR-Nacharbeit (Runde 5, 2026-12-14 20:24 MEZ)

**Runde 5 ging erstmals seit Runde 1 wieder über Tests und Doku** (die Runden 2 bis 4 liefen aus
Platzgründen nur über den Implementierungsteil): **CHANGES REQUESTED — HIGH 0 / MEDIUM 6 / LOW 4 / NIT 2.**
Der Reviewer hat alle fünf nachträglich geänderten Erwartungen einzeln geprüft und jede als sachlich
begründet eingestuft, keine als Abschwächung.

| Befund Runde 5 | Behebung |
|---|---|
| **M** Drei H1-Regressionstests prüften an der Sache vorbei: der Fehlerfall scheiterte schon an `mkdirSync`, bevor eine Temp-Datei existierte (der `catch`-Aufräumpfad wurde nie betreten, die fehlerhafte Runde-1-Fassung wäre grün gewesen), und die „liegengebliebene" Temp-Datei hieß `.tmp-stale` statt `.tmp-<pid>` und hätte auch mit der alten Benennung nie kollidiert | Der Fehlerfall scheitert jetzt an der Gegenprobe **nach** dem Schreiben; die Altdatei trägt genau den Namen der fehlerhaften Fassung; der kaputte Zielordner ist ein eigener Fall |
| **M** Die Runde-4-Nachbesserungen waren ungetestet (TOCTOU, Doppelzählung, Audit bei Skip und Leerlauf) | Vier neue Fälle, darunter ein Mehrmonatsexport, bei dem der Mount zwischen den Monaten wegbricht |
| **M** Rundruf-Ausnahme, ein echtes `rejected` aus `store()` und die Namensprüfung bei `POST /api/agent/register` ohne Test | nachgerüstet — **und dabei kam heraus, dass der typgefilterte Rundruf nie funktioniert hat** (siehe unten) |
| **M** Die ADR behauptete weiter, Altclients markierten Hausbriefkasten-Post global, und die Müllsammlung arbeite mit diesem Status — seit H3 schreiben sie in `(legacy)` | beide Stellen korrigiert |
| **M** Die Runde-1-Tabelle in dieser Datei nannte nur 3 HIGH und 4 MEDIUM von HIGH 3 / MEDIUM 10 / LOW 8 / NIT 4; der Rest fehlte ohne Statusangabe | vollständige Liste mit Stand je Befund nachgetragen (oben), einschließlich der vier, die **offen** bleiben |
| **M** Diese Datei behauptete für Runde 2 „zwei inline-Läufe" (= Implementierung und Tests+Doku), obwohl nur die Implementierung lief; in `CHANGES.md` stand der überholte 19:06-Compliance-Absatz („noch kein Review", 2238 Tests) unter den neueren Einträgen | beides korrigiert |
| **LOW** v3→v4-Migrationstest ließ alle v4-Spalten stehen; der v4-Nachzugstest prüfte `moved_to_house_at` nicht | beide Tests entfernen jetzt wirklich alles, was v4 hinzufügt, und der Nachzugstest fährt anschließend einen Aufräumlauf |
| **LOW** ADR: „zwei Spalten" für Schema v4 (es sind drei), „drei Blocker" über einer Tabelle mit vier, Rundruf als „Befund B3" (B3 ist der Altbestandsfilter), Punktverbot mit dem Exportpfad begründet (dort steht der Rechnername), fehlende Route `POST /api/inbox/cleanup` | alle korrigiert |
| **LOW** `changes/` behauptete für Runde 1 „eslint ohne Fehler", während drei andere Stellen den vorbestehenden Fehler nennen | auf „ohne neuen Fehler" korrigiert |
| **NIT** `[inbox]` trennte den `[mcp]`-Erklärkommentar von `[mcp]`; ein Test las den Monat zweimal aus der Uhr (Flakiness am UTC-Monatswechsel) | `[inbox]` steht am Dateiende; der Test liest den Monat aus dem Bericht |

**Nebenbefund aus dem nachgerüsteten Test — ein echter Fehler dieser PR, nicht der Nacharbeit:** Der in
ADR-005a Punkt 9 zugesagte typgefilterte Rundruf `…/agent/<typ>/instance/*` war **unerreichbar**.
`normalizeAgentId()` weist `*` als Instanzkomponente ab, und der Aufruf liegt vor dem Rundruf-Zweig — jeder
Rundruf endete mit HTTP 400 „invalid target SPIFFE-URI". `POST /api/inbox/send` schneidet `/instance/*`
jetzt vor dem Normalisieren ab; zusätzlich meldet die Zustellliste den tatsächlichen Ausgang je Postfach
statt pauschal `delivered`. Zwei Tests decken den Rundruf und die Typfilterung ab.

**Suite:** 157 Dateien / 2271 Tests grün; Regressionsdatei 32 Fälle. `tsc` sauber.

**Weiter offen (ausdrücklich nicht behoben, als Lücke benannt):** `isAddressedToSelf` mit fremder
Trust-Domain und Präfix-Verwechslung, der Remote-Empfangspfad in `index.ts`, ein Aufräumlauf mit allen
vier Standardfristen gleichzeitig, ein Export gegen ein schreibgeschütztes Verzeichnis, und die
Heartbeat-Randfälle (`stop()`, Nebenläufigkeit, 404). **Runde 6 steht aus.** Kein Merge — Christians Gate.

## CR-Nacharbeit (Runde 6, 2026-12-14 20:40 MEZ)

**Runde 6 lief in drei Teilen** (Implementierung gesplittet, Tests), weil der Diff inzwischen 234 KB
misst und ein einzelnes Argument unter Linux auf 128 KB begrenzt ist. Der Doku-Teil wurde **nicht** in
Runde 6 gefahren, sondern als Teil des Bestätigungslaufs (Runde 7); frühere Fassungen dieses
Abschnitts sprachen von „vier Teilen“ und ließen Teil 4 ohne Ergebnis — das hat Runde 7
gerügt.

| Teil | Urteil | Zahlen |
|---|---|---|
| 1 — API, Aufräumen, URI-Validierung, Heartbeat, MCP-Schema | CHANGES REQUESTED | HIGH 0 / MEDIUM 2 / LOW 1 / NIT 2 |
| 2 — Inbox-Kern (Schema v4, Sichten, `maintenance`), Daemon-Verdrahtung | **APPROVE** | HIGH 0 / MEDIUM 0 / LOW 1 / NIT 1 |
| 3 — Tests | CHANGES REQUESTED | HIGH 0 / MEDIUM 3 / LOW 3 / NIT 0 |

**Beide MEDIUM aus Teil 1 trafen meinen Rundruf-Fix aus Runde 5 — er war unvollständig und hat dabei
einen neuen Fehler geöffnet:**

| Befund | Behebung |
|---|---|
| **M** `…/agent/*/instance/*` (Rundruf über alle Agententypen, in der ADR ausdrücklich zugesagt) blieb unerreichbar: Runde 5 schnitt nur `/instance/*` ab, das `*` im Typ-Slot scheiterte weiter an der URI-Prüfung | Für die Prüfung wird jetzt eine Sonde mit Platzhaltern in **beiden** Slots gebaut; der gewünschte Typ kommt aus ihr |
| **M** Drei neue Löcher durch das Abschneiden in Runde 5: ein Rundruf an einen **fremden** Rechner wurde still an die lokalen Postfächer zugestellt und als Erfolg gemeldet; `node/<PeerID>/instance/*` baute ungültige Zieladressen ohne Agententyp; und **ohne** `agentRegistry` fiel die Rundruf-Adresse in den Remote-Pfad, wo `resolveTargetPeer` ungefangen warf (**HTTP 500 statt 400 — das hatte Runde 5 eingeführt**) | `isAddressedToSelf` auf der Sonde (sonst 400 „broadcast targets only this node"), fehlende Registry ergibt 501 statt Durchfallen, und jede Zieladresse wird mit `buildMailboxUri(..., inst.agentType)` gebaut |
| **LOW** Die Audit-Summenzeile filterte Exportkandidaten aus der Nachrichtenzahl, nicht aber aus der Schrittzahl (`2 Schritt(e), 0 Nachricht(en)`) | beide Zahlen aus derselben Menge |
| **LOW** (Teil 2) Ein Lauf, der nur **leere** flüchtige Postfächer auflöst, schrieb keine Logzeile, weil `steps` dabei leer bleibt | Bedingung um `dissolved_mailboxes` erweitert |
| **NIT** `assertMailboxSubsetOfSpiffe()` prüfte wegen `'x_1'.replace('_', '-')` keinen Unterstrich; `read_inbox` meldete `view: 'own+house'` auch bei `include_house: false`; der v4-Kommentar nannte zwei von drei Spalten | alle drei korrigiert |

**Teil 3 (Tests) — die Nacharbeit der Runde 5 war an drei Stellen selbst zu lasch:**

| Befund | Behebung |
|---|---|
| **M** Der in Runde 5 ergänzte v4-Nachzugstest schaltete genau die beiden Schritte ab (`dissolve_ephemeral`, `archive_house`), die die nachgezogenen Spalten im SQL ansprechen | Schritte eingeschaltet, Spalten zusätzlich per `PRAGMA table_info` nachgewiesen |
| **M** Der Runde-5-Fix „Zustellliste meldet `store()`-Status" war ungetestet, und beide Rundruf-Tests benutzten den eigenen Agententyp | Test mit gemocktem `rejected` über die ganze Zustellliste, plus ein Rundruf an einen **anderen** Typ, der die übrigen Postfächer nachweislich ausblendet |
| **M** Der TOCTOU-Test prüfte nur, dass `makeFileExporter` einen übergebenen Rückruf auswertet — nicht, dass `runInboxCleanup` überhaupt eine echte Erreichbarkeitsprüfung verdrahtet | Integrationsfall: konfiguriertes Ziel mit Markerdatei, die mitten im Lauf verschwindet; geprüft wird, dass keine Datenbankzeile ohne zugehörige Datei verschwindet |
| **LOW** `const month = String(done.exported_files[0]?.month)` war tautologisch (der Wert kam aus dem geprüften Code) | Monat kommt aus `received_at` der Nachricht, zusätzlich Formatprüfung |
| **LOW** Der v3→v4-Test prüfte nach dem Öffnen nur `user_version`, nicht die Wiederanlage der drei Spalten | `PRAGMA table_info` ergänzt |
| **LOW** Hauspost, die **ein** Postfach gelesen hat, war nicht gegen vorzeitiges `archive_read` getestet | Fall ergänzt: nach 31 Tagen unarchiviert und für andere Postfächer weiter sichtbar |

**Offenlegung zum Ablauf:** Die Befunde der Teile 1 bis 3 wurden noch innerhalb der Runde behoben, also
hat sich der Diff während der Runde geändert. Teil 2 (Inbox-Kern) hat den Stand vor diesen Änderungen mit
**APPROVE** bewertet; die Teile 1 und 3 bewerten einen Stand, der inzwischen nachgebessert ist. Ein
abschließender Bestätigungslauf über den eingefrorenen Kopf steht deshalb noch aus — das ist der ehrliche
Stand, keine Abnahme.

**Suite:** 157 Dateien / 2278 Tests grün; Regressionsdatei 38 Fälle. `tsc` sauber.

## CR-Nacharbeit (Runde 7 — Bestätigungslauf, 2026-12-14 20:50 MEZ)

Lauf über den eingefrorenen Kopf `396d127`, drei Teile:

| Teil | Urteil | Zahlen |
|---|---|---|
| Code (`inbox-api`, `inbox-cleanup`, `agent-inbox`, `index`) | **APPROVE** | 0 / 0 / 0 / 0 |
| Tests | CHANGES REQUESTED | HIGH 0 / MEDIUM 1 / LOW 0 / NIT 0 |
| Doku und COMPLIANCE-Zeile | CHANGES REQUESTED | HIGH 0 / MEDIUM 3 / LOW 1 / NIT 0 |

**Der Test-Befund war berechtigt und wiegt schwer für die Aussagekraft der Nacharbeit:** Der
TOCTOU-Integrationsfall aus Runde 6 löste den Ausfall über den `audit`-Rückruf aus — der läuft erst **nach**
dem Aufräumlauf, also nie zwischen zwei Monaten. Die Zusicherung
(`remaining.length + exportierte === 2`) war zudem auch dann erfüllt, wenn beide Monate exportiert wurden,
also auch ohne jede TOCTOU-Prüfung. Ersetzt durch zwei Fälle: einer weist nach, dass `runInboxCleanup` die
Markerdatei wirklich verdrahtet (ohne Marker kein Export und nichts gelöscht, mit Marker Export), der
andere lässt sie am echten `stillReachable`-Haken zwischen den Monaten verschwinden und sichert zu, dass
genau ein Monat ausgelagert wird, `export_skipped` den Abbruch meldet und der zweite Monat in der Datenbank
bleibt. Dazu geprüft, dass die beim typoffenen Rundruf gespeicherte Zieladresse den Agententyp der Instanz
trägt und kein `*`.

**Alle vier Doku-Befunde trafen die COMPLIANCE-Zeile #375 — also meine eigene Arbeit:**

| Befund | Behebung |
|---|---|
| **M** Der `PC ⚠️`-Nachweis und „Nicht angefasst" stammten noch vom Doku-only-Commit („keine Implementierungsänderung", „keine Datei außerhalb COMPLIANCE-TABLE.md / CHANGES.md / changes/") und deckten den Code-Stand nach sechs Runden nicht ab | PC für den **gesamten** PR-Diff neu erhoben: 28 Dateien, +3697/−132, Diff gelesen, Secret-Scan ohne Treffer, Dateiumfang benannt, `tsc` sauber, Suite grün, keine neuen eslint-Fehler |
| **M** „eslint ohne Fehler" unter `TS ✅` — genau die Formulierung, die Runde 5 in `changes/` beanstandet hatte und die in der Tabelle stehen geblieben war | „ohne **neuen** Fehler", mit Nennung des vorbestehenden `index.ts:297` und der 231 repoweiten Altfehler |
| **M** „vier Teile" für Runde 6, aber nur drei berichtet, Teil 4 ohne Ergebnis; die NIT-Summe war `0/5/5/2` statt `0/5/5/3` | auf drei Teile korrigiert, der Doku-Teil ausdrücklich Runde 7 zugeordnet, Summe berichtigt |
| **LOW** Der Schlussabsatz behauptete, „Design-Beschluss **vor** dem Code" sei korrigiert — im `CO`-Block stand es weiter wörtlich; „Stand dieser Zeile" nannte nur die Runden 1 und 2 | `CO` benennt die Abweichung von der Hausregel jetzt selbst; Stand auf Runden 1 bis 7 gezogen |

**Suite:** 157 Dateien / 2279 Tests grün; Regressionsdatei 39 Fälle. `tsc` sauber, keine neuen
eslint-Fehler.

**Damit steht: der Code hat APPROVE.** Offen ist nur noch ein Lauf über die Nacharbeit der Runde 7 selbst
(zwei Testfälle und Doku). Kein Merge — Christians Entscheidung.

## CR-Nacharbeit (Runde 8 — Lauf über die Runde-7-Nacharbeit, 2026-12-14 20:56 MEZ)

**APPROVE — HIGH 0 / MEDIUM 0 / LOW 3 / NIT 1.** Der Reviewer hat beide neuen Testfälle einzeln geprüft und
als tautologiefrei bestätigt („Test 1 schlägt fehl, wenn `runInboxCleanup` die initiale Markerprüfung
verliert; Test 2 schlägt fehl, wenn `makeFileExporter` `stillReachable` ignoriert oder `maintenance` trotz
Exporter-Fehler löscht").

| Befund | Behebung |
|---|---|
| **LOW** Die **Übergabe** des `stillReachable`-Hakens von `runInboxCleanup` an `makeFileExporter` blieb ungetestet: Test 1 ruft `runInboxCleanup` ohne Ausfall zwischen Monaten, Test 2 verdrahtet den Rückruf selbst — fiele das dritte Argument in `runInboxCleanup` weg, blieben beide grün | Dritter Fall über einen neuen `exists`-Haken in `CleanupDeps` (in der Produktion `existsSync`, dieselbe Naht, die `resolveExportDir` schon hat). **Per Mutation geprüft:** Argument entfernt → genau dieser Test wird rot, die anderen bleiben grün |
| **LOW** `CHANGES.md` führte die NIT-Summe der Runde 6 weiter als `NIT 2`, während `COMPLIANCE-TABLE.md` und `changes/` schon auf `NIT 3` korrigiert waren | angeglichen |
| **LOW** „Nicht angefasst" sagte, die Änderungen unter `packages/daemon/src/` seien „die CR-Nacharbeit dieses PRs und nichts darüber hinaus" — die Zeile deckt aber den ganzen PR ab, also Slice **samt** Nacharbeit | präzisiert |
| **NIT** Der Compliance-Zeitstempel in `CHANGES.md` stand auf 21:30, der Text meldete schon den Runde-7-Stand | nachgezogen |

**Zur Offenheit:** Der Reviewer konnte zwei Dinge aus dem Diff heraus nicht entscheiden und hat sie als
offen markiert: ob die genannten Messwerte stimmen (157 Dateien, Testzahl, `tsc`, die 231 vorbestehenden
eslint-Fehler, der PR-Umfang 28 Dateien / +3697 / −132) und ob eine Non-Null-Assertion im neuen Test einen
eslint-Fehler erzeugt. Die Messwerte sind lokal erhoben; die Assertion ist durch `String(...)` ersetzt, der
eslint-Lauf über die berührten Dateien meldet keinen neuen Fehler.

**Suite:** 157 Dateien / 2280 Tests grün; Regressionsdatei 40 Fälle. `tsc` sauber.

**Stand nach Runde 8:** Code APPROVE (Runde 7), Nacharbeit APPROVE (Runde 8). Ungeprüft blieb der
Zuwachs der Runde 8 selbst — **nicht** nur Textkosmetik, sondern auch der neue `exists`-Haken in
`CleanupDeps` (Produktivcode) und ein neuer Testfall. Dafür gibt es jetzt Runde 9. Kein Merge —
Christians Entscheidung.

## CR-Nacharbeit (Runde 9 — Lauf über den Zuwachs bis Kopf `0f67830`, 2026-12-15 06:09 MEZ)

**Auftrag:** Hermes KW51-Wächter, 15.12.2026 06:02 MEZ — keine Vollprüfung von vorn, sondern Abgleich der
vorhandenen Belege gegen den tatsächlichen PR-Kopf und unabhängige Prüfung **nur** des seit dem letzten
echten Review hinzugekommenen Diffs.

**Abgleich der Belege:** Der letzte echte Review (Runde 8) lief über den Stand `153fd84`. Seitdem sind drei
Commits dazugekommen: `5a3d148` (Runde-8-Nacharbeit), `aba8dd9` (Merge von `main`, bringt PR #376 mit) und
`0f67830` (Compliance-Zeile #375 nach dem Merge wiederhergestellt). Für diesen Kopf existierte **kein**
Reviewnachweis — deshalb ein Lauf über `git diff 153fd84 0f67830` (8 Dateien, +616/−33), in zwei Teilen
inline, derselbe Reviewer wie in allen Runden zuvor.

**Teil 1 (Code und Tests): APPROVE — HIGH 0 / MEDIUM 0 / LOW 0 / NIT 0.** Der `exists`-Haken ist rein
optional, ohne Angabe greift `existsSync`; der neue Testfall ist tautologiefrei (zwei sicher verschiedene
Monate, Ausfall ab dem dritten `exists`-Aufruf); die #376-Integration ist orthogonal zum ADR-005a-Teil
(keine doppelten Symbole, keine Konfliktreste, Default-Parameter halten `createKeychainStore` kompatibel,
`keychain.test.ts` arbeitet nur mit Dependency Injection, keine Testkollision).

**Teil 2 (Doku und Compliance): CHANGES REQUESTED — HIGH 1 / MEDIUM 4 / LOW 4 / NIT 1, zusammen zehn
Befunde.** **Alle zehn trafen meine eigene Doku-Arbeit, keiner den Code.**

| Befund | Behebung |
|---|---|
| **HIGH** Der Merge von `main` hat die Statuszelle **#374** von `(base=main, gemergt)` auf `(offen, base=main)` zurückgesetzt, während Zeile #375 unverändert behauptet, sie habe die Zelle gezogen — Selbstwiderspruch im Compliance-Nachweis | Zelle wiederhergestellt (live belegt: `MERGED` 2026-11-18T14:03:05Z, Squash `e8870bda`) |
| **MEDIUM** `CHANGES.md` meldete im selben Absatz Runde-8-Zahlen und zugleich „sieben Runden gelaufen, ein Lauf über die Nacharbeit der Runde 7 steht aus“; ein Runde-8-Absatz fehlte ganz | Absatz auf den Stand `0f67830` gezogen, Runde 8 und Runde 9 ergänzt |
| **MEDIUM** Der Tabellen-Footer wurde beim Merge auf #376 überschrieben und beim Wiedereinfügen der Zeile #375 nicht nachgezogen | Footer nennt wieder den letzten Tabellenstand dieses PRs |
| **MEDIUM** „Ungeprüft ist nur noch diese letzte Kosmetik-Nacharbeit“ untertrieb den Umfang: darin steckten Produktivcode (`exists`-Haken), ein Testfall und die Merge-Auflösung | präzisiert, siehe oben |
| **MEDIUM** Messwerte veraltet für den Kopf `0f67830`: `PC` nannte 28 Dateien / +3697 / −132, `TS` 157 Dateien / 2280 Tests — beides vor dem Merge von #376 | neu erhoben: 28 Dateien, +3804 / −130 gegen `60ca533`; 158 Dateien / 2303 Tests |
| **LOW** #376 ist gemergt, stand aber weiter auf `(offen, base=main)` — während #375 selbst die Weisung zitiert, solche Zellen mit der nächsten substanziellen Tabellenarbeit zu ziehen | Zelle gezogen (live belegt: `MERGED` 2026-12-14T23:07:17Z, Squash `60ca533`) |
| **LOW** Reihenfolge nach dem Merge invertiert: #376 stand vor #375 in der Tabelle, in `CHANGES.md` stand der 23:52-Block unter dem 18:32-Block | Tabelle wieder aufsteigend nach PR-Nummer, `CHANGES.md` wieder neueste zuerst |
| **LOW** „Stand dieser Zeile“ endete bei Runde 7 | auf Runde 9 samt Merge-Integration erweitert |
| **LOW** `CHANGES.md` sagte weiter „Runde 6 (vier Teile)“ und nannte nur drei — dieselbe Abweichung, die Runde 7 schon in der Tabelle gerügt hatte | auf „drei Teile“ angeglichen |
| **NIT** Vor der Überschrift `## [Unreleased] — 2026-12-14 23:52` fehlte die Leerzeile (MD022) | ergänzt |

**Zwei Befunde habe ich beim Belegabgleich selbst gefunden, bevor der Review lief** (der Reviewer hat sie
unabhängig bestätigt): die zurückgesetzte Zelle #374 und die invertierte Reihenfolge. Sie stehen hier
nicht als eigene Leistung, sondern weil beide durch meine eigene Merge-Auflösung entstanden sind.

**Eine Korrektur ohne Review-Befund, von mir offengelegt:** die Rundenzeitstempel in diesem Dokument und in
`CHANGES.md` waren der Uhr vorausgeschrieben statt gemessen — Runde 4 bis 8 lagen 14 bis 84 Minuten zu spät
(Dokument 22:20 gegen Commit 20:56). Alle acht Kopfzeilen tragen jetzt die Commit-Zeit aus
`git log --date=format:%H:%M`. Das verstößt gegen die Hausregel „Zeit per `date`, nicht geschätzt“ und ist
deshalb hier benannt statt still korrigiert.

**Belege für genau diesen Kopf:** `gh pr checks 375` alle fünf grün (Runs `49418302371` / `49418302479`),
CI-Daemon-Job **158 Dateien / 2303 Tests**, lokal identisch, `tsc --noEmit` Exit 0.

**Stand:** Code APPROVE (Runde 7), Nacharbeit APPROVE (Runde 8), Zuwachs und Integration APPROVE (Runde 9,
Teil 1). Die Doku-Befunde der Runde 9 sind eingearbeitet; dieser Nachtrag selbst ist ungeprüft und wird
nicht als geprüft ausgegeben. Kein Merge — Christians Entscheidung.

## CR-Nacharbeit (Runde 10 — Bestätigungslauf über die Doku-Nacharbeit der Runde 9, 2026-12-15 06:15 MEZ)

**CHANGES REQUESTED — HIGH 0 / MEDIUM 1 / LOW 2 / NIT 2, zusammen fünf Punkte.** Der Reviewer hat neun der
zehn Runde-9-Befunde als sachlich behoben bestätigt (Statuszellen #374 und #376, je elf Pipes, beide
Reihenfolgen, MD022, Messwerte, „Stand dieser Zeile", „drei Teile", Footer, Commit-Zeiten R1–R8 exakt).
Der MEDIUM ist **kein** neuer Punkt, sondern der Rest des zehnten Runde-9-Befundes, der nur an einer
Stelle nicht behoben war; die übrigen vier hat die Nacharbeit selbst eingeführt. Die Tabelle unten hat
sechs Zeilen, weil der eine LOW zur Befundsumme in zwei Behebungen zerfällt — **LOW 1a** und **LOW 1b**
sind zusammen ein Befund.

| Befund | Behebung |
|---|---|
| **MEDIUM** Der Runde-9-Befund „nur Kosmetik" blieb an einer Stelle der Zeile #375 stehen: der Absatz zu Runde 8 sagte weiter im Präsens „Offen ist nur noch ein Lauf über diese letzte Kosmetik-Nacharbeit" — zwei Sätze später erklärt dieselbe Zeile genau diese Formulierung für falsch | Absatz auf den Stand nach Runde 8 umgestellt, mit Zeiger auf Runde 9 |
| **LOW 1a** Falsche Befundsumme: `1 + 4 + 4 + 1` sind **zehn**, nicht neun — die Zahl „neun" stand in `CHANGES.md`, in der Zeile #375, im Footer und in diesem Dokument | an allen vier Stellen auf zehn korrigiert |
| **LOW 1b** Der Footer schrieb die zehn Befunde allein der Zeile #375 zu, obwohl mehrere `CHANGES.md`, `changes/`, die Zellen #374/#376 und den Footer selbst betrafen | Geltungsbereich im Footer benannt |
| **LOW 2** `CHANGES.md` sagte „der Doku-Teil der Runde 9 ist noch nicht gegengelesen" — gegengelesen **wurde** er (1/4/4/1), ungeprüft ist erst dessen Nacharbeit | umformuliert |
| **NIT** `22:20 − 20:56` sind 84 Minuten, nicht 85 | korrigiert |
| **NIT** Zwischenüberschrift „**Eine** Zelle über den wörtlichen Auftrag hinaus", obwohl derselbe Absatz jetzt zwei Zellen zieht | „Zwei Zellen" |

**Stand:** Code APPROVE (Runde 7), Nacharbeit APPROVE (Runde 8), Zuwachs und Merge-Integration APPROVE
(Runde 9, Teil 1). Die Doku-Befunde der Runden 9 und 10 sind eingearbeitet; dieser Nachtrag selbst ist
ungeprüft und wird nicht als geprüft ausgegeben. Kein Merge — Christians Entscheidung.

## CR-Nacharbeit (Runde 11 — zweiter Bestätigungslauf, 2026-12-15 06:19 MEZ)

**CHANGES REQUESTED — HIGH 0 / MEDIUM 1 / LOW 1 / NIT 1.** Alle fünf Runde-10-Punkte als behoben bestätigt,
Hausform geprüft (elf Pipes, Statuszelle weiter `(offen, base=main)`, kein Diff unter `packages/`). Die drei
neuen Punkte sind Buchführungsfehler der Nacharbeit, kein Code:

| Befund | Behebung |
|---|---|
| **MEDIUM** Runde 10 war nur in diesem Dokument und im Footer nachgetragen: Zeile #375 und `CHANGES.md` standen weiter auf „neun Runden", „Runden 1 bis 9" und „ungeprüft ist allein die Doku-Nacharbeit der Runde 9" — fünf Zeilen unter einem Footer, der Runde 10 schon auswies; zudem verschwieg der Footer, dass Runde 10 CHANGES REQUESTED war | Zeile #375 und `CHANGES.md` auf elf Runden gezogen, Footer nennt die Urteile beider Bestätigungsstufen |
| **LOW** Der Kopf der Runde-10-Tabelle nannte `0/1/2/2` und „fünf neue Punkte", die Tabelle darunter hatte sechs Zeilen mit drei LOW; außerdem war der MEDIUM kein neuer Punkt, sondern der Rest des zehnten Runde-9-Befundes | Zeilen als `LOW 1a`/`LOW 1b` gekennzeichnet, Herkunft des MEDIUM benannt |
| **NIT** Der Footer zählte den eigenen Geltungsbereich nicht mit auf, obwohl dieses Dokument die Korrektur genau damit begründet | Footer nennt sich selbst mit |

**Warum hier Schluss ist, und was das offen lässt:** Der Code dieses PRs hat APPROVE aus Runde 7, die
Nacharbeit aus Runde 8, Zuwachs und Merge-Integration aus Runde 9 Teil 1. Die Runden 10 und 11 haben
ausschließlich Beschreibungen von Beschreibungen geprüft, mit abnehmendem Ertrag (fünf, dann drei Punkte,
alle ohne Wirkung auf Verhalten, Tests oder Gates). Die Beschreibung dieser letzten Stufe ist
notwendigerweise ungeprüft — das gilt für jede letzte Stufe und wird hier nicht als geprüft ausgegeben.
Kein Merge — Christians Entscheidung.
