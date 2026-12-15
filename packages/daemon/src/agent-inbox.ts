// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * agent-inbox.ts — Persistenter Nachrichten-Briefkasten fuer Agent-to-Agent
 * Kommunikation ueber das ThinkLocal Mesh.
 *
 * Jede empfangene AgentMessagePayload wird in einer SQLite-Tabelle
 * (~/.thinklocal/inbox/inbox.db) persistiert. MCP-Tools stellen die Inbox
 * ueber send_message_to_peer / read_inbox / mark_message_read bereit,
 * sodass Agenten wie Claude Code und Codex OHNE menschlichen Vermittler
 * ueber das Mesh kommunizieren koennen.
 *
 * Design-Entscheidungen:
 * - SQLite mit WAL (bereits als Dependency via better-sqlite3).
 * - Append-only fuer eingehende Nachrichten; "read"/"archived" sind Flags,
 *   nicht DELETE, damit Audit-Log und Replay moeglich bleiben.
 * - 64 KB Size-Limit pro Nachricht (in Bytes nach JSON.stringify).
 * - Message-ID Dedupe: gleicher message_id wird nur einmal akzeptiert.
 * - Bounce-Protection: wenn Sender nicht im PairingStore ist, wird die
 *   Nachricht mit status=rejected abgewiesen (Reason: "untrusted sender").
 */

import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import type { Logger } from 'pino';
import type { AgentMessagePayload } from './messages.js';
import { getAgentInstance, normalizeAgentId, isValidMailboxName } from './spiffe-uri.js';
import { verifyOrderBytes, type VerifyOrderResult } from './signed-order.js';

const MAX_MESSAGE_BYTES = 64 * 1024;

/** ADR-005a: Zustellgrund, wenn das Ziel ein aufgelöstes flüchtiges Postfach war. */
export const MOVED_TO_HOUSE_REASON = 'Empfänger beendet, in Hausbriefkasten verschoben';
const MAX_SUBJECT_LENGTH = 200;

/**
 * Current schema version. Bumped whenever the SQLite DDL changes.
 * Stored in `PRAGMA user_version` so re-opens detect and migrate.
 *
 *   v1 (pre-ADR-005): messages table without `to_agent_instance`
 *   v2 (ADR-005):     adds `to_agent_instance TEXT NULL` + index for
 *                     per-agent-instance routing
 *   v3 (ADR-038):     adds signed-order columns (signed_bytes, signer_spiffe/keyid/pubkey,
 *                     order_nonce, verified_at, verify_verdict, trust_status, is_order) + order index
 *   v4 (ADR-005a):    adds `from_agent_instance` (Absender-Postfach), `moved_from_instance`
 *                     (Postfach, aus dem die Müllsammlung eine Nachricht in den Hausbriefkasten
 *                     verschoben hat), `moved_to_house_at` (Zeitpunkt dieser Rettung; ab da läuft
 *                     die Archivfrist), table `message_mailbox_state` (Gelesen-/Archiv-Status je
 *                     Postfach für Hausbriefkasten-Zeilen, d. h. `to_agent_instance IS NULL`) and
 *                     table `mailboxes` (Postfach-Register: fest/flüchtig, zuletzt gesehen).
 *                     Rein additiv: ältere Daemon-Versionen lesen eine v4-DB unverändert
 *                     (Rückweg ohne Datenverlust).
 */
const CURRENT_SCHEMA_VERSION = 4;

export interface InboxMessage {
  id: number;
  message_id: string;
  from_agent: string;
  to_agent: string;
  /**
   * ADR-005: the 4-component instance tail that the sender targeted,
   * or NULL for legacy rows (pre-migration) and for broadcasts that
   * used the 3-component daemon URI.
   */
  to_agent_instance: string | null;
  /**
   * ADR-005a: Postfachname des Absenders auf dessen Knoten (`codex`, `claude-code`, …),
   * vom sendenden Daemon in der signierten Payload mitgegeben (`from_mailbox`). NULL bei
   * älteren Absendern. Anwendungs-Routing — NICHT zertifikatsbestätigt.
   */
  from_agent_instance: string | null;
  /** ADR-005a: von der Müllsammlung aus diesem (aufgelösten, flüchtigen) Postfach verschoben. */
  moved_from_instance: string | null;
  /** CR #375: wann die Nachricht in den Hausbriefkasten gerettet wurde (Fristbeginn). */
  moved_to_house_at: string | null;
  subject: string | null;
  body: string;
  in_reply_to: string | null;
  sent_at: string;
  received_at: string;
  read_at: string | null;
  archived: number;
  // ADR-038 (TL-12) — Signatur-/Auftrags-Provenienz. NULL/0 für Nicht-Aufträge.
  /** 1 = verifizierter signierter Auftrag; 0 = Plain-Nachricht (Default). */
  is_order: number;
  /** Verbatim signierte Auftrags-Bytes (BLOB), unverändert wie empfangen. */
  signed_bytes: Buffer | null;
  /** Issuer-SPIFFE aus den signierten Bytes. */
  signer_spiffe: string | null;
  /** Fingerprint des Verify-Keys (Revocation-Join-Key). */
  signer_keyid: string | null;
  /** Immutable Verify-Key (PEM) — Re-Verify beim Lesen läuft gegen genau diesen. */
  signer_pubkey: string | null;
  /** Order-Nonce (idempotency_key) aus den signierten Bytes. */
  order_nonce: string | null;
  /** Zeitpunkt der Ingest-Verifikation (ISO 8601). */
  verified_at: string | null;
  /** Krypto-Integrität: 'VALID' | 'INVALID'. NICHT Revocation-bewusst. */
  verify_verdict: string | null;
  /** Getrennter Vertrauens-/Revocation-Kanal (ADR-038): Slice A immer 'unknown'. */
  trust_status: string | null;
}

export interface StoreResult {
  status: 'delivered' | 'duplicate' | 'rejected';
  reason?: string;
  inbox_id?: number;
  /**
   * CR #375: das TATSAECHLICH gespeicherte Zielpostfach. `null` = Hausbriefkasten, auch
   * wenn die Zieladresse ein (inzwischen aufgeloestes) Postfach nannte. Der Loopback-Pfad
   * meldete sonst dem Wake-Emitter einen Postfachnamen, unter dem die Nachricht gar nicht
   * liegt.
   */
  to_agent_instance?: string | null;
}

