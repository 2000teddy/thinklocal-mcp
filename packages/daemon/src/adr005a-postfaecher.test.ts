// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * ADR-005a (14.12.2026) — Postfächer je Agent mit festen Namen.
 *
 * Deckt die Blocker aus dem TH01-Bericht vom 18.11.2026 ab:
 *   B1  Adressierung auf kanonischen (node/<PeerID>) und Legacy-Knoten
 *   B3  Lese-Default: Hausbriefkasten sichtbar, Gelesen-Status je Postfach
 *   B4  mark-read / archive nur für den Empfänger
 * sowie die Abnahme „Nachricht an Codex sieht Claude nicht als ungelesen und umgekehrt".
 * B2 (Heartbeat) steht in agent-heartbeat.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentInbox } from './agent-inbox.js';
import { registerInboxApi, resolveTargetPeer } from './inbox-api.js';
import {
  isAddressedToSelf,
  nodeIdentifierOf,
  buildMailboxUri,
  isValidMailboxName,
} from './spiffe-uri.js';
import type { MeshPeer } from './mesh.js';

const PEER_TH01 = '12D3KooWKZ4zvnnd9mJimkncKatN9F6fQWRHc5ZNY9SMFNBb5Ynb';
const PEER_OTHER = '12D3KooWFTT1qjFmoghngrbXU5h6sYCXascBmUHFK7BLyGuDPbti';
const TH01 = `spiffe://thinklocal/node/${PEER_TH01}`;
const M6_LEGACY = 'spiffe://thinklocal/host/218737f01e9140b2/agent/claude-code';

describe('ADR-005a Adressierung (B1)', () => {
  it('Knoten-Kennung aus kanonischer, Legacy- und Postfach-Adresse', () => {
    expect(nodeIdentifierOf(TH01)).toBe(PEER_TH01);
    expect(nodeIdentifierOf(M6_LEGACY)).toBe('218737f01e9140b2');
    expect(nodeIdentifierOf(`spiffe://thinklocal/host/${PEER_TH01}/agent/hermes/instance/hermes`)).toBe(PEER_TH01);
  });

  it('kanonischer Knoten erkennt Postfach-Adressen in host-Grammatik als eigene', () => {
    const to = buildMailboxUri(TH01, 'hermes');
    expect(to).toBe(`spiffe://thinklocal/host/${PEER_TH01}/agent/hermes/instance/hermes`);
    expect(isAddressedToSelf(to, [TH01])).toBe(true);
    expect(isAddressedToSelf(TH01, [TH01])).toBe(true);
  });

  it('Legacy-Knoten erkennt Post an Codex trotz anderem Agententyp im Pfad', () => {
    const to = buildMailboxUri(M6_LEGACY, 'codex');
    expect(to).toBe('spiffe://thinklocal/host/218737f01e9140b2/agent/codex/instance/codex');
    expect(isAddressedToSelf(to, [M6_LEGACY])).toBe(true);
  });

  it('fremde Knoten und kaputte Adressen werden NIE als eigene akzeptiert (fail-closed)', () => {
    expect(isAddressedToSelf(buildMailboxUri(`spiffe://thinklocal/node/${PEER_OTHER}`, 'codex'), [TH01])).toBe(false);
    expect(isAddressedToSelf('spiffe://thinklocal/host/0000000000000000/agent/codex/instance/codex', [M6_LEGACY])).toBe(false);
    expect(isAddressedToSelf('kaputt', [TH01])).toBe(false);
    expect(isAddressedToSelf(TH01, ['kaputt'])).toBe(false);
  });

  it('Postfachnamen: lesbar, ohne Pfad- oder tmux-Sonderzeichen', () => {
    for (const ok of ['codex', 'claude-code', 'hermes', 'administrator', 'claude-hausmusik', 'mcp-stdio-123']) {
      expect(isValidMailboxName(ok)).toBe(true);
    }
    for (const bad of ['', 'a/b', 'tmux:1', 'x%2', 'a'.repeat(65), '*']) {
      expect(isValidMailboxName(bad)).toBe(false);
    }
    expect(() => buildMailboxUri(TH01, '../x')).toThrow();
  });

  it('resolveTargetPeer findet den kanonischen Peer über die Knoten-Kennung', () => {
    const peer = { agentId: TH01, endpoint: 'https://10.10.10.80:9440', status: 'online' } as unknown as MeshPeer;
    const mesh = {
      getPeer: (id: string) => (id === TH01 ? peer : undefined),
      getOnlinePeers: () => [peer],
    };
    expect(resolveTargetPeer(mesh, buildMailboxUri(TH01, 'hermes'))).toBe(peer);
    expect(resolveTargetPeer(mesh, buildMailboxUri(`spiffe://thinklocal/node/${PEER_OTHER}`, 'x'))).toBeUndefined();
  });
});

