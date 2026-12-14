// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * CR #375 — Regressionstests zur Nacharbeit am ADR-005a-Slice (Christian/Hermes, 14.12.2026).
 *
 * Ein Fall je Befund des Review-of-Record (Gemini 4 Neon, Belege unter
 * hermes/reports/belege/20261214_CR-PR375/):
 *   H2  resolveExportDir: konfiguriertes Ziel ohne erreichbaren Mount → kein Export
 *   H1  makeFileExporter: Temp-Datei im Fehlerfall weg, zweiter Lauf nicht blockiert
 *   H3  mark-read/archive ohne for_instance schreibt nicht mehr global;
 *       403-Body verrät den fremden Postfachnamen nicht
 *   M   validateInstanceParam: typeof-Prüfung (kein HTTP 500) und Leerstring → 400
 *   M   maintenance(): aus einem aufgelösten Postfach gerettete Post wird nicht im
 *       selben Lauf archiviert
 *   M   isValidMailboxName: '.', '..', führender Punkt und der reservierte Name 'haus'
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentInbox } from './agent-inbox.js';
import { registerInboxApi } from './inbox-api.js';
import { resolveExportDir, makeFileExporter, safeHostSegment } from './inbox-cleanup.js';
import { isValidMailboxName } from './spiffe-uri.js';
import { resolveMailbox } from './agent-heartbeat.js';

const DAY = 24 * 3_600_000;
const NODE = 'spiffe://thinklocal/host/218737f01e9140b2/agent/claude-code';
const addr = (mb: string | null) =>
  mb ? `${NODE.replace('/agent/claude-code', `/agent/${mb}`)}/instance/${mb}` : NODE;

// ---------------------------------------------------------------- H2
describe('CR #375 / H2 — konfiguriertes Exportziel muss erreichbar sein', () => {
  it('nicht eingehängter Mountpoint → null statt lokal anlegen und DB leeren', () => {
    // Weder das Ziel noch sein Elternverzeichnis existieren (NAS nicht eingehängt).
    expect(resolveExportDir({ export_dir: '/mnt/AI/archiv' }, 'm6', () => false, {})).toBeNull();
  });

  it('Runde 2: ein vorhandenes ELTERNverzeichnis genügt nicht mehr', () => {
    // `/mnt/AI` existiert als leerer Mountpoint auch ohne eingehängtes NAS — die erste
    // Fassung liess das durchgehen und schrieb dann lokal.
    expect(resolveExportDir({ export_dir: '/mnt/AI/archiv' }, 'm6', (p) => p === '/mnt/AI', {})).toBeNull();
    // Relativer Pfad: `dirname` wäre '.', also immer vorhanden.
    expect(resolveExportDir({ export_dir: 'archiv' }, 'm6', (p) => p === '.', {})).toBeNull();
  });

  it('Runde 2: unter einer NAS-Wurzel zählt nur der Sentinel CLAUDE.md', () => {
    // Zielordner da, Freigabe aber nicht eingehängt → kein Export.
    expect(resolveExportDir({ export_dir: '/mnt/AI/archiv' }, 'm6', (p) => p === '/mnt/AI/archiv', {})).toBeNull();
    // Zielordner da UND Sentinel da → Export.
    expect(
      resolveExportDir({ export_dir: '/mnt/AI/archiv' }, 'm6', (p) => p === '/mnt/AI/archiv' || p === '/mnt/AI/CLAUDE.md', {}),
    ).toBe('/mnt/AI/archiv');
  });

  it('ein Ziel ausserhalb der NAS-Wurzeln gilt, sobald es existiert', () => {
    expect(resolveExportDir({ export_dir: '/srv/archiv' }, 'm6', (p) => p === '/srv/archiv', {})).toBe('/srv/archiv');
  });

  it('Hostname mit Punktnamen wird nicht zum Pfadausbruch', () => {
    expect(safeHostSegment('..')).toBe('unbekannt');
    expect(safeHostSegment('.')).toBe('unbekannt');
    expect(safeHostSegment('../etc')).toBe('_._etc');
    expect(safeHostSegment('.hidden')).toBe('_hidden');
    expect(safeHostSegment('M6 mini')).toBe('M6_mini');
  });
});