/**
 * ADR-038: verifizierter Auftrags-Kontext, den `store()` persistiert. `is_order` wird
 * AUSSCHLIESSLICH aus `verdict==='VALID'` abgeleitet — nie ein freier Parameter.
 * INVALID (Marker vorhanden, Verify fehlgeschlagen) wird als Audit-Signal auf der Zeile
 * vermerkt (`verify_verdict='INVALID'`, `is_order=0`).
 */
export type OrderContext =
  | {
      verdict: 'VALID';
      /** Verbatim signierte Bytes (NIE re-serialisiert). */
      signedBytes: Uint8Array;
      signerSpiffe: string;
      signerKeyid: string;
      signerPubkey: string;
      orderNonce: string;
    }
  | { verdict: 'INVALID' };

/** ADR-005a: fest (bleibt) oder flüchtig (Müllsammlung nach Schonfrist). */
export type MailboxKind = 'fixed' | 'ephemeral';

export interface MailboxRow {
  mailbox: string | null;
  kind: MailboxKind | null;
  agent_type: string | null;
  last_seen_at: string | null;
  total: number;
  unread: number;
}

export type MaintenanceStep = 'dissolve_ephemeral' | 'archive_read' | 'archive_house' | 'export_archive';

export interface MaintenanceOptions {
  apply: boolean;
  /** 0 = Schritt aus */
  ephemeralGraceMs: number;
  readArchiveMs: number;
  houseArchiveMs: number;
  exportAfterMs: number;
  /** Gerade registrierte Postfächer werden nie aufgelöst. */
  isOnline?: (mailbox: string) => boolean;
  /**
   * Schreibt die Zeilen eines Monats dauerhaft weg und bestätigt das (Rückgabe: Dateipfad).
   * Wirft bei Fehler → nichts wird entfernt.
   */
  exporter?: (month: string, rows: InboxMessage[], states: Array<Record<string, unknown>>) => string;
  now?: number;
}

export interface MaintenanceReport {
  applied: boolean;
  steps: Array<{ step: MaintenanceStep; mailbox: string; count: number; bytes: number; target?: 'haus' | 'archiv' }>;
  dissolved_mailboxes: string[];
  exported_files: Array<{ month: string; file: string; count: number }>;
  export_skipped: string | null;
}

export class AgentInbox {
  private db: Database.Database;

  constructor(
    dataDir: string,
    private log?: Logger,
  ) {
    const inboxDir = resolve(dataDir, 'inbox');
    mkdirSync(inboxDir, { recursive: true });
    const dbPath = resolve(inboxDir, 'inbox.db');
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.init();
    this.log?.info({ dbPath }, 'AgentInbox initialisiert');
  }