async function buildServer(ownId: string, extraOwn: string[] = []) {
  const tmp = mkdtempSync(join(tmpdir(), 'tlmcp-adr005a-'));
  const inbox = new AgentInbox(tmp);
  const mesh = {
    getPeer: () => undefined,
    getOnlinePeers: () => [],
  } as unknown as Parameters<typeof registerInboxApi>[1]['mesh'];
  const server: FastifyInstance = Fastify({ logger: false });
  registerInboxApi(server, {
    inbox,
    mesh,
    ownAgentId: ownId,
    ownInboxUris: [ownId, ...extraOwn],
    ownPublicKeyPem: '-----dummy-----',
    ownPrivateKeyPem: '-----dummy-----',
  });
  await server.ready();
  const send = async (payload: Record<string, unknown>) =>
    server.inject({ method: 'POST', url: '/api/inbox/send', payload, remoteAddress: '127.0.0.1' });
  const read = async (query: string) =>
    (
      await server.inject({ method: 'GET', url: `/api/inbox?${query}`, remoteAddress: '127.0.0.1' })
    ).json() as {
      count: number;
      unread_total: number;
      messages: Array<{ message_id: string; subject: string; mailbox: string; from_instance: string | null; read: boolean }>;
    };
  const post = async (url: string, payload: Record<string, unknown>) =>
    server.inject({ method: 'POST', url, payload, remoteAddress: '127.0.0.1' });
  return {
    server,
    inbox,
    send,
    read,
    post,
    cleanup: async () => {
      await server.close();
      inbox.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe('ADR-005a Abnahme M6: Claude Code und Codex haben getrennte Postfächer', () => {
  let ctx: Awaited<ReturnType<typeof buildServer>>;
  beforeEach(async () => {
    ctx = await buildServer(M6_LEGACY);
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('Post an Codex sieht Claude nicht als ungelesen und umgekehrt', async () => {
    const a = await ctx.send({ to: M6_LEGACY, to_agent: 'codex', from_agent: 'claude-code', body: 'x', subject: 'an Codex' });
    expect(a.statusCode).toBe(200);
    expect(a.json().delivery).toBe('loopback');
    expect(a.json().to).toBe('spiffe://thinklocal/host/218737f01e9140b2/agent/codex/instance/codex');
    await ctx.send({ to: M6_LEGACY, to_agent: 'claude-code', from_agent: 'codex', body: 'y', subject: 'an Claude' });

    const claude = await ctx.read('for_instance=claude-code&unread=true');
    expect(claude.messages.map((m) => m.subject)).toEqual(['an Claude']);
    expect(claude.messages[0]?.from_instance).toBe('codex');
    expect(claude.unread_total).toBe(1);

    const codex = await ctx.read('for_instance=codex&unread=true');
    expect(codex.messages.map((m) => m.subject)).toEqual(['an Codex']);
    expect(codex.messages[0]?.from_instance).toBe('claude-code');
    expect(codex.messages[0]?.mailbox).toBe('codex');
  });

  it('mark-read/archive nur für den Empfänger (B4): fremde Post → 403, Altclient ohne for_instance → 403', async () => {
    const sent = await ctx.send({ to: M6_LEGACY, to_agent: 'codex', body: 'x', subject: 'an Codex' });
    const id = sent.json().message_id as string;

    const foreign = await ctx.post('/api/inbox/mark-read', { message_id: id, for_instance: 'claude-code' });
    expect(foreign.statusCode).toBe(403);
    const legacyClient = await ctx.post('/api/inbox/mark-read', { message_id: id });
    expect(legacyClient.statusCode).toBe(403);
    const foreignArchive = await ctx.post('/api/inbox/archive', { message_id: id, for_instance: 'claude-code' });
    expect(foreignArchive.statusCode).toBe(403);

    // weiterhin ungelesen für Codex
    expect((await ctx.read('for_instance=codex&unread=true')).count).toBe(1);

    const own = await ctx.post('/api/inbox/mark-read', { message_id: id, for_instance: 'codex' });
    expect(own.statusCode).toBe(200);
    expect(own.json().status).toBe('marked_read');
    expect((await ctx.read('for_instance=codex&unread=true')).count).toBe(0);
  });

  it('Hausbriefkasten (B3): alle sehen ihn, Gelesen-Status je Postfach getrennt', async () => {
    const sent = await ctx.send({ to: M6_LEGACY, body: 'z', subject: 'an den Rechner' });
    const id = sent.json().message_id as string;

    expect((await ctx.read('for_instance=claude-code&unread=true')).messages[0]?.mailbox).toBe('haus');
    expect((await ctx.read('for_instance=codex&unread=true')).count).toBe(1);

    const r = await ctx.post('/api/inbox/mark-read', { message_id: id, for_instance: 'claude-code' });
    expect(r.json().status).toBe('marked_read');
    expect((await ctx.read('for_instance=claude-code&unread=true')).count).toBe(0);
    // Codex sieht sie weiter ungelesen — niemand liest anderen Post weg
    expect((await ctx.read('for_instance=codex&unread=true')).count).toBe(1);

    const arch = await ctx.post('/api/inbox/archive', { message_id: id, for_instance: 'codex' });
    expect(arch.json().status).toBe('archived');
    expect((await ctx.read('for_instance=codex')).count).toBe(0);
    expect((await ctx.read('for_instance=claude-code')).count).toBe(1);
    // nur ausblenden mit include_legacy=false
    expect((await ctx.read('for_instance=claude-code&include_legacy=false')).count).toBe(0);
  });

  it('Postfach-Übersicht nennt Agenten mit Post und den Hausbriefkasten', async () => {
    await ctx.send({ to: M6_LEGACY, to_agent: 'codex', body: 'x' });
    await ctx.send({ to: M6_LEGACY, body: 'h' });
    const res = await ctx.server.inject({ method: 'GET', url: '/api/inbox/mailboxes', remoteAddress: '127.0.0.1' });
    const body = res.json() as { mailboxes: Array<{ mailbox: string; unread: number; address: string }>; house: { unread: number } };
    expect(body.mailboxes).toEqual([
      expect.objectContaining({ mailbox: 'codex', unread: 1, address: 'spiffe://thinklocal/host/218737f01e9140b2/agent/codex/instance/codex' }),
    ]);
    expect(body.house.unread).toBe(1);
    const remote = await ctx.server.inject({ method: 'GET', url: '/api/inbox/mailboxes', remoteAddress: '10.10.10.80' });
    expect(remote.statusCode).toBe(403);
  });

  it('ungültige Postfachnamen werden abgewiesen', async () => {
    expect((await ctx.send({ to: M6_LEGACY, to_agent: 'a/b', body: 'x' })).statusCode).toBe(400);
    expect((await ctx.send({ to: M6_LEGACY, from_agent: 'x:y', body: 'x' })).statusCode).toBe(400);
    expect((await ctx.post('/api/inbox/mark-read', { message_id: 'm', for_instance: 'a b' })).statusCode).toBe(400);
  });
});

describe('ADR-005a Abnahme TH01: kanonischer Knoten nimmt Post an benannte Agenten an (B1)', () => {
  it('Postfach-Adresse in host-Grammatik → lokal zugestellt statt 404', async () => {
    const ctx = await buildServer(TH01);
    try {
      const res = await ctx.send({ to: TH01, to_agent: 'hermes', body: 'x', subject: 'an Hermes' });
      expect(res.statusCode).toBe(200);
      expect(res.json().delivery).toBe('loopback');
      const hermes = await ctx.read('for_instance=hermes&include_legacy=false');
      expect(hermes.messages.map((m) => m.subject)).toEqual(['an Hermes']);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('ADR-005a Schema v4', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tlmcp-v4-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('v3 → v4: Zeilen bleiben, früherer globaler Gelesen-Status gilt weiter, Altbestand ist Hausbriefkasten', () => {
    // v3-DB mit einer gelesenen und einer ungelesenen Altzeile erzeugen
    const first = new AgentInbox(dir);
    first.store('spiffe://thinklocal/host/x/agent/y', {
      message_id: 'alt-gelesen',
      to: M6_LEGACY,
      body: 'a',
      sent_at: '2026-11-01T00:00:00.000Z',
    });
    first.store('spiffe://thinklocal/host/x/agent/y', {
      message_id: 'alt-ungelesen',
      to: M6_LEGACY,
      body: 'b',
      sent_at: '2026-11-01T00:00:01.000Z',
    });
    first.close();
    const dbPath = join(dir, 'inbox', 'inbox.db');
    const raw = new Database(dbPath);
    // CR #375: Der GLOBALE Gelesen-Status wird so gesetzt, wie ein echter v3-Daemon ihn
    // gesetzt hat — direkt auf `messages`. `markRead()` ohne Postfach schreibt seit CR #375
    // in den Postfach-Zustand (Altclient-Postfach) und wäre hier kein v3-Zustand mehr.
    raw.prepare("UPDATE messages SET read_at = '2026-11-02T00:00:00.000Z' WHERE message_id = 'alt-gelesen'").run();
    // CR #375 Runde 5: eine ECHTE v3-DB nachstellen — alle v4-Zutaten weg, nicht nur die
    // Zustandstabelle. Vorher blieben `mailboxes`, `from_agent_instance`,
    // `moved_from_instance` und `moved_to_house_at` stehen, sodass der Test nur die
    // Wiederanlage von `message_mailbox_state` prüfte.
    raw.exec('DROP TABLE message_mailbox_state');
    raw.exec('DROP TABLE IF EXISTS mailboxes');
    raw.exec('ALTER TABLE messages DROP COLUMN from_agent_instance');
    raw.exec('ALTER TABLE messages DROP COLUMN moved_from_instance');
    raw.exec('ALTER TABLE messages DROP COLUMN moved_to_house_at');
    raw.pragma('user_version = 3');
    raw.close();

    const inbox = new AgentInbox(dir);
    try {
      const probe = new Database(dbPath, { readonly: true });
      expect(probe.pragma('user_version', { simple: true })).toBe(4);
      // CR #375 Runde 6: die drei v4-Spalten wirklich nachweisen, nicht nur die Version.
      const cols = new Set((probe.pragma('table_info(messages)') as Array<{ name: string }>).map((c) => c.name));
      probe.close();
      for (const col of ['from_agent_instance', 'moved_from_instance', 'moved_to_house_at']) {
        expect(cols.has(col), col).toBe(true);
      }
      const claude = inbox.list({ forInstance: 'claude-code' });
      expect(claude.map((m) => m.message_id).sort()).toEqual(['alt-gelesen', 'alt-ungelesen']);
      expect(inbox.unreadCount({ forInstance: 'claude-code' })).toBe(1);
      expect(inbox.unreadCount({ forInstance: 'codex' })).toBe(1);
      expect(inbox.listMailboxes()).toEqual([expect.objectContaining({ mailbox: null, total: 2, unread: 1 })]);
    } finally {
      inbox.close();
    }
  });

  it('Rückweg: eine v4-DB bleibt für den alten Lesepfad (SELECT * FROM messages) lesbar', () => {
    mkdirSync(join(dir, 'inbox'), { recursive: true });
    const inbox = new AgentInbox(dir);
    inbox.store('spiffe://thinklocal/host/x/agent/y', {
      message_id: 'm1',
      to: `${M6_LEGACY}/instance/codex`,
      from_mailbox: 'hermes',
      body: 'a',
      sent_at: '2026-12-14T00:00:00.000Z',
    });
    inbox.close();
    const raw = new Database(join(dir, 'inbox', 'inbox.db'), { readonly: true });
    const row = raw.prepare('SELECT * FROM messages WHERE message_id = ?').get('m1') as Record<string, unknown>;
    expect(row['to_agent_instance']).toBe('codex');
    expect(row['from_agent_instance']).toBe('hermes');
    raw.close();
  });
});
