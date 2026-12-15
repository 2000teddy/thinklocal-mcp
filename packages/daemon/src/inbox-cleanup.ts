// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * ADR-005a — Aufräumlauf für die Agenten-Postfächer (Christian, 14.12.2026).
 *
 * Bündelt `AgentInbox.maintenance()` mit Konfiguration, Export aufs NAS und Audit:
 *   - Vorschau (Standard) ändert nichts und nennt je Schritt und Postfach Anzahl und Größe.
 *   - `apply: true` führt aus und schreibt je Schritt eine Zeile `INBOX_CLEANUP` ins Audit-Log
 *     („wie viele Nachrichten von wo nach wo").
 *   - Export: archivierte Post ganzer Monate als `<JJJJ-MM>.jsonl.gz` in den Exportordner;
 *     die Datei wird nach dem Schreiben wieder gelesen und geprüft, erst danach entfernt die
 *     Datenbank die Zeilen. Exportdateien werden nie überschrieben und nie gelöscht.
 */
import { existsSync, mkdirSync, writeFileSync, renameSync, readFileSync, openSync, fsyncSync, closeSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { AgentInbox, InboxMessage, MaintenanceReport } from './agent-inbox.js';
import type { DaemonConfig } from './config.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Kandidaten für die NAS-Freigabe `AI` (Reihenfolge wie in AI/CLAUDE.md). */
const AI_ROOTS = ['/Users/Shared/NAS/AI', '/Volumes/AI', '/mnt/AI', '/mnt/nas/AI'];

/**
 * CR #375: Markerdatei, die ein KONFIGURIERTES `inbox.export_dir` freigibt. Ohne sie
 * wird nichts ausgelagert und nichts aus der Datenbank entfernt. Einmal anlegen mit
 * `touch <export_dir>/.thinklocal-archiv`. Der Default-Pfad über die NAS-Freigabe
 * braucht sie nicht — dort belegt der Sentinel `CLAUDE.md` den eingehängten Zustand.
 */
export const EXPORT_DIR_MARKER = '.thinklocal-archiv';

/**
 * Exportordner bestimmen. Konfiguriert → genau dieser. Sonst die erste erreichbare
 * `AI`-Freigabe (erkennbar an `CLAUDE.md`) + `99_Scripts_and_Backups/thinklocal_archiv/<host>`.
 * `null` = kein Ziel → es wird nichts ausgelagert und nichts entfernt.
 */
export function resolveExportDir(
  inboxCfg: Pick<DaemonConfig['inbox'], 'export_dir'>,
  hostname: string,
  exists: (p: string) => boolean = existsSync,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const roots = [env['AI_ROOT'], ...AI_ROOTS].filter((r): r is string => typeof r === 'string' && r.length > 0);
  if (inboxCfg.export_dir) {
    // CR #375 (Datenverlustpfad), nach Runde 3 auf EINE Regel vereinfacht: Im
    // konfigurierten Zielordner muss die Markerdatei `EXPORT_DIR_MARKER` liegen, die
    // der Betreiber einmal anlegt.
    //
    // Warum nicht einfach „Ordner existiert": Ein nicht eingehängter Mountpoint
    // existiert als leeres lokales Verzeichnis. `mkdirSync(..., { recursive: true })`
    // legte die Ordnerkette dort an, die Gegenprobe las die LOKALE Datei erfolgreich
    // zurück, die DB-Zeilen wurden entfernt — und beim nächsten Einhängen verdeckte die
    // Freigabe das Archiv. Runde 1 prüfte gar nicht, Runde 2 liess ein vorhandenes
    // Elternverzeichnis gelten (bei `/mnt/AI/archiv` genau der leere Mountpoint), und
    // ein Sentinel nur unterhalb bekannter NAS-Wurzeln half bei einem fremden
    // Mountpoint wie `/mnt/Wissen/archiv` nicht und hing an unnormalisierten Pfaden.
    // Die Markerdatei liegt IM Ziel und ist damit unabhängig von Pfadform und Wurzel.
    return exists(join(inboxCfg.export_dir, EXPORT_DIR_MARKER)) ? inboxCfg.export_dir : null;
  }
  const safeHost = safeHostSegment(hostname);
  for (const root of roots) {
    if (exists(join(root, 'CLAUDE.md'))) return join(root, '99_Scripts_and_Backups', 'thinklocal_archiv', safeHost);
  }
  return null;
}

/**
 * Hostname → ein einzelnes, sicheres Pfadsegment. CR #375: `..` und `.` passen auf den
 * erlaubten Zeichenvorrat und wären als Verzeichnisname ein Ausbruch aus
 * `thinklocal_archiv`.
 */
export function safeHostSegment(hostname: string): string {
  const cleaned = hostname.replace(/[^A-Za-z0-9._-]/g, '_');
  if (cleaned === '' || /^\.+$/.test(cleaned)) return 'unbekannt';
  return cleaned.startsWith('.') ? `_${cleaned.slice(1)}` : cleaned;
}

/** Zeile → JSON (BLOB als Base64), damit der Export ohne SQLite lesbar bleibt. */
function rowToJson(row: InboxMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  if (row.signed_bytes) out['signed_bytes'] = Buffer.from(row.signed_bytes).toString('base64');
  return out;
}

/**
 * Exporter für einen Ordner: schreibt `<JJJJ-MM>.jsonl.gz` (bei Namenskollision
 * `<JJJJ-MM>__<Zeitstempel>.jsonl.gz`), atomar über Temp-Datei + fsync + rename, liest die
 * Datei zurück und prüft, dass alle message_ids enthalten sind. Wirft bei jedem Fehler.
 */
export function makeFileExporter(
  dir: string,
  nowIso: () => string = () => new Date().toISOString(),
  /**
   * CR #375 Runde 4: Wird unmittelbar vor jedem Schreibvorgang erneut gefragt. Bricht ein
   * Mount zwischen `resolveExportDir()` und dem Export weg — oder zwischen zwei Monaten
   * eines Mehrmonatslaufs —, legte `mkdirSync(..., { recursive: true })` den Pfad sonst
   * lokal neu an, die Gegenprobe gelang lokal und die Datenbankzeilen wurden entfernt.
   */
  stillReachable: () => boolean = () => true,
) {
  return (month: string, rows: InboxMessage[], states: Array<Record<string, unknown>>): string => {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`ungültiger Monat: ${month}`);
    if (!stillReachable()) throw new Error(`Exportziel nicht mehr erreichbar: ${dir}`);
    mkdirSync(dir, { recursive: true });
    const statesById = new Map<string, Array<Record<string, unknown>>>();
    for (const st of states) {
      const id = String(st['message_id']);
      statesById.set(id, [...(statesById.get(id) ?? []), st]);
    }
    const lines = rows.map((r) => JSON.stringify({ ...rowToJson(r), mailbox_state: statesById.get(r.message_id) ?? [] }));
    const data = gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf-8'));
    let target = join(dir, `${month}.jsonl.gz`);
    if (existsSync(target)) target = join(dir, `${month}__${nowIso().replace(/[:.]/g, '-')}.jsonl.gz`);
    if (existsSync(target)) throw new Error(`Exportdatei existiert bereits: ${target}`);
    // CR #375: eindeutiger Temp-Name (vorher `.tmp-<pid>` fest). Mit `flag: 'wx'` liess
    // eine im Fehlerfall liegengebliebene Temp-Datei JEDEN weiteren Exportlauf desselben
    // Prozesses dauerhaft mit EEXIST scheitern, bis zum Daemon-Neustart.
    const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      // fsync auf dem SCHREIBENDEN Deskriptor, nicht auf einem nachtraeglich
      // read-only geoeffneten.
      const fd = openSync(tmp, 'wx');
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // Gegenprobe VOR dem rename: entpacken, Satzzahl und alle IDs pruefen. Schlaegt sie
      // fehl, bleibt keine halbe Datei im Archiv liegen.
      const back = gunzipSync(readFileSync(tmp)).toString('utf-8').trim().split('\n');
      if (back.length !== rows.length) {
        throw new Error(`Gegenprobe fehlgeschlagen: ${back.length} statt ${rows.length} Zeilen in ${tmp}`);
      }
      const ids = new Set(back.map((l) => (JSON.parse(l) as { message_id: string }).message_id));
      for (const r of rows) {
        if (!ids.has(r.message_id)) throw new Error(`Gegenprobe fehlgeschlagen: ${r.message_id} fehlt in ${tmp}`);
      }
      renameSync(tmp, target);
    } catch (err) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Aufraeumen ist best effort; der eigentliche Fehler zaehlt.
      }
      throw err;
    }
    return target;
  };
}