  /**
   * Initialise the schema, creating a fresh v2 db from scratch or
   * running forward-migrations on an existing one. (Gemini-Pro CR
   * finding 2026-04-09, MEDIUM — cleaner separation than the old
   * "create v1 then ALTER" flow.)
   */
  private init(): void {
    const existingTables = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='messages'`)
      .all() as Array<{ name: string }>;
    const hasTable = existingTables.length > 0;

    if (!hasTable) {
      // Fresh-DB: Schema + user_version-Bump in EINER Transaktion (Symmetrie zu migrateToV3; ein
      // Crash zwischen CREATE und Bump ließe sonst ein v3-Schema mit user_version=0 zurück).
      this.db.transaction(() => {
        this.createSchemaV3();
        this.applyV4Ddl();
        this.db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
      })();
      return;
    }
    let version = (this.db.pragma('user_version', { simple: true }) as number) ?? 0;
    if (version < 2) {
      this.migrateToV2();
      this.db.pragma('user_version = 2');
      version = 2;
    }
    if (version < 3) {
      this.migrateToV3(); // transaktional inkl. user_version-Bump auf 3
      version = 3;
    }
    if (version < 4) {
      this.db.transaction(() => {
        this.applyV4Ddl();
        this.db.pragma('user_version = 4');
      })();
      this.log?.info({ from: 3, to: 4 }, '[agent-inbox] migrated schema: Postfächer je Agent (ADR-005a)');
    } else if (version === 4) {
      // v4 ist additiv gewachsen (Postfach-Register, Umleitungsspalte): eine v4-DB aus einem
      // früheren Stand bekommt fehlende Teile idempotent nachgezogen.
      this.db.transaction(() => this.applyV4Ddl())();
    }
  }

  /**
   * ADR-005a v4-DDL, idempotent (Spalte nur wenn fehlend, Tabelle/Index IF NOT EXISTS).
   * Läuft innerhalb der Transaktion des Aufrufers.
   */
  private applyV4Ddl(): void {
    const cols = new Set(
      (this.db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!cols.has('from_agent_instance')) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN from_agent_instance TEXT`);
    }
    if (!cols.has('moved_from_instance')) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN moved_from_instance TEXT`);
    }
    // CR #375 Runde 2: Wann die Nachricht in den Hausbriefkasten gerettet wurde. Ohne
    // diesen Zeitstempel zaehlte fuer `archive_house` weiter das alte `received_at`,
    // und gerettete Post wurde im naechsten Lauf sofort archiviert, statt die volle
    // `house_archive_days`-Frist im Hausbriefkasten zu bekommen.
    if (!cols.has('moved_to_house_at')) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN moved_to_house_at TEXT`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS message_mailbox_state (
        message_id TEXT NOT NULL,
        mailbox TEXT NOT NULL,
        read_at TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (message_id, mailbox)
      );
      CREATE TABLE IF NOT EXISTS mailboxes (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('fixed', 'ephemeral')),
        agent_type TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        dissolved_at TEXT
      );
    `);
  }

  /** Create a pristine v3 schema (fresh database case). */
  private createSchemaV3(): void {
    this.db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        from_agent TEXT NOT NULL,
        to_agent TEXT NOT NULL,
        to_agent_instance TEXT,
        subject TEXT,
        body TEXT NOT NULL,
        in_reply_to TEXT,
        sent_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        read_at TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        is_order INTEGER NOT NULL DEFAULT 0,
        signed_bytes BLOB,
        signer_spiffe TEXT,
        signer_keyid TEXT,
        signer_pubkey TEXT,
        order_nonce TEXT,
        verified_at TEXT,
        verify_verdict TEXT,
        trust_status TEXT
      );
      CREATE INDEX idx_messages_unread
        ON messages (read_at, archived) WHERE read_at IS NULL AND archived = 0;
      CREATE INDEX idx_messages_from ON messages (from_agent);
      CREATE INDEX idx_messages_sent_at ON messages (sent_at DESC);
      CREATE INDEX idx_messages_instance ON messages (to_agent_instance);
      CREATE INDEX idx_messages_order ON messages (signer_keyid, order_nonce);
    `);
    this.log?.info({ schemaVersion: 3 }, '[agent-inbox] fresh db created at v3');
  }

  /**
   * ADR-038 migration v2→v3: add signed-order columns + order index. Idempotent
   * (each ADD COLUMN guarded by table_info) and **transactional together with the
   * user_version bump** — a crash mid-migration never leaves a version that lies about
   * the schema. Existing rows land with is_order=0 / NULL order fields (= non-orders).
   */
  private migrateToV3(): void {
    const cols = new Set(
      (this.db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    const addCol = (name: string, decl: string): void => {
      if (!cols.has(name)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${decl}`);
    };
    const tx = this.db.transaction(() => {
      addCol('is_order', 'INTEGER NOT NULL DEFAULT 0');
      addCol('signed_bytes', 'BLOB');
      addCol('signer_spiffe', 'TEXT');
      addCol('signer_keyid', 'TEXT');
      addCol('signer_pubkey', 'TEXT');
      addCol('order_nonce', 'TEXT');
      addCol('verified_at', 'TEXT');
      addCol('verify_verdict', 'TEXT');
      addCol('trust_status', 'TEXT');
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_order ON messages (signer_keyid, order_nonce)`,
      );
      this.db.pragma('user_version = 3');
    });
    tx();
    this.log?.info({ from: 2, to: 3 }, '[agent-inbox] migrated schema: added signed-order columns');
  }

  /**
   * ADR-005 migration: add `to_agent_instance` column + index on
   * an existing v1 database. Idempotent — if the column already
   * exists (e.g. partial migration) we only rebuild the index.
   */
  private migrateToV2(): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(messages)`)
      .all() as Array<{ name: string }>;
    const hasColumn = columns.some((c) => c.name === 'to_agent_instance');
    if (!hasColumn) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN to_agent_instance TEXT`);
      this.log?.info(
        { from: 1, to: 2 },
        '[agent-inbox] migrated schema: added to_agent_instance column',
      );
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_messages_instance ON messages (to_agent_instance)`,
    );
  }

  /**
   * Speichert eine eingehende Nachricht.
   *
   * @param fromAgent Absender-SPIFFE-URI (bereits signatur-verifiziert durch agent-card.ts)
   * @param payload Die entschluesselte Payload
   * @returns delivered | duplicate | rejected mit Begruendung
   */
  store(fromAgent: string, payload: AgentMessagePayload, order?: OrderContext | null): StoreResult {
    // Size-Limit
    const bodyStr =
      typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
    if (Buffer.byteLength(bodyStr, 'utf-8') > MAX_MESSAGE_BYTES) {
      this.log?.warn(
        { fromAgent, message_id: payload.message_id, bytes: Buffer.byteLength(bodyStr) },
        'Nachricht zu gross, abgelehnt',
      );
      return { status: 'rejected', reason: `body exceeds ${MAX_MESSAGE_BYTES} bytes` };
    }

    // Subject-Limit
    if (payload.subject && payload.subject.length > MAX_SUBJECT_LENGTH) {
      return {
        status: 'rejected',
        reason: `subject exceeds ${MAX_SUBJECT_LENGTH} chars`,
      };
    }

    // Message-ID Format (UUID v4-ish, aber wir sind pragmatisch)
    if (!payload.message_id || typeof payload.message_id !== 'string') {
      return { status: 'rejected', reason: 'missing message_id' };
    }

    // Dedupe
    const existing = this.db
      .prepare('SELECT id FROM messages WHERE message_id = ?')
      .get(payload.message_id) as { id: number } | undefined;
    if (existing) {
      return { status: 'duplicate', inbox_id: existing.id };
    }

    // ADR-005: extract the per-instance routing tail (if present).
    // `to_agent` is stored in its normalised (3-component) form so
    // legacy queries keep working; the instance tail lives in its
    // own column. We fail closed on malformed input — a bad payload
    // with a non-parseable `to` is rejected rather than silently
    // stripped.
    let normalizedTo: string;
    let toInstance: string | null;
    // ADR-005a: Absender-Postfach (optional, nur gültige Namen; sonst NULL statt Ablehnung,
    // damit ein fehlerhaftes Zusatzfeld keine sonst gültige Nachricht verwirft).
    const fromMailbox =
      isValidMailboxName(payload.from_mailbox)
        ? payload.from_mailbox
        : null;
    try {
      normalizedTo = normalizeAgentId(payload.to);
      // CR #375: Eine Instanzkomponente, die kein gueltiger Postfachname ist (z. B.
      // `.../instance/haus` oder `.../instance/..`), wird ABGELEHNT. Sie landete sonst
      // als unerreichbare Zeile in der DB: lesbar nur ueber `for_instance=haus`
      // (HTTP 400), quittierbar nur ohne `for_instance` (HTTP 403).
      // Runde 2 hatte sie still in den Hausbriefkasten umgeleitet — Runde 3 hat das zu
      // Recht beanstandet: der Absender bekam ein `delivered` fuer eine gezielt
      // adressierte Nachricht, die in Wahrheit fuer alle sichtbar wurde.
      const rawInstance = getAgentInstance(payload.to) ?? null;
      if (rawInstance !== null && !isValidMailboxName(rawInstance)) {
        return { status: 'rejected', reason: `invalid mailbox name in target URI: ${rawInstance}` };
      }
      toInstance = rawInstance;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: 'rejected', reason: `invalid target URI: ${msg}` };
    }

    const receivedAt = new Date().toISOString();
    // ADR-005a Müllsammlung: Post an ein bereits aufgelöstes flüchtiges Postfach landet im
    // Hausbriefkasten (nichts geht verloren), der Absender erfährt es über `reason`.
    let movedFrom: string | null = null;
    if (toInstance !== null) {
      const mb = this.db
        .prepare(`SELECT kind, dissolved_at FROM mailboxes WHERE name = ?`)
        .get(toInstance) as { kind: string; dissolved_at: string | null } | undefined;
      if (mb && mb.kind === 'ephemeral' && mb.dissolved_at !== null) {
        movedFrom = toInstance;
        toInstance = null;
      }
    }
    // ADR-038: is_order wird AUSSCHLIESSLICH aus order.verdict==='VALID' abgeleitet — nie ein freier
    // Parameter, nie aus dem Body. INVALID (Marker vorhanden, Verify fehlgeschlagen) hinterlässt nur
    // ein Audit-Signal auf der Zeile (verify_verdict='INVALID'), ist aber KEIN Auftrag.
    const isOrder = order?.verdict === 'VALID' ? 1 : 0;
    const orderCols =
      order?.verdict === 'VALID'
        ? {
            signed_bytes: Buffer.from(order.signedBytes), // verbatim, als BLOB
            signer_spiffe: order.signerSpiffe,
            signer_keyid: order.signerKeyid,
            signer_pubkey: order.signerPubkey,
            order_nonce: order.orderNonce,
            verified_at: receivedAt,
            verify_verdict: 'VALID' as const,
            trust_status: 'unknown' as const,
          }
        : {
            signed_bytes: null,
            signer_spiffe: null,
            signer_keyid: null,
            signer_pubkey: null,
            order_nonce: null,
            verified_at: order?.verdict === 'INVALID' ? receivedAt : null,
            verify_verdict: order?.verdict === 'INVALID' ? ('INVALID' as const) : null,
            trust_status: null,
          };
    const info = this.db
      .prepare(
        `INSERT INTO messages
         (message_id, from_agent, to_agent, to_agent_instance, from_agent_instance, moved_from_instance, subject, body, in_reply_to, sent_at, received_at,
          is_order, signed_bytes, signer_spiffe, signer_keyid, signer_pubkey, order_nonce, verified_at, verify_verdict, trust_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        payload.message_id,
        fromAgent,
        normalizedTo,
        toInstance,
        fromMailbox,
        movedFrom,
        payload.subject ?? null,
        bodyStr,
        payload.in_reply_to ?? null,
        payload.sent_at,
        receivedAt,
        isOrder,
        orderCols.signed_bytes,
        orderCols.signer_spiffe,
        orderCols.signer_keyid,
        orderCols.signer_pubkey,
        orderCols.order_nonce,
        orderCols.verified_at,
        orderCols.verify_verdict,
        orderCols.trust_status,
      );

    this.log?.info(
      {
        fromAgent,
        message_id: payload.message_id,
        subject: payload.subject,
        to_instance: toInstance,
      },
      'Nachricht empfangen und gespeichert',
    );
    return {
      status: 'delivered',
      inbox_id: info.lastInsertRowid as number,
      // CR #375 Runde 3: effektives Postfach mitgeben (bei Umleitung in den Hausbriefkasten `null`).
      to_agent_instance: movedFrom !== null ? null : toInstance,
      ...(movedFrom !== null ? { reason: MOVED_TO_HOUSE_REASON } : {}),
    };
  }

  /**
   * ADR-038: Re-verifiziert einen gespeicherten Auftrag beim Lesen — gegen den **gespeicherten**
   * `signer_pubkey` (immutable, trust-on-first-verify, rotationsfest), NICHT gegen einen aktuellen Key.
   * Fail-closed: keine Order-Daten / beschädigte Bytes ⇒ `INVALID`; **wirft nie** (eine bösartige
   * Zeile darf den read_inbox-Pfad nicht lahmlegen). Beantwortet NUR „Signatur echt", nicht „noch
   * autorisiert" (Revocation = `trust_status`, Slice B/C).
   */
  verifyStoredOrder(row: Pick<InboxMessage, 'is_order' | 'signed_bytes' | 'signer_spiffe' | 'signer_pubkey'>): VerifyOrderResult {
    if (row.is_order !== 1 || !row.signed_bytes || !row.signer_spiffe || !row.signer_pubkey) {
      return { verdict: 'INVALID', reason: 'row is not a verified order' };
    }
    return verifyOrderBytes(new Uint8Array(row.signed_bytes), row.signer_spiffe, row.signer_pubkey);
  }

  /**
   * Liest Nachrichten aus der Inbox.
   *
   * @param opts.unreadOnly Nur ungelesene
   * @param opts.fromAgent Filter nach Absender
   * @param opts.limit Max Anzahl
   * @param opts.includeArchived Auch archivierte
   * @param opts.forInstance  ADR-005a: Sicht eines Postfachs (`codex`, `claude-code`, …).
   *   Liefert die an dieses Postfach adressierten Zeilen und — sofern `includeLegacy`
   *   nicht ausdrücklich `false` ist — die Hausbriefkasten-Zeilen (`to_agent_instance
   *   IS NULL`: Altbestand und Post an den Rechner allgemein). Post an ANDERE Postfächer
   *   ist nie enthalten. `read_at`/`archived` sind für Hausbriefkasten-Zeilen der Status
   *   DIESES Postfachs (Tabelle `message_mailbox_state`), ein vor der Umstellung global
   *   gesetzter Status zählt weiter (COALESCE), damit Altbestand nicht neu „ungelesen" wird.
   *   Ohne `forInstance`: Gesamtsicht ueber alle Postfaecher. CR #375: `read_at`/`archived`
   *   kommen fuer Hausbriefkasten-Zeilen aus dem Altclient-Postfach `(legacy)`, mit Rueckfall
   *   auf einen vor der Umstellung global gesetzten Status.
   * @param opts.includeLegacy ADR-005a: Hausbriefkasten in der Postfach-Sicht.
   *   Default **true** (geändert gegenüber ADR-005 Phase 1, das alte Zeilen strikt
   *   ausblendete — Blocker B3: heute sind 100 % der Zeilen NULL).
   */
  list(opts?: {
    unreadOnly?: boolean;
    fromAgent?: string;
    limit?: number;
    includeArchived?: boolean;
    forInstance?: string;
    includeLegacy?: boolean;
  }): InboxMessage[] {
    const limit = opts?.limit ?? 50;
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (opts?.forInstance) {
      const view = this.mailboxView(opts.forInstance, opts.includeLegacy ?? true);
      params.push(...view.params);
      if (!opts.includeArchived) clauses.push('v.archived = 0');
      if (opts.unreadOnly) clauses.push('v.read_at IS NULL');
      if (opts.fromAgent) {
        clauses.push('v.from_agent = ?');
        params.push(opts.fromAgent);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      return this.db
        .prepare(`SELECT * FROM (${view.sql}) v ${where} ORDER BY v.received_at DESC LIMIT ?`)
        .all(...params) as InboxMessage[];
    }

    // CR #375: auch ohne `forInstance` zaehlt der Status des Altclient-Postfachs mit,
    // sonst saehe ein Altclient eine von ihm selbst gelesene Hausbriefkasten-Nachricht
    // weiter als ungelesen und markierte sie in jedem Durchlauf erneut.
    const legacy = this.legacyView();
    params.push(...legacy.params);
    if (!opts?.includeArchived) {
      clauses.push('v.archived = 0');
    }
    if (opts?.unreadOnly) {
      clauses.push('v.read_at IS NULL');
    }
    if (opts?.fromAgent) {
      clauses.push('v.from_agent = ?');
      params.push(opts.fromAgent);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM (${legacy.sql}) v ${where} ORDER BY v.received_at DESC LIMIT ?`;
    params.push(limit);

    return this.db.prepare(sql).all(...params) as InboxMessage[];
  }

  /**
   * CR #375: Postfachname des Altclient-Pfads (mark-read/archive **ohne** `for_instance`).
   * Enthaelt Klammern und passt damit absichtlich **nicht** auf `MAILBOX_NAME_REGEX` —
   * kein realer Agent kann ihn ueber `TLMCP_AGENT_NAME` oder `for_instance` belegen.
   * Vorher schrieb dieser Pfad `UPDATE messages SET read_at` global und liess damit
   * Hausbriefkasten-Post fuer ALLE Agenten verschwinden, entgegen der ADR-Zusage
   * „Gelesen-Status je Postfach".
   */
  static readonly LEGACY_MAILBOX = '(legacy)';

  /**
   * CR #375: Statussicht des Altclient-Pfads. Zeilenmenge bleibt global (Rueckwaerts-
   * kompatibilitaet), `read_at`/`archived` kommen fuer Hausbriefkasten-Zeilen aus dem
   * Zustand von `LEGACY_MAILBOX`; ein vor der Umstellung global gesetzter Status zaehlt
   * per COALESCE weiter.
   */
  private legacyView(): { sql: string; params: string[] } {
    return {
      sql: `SELECT m.id, m.message_id, m.from_agent, m.to_agent, m.to_agent_instance,
                   m.from_agent_instance, m.moved_from_instance, m.moved_to_house_at, m.subject, m.body, m.in_reply_to, m.sent_at, m.received_at,
                   CASE WHEN m.to_agent_instance IS NULL THEN COALESCE(s.read_at, m.read_at)
                        ELSE m.read_at END AS read_at,
                   CASE WHEN m.to_agent_instance IS NULL THEN MAX(m.archived, COALESCE(s.archived, 0))
                        ELSE m.archived END AS archived,
                   m.is_order, m.signed_bytes, m.signer_spiffe, m.signer_keyid, m.signer_pubkey,
                   m.order_nonce, m.verified_at, m.verify_verdict, m.trust_status
              FROM messages m
              LEFT JOIN message_mailbox_state s
                ON s.message_id = m.message_id AND s.mailbox = ?`,
      params: [AgentInbox.LEGACY_MAILBOX],
    };
  }

  /**
   * ADR-005a: SQL-Sicht eines Postfachs. Liefert alle Spalten von `messages`, wobei
   * `read_at`/`archived` bei Hausbriefkasten-Zeilen durch den Status des Postfachs
   * ersetzt werden. Parameter in Reihenfolge der Platzhalter.
   */
  private mailboxView(
    mailbox: string,
    includeHouse: boolean,
  ): { sql: string; params: string[] } {
    const houseCond = includeHouse ? ' OR m.to_agent_instance IS NULL' : '';
    return {
      sql: `SELECT m.id, m.message_id, m.from_agent, m.to_agent, m.to_agent_instance,
                   m.from_agent_instance, m.moved_from_instance, m.moved_to_house_at, m.subject, m.body, m.in_reply_to, m.sent_at, m.received_at,
                   CASE WHEN m.to_agent_instance IS NULL THEN COALESCE(s.read_at, m.read_at)
                        ELSE m.read_at END AS read_at,
                   CASE WHEN m.to_agent_instance IS NULL THEN MAX(m.archived, COALESCE(s.archived, 0))
                        ELSE m.archived END AS archived,
                   m.is_order, m.signed_bytes, m.signer_spiffe, m.signer_keyid, m.signer_pubkey,
                   m.order_nonce, m.verified_at, m.verify_verdict, m.trust_status
              FROM messages m
              LEFT JOIN message_mailbox_state s
                ON s.message_id = m.message_id AND s.mailbox = ?
             WHERE (m.to_agent_instance = ?${houseCond})`,
      params: [mailbox, mailbox],
    };
  }

  /**
   * ADR-005a: Wem gehört die Nachricht aus Sicht von `mailbox`?
   *   - `own`        an genau dieses Postfach adressiert
   *   - `house`      Hausbriefkasten (an den Rechner allgemein / Altbestand)
   *   - `foreign`    an ein anderes Postfach adressiert
   *   - `not_found`  unbekannte message_id
   */
  ownership(messageId: string, mailbox: string): 'own' | 'house' | 'foreign' | 'not_found' {
    const row = this.db
      .prepare('SELECT to_agent_instance FROM messages WHERE message_id = ?')
      .get(messageId) as { to_agent_instance: string | null } | undefined;
    if (!row) return 'not_found';
    if (row.to_agent_instance === null) return 'house';
    return row.to_agent_instance === mailbox ? 'own' : 'foreign';
  }

  /**
   * Markiert eine Nachricht als gelesen.
   *
   * ADR-005a: mit `mailbox` nur für den Empfänger — eigene Post global, Hausbriefkasten
   * nur für dieses Postfach (die anderen Agenten sehen sie weiter ungelesen), fremde Post
   * gar nicht (`false`). CR #375: Ohne `mailbox` schreibt Hauspost in das Altclient-Postfach
   * `(legacy)` statt global; Post an ein echtes Postfach weiter global, die REST-Schicht
   * verweigert dort fremd adressierte Post ohnehin.
   */
  markRead(messageId: string, mailbox?: string): boolean {
    const now = new Date().toISOString();
    // CR #375: Ohne `mailbox` nicht mehr global auf Hausbriefkasten-Post schreiben.
    // Der Altclient bekommt ein eigenes, fuer Agenten unerreichbares Postfach.
    if (mailbox === undefined && this.ownership(messageId, AgentInbox.LEGACY_MAILBOX) === 'house') {
      return this.markRead(messageId, AgentInbox.LEGACY_MAILBOX);
    }
    if (mailbox !== undefined) {
      const owner = this.ownership(messageId, mailbox);
      if (owner === 'house') {
        const info = this.db
          .prepare(
            `INSERT INTO message_mailbox_state (message_id, mailbox, read_at, archived)
             SELECT ?, ?, ?, 0
              WHERE NOT EXISTS (SELECT 1 FROM messages WHERE message_id = ? AND read_at IS NOT NULL)
             ON CONFLICT (message_id, mailbox) DO UPDATE SET read_at = excluded.read_at
              WHERE message_mailbox_state.read_at IS NULL`,
          )
          .run(messageId, mailbox, now, messageId);
        return info.changes > 0;
      }
      if (owner !== 'own') return false;
    }
    const info = this.db
      .prepare('UPDATE messages SET read_at = ? WHERE message_id = ? AND read_at IS NULL')
      .run(now, messageId);
    return info.changes > 0;
  }

  /**
   * Archiviert eine Nachricht (soft delete). ADR-005a: Semantik von `mailbox` wie bei
   * `markRead` — Hausbriefkasten-Post wird nur für dieses Postfach archiviert.
   */
  archive(messageId: string, mailbox?: string): boolean {
    // CR #375: wie `markRead` — Hauspost nie global archivieren, sondern je Postfach.
    if (mailbox === undefined && this.ownership(messageId, AgentInbox.LEGACY_MAILBOX) === 'house') {
      return this.archive(messageId, AgentInbox.LEGACY_MAILBOX);
    }
    if (mailbox !== undefined) {
      const owner = this.ownership(messageId, mailbox);
      if (owner === 'house') {
        const info = this.db
          .prepare(
            `INSERT INTO message_mailbox_state (message_id, mailbox, read_at, archived)
             VALUES (?, ?, NULL, 1)
             ON CONFLICT (message_id, mailbox) DO UPDATE SET archived = 1`,
          )
          .run(messageId, mailbox);
        return info.changes > 0;
      }
      if (owner !== 'own') return false;
    }
    const info = this.db
      .prepare('UPDATE messages SET archived = 1 WHERE message_id = ?')
      .run(messageId);
    return info.changes > 0;
  }

  /**
   * Zaehlt ungelesene Nachrichten.
   *
   * @param opts.fromAgent     optionaler Absender-Filter
   * @param opts.forInstance   ADR-005a: Sicht dieses Postfachs (siehe `list`)
   * @param opts.includeLegacy ADR-005a: Hausbriefkasten mitzählen, Default true.
   */
  unreadCount(
    opts?: { fromAgent?: string; forInstance?: string; includeLegacy?: boolean } | string,
  ): number {
    // Back-compat: string argument still works and is treated as `fromAgent`.
    const options: { fromAgent?: string; forInstance?: string; includeLegacy?: boolean } =
      typeof opts === 'string' ? { fromAgent: opts } : (opts ?? {});

    if (options.forInstance) {
      const view = this.mailboxView(options.forInstance, options.includeLegacy ?? true);
      const params: string[] = [...view.params];
      let extra = '';
      if (options.fromAgent) {
        extra = ' AND v.from_agent = ?';
        params.push(options.fromAgent);
      }
      const row = this.db
        .prepare(
          `SELECT COUNT(*) as n FROM (${view.sql}) v WHERE v.read_at IS NULL AND v.archived = 0${extra}`,
        )
        .get(...params) as { n: number };
      return row.n;
    }

    const legacy = this.legacyView();
    const clauses = ['v.read_at IS NULL', 'v.archived = 0'];
    const params: string[] = [...legacy.params];
    if (options.fromAgent) {
      clauses.push('v.from_agent = ?');
      params.push(options.fromAgent);
    }
    const sql = `SELECT COUNT(*) as n FROM (${legacy.sql}) v WHERE ${clauses.join(' AND ')}`;
    const row = this.db.prepare(sql).get(...params) as { n: number };
    return row.n;
  }

  /**
   * ADR-005a: Postfach-Übersicht. Vereinigung aus dem Register (`mailboxes`, ohne aufgelöste)
   * und Postfächern mit nicht archivierter Post. Der Hausbriefkasten erscheint als
   * `mailbox: null`.
   */
  listMailboxes(): MailboxRow[] {
    const counts = this.db
      .prepare(
        `SELECT to_agent_instance AS mailbox, COUNT(*) AS total,
                SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread
           FROM messages WHERE archived = 0
          GROUP BY to_agent_instance`,
      )
      .all() as Array<{ mailbox: string | null; total: number; unread: number }>;
    const reg = this.db
      .prepare(`SELECT name, kind, agent_type, last_seen_at FROM mailboxes WHERE dissolved_at IS NULL`)
      .all() as Array<{ name: string; kind: MailboxKind; agent_type: string | null; last_seen_at: string }>;
    const out = new Map<string | null, MailboxRow>();
    for (const r of reg) {
      out.set(r.name, { mailbox: r.name, kind: r.kind, agent_type: r.agent_type, last_seen_at: r.last_seen_at, total: 0, unread: 0 });
    }
    for (const c of counts) {
      const e = out.get(c.mailbox) ?? { mailbox: c.mailbox, kind: null, agent_type: null, last_seen_at: null, total: 0, unread: 0 };
      e.total = c.total;
      e.unread = c.unread;
      out.set(c.mailbox, e);
    }
    return [...out.values()].sort((x, y) => (x.mailbox ?? '').localeCompare(y.mailbox ?? ''));
  }

  /**
   * ADR-005a: Postfach als gesehen vermerken (Registrierung/Heartbeat). Legt es bei Bedarf an
   * und belebt ein aufgelöstes wieder (z. B. Laptop nach langem Schlaf). Ein festes Postfach
   * wird nie zu einem flüchtigen herabgestuft.
   */
  touchMailbox(name: string, kind: MailboxKind, agentType?: string, nowIso: string = new Date().toISOString()): void {
    this.db
      .prepare(
        `INSERT INTO mailboxes (name, kind, agent_type, created_at, last_seen_at, dissolved_at)
         VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT (name) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           agent_type = COALESCE(excluded.agent_type, mailboxes.agent_type),
           kind = CASE WHEN mailboxes.kind = 'fixed' THEN 'fixed' ELSE excluded.kind END,
           dissolved_at = NULL`,
      )
      .run(name, kind, agentType ?? null, nowIso, nowIso);
  }

  /**
   * ADR-005a Müllsammlung und Archiv-Aufräumen. Ohne `apply` nur Vorschau (nichts ändert sich).
   * Schritte, jeweils mit 0 abschaltbar:
   *   A. `export_archive`      archivierte Post aus Monaten, die vollständig älter als `exportAfterMs`
   *      sind, über `exporter` auslagern und erst nach bestätigtem Export aus der DB entfernen.
   *      CR #375: läuft als ERSTES, damit Vorschau und Ausführung übereinstimmen und in diesem
   *      Lauf frisch archivierte Post nicht sofort ausgelagert wird.
   *   B. `dissolve_ephemeral`  flüchtige Postfächer ohne Lebenszeichen seit `ephemeralGraceMs`
   *      (und nicht online) auflösen: ungelesene Post → Hausbriefkasten (`moved_from_instance`,
   *      `moved_to_house_at`), gelesene → Archiv.
   *   C. `archive_read`        gelesene Post (global gelesen) älter als `readArchiveMs` → Archiv.
   *   D. `archive_house`       Hausbriefkasten-Post, die nach `houseArchiveMs` (gerechnet ab
   *      `moved_to_house_at`, sonst ab `received_at`) noch ungelesen ist → Archiv.
   * Liefert je Schritt und Postfach Anzahl und Größe (Bytes von Betreff + Inhalt + Signatur).
   */
  maintenance(opts: MaintenanceOptions): MaintenanceReport {
    const now = opts.now ?? Date.now();
    const iso = (ms: number): string => new Date(now - ms).toISOString();
    const report: MaintenanceReport = { applied: opts.apply, steps: [], dissolved_mailboxes: [], exported_files: [], export_skipped: null };
    const sizeExpr = `SUM(LENGTH(body) + COALESCE(LENGTH(subject), 0) + COALESCE(LENGTH(signed_bytes), 0))`;
    const group = (step: MaintenanceStep, where: string, params: unknown[]): void => {
      const rows = this.db
        .prepare(
          `SELECT COALESCE(to_agent_instance, '(haus)') AS mailbox, COUNT(*) AS count, ${sizeExpr} AS bytes
             FROM messages WHERE ${where} GROUP BY to_agent_instance`,
        )
        .all(...params) as Array<{ mailbox: string; count: number; bytes: number | null }>;
      for (const r of rows) report.steps.push({ step, mailbox: r.mailbox, count: r.count, bytes: r.bytes ?? 0 });
    };

    // CR #375 Runde 3: Das Auslagern laeuft VOR den Archivschritten. Vorher setzten die
    // Schritte 1 bis 3 `archived = 1`, und Schritt 4 griff dieselben Zeilen im selben Lauf
    // auf, exportierte und loeschte sie — ohne dass die Vorschau sie je genannt haette.
    // Jetzt stimmen Vorschau und Ausfuehrung ueberein, und frisch archivierte Post bleibt
    // mindestens bis zum naechsten Lauf in der Datenbank.
    // Schritt A (CR #375 Runde 3 vorgezogen): altes Archiv monatsweise auslagern,
    // erst nach bestätigtem Export entfernen
    if (opts.exportAfterMs > 0) {
      // nur ganze Monate, deren Ende vor der Grenze liegt → je Monat genau ein Export
      const cutoff = new Date(now - opts.exportAfterMs);
      const firstOfCutoffMonth = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth(), 1)).toISOString();
      const where = `archived = 1 AND received_at < ?`;
      const candidates = (
        this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).get(firstOfCutoffMonth) as { n: number }
      ).n;
      group('export_archive', where, [firstOfCutoffMonth]);
      if (opts.apply) {
        if (!opts.exporter) {
          // CR #375 Runde 4: nur melden, wenn wirklich etwas auszulagern war. Sonst schrieb
          // ein Knoten ohne eingehängtes NAS stündlich eine Audit- und Logzeile über nichts.
          if (candidates > 0) {
            report.export_skipped = 'kein Exportziel (NAS nicht erreichbar oder nicht konfiguriert) — nichts entfernt';
          }
        } else {
          const months = (
            this.db
              .prepare(`SELECT DISTINCT SUBSTR(received_at, 1, 7) AS m FROM messages WHERE ${where} ORDER BY m`)
              .all(firstOfCutoffMonth) as Array<{ m: string }>
          ).map((r) => r.m);
          for (const month of months) {
            const rows = this.db
              .prepare(`SELECT * FROM messages WHERE ${where} AND SUBSTR(received_at, 1, 7) = ? ORDER BY received_at`)
              .all(firstOfCutoffMonth, month) as InboxMessage[];
            const states = this.db
              .prepare(
                `SELECT s.* FROM message_mailbox_state s JOIN messages m ON m.message_id = s.message_id
                  WHERE m.archived = 1 AND m.received_at < ? AND SUBSTR(m.received_at, 1, 7) = ?`,
              )
              .all(firstOfCutoffMonth, month) as Array<Record<string, unknown>>;
            let file: string;
            try {
              file = opts.exporter(month, rows, states);
            } catch (err) {
              report.export_skipped = `Export ${month} fehlgeschlagen: ${err instanceof Error ? err.message : String(err)} — ab diesem Monat nichts entfernt`;
              // CR #375 Runde 4: Die `export_archive`-Zeilen in `report.steps` sind
              // KANDIDATEN, keine Vollzugsmeldung. Was wirklich ausgelagert wurde, steht
              // ausschliesslich in `exported_files`; `runInboxCleanup` auditiert nur das.
              break;
            }
            report.exported_files.push({ month, file, count: rows.length });
            this.db.transaction(() => {
              const delState = this.db.prepare(`DELETE FROM message_mailbox_state WHERE message_id = ?`);
              const delMsg = this.db.prepare(`DELETE FROM messages WHERE message_id = ? AND archived = 1`);
              for (const r of rows) {
                delState.run(r.message_id);
                delMsg.run(r.message_id);
              }
            })();
          }
        }
      }
    }

    // Schritt B: flüchtige Postfächer auflösen
    if (opts.ephemeralGraceMs > 0) {
      const stale = (
        this.db
          .prepare(`SELECT name FROM mailboxes WHERE kind = 'ephemeral' AND dissolved_at IS NULL AND last_seen_at < ?`)
          .all(iso(opts.ephemeralGraceMs)) as Array<{ name: string }>
      )
        .map((r) => r.name)
        .filter((n) => !(opts.isOnline?.(n) ?? false));
      for (const name of stale) {
        const unread = this.db
          .prepare(`SELECT COUNT(*) AS n, ${sizeExpr} AS b FROM messages WHERE to_agent_instance = ? AND archived = 0 AND read_at IS NULL`)
          .get(name) as { n: number; b: number | null };
        const read = this.db
          .prepare(`SELECT COUNT(*) AS n, ${sizeExpr} AS b FROM messages WHERE to_agent_instance = ? AND archived = 0 AND read_at IS NOT NULL`)
          .get(name) as { n: number; b: number | null };
        report.dissolved_mailboxes.push(name);
        if (unread.n > 0) report.steps.push({ step: 'dissolve_ephemeral', mailbox: name, count: unread.n, bytes: unread.b ?? 0, target: 'haus' });
        if (read.n > 0) report.steps.push({ step: 'dissolve_ephemeral', mailbox: name, count: read.n, bytes: read.b ?? 0, target: 'archiv' });
        if (opts.apply) {
          this.db.transaction(() => {
            // CR #375: `moved_to_house_at` setzen, damit Schritt 3 ab hier rechnet und
            // nicht ab dem alten `received_at` — sonst waere die gerettete Post schon
            // im naechsten Lauf archiviert, bevor jemand sie sehen konnte.
            this.db
              .prepare(`UPDATE messages SET moved_from_instance = to_agent_instance, to_agent_instance = NULL,
                               moved_to_house_at = ?
                         WHERE to_agent_instance = ? AND archived = 0 AND read_at IS NULL`)
              .run(new Date(now).toISOString(), name);
            this.db.prepare(`UPDATE messages SET archived = 1 WHERE to_agent_instance = ? AND archived = 0`).run(name);
            this.db.prepare(`UPDATE mailboxes SET dissolved_at = ? WHERE name = ?`).run(new Date(now).toISOString(), name);
          })();
        }
      }
    }

    // Schritt C: gelesene Post → Archiv
    if (opts.readArchiveMs > 0) {
      // CR #375 Runde 4: Postfächer, die Schritt B in diesem Lauf auflöst, hier ausnehmen.
      // Bei `apply: true` hat Schritt B ihre gelesene Post schon archiviert; in der Vorschau
      // stand sie sonst doppelt im Bericht (einmal als `dissolve_ephemeral → archiv`, einmal
      // als `archive_read`), und Vorschau und Ausführung wichen voneinander ab.
      const dissolving = report.dissolved_mailboxes;
      const skip = dissolving.length
        ? ` AND (to_agent_instance IS NULL OR to_agent_instance NOT IN (${dissolving.map(() => '?').join(', ')}))`
        : '';
      const where = `archived = 0 AND read_at IS NOT NULL AND read_at < ?${skip}`;
      const params = [iso(opts.readArchiveMs), ...dissolving];
      group('archive_read', where, params);
      if (opts.apply) this.db.prepare(`UPDATE messages SET archived = 1 WHERE ${where}`).run(...params);
    }

    // Schritt D: Hausbriefkasten, lange ungelesen → Archiv
    if (opts.houseArchiveMs > 0) {
      // CR #375: Die Frist laeuft ab dem Eingang ODER, fuer gerettete Post, ab dem
      // Zeitpunkt der Rettung. Das ersetzt die frühere `NOT IN`-Liste, die nur den
      // laufenden Aufruf schuetzte und gegen SQLites Parametergrenze lief.
      const where = `archived = 0 AND to_agent_instance IS NULL AND read_at IS NULL
                       AND COALESCE(moved_to_house_at, received_at) < ?`;
      group('archive_house', where, [iso(opts.houseArchiveMs)]);
      if (opts.apply) this.db.prepare(`UPDATE messages SET archived = 1 WHERE ${where}`).run(iso(opts.houseArchiveMs));
    }

    return report;
  }

  /** Findet eine Nachricht anhand ihrer message_id. */
  findByMessageId(messageId: string): InboxMessage | undefined {
    return this.db
      .prepare('SELECT * FROM messages WHERE message_id = ?')
      .get(messageId) as InboxMessage | undefined;
  }

  close(): void {
    this.db.close();
  }
}
