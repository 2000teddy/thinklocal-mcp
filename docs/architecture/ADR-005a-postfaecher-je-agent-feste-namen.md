# ADR-005a — Postfächer je Agent mit festen, lesbaren Namen

**Status:** Proposed — Namensentscheidung liegt Christian vor (Empfehlung: feste Namen). Code gebaut und getestet, **nicht** ausgerollt.
**Datum:** 14.12.2026, 18:17 Uhr MEZ
**Autor:** Claude Code (Opus 5.5), Mac mini M6, im Auftrag von Christian („Ja, bauen", 14.12.2026, 18:03 Uhr MEZ)
**Ändert:** [ADR-005](ADR-005-per-agent-inbox.md), Abschnitte „InstanceId Generierung", Konsensus-Anpassung 2 (NULL-Fallback) und 3 (UUIDv4)
**Grundlage:** TH01-Bericht `hermes/reports/thinklocal-m6-adr005-offline-2026-11-18.md`, Befunde B1–B5

## Kontext

ADR-005 Phase 1 (April 2026) hat Spalte, Filter und Registry gebaut, genutzt wurde davon nichts: 100 % der
Zeilen haben `to_agent_instance = NULL`, `read_inbox` kennt keinen Instanzfilter, und alle Agenten eines
Rechners (Claude-Sitzungen, Codex, Hermes, Administrator) teilen ein Postfach. Wer zuerst `read_inbox`
aufruft und markiert, liest den anderen die Post weg. Christian ging immer von Postfächern je Agent aus.

Der TH01-Bericht vom 18.11.2026 hat drei Blocker am Code belegt:

| # | Befund | Ursache |
|---|---|---|
| B1 | Post an eine Instanz-Adresse: „recipient mismatch" bzw. 404 | exakter String-Vergleich `msg.to !== selfIdentityUri` (`index.ts`), Instanzen leben in der host-Grammatik, kanonische Knoten sind `node/<PeerID>`; auf Legacy-Knoten scheitert Post an Codex am Agententyp im Pfad |
| B2 | `/api/agent/instances` immer leer | mcp-stdio registriert einmal, ohne Heartbeat; Räumung nach 15 s |
| B3 | Instanzfilter blendet alle Altnachrichten aus | strikter Filter `to_agent_instance = ?`, Altbestand ist NULL |
| B4 | mark-read/archive ohne Empfängerprüfung | Endpunkte arbeiten nur über `message_id` |

## Entscheidung

1. **Fester, lesbarer Postfachname statt UUIDv4 je Start.** Der Name ist zugleich die `instance_id`:
   `codex`, `claude-code`, `hermes`, `administrator`, optional je Sitzung über `TLMCP_AGENT_NAME`
   (z. B. `claude-hausmusik`). Reihenfolge in mcp-stdio: `TLMCP_AGENT_NAME` → `TLMCP_AGENT_TYPE` → `claude-code`.
   Grund: Post an einen gerade nicht laufenden Agenten muss liegen bleiben und vorher adressierbar sein
   („Hat Administrator auf .52 die Nachricht bekommen?"). Mit UUIDv4 je Start ginge Post an eine beendete
   Sitzung ins Leere, und niemand kennt die Adresse im Voraus. Claude-Code-Sitzungen ohne eigenen Namen
   teilen sich `claude-code` — getrennt von Codex.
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
9. **Broadcast** `…/agent/<typ>/instance/*` erreicht nur Instanzen dieses Typs (Befund B3 des Berichts).

## Grenzen (bewusst)

- Der Postfachname ist **nicht** zertifikatsbestätigt (wie schon die Instanz in ADR-005). Ein lokaler
  Prozess desselben Benutzers kann fremde Post lesen, indem er `for_instance` setzt. Die Trennung schützt
  vor Versehen, nicht vor Absicht. Ein Sitzungstoken je Postfach wäre der nächste Schritt (eigene Entscheidung).
- Ein entfernter Daemon mit alter Version lehnt Post an `host/<seine PeerID>/…/instance/<name>` weiter ab
  („recipient mismatch"). Postfach-Adressierung über Rechner hinweg setzt den Rollout auf dem Ziel voraus;
  Post an die Rechner-URI ohne `to_agent` funktioniert mit allen Versionen (landet im Hausbriefkasten).
- Altclients (mcp-stdio vor ADR-005a, bis zum Neustart der jeweiligen Sitzung) markieren
  Hausbriefkasten-Post weiterhin global als gelesen. Das endet, sobald alle Sitzungen neu gestartet sind.
- Codex, Hermes und Administrator melden sich erst nach Konfigurationsänderung (`TLMCP_AGENT_TYPE`/
  `TLMCP_AGENT_NAME` im jeweiligen MCP-Eintrag) unter eigenem Namen; bis dahin heißen sie `claude-code`.

## Sicherheitsaudit (23.11.2026)

Die Änderung berührt H-02 (Inbox ohne Principal-Prüfung) nur lokal: alle Inbox-Routen bleiben
`requireLocal`, das neue `/api/inbox/mailboxes` ebenso. Der Empfangspfad akzeptiert weiterhin nur
signierte Nachrichten gepairter Absender; neu ist nur, dass die Empfängeradresse über die Knoten-Kennung
statt exakt verglichen wird — fremde Knoten-Kennungen werden nie angenommen. Kein Befund wird verschlechtert.
Die Agent-Card nennt nun Postfachnamen; das ist eine kleine zusätzliche Auskunft an gepaarte Peers.

## Rückweg

Schema v4 ist rein additiv (eine Spalte, eine Tabelle). Eine ältere Daemon-Version liest eine v4-DB
unverändert (Test „Rückweg" in `adr005a-postfaecher.test.ts`); Status je Postfach geht dabei verloren,
Nachrichten nicht. Zurück = alten Stand auschecken und Daemon neu starten.
