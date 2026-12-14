# ADR-005a — Postfächer je Agent: feste und flüchtige Postfächer, mit Müllsammlung

**Status:** Accepted — Christian, 14.12.2026, 18:15 Uhr MEZ („Ja, so bauen": feste und flüchtige Postfächer kombiniert, mit Müllsammlung; Nachtrag „Archiv archivieren/löschen"). Code gebaut und getestet, **nicht** ausgerollt; Rollout und Daemon-Neustart brauchen ein eigenes OK.
**Datum:** 14.12.2026, 18:17 Uhr MEZ
**Geändert:** 14.12.2026, 18:32 Uhr MEZ (kombiniertes Modell, Müllsammlung, Archivexport)
**Autor:** Claude Code (Opus 5.5), Mac mini M6, im Auftrag von Christian („Ja, bauen", 14.12.2026, 18:03 Uhr MEZ)
**Ändert:** [ADR-005](ADR-005-per-agent-inbox.md), Abschnitte „InstanceId Generierung", Konsensus-Anpassung 2 (NULL-Fallback) und 3 (UUIDv4)
**Grundlage:** TH01-Bericht `hermes/reports/thinklocal-m6-adr005-offline-2026-11-18.md`, Befunde B1–B5

## Kontext

ADR-005 Phase 1 (April 2026) hat Spalte, Filter und Registry gebaut, genutzt wurde davon nichts: 100 % der
Zeilen haben `to_agent_instance = NULL`, `read_inbox` kennt keinen Instanzfilter, und alle Agenten eines
Rechners (Claude-Sitzungen, Codex, Hermes, Administrator) teilen ein Postfach. Wer zuerst `read_inbox`
aufruft und markiert, liest den anderen die Post weg. Christian ging immer von Postfächern je Agent aus.

Der TH01-Bericht vom 18.11.2026 hat folgende Blocker am Code belegt (B1–B4; B5 des Berichts betraf die Doku und steht nicht in dieser Tabelle):

| # | Befund | Ursache |
|---|---|---|
| B1 | Post an eine Instanz-Adresse: „recipient mismatch" bzw. 404 | exakter String-Vergleich `msg.to !== selfIdentityUri` (`index.ts`), Instanzen leben in der host-Grammatik, kanonische Knoten sind `node/<PeerID>`; auf Legacy-Knoten scheitert Post an Codex am Agententyp im Pfad |
| B2 | `/api/agent/instances` immer leer | mcp-stdio registriert einmal, ohne Heartbeat; Räumung nach 15 s |
| B3 | Instanzfilter blendet alle Altnachrichten aus | strikter Filter `to_agent_instance = ?`, Altbestand ist NULL |
| B4 | mark-read/archive ohne Empfängerprüfung | Endpunkte arbeiten nur über `message_id` |

## Entscheidung

1. **Zwei Arten Postfach (Christian: „beides kombinieren").** Der Name ist zugleich die `instance_id`.
   - **Fest:** `TLMCP_AGENT_NAME` gesetzt — `codex`, `hermes`, `administrator` oder benannte Sitzungen
     (z. B. `claude-hausmusik`). Bleibt bestehen, auch wenn der Agent nicht läuft, ist vorher bekannt und
     adressierbar („Hat Administrator auf .52 die Nachricht bekommen?").
   - **Flüchtig:** ohne Namen — `<agenttyp>-<8 Hex>` (z. B. `claude-code-1fce80b4`), neu je Start, mit Heartbeat.
     Parallele, unbenannte Claude-Sitzungen lesen sich so nicht gegenseitig die Post weg.
   mcp-stdio meldet die Art (`mailbox_kind`) bei der Registrierung; der Daemon führt ein Postfach-Register
   (Tabelle `mailboxes`: Art, zuletzt gesehen, aufgelöst). Ein festes Postfach wird nie zum flüchtigen herabgestuft.
2. **Adresse:** `spiffe://thinklocal/host/<Knoten-Kennung>/agent/<typ>/instance/<name>`; Knoten-Kennung
   ist die PeerID (kanonische Knoten) bzw. die stableNodeId (Legacy). `send_message_to_peer` nimmt
   zusätzlich `to_agent: "<name>"` mit der Rechner-URI als `to`.
3. **Zuordnung über die Knoten-Kennung (B1).** Ein Daemon nimmt Post an, wenn die Knoten-Kennung des Ziels
   zu einer seiner eigenen Identitäten passt (emittiert, Legacy, kanonisch) — empfangs- und sendeseitig.
   Fremde Kennungen und kaputte Adressen werden abgelehnt (fail-closed). Der Peer-Lookup fällt bei fehlendem
   exaktem Treffer auf die Knoten-Kennung unter den online-Peers zurück; die Pairing-Prüfung bleibt.
4. **Heartbeat (B2)** in mcp-stdio im vom Daemon gemeldeten Takt; bei 404 neu registrieren.
5. **Hausbriefkasten (B3).** Post ohne Postfach (Altbestand, Post an den Rechner allgemein, Absender mit
   alter Version) sieht jeder Agent des Rechners. Der Gelesen-/Archiv-Status gilt **je Postfach**
   (Tabelle `message_mailbox_state`, Schema v4). Ein vor der Umstellung global gesetzter Status zählt weiter,
   damit Altbestand nicht neu „ungelesen" auftaucht. Ersetzt Konsensus-Anpassung 2 aus ADR-005.
6. **Nur der Empfänger (B4)** markiert oder archiviert an ein Postfach adressierte Post (sonst 403); auch
   Altclients ohne `for_instance` nicht.
7. **Absender-Postfach** `from_mailbox` in der signierten Payload, gespeichert als `from_agent_instance`,
   damit Antworten im richtigen Postfach landen. Ältere Peers ignorieren das Feld.
8. **Sichtbarkeit:** `GET /api/inbox/mailboxes` (lokal) und `capabilities.mailboxes` in der Agent-Card
   (Namen + online, ohne Zähler) → `discover_peers` zeigt die Agenten je Rechner.
9. **Broadcast** `…/agent/<typ>/instance/*` erreicht nur Instanzen dieses Typs (Wunsch aus dem Bericht; B3 selbst ist der Altbestands-Filter, siehe Tabelle oben).

10. **Müllsammlung** (Daemon, alle Zahlen im Abschnitt `[inbox]` von `daemon.toml`, 0 = Schritt aus; Christian: Einstellungen gehören in die Konfiguration. `TLMCP_INBOX_*` überschreibt die Datei und ist nur Notbehelf, nicht in plist/Unit verwenden):
    | Schritt | Standard | Wirkung |
    |---|---|---|
    | flüchtiges Postfach auflösen | 24 h ohne Heartbeat | ungelesene Post → Hausbriefkasten (Herkunft in `moved_from_instance`), gelesene → Archiv |
    | gelesene Post archivieren | 30 Tage | jedes Postfach |
    | Hausbriefkasten archivieren | 90 Tage ungelesen | |
    | Archiv auslagern | älter als 365 Tage | je Monat `<JJJJ-MM>.jsonl.gz` nach `AI/99_Scripts_and_Backups/thinklocal_archiv/<rechner>/`, Datei wird zurückgelesen und geprüft, erst dann aus der DB entfernt |
    - Post an ein bereits aufgelöstes Postfach landet im Hausbriefkasten; der Absender bekommt den Grund
      „Empfänger beendet, in Hausbriefkasten verschoben". Meldet sich das Postfach wieder, wird es wiederbelebt.
    - Nichts wird gelöscht außer nach bestätigtem Export; Exportdateien werden nie überschrieben und nie
      gelöscht (das macht Christian selbst). Ohne erreichbares Ziel (NAS) wird nichts entfernt.
    - **Nachtrag CR #375 (14.12.2026):** „Erreichbar" heißt beim Default-Pfad weiterhin, dass der Sentinel
      `CLAUDE.md` der NAS-Freigabe da ist. Bei einem **selbst konfigurierten** `inbox.export_dir` muss die
      Markerdatei `.thinklocal-archiv` **im Zielordner** liegen (einmal anlegen). Grund: ein nicht
      eingehängter Mountpoint existiert als leeres lokales Verzeichnis — ohne diese Prüfung landete das
      Archiv lokal, die Gegenprobe las die lokale Datei erfolgreich zurück, die Datenbankzeilen wurden
      entfernt, und beim nächsten Einhängen verdeckte die Freigabe das Archiv.
    - **Nachtrag CR #375:** Das Auslagern läuft **vor** den Archivschritten. Sonst archivierte ein Lauf
      Post und lagerte sie im selben Durchgang aus, obwohl die Vorschau sie nicht genannt hatte.
    - **Nachtrag CR #375:** In den Hausbriefkasten gerettete Post bekommt `moved_to_house_at`; die Frist
      bis zum Archivieren läuft ab der Rettung, nicht ab dem ursprünglichen Eingang.
    - Automatisch alle 60 min (erster Lauf 10 min nach Start). Von Hand: MCP-Werkzeug `inbox_cleanup` bzw.
      `POST /api/inbox/cleanup` (lokal) — ohne `apply: true` nur Vorschau mit Anzahl und Größe je Postfach.
    - Jede Ausführung schreibt Audit-Zeilen `INBOX_CLEANUP` („wie viele Nachrichten von wo nach wo").
11. **Übersicht je Rechner:** `GET /api/inbox/mailboxes` zeigt je Postfach Art, online, zuletzt gesehen
    und ungelesene Nachrichten; `discover_peers` zeigt die Postfächer je Rechner **ohne** Zähler
    (`capabilities.mailboxes`, siehe Punkt 8 — ein Review-Befund hat den Widerspruch zu einer früheren
    Fassung dieses Punktes aufgedeckt).
11b. **Nachtrag CR #375 Runde 5/6:** Der Rundruf aus Punkt 9 war **unerreichbar** — `normalizeAgentId()`
    weist `*` ab und lieferte HTTP 400, bevor der Rundruf-Zweig überhaupt lief. Für die Prüfung wird jetzt
    eine Sonde mit Platzhaltern in **beiden** Slots gebaut (`instance` und, bei `agent/*`, auch der Typ);
    daraus kommen Knoten-Kennung und gewünschter Agententyp. Dazu drei Festlegungen aus Runde 6: ein
    Rundruf gilt **nur den Postfächern dieses Rechners** (fremde Knoten-Kennung → HTTP 400), er braucht die
    lokale Agenten-Registry (fehlt sie → HTTP 501, kein Durchfallen in den Remote-Pfad), und jede
    Zieladresse wird je Instanz mit deren eigenem Agententyp gebaut, damit auch eine kanonische
    Knoten-Adresse (`node/<PeerID>/instance/*`) gültige Ziele ergibt. Die Zustellliste meldet den
    tatsächlichen Ausgang je Postfach statt pauschal `delivered`.
12. **Reservierte und ungültige Postfachnamen (CR #375):** `haus` ist der Anzeigename des Hausbriefkastens
    und als Postfachname gesperrt; `.`, `..` und führende Punkte ebenso, weil sie als Pfadsegment in die
    SPIFFE-URI eingehen würden (im Exportpfad steht nicht der Postfachname, sondern der Rechnername — den
    entschärft `safeHostSegment()` gesondert). Dieselbe Prüfung gilt in `TLMCP_AGENT_NAME`, im
    MCP-Schema für `to_agent`, bei `POST /api/agent/register` und beim Speichern einer Nachricht; eine
    Zieladresse mit ungültiger Instanzkomponente wird abgelehnt statt still umgeleitet.

## Grenzen (bewusst)

- Der Postfachname ist **nicht** zertifikatsbestätigt (wie schon die Instanz in ADR-005). Ein lokaler
  Prozess desselben Benutzers kann fremde Post lesen, indem er `for_instance` setzt. Die Trennung schützt
  vor Versehen, nicht vor Absicht. Ein Sitzungstoken je Postfach wäre der nächste Schritt (eigene Entscheidung).
- Ein entfernter Daemon mit alter Version lehnt Post an `host/<seine PeerID>/…/instance/<name>` weiter ab
  („recipient mismatch"). Postfach-Adressierung über Rechner hinweg setzt den Rollout auf dem Ziel voraus;
  Post an die Rechner-URI ohne `to_agent` funktioniert mit allen Versionen (landet im Hausbriefkasten).
- Altclients (mcp-stdio vor ADR-005a, bis zum Neustart der jeweiligen Sitzung) markieren
  Hausbriefkasten-Post **seit der CR-Nacharbeit zu #375 nicht mehr global**, sondern im reservierten
  Postfach `(legacy)`. Sie sehen ihre eigenen Markierungen (dieselbe Sicht liest denselben Zustand), aber
  sie nehmen keinem Postfach mehr die Post weg. Einen globalen `read_at` gibt es nur noch für Altbestand,
  der vor v4 markiert wurde.
- Codex, Hermes und Administrator bekommen ihr festes Postfach erst mit `TLMCP_AGENT_NAME` im jeweiligen
  MCP-Eintrag; bis dahin laufen sie mit einem flüchtigen Postfach.
- Die Müllsammlung arbeitet mit dem globalen Gelesen-Status in `messages.read_at`. Markierungen je Postfach
  (auch die des `(legacy)`-Postfachs) setzen ihn nicht; für Hausbriefkasten-Post greift deshalb in aller
  Regel die 90-Tage-Regel ab Eingang bzw. ab `moved_to_house_at`.

## Sicherheitsaudit (23.11.2026)

Die Änderung berührt H-02 (Inbox ohne Principal-Prüfung) nur lokal: alle Inbox-Routen bleiben
`requireLocal`, die beiden neuen Routen `GET /api/inbox/mailboxes` und `POST /api/inbox/cleanup` ebenso. Der Empfangspfad akzeptiert weiterhin nur
signierte Nachrichten gepairter Absender; neu ist nur, dass die Empfängeradresse über die Knoten-Kennung
statt exakt verglichen wird — fremde Knoten-Kennungen werden nie angenommen. Kein Befund wird verschlechtert.
Die Agent-Card nennt nun Postfachnamen; das ist eine kleine zusätzliche Auskunft an gepaarte Peers.

## Rückweg

Schema v4 ist rein additiv (drei Spalten — `from_agent_instance`, `moved_from_instance`, `moved_to_house_at` — und zwei Tabellen; eine v4-DB aus einem früheren Stand bekommt
fehlende Teile beim Öffnen nachgezogen). Eine ältere Daemon-Version liest eine v4-DB
unverändert (Test „Rückweg" in `adr005a-postfaecher.test.ts`); Status je Postfach geht dabei verloren,
Nachrichten nicht. Zurück = alten Stand auschecken und Daemon neu starten.
