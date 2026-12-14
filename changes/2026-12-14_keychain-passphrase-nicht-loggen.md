# Keychain: Vault-Passphrase nie mehr im Log und nie mehr in argv

**Datum:** 2026-12-14 23:52 MEZ
**Branch:** `agent/claude-code/keychain-passphrase-nicht-loggen`
**Basis:** `main` @ `e8870bd` (Merge von #374)
**PR:** #376 (ab `main`, unabhängig von #375)
**Auftrag:** Christian, 14.12.2026. Gefunden hat den Befund die Rollout-Sitzung zu ADR-005a. Er entspricht Audit-Punkt M-14 („Vault-Passphrase aus Log und `ps` entfernen“).
**Art:** Sicherheitsfix in `packages/daemon/src/keychain.ts` plus neue Testdatei. **Kein** Deploy, **kein** Daemon-Neustart, **kein** Passphrasenwechsel, **keine** Log-Bereinigung. Diese Schritte stehen in einem eigenen Plan und warten auf Christians OK.

---

## 1. Befund (gemessen, nicht vermutet)

`MacOSKeychain.set()` übergab die Passphrase als Argument (`security add-generic-password … -w <wert> -U`).
Bei einem Fehlschlag loggte die Methode `{ account, err }`. Der pino-Serializer schreibt aus dem
execFileSync-Fehlerobjekt `message`, `stack`, `cmd` und `spawnargs` ins Log, und alle vier enthalten die
Befehlszeile samt Passphrase. Zusätzlich war der Wert während jedes Aufrufs in `ps` sichtbar.

Zählung vom 14.12.2026, nur mit `grep -c`, kein Treffer angezeigt:

| Rechner | Logzeilen mit Passphrase | Erster Fehlschlag | Exit-Code |
|---|---|---|---|
| MacBook (.158) | 187 266 in `~/.thinklocal/logs/daemon.log` (2,1 GB) | 17.05.2026 | 195 |
| M6 (.44) | 10 in `~/.thinklocal/logs/daemon.log` | 18.11.2026 | 195 |
| TH01 (.80) | 0. Linux übergibt den Wert schon per stdin, Fehler gibt es trotzdem | – | 1 |

Exit-Code 195 entspricht dem unteren Byte von OSStatus −61 (`errSecWrPerm`). Beide Macs starten den Daemon
als LaunchDaemon mit `UserName chris`. Die Ursache wird gesondert untersucht und ist nicht Teil dieses PRs.

## 2. Änderung

1. **Kein Fehlerobjekt mehr im Log.** Geloggt wird nur noch `{ account, code }` mit der Meldung
   `Keychain: Schlüsselbund-Speicherung fehlgeschlagen`. Der `code` ist Exit-Code, OSStatus, errno-Code
   (`/^E[A-Z0-9_]{1,48}$/`), Signal oder eine eigene Marke: `WERT_UNGEEIGNET`, `STDERR`, `GEGENPROBE`,
   `GEGENPROBE_AUFRAEUMEN`. Das gilt für macOS und Linux.
2. **macOS: Wert nicht mehr in argv.** Das Kommando geht per stdin an `security -i`, der Wert hex-kodiert
   (`add-generic-password -s thinklocal-mcp -a <konto> -U -X <hex>`). Die Messungen vom 14.12.2026:
   - `-w` ohne Wert (Prompt) liest von `/dev/tty`, sobald ein Terminal da ist, und hängt dann bis zum
     Timeout (mit PTY über `script` nachgestellt). Außerdem kürzt es still auf 128 Zeichen.
   - `security -i` mit `-X` funktioniert mit und ohne Terminal und speichert 2000 Zeichen unverkürzt.
   - `security -i` liefert ohne Terminal auch bei Fehlern Exit-Code 0, meldet sie aber auf stderr
     (`add-generic-password: returned -25299`). Im Erfolgsfall bleibt stderr leer, mit und ohne Terminal.
     Deshalb gilt jede stderr-Ausgabe als Fehler. Geloggt werden nur die Ziffern des OSStatus, nie der Text.
3. **Gegenprobe nach dem Schreiben.** Nur ein unverändert lesbarer Wert gilt als gespeichert. Einen
   abweichenden Eintrag entfernt die Methode, sonst läse der nächste Start ihn als falsche Passphrase.
4. **Kein `delete` mehr vor `add`.** `-U` aktualisiert den Eintrag. Ein fehlgeschlagenes Schreiben
   zerstört so den alten Eintrag nicht mehr.
5. **Eingaben werden geprüft.** Erlaubt sind nur Konto-Namen nach `/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/` und
   Werte aus druckbarem ASCII ohne Leerraum am Rand, höchstens 1900 Zeichen. Alles andere bekommt
   `WERT_UNGEEIGNET` und fällt auf die Datei zurück. Generierte Passphrasen (64 Hex-Zeichen) sind nicht betroffen.
6. `MacOSKeychain` und `LinuxSecretStore` sind exportiert, `exec` und `run` lassen sich für Tests einsetzen.
   Das Standardverhalten bleibt `execFileSync` bzw. `spawnSync`.

`vault-passphrase.ts` ist unverändert.

## 3. Tests

- Neu ist `keychain.test.ts` mit 26 Fällen. Die Tests nutzen einen echten pino-Logger mit Serializer und
  prüfen, dass die Passphrase in keiner Logzeile und in keinem argv steht.
- Prüfstand: Mit dem alten Muster (`{ err }` loggen) steht die Passphrase im Log. Das belegt, dass die
  Tests den früheren Fehler fangen.
- Volle Daemon-Suite: 154 Dateien und 2225 Tests grün. `tsc --noEmit` meldet 0 Fehler, `eslint` 0 Befunde
  in beiden Dateien.
- Live-Probe auf dem M6 mit dem echten Schlüsselbund, mit und ohne Terminal: set, get, Update und delete
  bestanden. Dafür wurde ein eigenes Testkonto angelegt und wieder gelöscht.

## 4. Review

Fremdmodell `~/.local/bin/agy --sandbox` (Gemini), also ein anderer Anbieter als der Implementierende
(Opus 5.5). Den Code bekam es im Prompt, ohne Werkzeuge.

| Runde | CRITICAL/HIGH/MEDIUM/LOW/NIT | Ergebnis |
|---|---|---|
| 1 | 0/1/4/4/1 | HIGH (`/dev/tty`) per Messung bestätigt, daher Umbau auf `security -i -X` |
| 2 | 0/0/1/3/2 | MEDIUM: Fehler auf stderr ohne `returned` übersehen, daher jede stderr-Ausgabe als Fehler |
| 3 | 0/0/0/0/1 | APPROVE |

Bewusst nicht umgesetzt:
- R1 LOW 6: Eingabeprüfung unter Linux. Der Linux-Pfad hatte den Leak nie.
- R1 LOW 7: synchrone Aufrufe. Sie laufen nur beim Start.
- R1 NIT 10: `get()` liefert unter macOS `''`.
- R2/R3 NIT: `/usr/bin/security` statt PATH-Suche. Das ist ein Bestandsmuster und gehört in einen eigenen PR.

## 5. Nicht Teil dieses PRs

Diese Schritte stehen in einem eigenen Plan und warten auf Christians OK:
- Passphrase wechseln und Vault neu verschlüsseln.
- Logs bereinigen: MacBook und M6, alte Logs nach `archive_vault`.
- Ursache von OSStatus −61 klären.
