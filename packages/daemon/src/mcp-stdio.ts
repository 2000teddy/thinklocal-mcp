#!/usr/bin/env node
// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * mcp-stdio.ts — Standalone MCP-Server-Einstiegspunkt fuer stdio-Transport
 *
 * Wird von AI-Agents (Claude Code, Codex) als MCP-Server gestartet:
 *
 *   npx tsx packages/daemon/src/mcp-stdio.ts
 *
 * Verbindet sich mit dem laufenden Daemon ueber die REST-API
 * und stellt Mesh-Funktionen als MCP-Tools bereit.
 *
 * Konfiguration via Env:
 *   TLMCP_DAEMON_URL=http://localhost:9440   (local-Modus)
 *   TLMCP_DAEMON_URL=https://localhost:9440  (lan-Modus)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { systemHealth, systemProcesses, systemNetwork, systemDisk } from './builtin-skills/system-monitor.js';
import { influxdbQuery, influxdbDatabases, influxdbMeasurements, influxdbWrite } from './builtin-skills/influxdb.js';
import {
  getDefaultDataDir,
  requestDaemonJson,
  requestDaemon,
  __resetDaemonClientCache,
} from './local-daemon-client.js';
import {
  formatRegisterOutcome,
  formatUnregisterOutcome,
  type DaemonCallOutcome,
} from './agent-register-format.js';
import {
  buildToolsListRpc,
  buildToolsCallRpc,
  callMcpProxy,
  extractSharedMcpServers,
  type McpProxyRequester,
} from './mcp-proxy-client.js';
import { parseRuntimeMode } from './runtime-mode.js';
import { chooseTargetAgent, type PeerLoad, type PeerEntry } from './peer-selection.js';
import { startHeartbeat, resolveMailbox, type HeartbeatHandle } from './agent-heartbeat.js';
import { isValidMailboxName } from './spiffe-uri.js';

const DATA_DIR = process.env['TLMCP_DATA_DIR'] ?? getDefaultDataDir();
const DAEMON_PORT = Number(process.env['TLMCP_PORT'] ?? '9440');
const RUNTIME_MODE = parseRuntimeMode(process.env['TLMCP_RUNTIME_MODE'] ?? 'local');
const DAEMON_URL = process.env['TLMCP_DAEMON_URL']
  ?? (RUNTIME_MODE === 'lan' ? `https://localhost:${DAEMON_PORT}` : `http://localhost:${DAEMON_PORT}`);

// ADR-005a: Agententyp und fester, lesbarer Postfachname dieser Instanz.
// Der Postfachname ist zugleich die instance_id in der Agent-Registry. Er bleibt über
// Neustarts gleich (`codex`, `claude-code`, `hermes`, `administrator`, `claude-hausmusik`),
// damit Post an einen gerade nicht laufenden Agenten liegen bleibt und adressierbar ist.
// Fest mit TLMCP_AGENT_NAME, sonst flüchtig (<typ>-<8 Hex>, Müllsammlung nach Schonfrist).
const MAILBOX_INFO = resolveMailbox(process.env);
const AGENT_TYPE = MAILBOX_INFO.agentType;
const MAILBOX = MAILBOX_INFO.name;
const MAILBOX_KIND = MAILBOX_INFO.kind;
const INSTANCE_ID = MAILBOX;
let heartbeatHandle: HeartbeatHandle | null = null;

async function fetchDaemon(path: string): Promise<unknown> {
  return requestDaemonJson(path, { baseUrl: DAEMON_URL, dataDir: DATA_DIR });
}

/**
 * ADR-020 Phase 1.1 Bug-Report #2:
 * Baut die URL fuer Cross-Node-Skill-Execution. Remote-Peers im Mesh laufen
 * grundsaetzlich mit mTLS+HTTPS — der lokale RUNTIME_MODE der mcp-stdio-
 * Subprocess darf das nicht beeinflussen. Frueher war das Protokoll an
 * `RUNTIME_MODE === 'lan' ? 'https' : 'http'` gekoppelt, was bei
 * subprocess-environments ohne TLMCP_RUNTIME_MODE in HTTP gegen einen
 * HTTPS-Port resultierte ("Parse Error: Expected HTTP/, RTSP/ or ICE/").
 *
 * Exportiert fuer Unit-Tests.
 */