export interface CleanupDeps {
  inbox: Pick<AgentInbox, 'maintenance'>;
  config: DaemonConfig['inbox'];
  hostname: string;
  isOnline?: (mailbox: string) => boolean;
  audit?: (details: string) => void;
  /** Für Tests überschreibbar. */
  exportDir?: string | null;
  /**
   * CR #375 Runde 8: Dateiprüfung für `resolveExportDir` — in der Produktion `existsSync`.
   * Mit diesem Haken lässt sich prüfen, dass der Erreichbarkeits-Rückruf WIRKLICH von hier an
   * `makeFileExporter` durchgereicht wird; ohne ihn blieben beide TOCTOU-Tests auch dann grün,
   * wenn das dritte Argument hier wegfiele.
   */
  exists?: (p: string) => boolean;
  now?: number;
}

/** Ein Aufräumlauf (Vorschau oder Ausführung). */
export function runInboxCleanup(deps: CleanupDeps, apply: boolean): MaintenanceReport & { export_dir: string | null; settings: DaemonConfig['inbox'] } {
  const exportDir =
    deps.exportDir !== undefined ? deps.exportDir : resolveExportDir(deps.config, deps.hostname, deps.exists);
  const report = deps.inbox.maintenance({
    apply,
    ephemeralGraceMs: deps.config.ephemeral_grace_hours * HOUR,
    readArchiveMs: deps.config.read_archive_days * DAY,
    houseArchiveMs: deps.config.house_archive_days * DAY,
    exportAfterMs: deps.config.export_after_days * DAY,
    isOnline: deps.isOnline,
    exporter: exportDir
      ? makeFileExporter(exportDir, undefined, () =>
          // Nur wenn das Ziel wirklich aufgelöst wurde; ein Testüberschreiben prüft sich nicht selbst.
          deps.exportDir !== undefined ? true : resolveExportDir(deps.config, deps.hostname, deps.exists) === exportDir,
        )
      : undefined,
    now: deps.now,
  });
  if (apply && deps.audit) {
    // Christian: jeder Aufräumlauf hinterlässt eine Zeile, auch wenn nichts zu tun war.
    // CR #375 Runde 4: `export_archive` in `steps` nennt KANDIDATEN. Was tatsächlich
    // ausgelagert wurde, steht nur in `exported_files` — vorher zählte die Summenzeile
    // auch übersprungene oder nach einem Teilabbruch nicht exportierte Nachrichten mit.
    const movedSteps = report.steps.filter((st) => st.step !== 'export_archive');
    const exportedCount = report.exported_files.reduce((n, f) => n + f.count, 0);
    const moved = movedSteps.reduce((n, st) => n + st.count, 0) + exportedCount;
    // CR #375 Runde 6: auch die SCHRITTZAHL darf uebersprungene Exportkandidaten nicht
    // mitzaehlen, sonst steht `2 Schritt(e), 0 Nachricht(en)` im Audit.
    deps.audit(`lauf: ${movedSteps.length + report.exported_files.length} Schritt(e), ${moved} Nachricht(en)`);
    const byStep = new Map<string, string[]>();
    for (const st of movedSteps) {
      byStep.set(st.step, [...(byStep.get(st.step) ?? []), `${st.mailbox}→${st.target ?? 'archiv'}: ${st.count}`]);
    }
    for (const [step, parts] of byStep) {
      deps.audit(`${step} ${parts.join(', ')}`);
    }
    for (const f of report.exported_files) deps.audit(`export_archive ${f.month}: ${f.count} → ${f.file}`);
    if (report.dissolved_mailboxes.length > 0) deps.audit(`dissolved ${report.dissolved_mailboxes.join(', ')}`);
    if (report.export_skipped) deps.audit(`export_skipped ${report.export_skipped}`);
  }
  return { ...report, export_dir: exportDir, settings: deps.config };
}