// ---------------------------------------------------------------- H1
describe('CR #375 / H1 — Exporter räumt die Temp-Datei auf', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-exp-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const row = (id: string) =>
    ({
      id: 1,
      message_id: id,
      from_agent: 'a',
      to_agent: 'b',
      to_agent_instance: null,
      subject: null,
      body: 'x',
      in_reply_to: null,
      sent_at: '2026-01-01T00:00:00.000Z',
      received_at: '2026-01-01T00:00:00.000Z',
      read_at: null,
      archived: 1,
    }) as unknown as Parameters<ReturnType<typeof makeFileExporter>>[1][number];

  it('schlaegt der Schreibvorgang fehl, bleibt kein halbes Artefakt zurueck', () => {
    // `mkdirSync` scheitert, weil unter dem Zielpfad eine Datei liegt → der Exporter wirft,
    // und im Zielordner entsteht weder Temp- noch Zieldatei.
    const brokenDir = join(dir, 'kaputt');
    writeFileSync(brokenDir, 'keine Datei-Ablage');
    expect(() => makeFileExporter(brokenDir)('2026-02', [row('a')], [])).toThrow();
    expect(readdirSync(dir).filter((f) => f.startsWith('2026-02'))).toHaveLength(0);
  });

  it('zwei Läufe desselben Prozesses blockieren sich nicht (kein EEXIST durch feste PID-Benennung)', () => {
    const exporter = makeFileExporter(dir, () => '2026-01-01T00:00:00.000Z');
    const first = exporter('2026-03', [row('a')], []);
    const second = exporter('2026-03', [row('b')], []);
    expect(first).not.toBe(second);
    expect(readdirSync(dir).filter((f) => f.endsWith('.jsonl.gz'))).toHaveLength(2);
    // Keine Temp-Reste.
    expect(readdirSync(dir).filter((f) => f.includes('.tmp-'))).toHaveLength(0);
  });

  it('eine liegengebliebene Temp-Datei blockiert den Export nicht', () => {
    const exporter = makeFileExporter(dir);
    writeFileSync(join(dir, '2026-04.jsonl.gz.tmp-stale'), 'alt');
    expect(() => exporter('2026-04', [row('a')], [])).not.toThrow();
    expect(existsSync(join(dir, '2026-04.jsonl.gz'))).toBe(true);
  });
});

