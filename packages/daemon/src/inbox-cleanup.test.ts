// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * ADR-005a Müllsammlung (Christian, 14.12.2026, 18:15 Uhr MEZ):
 *   - flüchtige Postfächer ohne Heartbeat nach Schonfrist auflösen, ungelesene Post → Hausbriefkasten
 *   - gelesene Post nach Frist → Archiv; Hausbriefkasten lange ungelesen → Archiv
 *   - Archiv monatsweise als .jsonl.gz aufs NAS, erst nach Gegenprobe aus der DB entfernen
 *   - Vorschau ändert nichts; Ausführen nur mit apply; jede Ausführung im Audit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { AgentInbox, MOVED_TO_HOUSE_REASON } from './agent-inbox.js';
import { runInboxCleanup, resolveExportDir } from './inbox-cleanup.js';
import { registerInboxApi } from './inbox-api.js';
import { loadConfig } from './config.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NODE = 'spiffe://thinklocal/host/218737f01e9140b2/agent/claude-code';
const to = (mb: string | null) => (mb ? `${NODE.replace('/agent/claude-code', `/agent/${mb}`)}/instance/${mb}` : NODE);
const OFF = { ephemeralGraceMs: 0, readArchiveMs: 0, houseArchiveMs: 0, exportAfterMs: 0 };

