// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * ADR-004 Phase 2 — Agent Registry REST Endpoints
 *
 * Exposes the AgentRegistry over a small set of loopback-only REST
 * endpoints so each locally-running agent-instance (Claude Code,
 * Codex, Gemini CLI, …) can announce itself to the daemon and keep
 * its entry alive via heartbeats:
 *
 *   POST /api/agent/register       — initial handshake, returns the
 *                                    canonical SPIFFE URI + heartbeat
 *                                    interval + inbox schema version
 *   POST /api/agent/heartbeat      — refresh lastHeartbeatAt
 *   POST /api/agent/unregister     — clean shutdown (optional; stale
 *                                    sweep catches agents that crash)
 *   GET  /api/agent/instances      — read-only list for debugging + UI
 *
 * SECURITY: all routes are loopback-only (PR #83 pattern). A remote
 * peer calling any of these would be able to impersonate a local
 * agent-instance, which defeats ADR-005's per-agent-inbox isolation.
 *
 * See: docs/architecture/ADR-004-cron-heartbeat.md §"Phase 2"
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { AgentRegistryFullError, type AgentRegistry, type AgentRegistryEntry } from './agent-registry.js';
import type { AuditLog } from './audit.js';
import { parseSpiffeUri, buildInstanceUri, isValidMailboxName, MAILBOX_NAME_REGEX } from './spiffe-uri.js';

export interface AgentApiDeps {
  registry: AgentRegistry;
  audit: AuditLog;
  /** 3-component SPIFFE URI of this daemon (without instance part). */
  daemonSpiffeUri: string;
  /** Current inbox schema version echoed to clients at registration. */
  inboxSchemaVersion: number;
  log?: Logger;
  /**
   * ADR-005a: Postfach als gesehen vermerken (Register in der Inbox-DB, Grundlage der
   * Müllsammlung). Wird bei Registrierung und gedrosselt bei Heartbeats aufgerufen.
   */
  onMailboxSeen?: (mailbox: string, kind: 'fixed' | 'ephemeral', agentType: string) => void;
}

interface RegisterBody {
  agent_type?: string;
  instance_id?: string;
  pid?: number;
  cli_version?: string;
  /** ADR-005a: `fixed` (fester Name, bleibt) oder `ephemeral` (Müllsammlung). Default ephemeral. */
  mailbox_kind?: string;
}

interface HeartbeatBody {
  instance_id?: string;
}

interface UnregisterBody {
  instance_id?: string;
}

function requireLocal(request: FastifyRequest, reply: FastifyReply): boolean {
  const ip = request.ip;
  const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!isLocal) {
    void reply.code(403).send({ error: 'agent API is local-only', remote: ip });
    return false;
  }
  return true;
}

/**
 * Build the 4-component SPIFFE URI from the daemon's 3-component URI
 * and an instance id. We hand this back to the client so it always
 * uses the canonical form as its own identity (forward-compat with
 * ADR-005's per-agent-inbox filter).
 */
/**
 * Build the 4-component SPIFFE URI. Returns `null` on a malformed
 * daemon URI — the REST handler surfaces that as HTTP 500 with a
 * specific error so the operator notices the misconfiguration
 * instead of silently emitting a mangled URI. (Gemini-Pro CR finding
 * 2026-04-09, LOW)
 */
/**
 * Leitet die Instanz-SPIFFE-URI aus der Daemon-Identität ab. Akzeptiert BEIDE
 * Daemon-Grammatiken (ADR-028 D1): kanonisch `node/<PeerID>` (nach dem ADR-022-Flip)
 * **und** Legacy `host/<stableNodeId>/agent/<type>`.
 *
 * **Instanz-URI-Schema (bewusste Entscheidung, konsistent zu ADR-005/ADR-028):**
 * Instanzen leben ausschließlich in der **host-Grammatik** — `parseSpiffeUri` erlaubt
 * für `node/` strikt nur 2 Tokens (`node/<PeerID>`), eine `node/<PeerID>/agent/…`-Form
 * ist absichtlich nicht parsebar. Daher wird der **Node-Identifier** (die PeerID bei
 * kanonischer Identität, sonst die stableNodeId) in den Node-Slot der host-Grammatik
 * gesetzt: `host/<nodeIdentifier>/agent/<type>/instance/<id>`. Das bleibt vollständig
 * parsebar (`getAgentInstance`, `normalizeAgentId`, Inbox-`for_instance`) und kollidiert
 * NICHT mit der Daemon-Identität `node/<PeerID>` (verschiedene Grammatik-Präfixe).
 *
 * `null` nur bei wirklich malformter Daemon-URI (echter Misconfig → 500) oder wenn
 * `agentType`/`instanceId` das erlaubte Zeichenset verletzen (am Handler bereits
 * vorvalidiert → in der Praxis nur die Misconfig-Ursache). Exportiert für Unit-Tests.
 */