// ---------------------------------------------------------------- H3 + MEDIUM (API)
describe('CR #375 / H3 — Altclient schreibt nicht global, 403 verrät kein Postfach', () => {
  let tmp: string;
  let inbox: AgentInbox;
  let server: FastifyInstance;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-api-'));
    inbox = new AgentInbox(tmp);
    server = Fastify({ logger: false });
    registerInboxApi(server, {
      inbox,
      mesh: { getPeer: () => undefined, getOnlinePeers: () => [] } as unknown as Parameters<
        typeof registerInboxApi
      >[1]['mesh'],
      ownAgentId: NODE,
      ownInboxUris: [NODE],
      ownPublicKeyPem: '-----dummy-----',
      ownPrivateKeyPem: '-----dummy-----',
    });
    await server.ready();
  });
  afterEach(async () => {
    await server.close();
    inbox.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const post = (url: string, payload: Record<string, unknown>) =>
    server.inject({ method: 'POST', url, payload, remoteAddress: '127.0.0.1' });
  const house = (id: string) =>
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: id,
      to: addr(null),
      body: 'x',
      sent_at: new Date().toISOString(),
    });

  it('mark-read ohne for_instance lässt Hauspost für andere Postfächer ungelesen', async () => {
    house('h1');
    const res = await post('/api/inbox/mark-read', { message_id: 'h1' });
    expect(res.statusCode).toBe(200);
    // Der Altclient selbst sieht sie als gelesen …
    expect(inbox.unreadCount()).toBe(0);
    // … jedes echte Postfach weiterhin als ungelesen (ADR-Zusage „Status je Postfach").
    expect(inbox.unreadCount({ forInstance: 'codex' })).toBe(1);
    expect(inbox.unreadCount({ forInstance: 'claude-code' })).toBe(1);
  });

  it('archive ohne for_instance archiviert Hauspost nicht für alle', async () => {
    house('h2');
    expect((await post('/api/inbox/archive', { message_id: 'h2' })).statusCode).toBe(200);
    expect(inbox.list().map((m) => m.message_id)).toEqual([]);
    expect(inbox.list({ forInstance: 'codex' }).map((m) => m.message_id)).toEqual(['h2']);
  });

  it('403 nennt den fremden Postfachnamen nicht', async () => {
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: 'f1',
      to: addr('codex'),
      body: 'x',
      sent_at: new Date().toISOString(),
    });
    const res = await post('/api/inbox/mark-read', { message_id: 'f1', for_instance: 'claude-code' });
    expect(res.statusCode).toBe(403);
    const body = res.json() as Record<string, unknown>;
    expect(body['mailbox']).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('codex');
  });

  it('for_instance mit falschem Typ ergibt 400 statt HTTP 500', async () => {
    house('h3');
    for (const bad of [true, 0, 7, { a: 1 }, ['x']]) {
      const res = await post('/api/inbox/mark-read', { message_id: 'h3', for_instance: bad });
      expect(res.statusCode, `for_instance=${JSON.stringify(bad)}`).toBe(400);
    }
  });

  it('leeres for_instance ergibt 400 statt stiller Gesamtsicht', async () => {
    house('h4');
    expect((await post('/api/inbox/mark-read', { message_id: 'h4', for_instance: '' })).statusCode).toBe(400);
    const res = await server.inject({ method: 'GET', url: '/api/inbox?for_instance=', remoteAddress: '127.0.0.1' });
    expect(res.statusCode).toBe(400);
  });

  it('reservierter Name haus wird als for_instance abgewiesen', async () => {
    house('h5');
    expect((await post('/api/inbox/mark-read', { message_id: 'h5', for_instance: 'haus' })).statusCode).toBe(400);
    expect((await post('/api/inbox/mark-read', { message_id: 'h5', for_instance: '..' })).statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------- MEDIUM (Müllsammlung)
describe('CR #375 — gerettete Post überlebt den Lauf, in dem sie gerettet wurde', () => {
  let dir: string;
  let inbox: AgentInbox;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-gc-'));
    inbox = new AgentInbox(dir);
  });
  afterEach(() => {
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('dissolve_ephemeral → archive_house im selben Lauf archiviert sie nicht', () => {
    inbox.touchMailbox('claude-code-1fce80b4', 'ephemeral', 'claude-code');
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: 'alt',
      to: addr('claude-code-1fce80b4'),
      body: 'x',
      sent_at: new Date().toISOString(),
    });
    // Nachricht ist 200 Tage alt, das Postfach seit 2 Tagen ohne Heartbeat.
    const now = Date.now();
    const raw = inbox as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } };
    raw.db
      .prepare(`UPDATE messages SET received_at = ? WHERE message_id = 'alt'`)
      .run(new Date(now - 200 * DAY).toISOString());
    raw.db
      .prepare(`UPDATE mailboxes SET last_seen_at = ? WHERE name = 'claude-code-1fce80b4'`)
      .run(new Date(now - 2 * DAY).toISOString());

    const report = inbox.maintenance({
      apply: true,
      now,
      ephemeralGraceMs: DAY,
      readArchiveMs: 30 * DAY,
      houseArchiveMs: 90 * DAY,
      exportAfterMs: 0,
    });

    expect(report.dissolved_mailboxes).toEqual(['claude-code-1fce80b4']);
    // Im Hausbriefkasten, NICHT archiviert — sonst hätte sie niemand je gesehen.
    expect(report.steps.filter((s) => s.step === 'archive_house')).toEqual([]);
    const row = inbox.findByMessageId('alt');
    expect(row?.to_agent_instance).toBeNull();
    expect(row?.archived).toBe(0);
    expect(inbox.list({ forInstance: 'codex' }).map((m) => m.message_id)).toEqual(['alt']);

    // Runde 2: auch der nächste Lauf archiviert sie nicht — die Frist läuft ab der
    // Rettung (`moved_to_house_at`), nicht ab dem alten `received_at`.
    const second = inbox.maintenance({
      apply: true,
      now: now + DAY,
      ephemeralGraceMs: DAY,
      readArchiveMs: 30 * DAY,
      houseArchiveMs: 90 * DAY,
      exportAfterMs: 0,
    });
    expect(second.steps.filter((s) => s.step === 'archive_house')).toEqual([]);
    expect(inbox.findByMessageId('alt')?.archived).toBe(0);

    // Erst 91 Tage NACH der Rettung wird archiviert.
    const third = inbox.maintenance({
      apply: true,
      now: now + 91 * DAY,
      ephemeralGraceMs: DAY,
      readArchiveMs: 30 * DAY,
      houseArchiveMs: 90 * DAY,
      exportAfterMs: 0,
    });
    expect(third.steps.filter((s) => s.step === 'archive_house')).toHaveLength(1);
    expect(inbox.findByMessageId('alt')?.archived).toBe(1);
  });

  it('Hausbriefkasten-Post ohne Rettung behält die Frist ab Eingang', () => {
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: 'haus-alt',
      to: addr(null),
      body: 'x',
      sent_at: new Date().toISOString(),
    });
    const now = Date.now();
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    raw.db
      .prepare(`UPDATE messages SET received_at = ? WHERE message_id = 'haus-alt'`)
      .run(new Date(now - 200 * DAY).toISOString());
    const r = inbox.maintenance({
      apply: true,
      now,
      ephemeralGraceMs: 0,
      readArchiveMs: 0,
      houseArchiveMs: 90 * DAY,
      exportAfterMs: 0,
    });
    expect(r.steps.filter((x) => x.step === 'archive_house')).toHaveLength(1);
    expect(inbox.findByMessageId('haus-alt')?.archived).toBe(1);
  });
});