let dir: string;
let inbox: AgentInbox;
let n = 0;
function put(mailbox: string | null, body = 'x') {
  const id = `m${++n}`;
  const r = inbox.store('spiffe://thinklocal/node/peer', { message_id: id, to: to(mailbox), body, sent_at: new Date().toISOString() });
  return { id, r };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tlmcp-gc-'));
  inbox = new AgentInbox(dir);
});
afterEach(() => {
  inbox.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('flüchtige Postfächer auflösen', () => {
  it('ohne Heartbeat nach Schonfrist: ungelesen → Haus (mit Herkunft), gelesen → Archiv', () => {
    inbox.touchMailbox('claude-code-a1b2c3d4', 'ephemeral', 'claude-code', new Date(Date.now() - 2 * DAY).toISOString());
    const u = put('claude-code-a1b2c3d4', 'ungelesen');
    const g = put('claude-code-a1b2c3d4', 'gelesen');
    inbox.markRead(g.id, 'claude-code-a1b2c3d4');

    const preview = inbox.maintenance({ ...OFF, apply: false, ephemeralGraceMs: DAY });
    expect(preview.dissolved_mailboxes).toEqual(['claude-code-a1b2c3d4']);
    expect(preview.steps).toEqual([
      { step: 'dissolve_ephemeral', mailbox: 'claude-code-a1b2c3d4', count: 1, bytes: 9, target: 'haus' },
      { step: 'dissolve_ephemeral', mailbox: 'claude-code-a1b2c3d4', count: 1, bytes: 7, target: 'archiv' },
    ]);
    // Vorschau ändert nichts
    expect(inbox.findByMessageId(u.id)?.to_agent_instance).toBe('claude-code-a1b2c3d4');

    inbox.maintenance({ ...OFF, apply: true, ephemeralGraceMs: DAY });
    const moved = inbox.findByMessageId(u.id) as unknown as Record<string, unknown>;
    expect(moved['to_agent_instance']).toBeNull();
    expect(moved['moved_from_instance']).toBe('claude-code-a1b2c3d4');
    expect(moved['archived']).toBe(0);
    expect(inbox.findByMessageId(g.id)?.archived).toBe(1);
    // andere Agenten sehen die umgeleitete Post im Hausbriefkasten
    expect(inbox.list({ forInstance: 'codex' }).map((m) => m.message_id)).toContain(u.id);
    expect(inbox.listMailboxes().some((m) => m.mailbox === 'claude-code-a1b2c3d4')).toBe(false);
  });

  it('feste Postfächer, frische und gerade online gemeldete flüchtige bleiben', () => {
    const old = new Date(Date.now() - 30 * DAY).toISOString();
    inbox.touchMailbox('codex', 'fixed', 'codex', old);
    inbox.touchMailbox('claude-code-frisch', 'ephemeral', 'claude-code');
    inbox.touchMailbox('claude-code-online', 'ephemeral', 'claude-code', old);
    const r = inbox.maintenance({ ...OFF, apply: true, ephemeralGraceMs: DAY, isOnline: (m) => m === 'claude-code-online' });
    expect(r.dissolved_mailboxes).toEqual([]);
  });

  it('ein festes Postfach wird nie zu einem flüchtigen herabgestuft', () => {
    inbox.touchMailbox('codex', 'fixed', 'codex', new Date(Date.now() - 30 * DAY).toISOString());
    inbox.touchMailbox('codex', 'ephemeral', 'codex', new Date(Date.now() - 30 * DAY).toISOString());
    expect(inbox.maintenance({ ...OFF, apply: true, ephemeralGraceMs: DAY }).dissolved_mailboxes).toEqual([]);
  });

  it('Post an ein aufgelöstes Postfach landet im Haus, Absender erfährt den Grund; Wiederbelebung beendet das', () => {
    inbox.touchMailbox('claude-code-weg', 'ephemeral', 'claude-code', new Date(Date.now() - 2 * DAY).toISOString());
    inbox.maintenance({ ...OFF, apply: true, ephemeralGraceMs: DAY });
    const late = put('claude-code-weg');
    expect(late.r).toMatchObject({ status: 'delivered', reason: MOVED_TO_HOUSE_REASON });
    expect(inbox.findByMessageId(late.id)?.to_agent_instance).toBeNull();

    inbox.touchMailbox('claude-code-weg', 'ephemeral', 'claude-code'); // meldet sich wieder
    const again = put('claude-code-weg');
    expect(again.r.reason).toBeUndefined();
    expect(inbox.findByMessageId(again.id)?.to_agent_instance).toBe('claude-code-weg');
  });
});

describe('Schema', () => {
  it('eine v4-DB aus früherem Stand ohne Postfach-Register bekommt es beim Öffnen nachgezogen', async () => {
    inbox.close();
    const Database = (await import('better-sqlite3')).default;
    const raw = new Database(join(dir, 'inbox', 'inbox.db'));
    // CR #375 Runde 5: `moved_to_house_at` mit entfernen — die Spalte kam erst in Runde 2
    // dazu, eine v4-DB aus dem Stand davor hat sie nicht, und ohne diesen Fall war der
    // Nachzug ungetestet.
    raw.exec(
      'DROP TABLE mailboxes; ALTER TABLE messages DROP COLUMN moved_from_instance; ALTER TABLE messages DROP COLUMN moved_to_house_at;',
    );
    raw.close();
    inbox = new AgentInbox(dir);
    inbox.touchMailbox('codex', 'fixed', 'codex');
    expect(inbox.listMailboxes().some((m) => m.mailbox === 'codex')).toBe(true);
    expect(put('codex').r.status).toBe('delivered');
    // Der Aufräumlauf greift auf `moved_to_house_at` zu und darf nicht an der Spalte scheitern.
    const report = inbox.maintenance({
      apply: true,
      ephemeralGraceMs: 0,
      readArchiveMs: 0,
      houseArchiveMs: 0,
      exportAfterMs: 365 * 24 * 3_600_000,
    });
    expect(report.applied).toBe(true);
  });
});

describe('Archivieren', () => {
  it('gelesene Post nach Frist → Archiv, ungelesene bleibt', () => {
    const a = put('codex');
    const b = put('codex');
    inbox.markRead(a.id, 'codex');
    const r = inbox.maintenance({ ...OFF, apply: true, readArchiveMs: 30 * DAY, now: Date.now() + 31 * DAY });
    expect(r.steps).toEqual([{ step: 'archive_read', mailbox: 'codex', count: 1, bytes: 1 }]);
    expect(inbox.findByMessageId(a.id)?.archived).toBe(1);
    expect(inbox.findByMessageId(b.id)?.archived).toBe(0);
  });

  it('Hausbriefkasten: nach Frist ungelesen → Archiv; vor Frist nichts', () => {
    const h = put(null);
    expect(inbox.maintenance({ ...OFF, apply: true, houseArchiveMs: 90 * DAY, now: Date.now() + 89 * DAY }).steps).toEqual([]);
    const r = inbox.maintenance({ ...OFF, apply: true, houseArchiveMs: 90 * DAY, now: Date.now() + 91 * DAY });
    expect(r.steps).toEqual([{ step: 'archive_house', mailbox: '(haus)', count: 1, bytes: 1 }]);
    expect(inbox.findByMessageId(h.id)?.archived).toBe(1);
  });
});

describe('Export aufs NAS', () => {
  const cfg = {
    ephemeral_grace_hours: 0,
    read_archive_days: 0,
    house_archive_days: 0,
    export_after_days: 365,
    export_dir: '',
    cleanup_interval_minutes: 0,
  };

  it('Archiv älter als Frist → <JJJJ-MM>.jsonl.gz, Gegenprobe, dann aus der DB; Audit-Zeilen', () => {
    const a = put('codex', 'alt');
    inbox.archive(a.id, 'codex');
    const keep = put('codex', 'nicht archiviert');
    const out = join(dir, 'nas');
    const audit: string[] = [];
    const later = Date.now() + 400 * DAY;

    const preview = runInboxCleanup({ inbox, config: cfg, hostname: 'm6', exportDir: out, now: later, audit: (d) => audit.push(d) }, false);
    expect(preview.steps).toEqual([{ step: 'export_archive', mailbox: 'codex', count: 1, bytes: 3 }]);
    expect(audit).toEqual([]); // Vorschau schreibt kein Audit
    expect(inbox.findByMessageId(a.id)).toBeDefined();

    const done = runInboxCleanup({ inbox, config: cfg, hostname: 'm6', exportDir: out, now: later, audit: (d) => audit.push(d) }, true);
    // CR #375 Runde 5 (NIT aus Runde 1): nicht erneut `new Date()` lesen — laeuft der Test
    // ueber 00:00 UTC am Monatsende, weichen erzeugter Dateiname und Erwartung auseinander.
    const month = String(done.exported_files[0]?.month);
    expect(done.exported_files).toEqual([{ month, file: join(out, `${month}.jsonl.gz`), count: 1 }]);
    const lines = gunzipSync(readFileSync(join(out, `${month}.jsonl.gz`))).toString('utf-8').trim().split('\n');
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ message_id: a.id, body: 'alt', to_agent_instance: 'codex' });
    expect(inbox.findByMessageId(a.id)).toBeUndefined();
    expect(inbox.findByMessageId(keep.id)).toBeDefined();
    expect(audit.some((l) => l.startsWith(`export_archive ${month}: 1 → `))).toBe(true);
    expect(audit[0]).toBe('lauf: 1 Schritt(e), 1 Nachricht(en)');

    // zweiter Export desselben Monats überschreibt nie
    const b = put('codex', 'noch einer');
    inbox.archive(b.id, 'codex');
    runInboxCleanup({ inbox, config: cfg, hostname: 'm6', exportDir: out, now: later }, true);
    expect(readdirSync(out).filter((f) => f.endsWith('.jsonl.gz'))).toHaveLength(2);
  });

  it('ohne Exportziel wird nichts entfernt', () => {
    const a = put('codex');
    inbox.archive(a.id, 'codex');
    const audit: string[] = [];
    const r = runInboxCleanup({ inbox, config: cfg, hostname: 'm6', exportDir: null, now: Date.now() + 400 * DAY, audit: (d) => audit.push(d) }, true);
    expect(r.export_skipped).toMatch(/kein Exportziel/);
    expect(audit.some((l) => l.startsWith('export_skipped kein Exportziel'))).toBe(true);
    expect(inbox.findByMessageId(a.id)).toBeDefined();
  });

  it('Exportfehler → nichts entfernt', () => {
    const a = put('codex');
    inbox.archive(a.id, 'codex');
    const r = inbox.maintenance({
      ...OFF,
      apply: true,
      exportAfterMs: 365 * DAY,
      now: Date.now() + 400 * DAY,
      exporter: () => {
        throw new Error('NAS weg');
      },
    });
    expect(r.export_skipped).toMatch(/NAS weg/);
    expect(inbox.findByMessageId(a.id)).toBeDefined();
  });

  it('Exportordner: konfiguriert vor NAS-Freigabe; ohne Freigabe null', () => {
    // CR #375: ein konfiguriertes Ziel gilt nur mit der Markerdatei IM Zielordner. Ein
    // nicht eingehaengter Mountpoint existiert sonst als leeres Verzeichnis und waere ein
    // Datenverlustpfad (Randfaelle in adr005a-cr375-nacharbeit.test.ts).
    expect(resolveExportDir({ export_dir: '/x' }, 'm6', (q) => q === '/x/.thinklocal-archiv', {})).toBe('/x');
    expect(resolveExportDir({ export_dir: '/x' }, 'm6', (q) => q === '/x', {})).toBeNull();
    expect(resolveExportDir({ export_dir: '/x' }, 'm6', () => false, {})).toBeNull();
    expect(resolveExportDir({ export_dir: '' }, 'M6 mini', (p) => p === '/Volumes/AI/CLAUDE.md', {})).toBe(
      '/Volumes/AI/99_Scripts_and_Backups/thinklocal_archiv/M6_mini',
    );
    expect(resolveExportDir({ export_dir: '' }, 'm6', () => false, {})).toBeNull();
  });
});