export function buildRemotePeerUrl(host: string, port: number): string {
  return `https://${host}:${port}`;
}

async function postDaemon(path: string, body: unknown): Promise<unknown> {
  return requestDaemonJson(path, {
    baseUrl: DAEMON_URL,
    body,
    dataDir: DATA_DIR,
    method: 'POST',
  });
}

const server = new McpServer({
  name: 'thinklocal-mcp',
  version: '0.15.0',
});

// --- Tools ---

server.tool(
  'discover_peers',
  'Listet alle verbundenen Peers (Rechner) im lokalen Mesh auf, je Rechner mit den Agenten-Postfaechern (agent_card.capabilities.mailboxes: codex, claude-code, hermes, …). Zusaetzlich: eigenes Postfach (self) und die Postfaecher dieses Rechners (local_mailboxes). Adressieren: send_message_to_peer mit to=<agent_id des Rechners> und to_agent=<Postfachname>.',
  {},
  async () => {
    const data = (await fetchDaemon('/api/peers')) as Record<string, unknown>;
    let local: unknown;
    try {
      local = await fetchDaemon('/api/inbox/mailboxes');
    } catch {
      local = null; // aelterer Daemon ohne ADR-005a
    }
    const out = { self: { mailbox: MAILBOX, kind: MAILBOX_KIND, agent_type: AGENT_TYPE }, local_mailboxes: local, ...data };
    return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
  },
);

