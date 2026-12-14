# ADR-005a — Postfächer je Agent mit festen Namen

**Datum:** 2026-12-14, 18:17 Uhr MEZ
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
| `mcp-stdio.ts` | fester Postfachname als instance_id, Heartbeat, Werkzeuge auf eigenes Postfach |
| `mailboxes.ts` (neu), `agent-card.ts`, `messages.ts`, `inbox-poller.ts` | Übersicht, `capabilities.mailboxes`, `from_mailbox`, mark-read mit `for_instance` |

## Prüfung

- `npx vitest run` (packages/daemon): 155 Dateien, 2224 Tests grün; neu `adr005a-postfaecher.test.ts` (14), `agent-heartbeat.test.ts` (7). Drei alte Tests an die geänderten Defaults angepasst (Schema v4, Hausbriefkasten sichtbar, Feld `to` in der Sendeantwort).
- `tsc --noEmit` sauber; eslint für die geänderten Dateien ohne Fehler (ein vorbestehender Fehler in `agent-card.ts:165` und `index.ts:296` unverändert).
- Ende-zu-Ende auf einem isolierten Testdaemon (127.0.0.1:19440, mDNS und libp2p aus, eigener Datenordner) mit zwei echten mcp-stdio-Prozessen (`claude-code`, `codex`): beide nach 21 s noch registriert; Claude sieht nur „an Claude" + Haus, Codex nur „an Codex" + Haus; Claude kann Codex-Post nicht markieren (403); Hausbrief nach Claude-Lesen bei Codex weiter ungelesen.
- **Nicht geprüft:** Zustellung M6 → TH01 an ein benanntes Postfach; braucht den Rollout auf TH01.