export function buildInstanceSpiffe(
  daemonSpiffeUri: string,
  agentType: string,
  instanceId: string,
): string | null {
  let nodeIdentifier: string;
  try {
    const parsed = parseSpiffeUri(daemonSpiffeUri);
    nodeIdentifier = parsed.kind === 'node' ? parsed.nodePeerId : parsed.stableNodeId;
  } catch {
    return null; // malformte Daemon-URI → echter Misconfig
  }
  try {
    return buildInstanceUri(nodeIdentifier, agentType, instanceId);
  } catch {
    return null; // ungültige agentType/instanceId-Zeichen (Handler validiert bereits vor)
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

export function registerAgentApi(server: FastifyInstance, deps: AgentApiDeps): void {
  const { registry, audit, daemonSpiffeUri, inboxSchemaVersion, log, onMailboxSeen } = deps;
  // ADR-005a: Heartbeats nur etwa einmal pro Minute in die DB schreiben.
  const SEEN_THROTTLE_MS = 60_000;
  const lastSeenWrite = new Map<string, number>();
  const kinds = new Map<string, 'fixed' | 'ephemeral'>();
  const markSeen = (instanceId: string, agentType: string, force: boolean): void => {
    if (!onMailboxSeen) return;
    const now = Date.now();
    if (!force && now - (lastSeenWrite.get(instanceId) ?? 0) < SEEN_THROTTLE_MS) return;
    lastSeenWrite.set(instanceId, now);
    try {
      onMailboxSeen(instanceId, kinds.get(instanceId) ?? 'ephemeral', agentType);
    } catch (err) {
      log?.warn({ err, instanceId }, '[agent-api] mailbox seen failed (non-fatal)');
    }
  };

  // Forward stale evictions to the audit log so the operator can see
  // which agent instances disappeared without a clean unregister.
  registry.on((reason, entry) => {
    if (reason === 'stale') {
      audit.append('AGENT_STALE', entry.spiffeUri, entry.instanceId);
    }
    if (reason === 'stale' || reason === 'unregister') {
      lastSeenWrite.delete(entry.instanceId);
      kinds.delete(entry.instanceId);
    }
  });

  server.post('/api/agent/register', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    const body = request.body as RegisterBody | undefined;
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ error: 'missing JSON body' });
    }
    if (!isNonEmptyString(body.agent_type)) {
      return reply.code(400).send({ error: 'agent_type required (string, <=128 chars)' });
    }
    if (!isNonEmptyString(body.instance_id)) {
      return reply.code(400).send({ error: 'instance_id required (string, <=128 chars)' });
    }
    // Reject ids that would break SPIFFE-URI formatting.
    // CR #375 Runde 3: dieselbe Namenspruefung wie die Inbox-Routen. Vorher konnte sich
    // ein REST-Client als `haus` oder mit Punktnamen registrieren; der Name landete in
    // der Registry, in `capabilities.mailboxes` und in `GET /api/inbox/mailboxes`, wurde
    // danach aber von jeder Inbox-Route mit HTTP 400 abgewiesen.
    if (!isValidMailboxName(body.instance_id)) {
      return reply
        .code(400)
        .send({ error: `instance_id must match ${MAILBOX_NAME_REGEX.source} and must not be a reserved name` });
    }
    if (!/^[A-Za-z0-9._-]+$/.test(body.instance_id)) {
      return reply
        .code(400)
        .send({ error: 'instance_id must match [A-Za-z0-9._-]+' });
    }
    if (!/^[A-Za-z0-9._-]+$/.test(body.agent_type)) {
      return reply
        .code(400)
        .send({ error: 'agent_type must match [A-Za-z0-9._-]+' });
    }

    const spiffeUri = buildInstanceSpiffe(daemonSpiffeUri, body.agent_type, body.instance_id);
    if (!spiffeUri) {
      log?.error(
        { daemonSpiffeUri },
        '[agent-api] cannot build instance SPIFFE URI from malformed daemon URI',
      );
      return reply.code(500).send({
        error: 'daemon misconfiguration: cannot derive instance SPIFFE URI',
      });
    }
    const existing = registry.get(body.instance_id);
    if (existing && existing.agentType !== body.agent_type) {
      return reply.code(409).send({
        error: 'instance_id already registered with a different agent_type',
        existing_agent_type: existing.agentType,
      });
    }

    try {
      const entry = registry.register({
        instanceId: body.instance_id,
        agentType: body.agent_type,
        spiffeUri,
        pid: typeof body.pid === 'number' ? body.pid : undefined,
        cliVersion: isNonEmptyString(body.cli_version) ? body.cli_version : undefined,
      });
      audit.append('AGENT_REGISTER', entry.spiffeUri, entry.instanceId);
      kinds.set(entry.instanceId, body.mailbox_kind === 'fixed' ? 'fixed' : 'ephemeral');
      markSeen(entry.instanceId, entry.agentType, true);
      log?.debug({ instanceId: entry.instanceId }, '[agent-api] register');

      return reply.send({
        instance_spiffe_uri: entry.spiffeUri,
        heartbeat_interval_ms: registry.getHeartbeatIntervalMs(),
        inbox_schema_version: inboxSchemaVersion,
      });
    } catch (err) {
      if (err instanceof AgentRegistryFullError) {
        return reply.code(503).send({
          error: 'agent registry is full — retry later',
          max_entries: err.maxEntries,
        });
      }
      throw err;
    }
  });

  server.post('/api/agent/heartbeat', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    const body = request.body as HeartbeatBody | undefined;
    if (!body || !isNonEmptyString(body.instance_id)) {
      return reply.code(400).send({ error: 'instance_id required' });
    }
    // `heartbeat()` returns the entry itself so we can append the
    // audit event in the same tick — no risk of a concurrent sweep
    // evicting the row between update and read.
    const entry = registry.heartbeat(body.instance_id);
    if (!entry) {
      // 404 tells the client "you've been evicted, re-register".
      return reply.code(404).send({ error: 'unknown instance_id — re-register required' });
    }
    audit.append('AGENT_HEARTBEAT', entry.spiffeUri, entry.instanceId);
    markSeen(entry.instanceId, entry.agentType, false);
    return reply.send({ status: 'ok' });
  });

  server.post('/api/agent/unregister', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    const body = request.body as UnregisterBody | undefined;
    if (!body || !isNonEmptyString(body.instance_id)) {
      return reply.code(400).send({ error: 'instance_id required' });
    }
    // Atomic: `unregister` returns the removed entry in the same tick
    // so a concurrent call cannot steal the audit-event window.
    const removed = registry.unregister(body.instance_id);
    if (removed) {
      audit.append('AGENT_UNREGISTER', removed.spiffeUri, removed.instanceId);
    }
    // 200 either way — idempotent semantics.
    return reply.send({ status: 'ok', existed: removed !== undefined });
  });

  server.get('/api/agent/instances', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    const instances = registry.list().map((e: AgentRegistryEntry) => ({
      instance_id: e.instanceId,
      agent_type: e.agentType,
      spiffe_uri: e.spiffeUri,
      pid: e.pid ?? null,
      cli_version: e.cliVersion ?? null,
      registered_at: new Date(e.registeredAt).toISOString(),
      last_heartbeat_at: new Date(e.lastHeartbeatAt).toISOString(),
    }));
    return reply.send({
      count: instances.length,
      heartbeat_interval_ms: registry.getHeartbeatIntervalMs(),
      instances,
    });
  });
}