server.tool(
  'query_capabilities',
  'Sucht nach Faehigkeiten (Skills) im Mesh',
  { skill_id: z.string().optional(), category: z.string().optional() },
  async ({ skill_id, category }) => {
    let path = '/api/capabilities';
    const params: string[] = [];
    if (skill_id) params.push(`skill_id=${encodeURIComponent(skill_id)}`);
    if (category) params.push(`category=${encodeURIComponent(category)}`);
    if (params.length) path += `?${params.join('&')}`;
    const data = await fetchDaemon(path);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool('mesh_status', 'Zeigt den Gesamtstatus des Mesh-Daemons', {}, async () => {
  const data = await fetchDaemon('/api/status');
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

// --- Modell-B MCP-Proxy (v5 Spur 3, T3.4): geteilte MCP-Server des Hubs (z.B. pal,
// unifi) transparent ueber den lokalen Daemon-Proxy (/api/mcp/<server>) aufrufen.
// remote-forward-only: der Daemon routet zum Owner (T3.3). Kein direkter Peer-Kontakt.

/** POST an den lokalen Daemon-Proxy (Low-Level: Status auch bei 501/502/503 durchgereicht). */
const mcpProxyRequester: McpProxyRequester = (path, body) =>
  requestDaemon(path, { baseUrl: DAEMON_URL, dataDir: DATA_DIR, method: 'POST', body });

server.tool(
  'mcp_list_servers',
  'Listet die im Mesh geteilten MCP-Server (z.B. pal, unifi) mit servierendem Node, Health und Beschreibung. Aus diesen Servern kann mit mcp_list_tools/mcp_call_tool gearbeitet werden.',
  {},
  async () => {
    const data = await fetchDaemon('/api/capabilities?category=mcp');
    const servers = extractSharedMcpServers(data);
    return { content: [{ type: 'text' as const, text: JSON.stringify(servers, null, 2) }] };
  },
);

server.tool(
  'mcp_list_tools',
  'Listet die Tools eines geteilten MCP-Servers (JSON-RPC tools/list, transparent ueber den lokalen Daemon-Proxy an den Owner geroutet).',
  { server: z.string().describe('Servername, z.B. "unifi" oder "pal"') },
  async ({ server: mcpServer }) => {
    const res = await callMcpProxy(mcpServer, buildToolsListRpc(), mcpProxyRequester);
    return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
  },
);

server.tool(
  'mcp_call_tool',
  'Ruft ein Tool eines geteilten MCP-Servers auf (JSON-RPC tools/call, transparent ueber den lokalen Daemon-Proxy an den Owner geroutet). Antwort enthaelt den HTTP-Status des Proxy (200 = ok; 501 = local-exec noch deferred; 502/503 = Owner nicht erreichbar).',
  {
    server: z.string().describe('Servername, z.B. "unifi" oder "pal"'),
    name: z.string().describe('Name des aufzurufenden MCP-Tools'),
    args: z.record(z.string(), z.unknown()).optional().describe('Argumente des Tools (JSON-Objekt)'),
  },
  async ({ server: mcpServer, name, args }) => {
    const res = await callMcpProxy(mcpServer, buildToolsCallRpc(name, args), mcpProxyRequester);
    return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
  },
);

// --- Agent-to-Agent Messaging ---

server.tool(
  'send_message_to_peer',
  'Sendet eine direkte Nachricht an einen Agenten im Mesh. `to` ist die SPIFFE-URI des Ziel-Rechners (agent_id aus discover_peers), `to_agent` das Postfach des Agenten dort (z.B. codex, claude-code, hermes, administrator). Ohne to_agent landet die Nachricht im Hausbriefkasten des Rechners (sehen alle Agenten dort). Fuer den eigenen Rechner die eigene agent_id verwenden. Antworten gehen an from_instance der empfangenen Nachricht. Body als String — fuer JSON-Inhalt JSON.stringify() vorher anwenden.',
  {
    to: z.string().describe('SPIFFE-URI des Ziel-Rechners (agent_id aus discover_peers) oder vollstaendige Postfach-Adresse .../instance/<name>'),
    to_agent: z
      .string()
      // CR #375 Runde 2: deckungsgleich mit der REST-Pruefung (reservierte und Punktnamen).
      .refine(isValidMailboxName, 'ungueltiger Postfachname')
      .optional()
      .describe('Postfach des Ziel-Agenten auf diesem Rechner, z.B. "codex", "hermes", "administrator"'),
    body: z.string().describe('Nachrichteninhalt als String (JSON.stringify wenn strukturiert)'),
    subject: z.string().max(200).optional().describe('Optionaler Betreff (max 200 Zeichen)'),
    in_reply_to: z.string().optional().describe('message_id einer vorherigen Nachricht (fuer Reply)'),
  },
  async ({ to, to_agent, body, subject, in_reply_to }) => {
    const data = await postDaemon('/api/inbox/send', {
      to,
      ...(to_agent ? { to_agent } : {}),
      from_agent: MAILBOX,
      body,
      subject,
      in_reply_to,
    });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'read_inbox',
  'Liest das EIGENE Postfach (Postfachname siehe my_mailbox) plus den Hausbriefkasten des Rechners (mailbox="haus": Post an den Rechner allgemein und Altbestand). Post an andere Agenten (z.B. codex) erscheint nicht. Gelesen-Status gilt je Postfach. Optionale Filter: nur ungelesene, Absender, Limit, archivierte.',
  {
    unread_only: z.boolean().optional().describe('Nur ungelesene Nachrichten'),
    from: z.string().optional().describe('Filter: nur von dieser SPIFFE-URI'),
    limit: z.number().int().min(1).max(500).optional().describe('Max Anzahl (default 50)'),
    include_archived: z.boolean().optional().describe('Auch archivierte einbeziehen'),
    include_house: z
      .boolean()
      .optional()
      .describe('Hausbriefkasten mitlesen (default true); false = nur direkt an mich adressierte Post'),
    all_mailboxes: z
      .boolean()
      .optional()
      .describe('Diagnose: Gesamtsicht aller Postfaecher dieses Rechners. Gelesen/archiviert zeigt fuer Hauspost den Stand des Altclient-Postfachs, nicht den eines echten Agenten (nur lesen, nicht fremde Post als gelesen markieren)'),
  },
  async ({ unread_only, from, limit, include_archived, include_house, all_mailboxes }) => {
    const params: string[] = [];
    if (!all_mailboxes) {
      params.push(`for_instance=${encodeURIComponent(MAILBOX)}`);
      if (include_house === false) params.push('include_legacy=false');
    }
    if (unread_only) params.push('unread=true');
    if (from) params.push(`from=${encodeURIComponent(from)}`);
    if (limit !== undefined) params.push(`limit=${limit}`);
    if (include_archived) params.push('include_archived=true');
    const path = '/api/inbox' + (params.length ? `?${params.join('&')}` : '');
    const data = (await fetchDaemon(path)) as Record<string, unknown>;
    const out = { my_mailbox: MAILBOX, view: all_mailboxes ? 'all_mailboxes' : include_house === false ? 'own' : 'own+house', ...data };
    return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
  },
);

server.tool(
  'mark_message_read',
  'Markiert eine Nachricht als gelesen — nur eigene Post; Hausbriefkasten-Post nur fuer das eigene Postfach (andere Agenten sehen sie weiter ungelesen). Fremd adressierte Post wird mit 403 abgelehnt.',
  { message_id: z.string().describe('UUID der Nachricht aus read_inbox') },
  async ({ message_id }) => {
    const data = await postDaemon('/api/inbox/mark-read', { message_id, for_instance: MAILBOX });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'archive_message',
  'Archiviert eine Nachricht (soft delete — bleibt im Audit-Log). Nur eigene Post; Hausbriefkasten-Post nur fuer das eigene Postfach.',
  { message_id: z.string() },
  async ({ message_id }) => {
    const data = await postDaemon('/api/inbox/archive', { message_id, for_instance: MAILBOX });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'unread_messages_count',
  'Zaehlt ungelesene Nachrichten im eigenen Postfach inkl. Hausbriefkasten. Optional gefiltert nach Absender.',
  { from: z.string().optional() },
  async ({ from }) => {
    const params = [`for_instance=${encodeURIComponent(MAILBOX)}`];
    if (from) params.push(`from=${encodeURIComponent(from)}`);
    const data = (await fetchDaemon(`/api/inbox/unread?${params.join('&')}`)) as Record<string, unknown>;
    return { content: [{ type: 'text' as const, text: JSON.stringify({ my_mailbox: MAILBOX, ...data }, null, 2) }] };
  },
);

server.tool(
  'inbox_cleanup',
  'Muell leeren in den Postfaechern dieses Rechners: verwaiste fluechtige Postfaecher aufloesen (ungelesene Post -> Hausbriefkasten), gelesene Post nach Frist archivieren, lange ungelesene Hausbriefkasten-Post archivieren, altes Archiv monatsweise aufs NAS auslagern. OHNE apply=true nur Vorschau mit Anzahl und Groesse je Postfach. Jede Ausfuehrung steht im Audit-Log.',
  { apply: z.boolean().optional().describe('true = wirklich ausfuehren; Standard: nur Vorschau') },
  async ({ apply }) => {
    const data = await postDaemon('/api/inbox/cleanup', { apply: apply === true });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool('list_tasks', 'Listet alle Tasks im Mesh', { state: z.string().optional() }, async ({ state }) => {
  const path = state ? `/api/tasks?state=${encodeURIComponent(state)}` : '/api/tasks';
  const data = await fetchDaemon(path);
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

server.tool(
  'list_credentials',
  'Listet Vault-Credentials (ohne Werte)',
  { category: z.string().optional() },
  async ({ category }) => {
    const path = category ? `/api/vault/credentials?category=${encodeURIComponent(category)}` : '/api/vault/credentials';
    const data = await fetchDaemon(path);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'store_credential',
  'Speichert ein Credential im Vault (verschluesselt)',
  {
    name: z.string().describe('Name des Credentials'),
    value: z.string().describe('Wert (wird verschluesselt gespeichert)'),
    category: z.string().optional(),
    ttl_hours: z.number().optional().describe('Gueltigkeitsdauer in Stunden'),
  },
  async ({ name, value, category, ttl_hours }) => {
    const data = await postDaemon('/api/vault/credentials', { name, value, category, ttl_hours });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool('get_audit_log', 'Zeigt die letzten Audit-Events', { limit: z.number().optional() }, async ({ limit }) => {
  const data = await fetchDaemon(`/api/audit?limit=${limit ?? 20}`);
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

server.tool('start_pairing', 'Startet Peer-Pairing und generiert eine PIN', {}, async () => {
  const data = await postDaemon('/pairing/start', {});
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

// --- Token Onboarding (ADR-016 Phase 3) ---

server.tool(
  'token_create',
  'Erstellt ein Onboarding-Token fuer neue Nodes. Der Token ist einmal verwendbar und zeitlich begrenzt.',
  {
    name: z.string().describe('Menschenlesbarer Name (z.B. "influxdb-node", max 64 Zeichen)'),
    ttl_hours: z.number().min(0.083).max(168).optional().describe('Gueltigkeitsdauer in Stunden (default: 24, max: 168 = 7 Tage)'),
  },
  async ({ name, ttl_hours }) => {
    const data = await postDaemon('/api/token/create', { name, ttl_hours });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'token_list',
  'Listet alle Onboarding-Tokens auf (ohne Klartext-Token). Zeigt ID, Name, Status, Erstellungs- und Ablaufdatum.',
  {},
  async () => {
    const data = await fetchDaemon('/api/token/list');
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

// --- Cross-Machine Skill Execution ---

server.tool(
  'execute_remote_skill',
  'Fuehrt einen Skill auf einem Remote-Peer im Mesh aus. Findet automatisch den besten Peer fuer den Skill.',
  {
    skill_id: z.string().describe('Skill-ID (z.B. "system.health", "influxdb.read")'),
    input: z.record(z.string(), z.unknown()).optional().describe('Eingabedaten fuer den Skill'),
    target_agent: z.string().optional().describe('Optional: bestimmter Agent (SPIFFE-URI). Wenn leer, wird automatisch ein Peer gewaehlt.'),
  },
  async ({ skill_id, input, target_agent }) => {
    // 1. Passenden Peer finden — suche nach exaktem Match oder Skill-Manifest das den Sub-Skill enthaelt
    // z.B. "system.health" ist ein Sub-Skill von "system-monitor"
    const capsData = await fetchDaemon('/api/capabilities') as { capabilities: Array<{ skill_id: string; agent_id: string; health: string }> };

    // Erst exakter Match, dann Prefix-Match (system.health → system-monitor weil system-monitor Tools system.* hat)
    let candidates = capsData.capabilities.filter(
      (c) => c.skill_id === skill_id && c.health === 'healthy',
    );

    // Fallback: Suche nach Manifest das den Sub-Skill enthalten koennte
    // z.B. skill_id "system.health" → suche "system-monitor" (gleicher Prefix "system")
    if (candidates.length === 0) {
      const prefix = skill_id.split('.')[0];
      candidates = capsData.capabilities.filter(
        (c) => c.skill_id.startsWith(prefix) && c.health === 'healthy',
      );
    }

    if (candidates.length === 0) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: `Kein Peer mit Skill '${skill_id}' gefunden. Verfuegbar: ${capsData.capabilities.map(c => c.skill_id).join(', ')}` }) }] };
    }

    // 2. Peer-Daten (Endpoint + Resource-Last) vorab holen — fuer die least-loaded-Auswahl.
    const peersData = await fetchDaemon('/api/peers') as {
      peers: Array<{
        agent_id: string;
        host: string;
        port: number;
        agent_card?: { resources?: PeerLoad | null } | null;
      }>;
    };

    // Ziel waehlen: explizit (target_agent) ODER least-loaded unter den faehigen
    // Kandidaten (T2.4-Folge). Der lokale Knoten steht nicht in /api/peers, daher
    // seine eigenen Resource-Attribute aus /api/status holen und als synthetischen
    // Eintrag mitkonkurrieren lassen — so waehlt least-loaded lokal, wenn lokal am
    // wenigsten ausgelastet (spart den Hop). FAIL-OPEN: ohne Resource-Daten → erster
    // Kandidat (chooseTargetAgent/pickLeastLoaded). Die gesamte Entscheidung ist in der
    // reinen, getesteten chooseTargetAgent gekapselt.
    let self: PeerEntry | null = null;
    if (!target_agent) {
      try {
        const status = await fetchDaemon('/api/status') as {
          agent_id?: string;
          resources?: Partial<PeerLoad> | null;
        };
        if (status.agent_id) {
          self = { agent_id: status.agent_id, agent_card: { resources: status.resources } };
        }
      } catch {
        // fail-open: ohne Self-Status bleibt es bei den Peer-Daten (bisheriges Verhalten).
      }
    }
    const sel = chooseTargetAgent(candidates.map((c) => c.agent_id), peersData.peers, self, target_agent);
    const target = sel ? candidates.find((c) => c.agent_id === sel.agentId) : undefined;

    if (!target) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: `Agent '${target_agent}' hat Skill '${skill_id}' nicht` }) }] };
    }

    const peer = peersData.peers.find((p) => p.agent_id === target.agent_id);

    if (!peer) {
      // Lokaler Skill — direkt ausfuehren via Daemon-API
      const taskData = await postDaemon('/api/tasks/execute', { skill_id, input: input ?? {} });
      return { content: [{ type: 'text' as const, text: JSON.stringify(taskData, null, 2) }] };
    }

    // 3. Remote-Skill ausfuehren via Peer-API.
    //
    // SECURITY (Codex-Bugreport 2026-04-08): frueher wurde hier ein plain
    // `http://<peer>/api/tasks/execute` gebaut und via global `fetch` ohne
    // mTLS-Dispatcher aufgerufen. Im LAN-Modus laeuft der Peer aber mit
    // HTTPS+mTLS — Resultat war ein kryptisches "Empty reply from server"
    // bzw. TLS-Read-Fehler, und die Cross-Node-Skill-Execution war effektiv
    // kaputt.
    //
    // Bug-Fix 2026-05-19 (ADR-020 Phase 1.1 Bug-Report #2): Frueher wurde
    // `peerProto` aus dem lokalen `RUNTIME_MODE` abgeleitet (`'lan' ? 'https'
    //  : 'http'`). Wenn die mcp-stdio-Subprocess-Umgebung kein
    // TLMCP_RUNTIME_MODE gesetzt hatte (haeufig bei Linux-Hosts, siehe
    // iobroker), war RUNTIME_MODE='local' → peerProto='http' → der Client
    // schickte HTTP-Bytes an HTTPS-only Peer-Port 9440 → "Parse Error:
    // Expected HTTP/, RTSP/ or ICE/". Remote-Peers im Mesh laufen
    // grundsaetzlich mit mTLS+HTTPS (production-Config). Daher: immer HTTPS
    // fuer Remote-Peers, unabhaengig vom lokalen RUNTIME_MODE.
    //
    // requestDaemonJson laedt automatisch das volle Mesh-Trust-Bundle (eigene
    // Mesh-CA + alle Peer-CAs aus paired-peers.json) plus das eigene
    // node.crt/key als Client-Cert — exakt was fuer mTLS gegen einen
    // gepairten Peer benoetigt wird.
    try {
      const peerUrl = buildRemotePeerUrl(peer.host, peer.port);

      const data = await requestDaemonJson('/api/tasks/execute', {
        baseUrl: peerUrl,
        body: { skill_id, input: input ?? {} },
        dataDir: DATA_DIR,
        method: 'POST',
        timeoutMs: 30_000,
      });

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            executed_on: { agent_id: target.agent_id, host: peer.host, port: peer.port },
            skill_id,
            result: data,
          }, null, 2),
        }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: `Verbindung zu ${peer.host}:${peer.port} fehlgeschlagen: ${msg}` }) }] };
    }
  },
);

// --- Builtin Skills ---

server.tool('system_health', 'System-Monitoring: CPU, RAM, Disk, OS-Info und Uptime', {}, async () => {
  const data = await systemHealth();
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

server.tool(
  'system_processes',
  'Top-Prozesse sortiert nach CPU-Nutzung',
  { limit: z.number().optional().describe('Anzahl Prozesse (Default: 10)') },
  async ({ limit }) => {
    const data = await systemProcesses(limit ?? 10);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool('system_network', 'Netzwerk-Interfaces und Traffic-Statistiken', {}, async () => {
  const data = await systemNetwork();
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

server.tool('system_disk', 'Dateisystem-Nutzung und Disk-I/O', {}, async () => {
  const data = await systemDisk();
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

// --- InfluxDB Skills ---

server.tool(
  'influxdb_query',
  'Fuehrt eine InfluxQL-Query aus (SELECT, SHOW). Fuer Writes nutze influxdb_write.',
  {
    query: z.string().describe('InfluxQL Query (z.B. "SELECT * FROM cpu WHERE time > now() - 1h")'),
    database: z.string().optional().describe('Datenbank-Name'),
    epoch: z.string().optional().describe('Zeitformat: ns, u, ms, s, m, h (Default: RFC3339)'),
  },
  async ({ query, database, epoch }) => {
    const data = await influxdbQuery(query, database, epoch);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool('influxdb_databases', 'Listet alle InfluxDB-Datenbanken auf', {}, async () => {
  const data = await influxdbDatabases();
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
});

server.tool(
  'influxdb_measurements',
  'Listet alle Measurements einer InfluxDB-Datenbank auf',
  { database: z.string().describe('Datenbank-Name') },
  async ({ database }) => {
    const data = await influxdbMeasurements(database);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'influxdb_write',
  'Schreibt Datenpunkte in InfluxDB (Line Protocol)',
  {
    database: z.string().describe('Ziel-Datenbank'),
    lines: z.string().describe('Datenpunkte im Line Protocol (z.B. "cpu,host=server1 value=0.64")'),
    precision: z.string().optional().describe('Zeitpraezision: ns, u, ms, s, m, h (Default: ns)'),
  },
  async ({ database, lines, precision }) => {
    const data = await influxdbWrite(database, lines, precision);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  },
);

// --- Start ---

/**
 * Install graceful shutdown handlers so a terminating parent (Claude
 * Desktop / Code restart, crash, or explicit kill) does not leave the
 * mcp-stdio tsx subprocess behind as a zombie. Prior to this fix,
 * `ps aux | grep mcp-stdio` regularly showed stale subprocesses older
 * than 19h (see PR #86 live-test follow-up). Destroying the cached
 * HTTPS agent also releases any lingering sockets cleanly.
 */
/**
 * Register this MCP-Stdio instance with the daemon's agent registry.
 * Best-effort: if the daemon is unreachable, we continue anyway.
 */
async function registerWithDaemon(): Promise<number> {
  // A1: Low-Level requestDaemon → HTTP-Status + Body sichtbar. Ein 500 (z.B. der
  // buildInstanceSpiffe-Misconfig) darf NICHT mehr als „daemon unreachable" verschluckt
  // werden; nur ein echter Transport-Fehler ist „unreachable".
  let outcome: DaemonCallOutcome;
  try {
    const res = await requestDaemon('/api/agent/register', {
      baseUrl: DAEMON_URL,
      dataDir: DATA_DIR,
      method: 'POST',
      body: {
        agent_type: AGENT_TYPE,
        instance_id: INSTANCE_ID,
        mailbox_kind: MAILBOX_KIND,
        metadata: { pid: process.pid, started_at: new Date().toISOString() },
      },
    });
    outcome =
      res.status >= 200 && res.status < 300
        ? { kind: 'ok' }
        : { kind: 'http', status: res.status, body: res.body };
    if (outcome.kind === 'ok') {
      try {
        const parsed = JSON.parse(res.body) as { heartbeat_interval_ms?: number };
        if (typeof parsed.heartbeat_interval_ms === 'number') heartbeatIntervalMs = parsed.heartbeat_interval_ms;
      } catch {
        // Antwort ohne JSON → Standardintervall
      }
    }
  } catch (err) {
    outcome = { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  process.stderr.write(`${formatRegisterOutcome(INSTANCE_ID, outcome)}\n`);
  return outcome.kind === 'ok' ? 200 : outcome.kind === 'http' ? outcome.status : 0;
}

/** ADR-005a (B2): vom Daemon mitgeteiltes Heartbeat-Intervall (Default 5 s). */
let heartbeatIntervalMs = 5000;

function startHeartbeatLoop(): void {
  heartbeatHandle = startHeartbeat({
    intervalMs: heartbeatIntervalMs,
    heartbeat: async () =>
      (
        await requestDaemon('/api/agent/heartbeat', {
          baseUrl: DAEMON_URL,
          dataDir: DATA_DIR,
          method: 'POST',
          body: { instance_id: INSTANCE_ID },
        })
      ).status,
    register: async () => registerWithDaemon(),
    onEvent: (event, detail) => {
      // Nur Zustandswechsel loggen, keine Zeile je Takt.
      if (event !== 'heartbeat_error') process.stderr.write(`[mcp-stdio] heartbeat ${event} ${detail ?? ''}\n`);
    },
  });
}

/**
 * Unregister this MCP-Stdio instance from the daemon's agent registry.
 * Best-effort: fire-and-forget with short timeout.
 */
function unregisterFromDaemon(): void {
  try {
    // Fire-and-forget (kein await im 'exit'-Handler). A1: bei non-2xx / Transport-Fehler
    // eine präzise Zeile schreiben statt still zu schlucken.
    requestDaemon('/api/agent/unregister', {
      baseUrl: DAEMON_URL,
      dataDir: DATA_DIR,
      method: 'POST',
      body: {
        agent_type: AGENT_TYPE,
        instance_id: INSTANCE_ID,
      },
    })
      .then((res) => {
        if (res.status < 200 || res.status >= 300) {
          const msg = formatUnregisterOutcome(INSTANCE_ID, { kind: 'http', status: res.status, body: res.body });
          if (msg) process.stderr.write(`${msg}\n`);
        }
      })
      .catch((err) => {
        const msg = formatUnregisterOutcome(INSTANCE_ID, {
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
        if (msg) process.stderr.write(`${msg}\n`);
      });
    process.stderr.write(`[mcp-stdio] unregister sent for ${INSTANCE_ID}\n`);
  } catch {
    // Ignore — we're shutting down
  }
}

function installShutdownHandlers(): void {
  let shuttingDown = false;
  const handle = (signal: NodeJS.Signals | 'exit'): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      heartbeatHandle?.stop();
      // Unregister from agent registry (best-effort, fire-and-forget)
      unregisterFromDaemon();
      __resetDaemonClientCache();
    } catch (err) {
      // Best-effort — don't block exit on cleanup errors, but surface
      // the reason on stderr so it shows up in the logs.
      // (Gemini-Pro CR finding 2026-04-09, LOW)
      process.stderr.write(
        `[mcp-stdio] shutdown cleanup failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    if (signal !== 'exit') {
      // Exit with 128+signal convention: SIGINT→130, SIGTERM→143, SIGHUP→129.
      // Signals are not a "successful completion", so using exit code 0 would
      // mislead parent supervisors (systemd, launchd, shell scripts).
      // (Gemini-Pro pre-commit finding 2026-04-09, HIGH)
      const signalCode: Record<string, number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
      const code = signalCode[signal] ?? 1;
      // CR Gemini Pro: 50ms too short for unregister HTTPS+mTLS call.
      // 200ms gives the localhost fire-and-forget request a reasonable window.
      setTimeout(() => process.exit(code), 200).unref();
    }
  };
  process.on('SIGTERM', () => handle('SIGTERM'));
  process.on('SIGINT', () => handle('SIGINT'));
  process.on('SIGHUP', () => handle('SIGHUP'));
  process.on('exit', () => handle('exit'));
}

async function main(): Promise<void> {
  installShutdownHandlers();
  // Register with daemon agent-registry (best-effort, non-blocking)
  await registerWithDaemon();
  // ADR-005a (B2): Heartbeat auch dann starten, wenn die Erstregistrierung scheiterte —
  // der erste 404 meldet die Instanz an, sobald der Daemon erreichbar ist.
  startHeartbeatLoop();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`MCP-Server Fehler: ${err}\n`);
  process.exit(1);
});
