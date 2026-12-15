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
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentInbox } from './agent-inbox.js';
import { registerInboxApi } from './inbox-api.js';
import {
  resolveExportDir,
  makeFileExporter,
  safeHostSegment,
  runInboxCleanup,
  EXPORT_DIR_MARKER,
} from './inbox-cleanup.js';
import { isValidMailboxName } from './spiffe-uri.js';
import { resolveMailbox } from './agent-heartbeat.js';

const DAY = 24 * 3_600_000;
/** Alle Fristen aus, ausser dem Export — so greift je Test genau der geprueefte Schritt. */
const CLEANUP_CFG = {
  ephemeral_grace_hours: 0,
  read_archive_days: 0,
  house_archive_days: 0,
  export_after_days: 365,
  export_dir: '',
  cleanup_interval_minutes: 0,
};
const NODE = 'spiffe://thinklocal/host/218737f01e9140b2/agent/claude-code';
const addr = (mb: string | null) =>
  mb ? `${NODE.replace('/agent/claude-code', `/agent/${mb}`)}/instance/${mb}` : NODE;

// ---------------------------------------------------------------- H2
describe('CR #375 / H2 — konfiguriertes Exportziel muss erreichbar sein', () => {
  it('nicht eingehängter Mountpoint → null statt lokal anlegen und DB leeren', () => {
    expect(resolveExportDir({ export_dir: '/mnt/AI/archiv' }, 'm6', () => false, {})).toBeNull();
  });

  it('Runde 2/3: ein vorhandener Ordner genügt nicht — nur die Markerdatei zählt', () => {
    // Ein leerer Mountpoint existiert auch ohne eingehängtes NAS. Runde 1 prüfte gar
    // nicht, Runde 2 liess Ordner bzw. Elternordner gelten; beides belegte nichts.
    expect(resolveExportDir({ export_dir: '/mnt/AI/archiv' }, 'm6', (p) => p === '/mnt/AI', {})).toBeNull();
    expect(resolveExportDir({ export_dir: '/mnt/AI/archiv' }, 'm6', (p) => p === '/mnt/AI/archiv', {})).toBeNull();
    expect(resolveExportDir({ export_dir: 'archiv' }, 'm6', (p) => p === '.', {})).toBeNull();
  });

  it('Runde 3: die Markerdatei im Zielordner gibt den Export frei — unabhängig von Wurzel und Pfadform', () => {
    for (const d of ['/mnt/AI/archiv', '/mnt/Wissen/archiv', '/srv/archiv', 'archiv']) {
      expect(resolveExportDir({ export_dir: d }, 'm6', (p) => p === join(d, EXPORT_DIR_MARKER), {}), d).toBe(d);
      // Ohne Marker: kein Export, auch wenn der Ordner da ist.
      expect(resolveExportDir({ export_dir: d }, 'm6', (p) => p === d, {}), d).toBeNull();
    }
  });

  it('der Default-Pfad über die NAS-Freigabe braucht keinen Marker, nur den Sentinel', () => {
    expect(resolveExportDir({ export_dir: '' }, 'M6 mini', (p) => p === '/mnt/AI/CLAUDE.md', {})).toBe(
      '/mnt/AI/99_Scripts_and_Backups/thinklocal_archiv/M6_mini',
    );
    expect(resolveExportDir({ export_dir: '' }, 'm6', () => false, {})).toBeNull();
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
    // CR #375 Runde 5: Der frühere Fall scheiterte schon an `mkdirSync`, bevor überhaupt eine
    // Temp-Datei entstand — damit lief er am `catch`-Aufräumpfad vorbei und wäre auch mit der
    // fehlerhaften Runde-1-Fassung grün gewesen. Hier scheitert die Gegenprobe NACH dem
    // Schreiben der Temp-Datei (0 Datensätze gegen 1 zurückgelesene Zeile): genau der Pfad,
    // auf dem eine halbe Datei liegen bleiben könnte.
    expect(() => makeFileExporter(dir)('2026-02', [], [])).toThrow(/Gegenprobe/);
    expect(readdirSync(dir).filter((f) => f.includes('.tmp-'))).toHaveLength(0);
    expect(existsSync(join(dir, '2026-02.jsonl.gz'))).toBe(false);
  });

  it('schlaegt der Zielordner selbst fehl, wirft der Exporter vor jedem Schreiben', () => {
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

  it('eine liegengebliebene Temp-Datei der alten PID-Benennung blockiert den Export nicht', () => {
    // CR #375 Runde 5: Vorher hiess die Altdatei `.tmp-stale` und haette auch mit der alten,
    // festen Benennung nie kollidiert. Jetzt traegt sie genau den Namen, den die fehlerhafte
    // Fassung erzeugt hat — mit `flag: 'wx'` waere das ein dauerhaftes EEXIST gewesen.
    const exporter = makeFileExporter(dir);
    writeFileSync(join(dir, `2026-04.jsonl.gz.tmp-${process.pid}`), 'alt');
    expect(() => exporter('2026-04', [row('a')], [])).not.toThrow();
    expect(existsSync(join(dir, '2026-04.jsonl.gz'))).toBe(true);
  });

  it('ist das Ziel beim Schreiben nicht mehr erreichbar, wird nicht exportiert (TOCTOU)', () => {
    // Zweiter Monat scheitert: der Mount bricht zwischen den Monaten weg.
    let calls = 0;
    const exporter = makeFileExporter(dir, () => '2026-01-01T00:00:00.000Z', () => ++calls < 2);
    expect(exporter('2026-05', [row('a')], [])).toContain('2026-05.jsonl.gz');
    expect(() => exporter('2026-06', [row('b')], [])).toThrow(/nicht mehr erreichbar/);
    expect(existsSync(join(dir, '2026-06.jsonl.gz'))).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes('.tmp-'))).toHaveLength(0);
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

// ---------------------------------------------------------------- Runde 6
describe('CR #375 Runde 6 — Rundruf ohne Registry faellt nicht in den Remote-Pfad', () => {
  it('antwortet 501 statt eines ungefangenen SpiffeUriError (HTTP 500)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-r6-'));
    const inbox = new AgentInbox(tmp);
    const server = Fastify({ logger: false });
    registerInboxApi(server, {
      inbox,
      mesh: { getPeer: () => undefined, getOnlinePeers: () => [] },
      ownAgentId: NODE,
      ownInboxUris: [NODE],
      ownPublicKeyPem: '-----dummy-----',
      ownPrivateKeyPem: '-----dummy-----',
      // kein agentRegistry — vor Runde 6 fiel die Rundruf-Adresse hier in den Remote-Pfad,
      // wo `resolveTargetPeer` ungefangen warf.
    } as unknown as Parameters<typeof registerInboxApi>[1]);
    await server.ready();
    try {
      const res = await server.inject({
        method: 'POST',
        url: '/api/inbox/send',
        remoteAddress: '127.0.0.1',
        payload: { to: `${NODE}/instance/*`, body: 'x' },
      });
      expect(res.statusCode).toBe(501);
      expect(res.json()).toMatchObject({ error: expect.stringContaining('agent registry') });
    } finally {
      await server.close();
      inbox.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- Runde 5 (Tests nachgezogen)
describe('CR #375 Runde 5 — die Runde-4-Nachbesserungen bekommen ihre Tests', () => {
  let tmp: string;
  let inbox: AgentInbox;
  const addr = (inst: string | null): string => (inst === null ? NODE : `${NODE}/instance/${inst}`);

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-r5-'));
    inbox = new AgentInbox(tmp);
  });
  afterEach(() => {
    inbox.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const put = (id: string, inst: string | null, ageDays: number, read: boolean): void => {
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: id,
      to: addr(inst),
      body: 'x',
      sent_at: new Date().toISOString(),
    });
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    const ts = new Date(Date.now() - ageDays * DAY).toISOString();
    raw.db
      .prepare(`UPDATE messages SET received_at = ?, read_at = ? WHERE message_id = ?`)
      .run(ts, read ? ts : null, id);
  };

  it('die Vorschau zaehlt gelesene Post eines aufzuloesenden Postfachs nicht doppelt', () => {
    // Das Postfach ist flüchtig, lange ohne Heartbeat (Schritt B löst es auf) und seine Post
    // ist zugleich alt genug für Schritt C. Vorher stand sie in beiden Schritten.
    inbox.touchMailbox('fluechtig-aaaabbbb', 'ephemeral', 'claude-code');
    put('p1', 'fluechtig-aaaabbbb', 100, true);
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    raw.db
      .prepare(`UPDATE mailboxes SET last_seen_at = ? WHERE name = 'fluechtig-aaaabbbb'`)
      .run(new Date(Date.now() - 2 * DAY).toISOString());
    const base = {
      ephemeralGraceMs: DAY,
      readArchiveMs: 30 * DAY,
      houseArchiveMs: 90 * DAY,
      exportAfterMs: 365 * DAY,
      isOnline: () => false,
    };
    const preview = inbox.maintenance({ ...base, apply: false });
    const count = (r: typeof preview, step: string): number =>
      r.steps.filter((x) => x.step === step).reduce((n, x) => n + x.count, 0);
    expect(count(preview, 'dissolve_ephemeral')).toBe(1);
    expect(count(preview, 'archive_read')).toBe(0); // vorher: ebenfalls 1 → doppelt
    const applied = inbox.maintenance({ ...base, apply: true });
    expect(count(applied, 'archive_read')).toBe(0);
  });

  it('runInboxCleanup verdrahtet die Markerdatei wirklich (kein Export ohne Marker)', () => {
    const out = join(tmp, 'archiv');
    mkdirSync(out, { recursive: true });
    put('m1', null, 900, true);
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    raw.db.prepare(`UPDATE messages SET archived = 1`).run();
    const cfg = { ...CLEANUP_CFG, export_dir: out };
    // Ohne Marker: kein Exportziel, nichts entfernt.
    const ohne = runInboxCleanup({ inbox, config: cfg, hostname: 'm6', audit: () => undefined }, true);
    expect(ohne.export_dir).toBeNull();
    expect(ohne.export_skipped).toMatch(/kein Exportziel/);
    expect(inbox.findByMessageId('m1')).toBeDefined();
    // Mit Marker: Export laeuft.
    writeFileSync(join(out, EXPORT_DIR_MARKER), '');
    const mit = runInboxCleanup({ inbox, config: cfg, hostname: 'm6', audit: () => undefined }, true);
    expect(mit.export_dir).toBe(out);
    expect(mit.exported_files).toHaveLength(1);
    expect(inbox.findByMessageId('m1')).toBeUndefined();
  });

  it('runInboxCleanup reicht die Erreichbarkeitspruefung bis zum Exporter durch', () => {
    // CR #375 Runde 8: Der Befund war, dass die ÜBERGABE des `stillReachable`-Hakens von
    // `runInboxCleanup` an `makeFileExporter` ungetestet blieb — fiele das dritte Argument dort
    // weg, waeren die beiden anderen Faelle weiter gruen. Hier faellt die Pruefung ueber den
    // `exists`-Haken aus, nachdem der erste Monat geschrieben ist.
    const out = join(tmp, 'archiv3');
    mkdirSync(out, { recursive: true });
    const marker = join(out, EXPORT_DIR_MARKER);
    writeFileSync(marker, '');
    put('m1', null, 900, true);
    put('m2', null, 830, true);
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    raw.db.prepare(`UPDATE messages SET archived = 1`).run();
    let checks = 0;
    const r = runInboxCleanup(
      {
        inbox,
        config: { ...CLEANUP_CFG, export_dir: out },
        hostname: 'm6',
        // 1. Aufruf: Ziel aufloesen. 2. Aufruf: Pruefung vor Monat 1 → noch da.
        // Ab dem 3.: Mount weg.
        exists: (pfad) => (pfad === marker ? ++checks < 3 : existsSync(pfad)),
        audit: () => undefined,
      },
      true,
    );
    expect(r.export_dir).toBe(out);
    expect(r.exported_files).toHaveLength(1);
    expect(r.export_skipped).toMatch(/nicht mehr erreichbar/);
    expect(['m1', 'm2'].filter((id) => inbox.findByMessageId(id) !== undefined)).toHaveLength(1);
  });

  it('bricht das Ziel zwischen zwei Monaten weg, bleibt der zweite Monat in der DB', () => {
    // CR #375 Runde 7: Der Vorgaengertest loeste den Ausfall ueber den `audit`-Rueckruf aus —
    // der laeuft erst NACH dem Lauf, also nie zwischen den Monaten, und seine Zusicherung war
    // zudem auch ohne jede TOCTOU-Pruefung erfuellt. Jetzt haengt der Ausfall am echten
    // `stillReachable`-Haken: die Markerdatei verschwindet nach dem ersten Monat.
    const out = join(tmp, 'archiv2');
    mkdirSync(out, { recursive: true });
    const marker = join(out, EXPORT_DIR_MARKER);
    writeFileSync(marker, '');
    put('m1', null, 900, true); // aelterer Monat
    put('m2', null, 830, true); // juengerer Monat
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    raw.db.prepare(`UPDATE messages SET archived = 1`).run();
    const cfg = { ...CLEANUP_CFG, export_dir: out };
    let geschrieben = 0;
    const exporter = makeFileExporter(out, undefined, () => {
      // Dieselbe Pruefung, die `runInboxCleanup` verdrahtet.
      const ok = resolveExportDir(cfg, 'm6') === out;
      if (ok && geschrieben === 0) geschrieben = 1;
      return ok;
    });
    const wrapped = (month: string, rows: never[], states: never[]): string => {
      const file = exporter(month, rows, states);
      rmSync(marker); // nach dem ERSTEN Monat ist das Ziel weg
      return file;
    };
    const r = inbox.maintenance({
      apply: true,
      ephemeralGraceMs: 0,
      readArchiveMs: 0,
      houseArchiveMs: 0,
      exportAfterMs: 365 * DAY,
      exporter: wrapped as unknown as Parameters<typeof inbox.maintenance>[0]['exporter'],
    });
    expect(r.exported_files).toHaveLength(1); // genau ein Monat ausgelagert
    expect(existsSync(String(r.exported_files[0]?.file))).toBe(true);
    expect(r.export_skipped).toMatch(/nicht mehr erreichbar/);
    const remaining = ['m1', 'm2'].filter((id) => inbox.findByMessageId(id) !== undefined);
    expect(remaining).toHaveLength(1); // der zweite Monat bleibt in der DB
  });

  it('ohne Exportziel meldet ein Lauf ohne Kandidaten kein export_skipped', () => {
    put('frisch', null, 1, false);
    const r = runInboxCleanup(
      { inbox, config: CLEANUP_CFG, hostname: 'm6', exportDir: null, audit: () => undefined },
      true,
    );
    expect(r.export_skipped).toBeNull();
  });

  it('ohne Exportziel meldet ein Lauf MIT Kandidaten export_skipped und zaehlt sie nicht als bewegt', () => {
    put('uralt', null, 900, true);
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    raw.db.prepare(`UPDATE messages SET archived = 1 WHERE message_id = 'uralt'`).run();
    const audit: string[] = [];
    const r = runInboxCleanup(
      { inbox, config: CLEANUP_CFG, hostname: 'm6', exportDir: null, audit: (d) => audit.push(d) },
      true,
    );
    expect(r.export_skipped).toMatch(/kein Exportziel/);
    expect(r.steps.some((st) => st.step === 'export_archive' && st.count > 0)).toBe(true);
    // Die Summenzeile darf den nicht ausgelagerten Satz nicht als bewegt fuehren.
    expect(audit[0]).toMatch(/0 Nachricht\(en\)/);
    expect(audit.some((a) => a.startsWith('export_archive '))).toBe(false);
    expect(inbox.findByMessageId('uralt')).toBeDefined(); // nichts entfernt
  });
});

// ---------------------------------------------------------------- Runde 4
describe('CR #375 Runde 4 — abgelehnte Zustellung ist nicht gesendet', () => {
  let tmp: string;
  let inbox: AgentInbox;
  let server: FastifyInstance;
  const sent: string[] = [];

  beforeEach(async () => {
    sent.length = 0;
    tmp = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-send-'));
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
      onSent: (id: string) => sent.push(id),
      agentRegistry: {
        list: () => [
          { instanceId: 'codex', agentType: 'claude-code' },
          { instanceId: 'claude-code-1fce80b4', agentType: 'claude-code' },
          { instanceId: 'gemini-abcdef12', agentType: 'gemini-cli' },
        ],
      },
    } as unknown as Parameters<typeof registerInboxApi>[1]);
    await server.ready();
  });
  afterEach(async () => {
    await server.close();
    inbox.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('eine Zieladresse mit reserviertem Postfach wird mit 400 abgewiesen, nicht als sent quittiert', async () => {
    for (const inst of ['haus', '..', '.geheim']) {
      const res = await server.inject({
        method: 'POST',
        url: '/api/inbox/send',
        remoteAddress: '127.0.0.1',
        payload: { to: `${NODE}/instance/${inst}`, body: 'x' },
      });
      expect(res.statusCode, inst).toBe(400);
      expect(res.json(), inst).toMatchObject({ error: expect.stringContaining('invalid mailbox name') });
    }
    // Weder Audit-Haken noch Inbox-Zeile.
    expect(sent).toEqual([]);
    expect(inbox.list()).toEqual([]);
  });

  it('Broadcast /instance/* bleibt von der neuen Pruefung ausgenommen', async () => {
    // `*` ist kein gültiger Postfachname — die Ausnahme muss greifen, sonst wäre der
    // Rundruf an alle Postfächer eines Rechners mit Runde 4 kaputtgegangen.
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: `${NODE}/instance/*`, body: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ delivery: 'broadcast' });
    // Beide registrierten Postfaecher haben die Nachricht bekommen.
    expect(inbox.list({ forInstance: 'codex' })).toHaveLength(1);
    expect(inbox.list({ forInstance: 'claude-code-1fce80b4' })).toHaveLength(1);
  });

  it('der Rundruf an einen Agententyp erreicht nur dessen Postfaecher', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: `${NODE}/instance/*`, body: 'x' },
    });
    expect(res.statusCode).toBe(200);
    // `gemini-abcdef12` ist ein anderer Agententyp und bekommt nichts.
    expect(inbox.list({ forInstance: 'gemini-abcdef12' })).toHaveLength(0);
  });

  it('der typoffene Rundruf agent/*/instance/* erreicht alle Agententypen', async () => {
    // CR #375 Runde 6: Runde 5 schnitt nur `/instance/*` ab — `agent/*` blieb stehen und
    // scheiterte weiter an der URI-Pruefung.
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: `${NODE.replace('/agent/claude-code', '/agent/*')}/instance/*`, body: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(inbox.list({ forInstance: 'gemini-abcdef12' })).toHaveLength(1);
    expect(inbox.list({ forInstance: 'codex' })).toHaveLength(1);
    // CR #375 Runde 7: die gespeicherte Zieladresse traegt den Agententyp der Instanz, nicht `*`.
    expect(inbox.list({ forInstance: 'gemini-abcdef12' })[0]?.to_agent).toContain('/agent/gemini-cli');
    expect(inbox.list({ forInstance: 'gemini-abcdef12' })[0]?.to_agent).not.toContain('*');
  });

  it('der Rundruf meldet je Postfach den tatsaechlichen store()-Ausgang', async () => {
    // CR #375 Runde 6: die Zustellliste war bis Runde 5 pauschal 'delivered'.
    const spy = vi.spyOn(inbox, 'store').mockReturnValue({ status: 'rejected', reason: 'Testgrund' });
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: `${NODE}/instance/*`, body: 'x' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { fanout: Array<{ instance_id: string; status: string }> };
    expect(body.fanout.length).toBeGreaterThan(0);
    expect(body.fanout.every((f) => f.status === 'rejected')).toBe(true);
    spy.mockRestore();
  });

  it('ein Rundruf an einen anderen Agententyp erreicht nur dessen Postfaecher', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: `${NODE.replace('/agent/claude-code', '/agent/gemini-cli')}/instance/*`, body: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(inbox.list({ forInstance: 'gemini-abcdef12' })).toHaveLength(1);
    expect(inbox.list({ forInstance: 'codex' })).toHaveLength(0);
    expect(inbox.list({ forInstance: 'claude-code-1fce80b4' })).toHaveLength(0);
  });

  it('ein Rundruf an einen fremden Rechner wird abgewiesen, nicht lokal zugestellt', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: 'spiffe://thinklocal/host/aaaabbbbccccdddd/agent/claude-code/instance/*', body: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'broadcast targets only this node' });
    expect(inbox.list({ forInstance: 'codex' })).toHaveLength(0);
  });

  it('lehnt die Inbox die Nachricht selbst ab, ist die Antwort 400 und kein sent', async () => {
    // Vorpruefung passieren lassen, Ablehnung erst in store() — genau der Pfad, den Runde 3
    // eingefuehrt und Runde 4 als "trotzdem sent" aufgedeckt hat.
    const spy = vi
      .spyOn(inbox, 'store')
      .mockReturnValue({ status: 'rejected', reason: 'invalid mailbox name in target URI: haus' });
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: `${NODE}/instance/codex`, body: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'message rejected by inbox',
      reason: expect.stringContaining('invalid'),
    });
    expect(sent).toEqual([]); // kein AGENT_MESSAGE_TX fuer eine verworfene Nachricht
    spy.mockRestore();
  });

  it('ein gültiges Postfach in der Zieladresse geht weiter durch', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbox/send',
      remoteAddress: '127.0.0.1',
      payload: { to: `${NODE}/instance/codex`, body: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'sent', inbox_status: 'delivered' });
    expect(sent).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- Runde 3