// ---------------------------------------------------------------- MEDIUM (Namen)
describe('CR #375 — Postfachnamen: Punktnamen und reservierte Namen', () => {
  it('weist ., .., führende Punkte und haus ab', () => {
    for (const bad of ['.', '..', '...', '.verborgen', 'haus', 'HAUS', 'Haus']) {
      expect(isValidMailboxName(bad), bad).toBe(false);
    }
  });

  it('lässt reguläre Namen weiter zu', () => {
    for (const good of ['codex', 'claude-code', 'hermes', 'administrator', 'claude-code-1fce80b4', 'a.b', 'x_1']) {
      expect(isValidMailboxName(good), good).toBe(true);
    }
  });
});

// ---------------------------------------------------------------- Runde 2
describe('CR #375 Runde 2 — Validierung ist überall dieselbe', () => {
  it('resolveMailbox weist haus und Punktnamen ab und fällt auf ein flüchtiges Postfach zurück', () => {
    expect(resolveMailbox({ TLMCP_AGENT_NAME: 'haus' }, () => 'a1b2c3d4')).toEqual({
      name: 'claude-code-a1b2c3d4',
      kind: 'ephemeral',
      agentType: 'claude-code',
    });
    expect(resolveMailbox({ TLMCP_AGENT_NAME: '..' }, () => 'a1b2c3d4').kind).toBe('ephemeral');
    expect(resolveMailbox({ TLMCP_AGENT_TYPE: '.böse' }, () => 'a1b2c3d4').agentType).toBe('claude-code');
    expect(resolveMailbox({ TLMCP_AGENT_NAME: 'codex' }, () => 'a1b2c3d4')).toEqual({
      name: 'codex',
      kind: 'fixed',
      agentType: 'claude-code',
    });
  });

  it('eine Zieladresse mit ungültiger Instanz landet im Hausbriefkasten statt unerreichbar', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-store-'));
    const inbox = new AgentInbox(tmp);
    try {
      for (const [id, inst] of [
        ['s1', 'haus'],
        ['s2', '..'],
        ['s3', '.x'],
      ] as const) {
        inbox.store('spiffe://thinklocal/node/peer', {
          message_id: id,
          to: `spiffe://thinklocal/host/218737f01e9140b2/agent/claude-code/instance/${inst}`,
          body: 'x',
          sent_at: new Date().toISOString(),
        });
        expect(inbox.findByMessageId(id)?.to_agent_instance, inst).toBeNull();
      }
      // Im Hausbriefkasten sieht sie jedes Postfach.
      expect(inbox.list({ forInstance: 'codex' }).map((m) => m.message_id).sort()).toEqual(['s1', 's2', 's3']);
      // Ein gültiger Name bleibt natürlich erhalten.
      inbox.store('spiffe://thinklocal/node/peer', {
        message_id: 'ok',
        to: addr('codex'),
        body: 'x',
        sent_at: new Date().toISOString(),
      });
      expect(inbox.findByMessageId('ok')?.to_agent_instance).toBe('codex');
    } finally {
      inbox.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