describe('Route POST /api/inbox/cleanup und Konfiguration', () => {
  it('Vorschau ohne apply, Ausführen nur mit apply:true; ohne Verdrahtung 501', async () => {
    const calls: boolean[] = [];
    const server = Fastify({ logger: false });
    registerInboxApi(server, {
      inbox,
      mesh: { getPeer: () => undefined, getOnlinePeers: () => [] } as unknown as Parameters<typeof registerInboxApi>[1]['mesh'],
      ownAgentId: NODE,
      ownPublicKeyPem: '-',
      ownPrivateKeyPem: '-',
      runCleanup: (apply) => {
        calls.push(apply);
        return { applied: apply };
      },
    });
    const bare = Fastify({ logger: false });
    registerInboxApi(bare, {
      inbox,
      mesh: { getPeer: () => undefined, getOnlinePeers: () => [] } as unknown as Parameters<typeof registerInboxApi>[1]['mesh'],
      ownAgentId: NODE,
      ownPublicKeyPem: '-',
      ownPrivateKeyPem: '-',
    });
    const post = (s: typeof server, payload: unknown) =>
      s.inject({ method: 'POST', url: '/api/inbox/cleanup', payload: payload as object, remoteAddress: '127.0.0.1' });
    expect((await post(server, {})).json()).toEqual({ applied: false });
    expect((await post(server, { apply: 'true' })).json()).toEqual({ applied: false });
    expect((await post(server, { apply: true })).json()).toEqual({ applied: true });
    expect(calls).toEqual([false, false, true]);
    expect((await post(bare, {})).statusCode).toBe(501);
    const remote = await server.inject({ method: 'POST', url: '/api/inbox/cleanup', payload: { apply: true }, remoteAddress: '10.10.10.99' });
    expect(remote.statusCode).toBe(403);
    expect(calls).toHaveLength(3);
    await server.close();
    await bare.close();
  });

  it('[inbox] aus daemon.toml wird übernommen und geprüft', () => {
    const p = join(dir, 'daemon.toml');
    writeFileSync(p, '[inbox]\ncleanup_interval_minutes = 0\nhouse_archive_days = 120\n');
    expect(loadConfig(p).inbox).toMatchObject({ cleanup_interval_minutes: 0, house_archive_days: 120, read_archive_days: 30 });
    writeFileSync(p, '[inbox]\ncleanup_interval_minutes = -5\n');
    expect(() => loadConfig(p)).toThrow(/cleanup_interval_minutes/);
    writeFileSync(p, '[inbox]\nread_archive_days = "30"\n');
    expect(() => loadConfig(p)).toThrow(/read_archive_days/);
  });

  it('Standardwerte und Umgebungsvariablen', () => {
    vi.stubEnv('TLMCP_INBOX_HOUSE_ARCHIVE_DAYS', '120');
    vi.stubEnv('TLMCP_INBOX_EPHEMERAL_GRACE_HOURS', '0');
    try {
      const cfg = loadConfig(join(dir, 'gibt-es-nicht.toml'));
      expect(cfg.inbox).toMatchObject({
        ephemeral_grace_hours: 0,
        read_archive_days: 30,
        house_archive_days: 120,
        export_after_days: 365,
        cleanup_interval_minutes: 60,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