describe('CR #375 Runde 3 — Auslagern vor dem Archivieren', () => {
  let dir: string;
  let inbox: AgentInbox;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-order-'));
    inbox = new AgentInbox(dir);
  });
  afterEach(() => {
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('frisch archivierte Post wird nicht im selben Lauf ausgelagert und geloescht', () => {
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: 'alt2',
      to: addr(null),
      body: 'x',
      sent_at: new Date().toISOString(),
    });
    const now = Date.now();
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    // 800 Tage alt und gelesen: Schritt C archiviert sie, Schritt A wuerde sie auslagern.
    raw.db
      .prepare(`UPDATE messages SET received_at = ?, read_at = ? WHERE message_id = 'alt2'`)
      .run(new Date(now - 800 * DAY).toISOString(), new Date(now - 800 * DAY).toISOString());

    const exported: string[] = [];
    const opts = {
      apply: true,
      now,
      ephemeralGraceMs: DAY,
      readArchiveMs: 30 * DAY,
      houseArchiveMs: 90 * DAY,
      exportAfterMs: 365 * DAY,
      exporter: (month: string) => {
        exported.push(month);
        return join(dir, `${month}.jsonl.gz`);
      },
    };

    // Lauf 1: archiviert, aber NICHT ausgelagert — genau das hatte die Vorschau auch gesagt.
    const first = inbox.maintenance(opts);
    expect(exported).toEqual([]);
    expect(first.exported_files).toEqual([]);
    expect(inbox.findByMessageId('alt2')?.archived).toBe(1);

    // Lauf 2: jetzt ist sie archiviert vorgefunden und wird ausgelagert.
    const second = inbox.maintenance(opts);
    expect(exported).toHaveLength(1);
    expect(second.exported_files).toHaveLength(1);
    expect(inbox.findByMessageId('alt2')).toBeUndefined();
  });

  it('Vorschau und Ausfuehrung nennen dieselben Exportkandidaten', () => {
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: 'alt3',
      to: addr(null),
      body: 'x',
      sent_at: new Date().toISOString(),
    });
    const now = Date.now();
    const raw = inbox as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } };
    raw.db
      .prepare(`UPDATE messages SET received_at = ?, read_at = ? WHERE message_id = 'alt3'`)
      .run(new Date(now - 800 * DAY).toISOString(), new Date(now - 800 * DAY).toISOString());
    // CR #375 Runde 5: ein gemischter Fall — `alt4` ist schon archiviert und damit ein echter
    // Exportkandidat. Vorher verglich der Test nur [] mit [] und haette die Umstellung der
    // Schrittfolge gar nicht bemerkt.
    inbox.store('spiffe://thinklocal/node/peer', {
      message_id: 'alt4',
      to: addr(null),
      body: 'x',
      sent_at: new Date().toISOString(),
    });
    raw.db
      .prepare(`UPDATE messages SET received_at = ?, read_at = ?, archived = 1 WHERE message_id = 'alt4'`)
      .run(new Date(now - 900 * DAY).toISOString(), new Date(now - 900 * DAY).toISOString());
    const base = {
      now,
      ephemeralGraceMs: DAY,
      readArchiveMs: 30 * DAY,
      houseArchiveMs: 90 * DAY,
      exportAfterMs: 365 * DAY,
      exporter: (month: string) => join(dir, `${month}.jsonl.gz`),
    };
    const preview = inbox.maintenance({ ...base, apply: false });
    const applied = inbox.maintenance({ ...base, apply: true });
    const counts = (r: typeof preview) => r.steps.filter((x) => x.step === 'export_archive').map((x) => x.count);
    expect(counts(preview)).toEqual([1]); // nur alt4, nicht die im selben Lauf archivierte alt3
    expect(counts(applied)).toEqual(counts(preview));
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

  it('eine Zieladresse mit ungültiger Instanz wird abgelehnt statt unerreichbar gespeichert', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tlmcp-cr375-store-'));
    const inbox = new AgentInbox(tmp);
    try {
      for (const [id, inst] of [
        ['s1', 'haus'],
        ['s2', '..'],
        ['s3', '.x'],
      ] as const) {
        const r = inbox.store('spiffe://thinklocal/node/peer', {
          message_id: id,
          to: `spiffe://thinklocal/host/218737f01e9140b2/agent/claude-code/instance/${inst}`,
          body: 'x',
          sent_at: new Date().toISOString(),
        });
        // Runde 3: ablehnen, nicht still in den Hausbriefkasten umleiten — der Absender
        // bekam sonst ein `delivered` fuer eine Nachricht, die fuer alle sichtbar wurde.
        expect(r.status, inst).toBe('rejected');
        expect(r.reason, inst).toMatch(/invalid mailbox name/);
        expect(inbox.findByMessageId(id), inst).toBeUndefined();
      }
      expect(inbox.list({ forInstance: 'codex' })).toEqual([]);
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
