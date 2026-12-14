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

## CR-Nacharbeit (Runde 1, 2026-12-14 19:45 MEZ)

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
`tsconfig.scripts.json` sauber, eslint ohne Fehler.

**Runde 2 steht aus** — läuft über denselben Weg, sobald CI zum neuen Kopf grün ist. Kein Merge: das ist
Christians Gate (CONTRIBUTING.md Regel 4).

## CR-Nacharbeit (Runde 2, 2026-12-14 19:50 MEZ)

Zweiter Lauf über den neuen Kopf, gleicher Weg (`agy --sandbox`, Gemini 4 Neon, zwei inline-Läufe).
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

## CR-Nacharbeit (Runde 3, 2026-12-14 20:05 MEZ)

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

## CR-Nacharbeit (Runde 4, 2026-12-14 20:25 MEZ)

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
