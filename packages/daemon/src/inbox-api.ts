// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * inbox-api.ts — REST-Endpoints fuer Agent-to-Agent Messaging.
 *
 * Stellt die folgenden Routes bereit:
 *
 *   POST /api/inbox/send       — Sendet eine Nachricht an einen Mesh-Peer
 *   GET  /api/inbox            — Listet eingehende Nachrichten (Inbox)
 *   POST /api/inbox/mark-read  — Markiert eine Nachricht als gelesen
 *   POST /api/inbox/archive    — Archiviert eine Nachricht (soft delete)
 *   GET  /api/inbox/unread     — Zaehlt ungelesene Nachrichten
 *
 * Wird vom MCP-Stdio-Server (mcp-stdio.ts) aufgerufen, um Agenten wie
 * Claude Code und Codex direkten Zugriff auf das Mesh-Messaging zu geben.
 *
 * Die `send`-Route baut intern einen signierten MessageEnvelope und schickt
 * ihn via mTLS an den Ziel-Peer (analog zu gossip.ts).
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Agent as UndiciAgent, fetch } from 'undici';
import {
  MessageType,
  createEnvelope,
  encodeAndSign,
  serializeSignedMessage,
  deserializeSignedMessage,
  decodeAndVerify,
  type AgentMessagePayload,
  type AgentMessageAckPayload,
} from './messages.js';
import type { AgentInbox } from './agent-inbox.js';
import type { MeshManager } from './mesh.js';
import type { RateLimiter } from './ratelimit.js';
import type { Logger } from 'pino';
import {
  normalizeAgentId,
  SpiffeUriError,
  SPIFFE_COMPONENT_REGEX,
  isAddressedToSelf,
  nodeIdentifierOf,
  buildMailboxUri,
  isValidMailboxName,
  getAgentInstance,
  parseSpiffeUri,
  MAILBOX_NAME_REGEX,
} from './spiffe-uri.js';
import type { MeshPeer } from './mesh.js';
import { collectMailboxes } from './mailboxes.js';
import type { MeshEventBus } from './events.js';
import type { AgentRegistry } from './agent-registry.js';
import type { PairingStore } from './pairing.js';

export interface InboxApiDeps {
  inbox: AgentInbox;
  mesh: MeshManager;
  ownAgentId: string;
  /**
   * ADR-005a: alle eigenen Identitäten (emittierte, Legacy, kanonische). Post, deren
   * Knoten-Kennung zu einer davon passt, wird lokal zugestellt (Loopback). Fehlt das
   * Feld, gilt nur `ownAgentId`.
   */
  ownInboxUris?: readonly string[];
  ownPublicKeyPem: string;
  ownPrivateKeyPem: string;
  tlsDispatcher?: UndiciAgent;
  rateLimiter?: RateLimiter;
  log?: Logger;
  /** ADR-004 Phase 3: EventBus fuer inbox:new Push-Notifications */
  eventBus?: MeshEventBus;
  /** Broadcast-Pattern: Agent-Registry fuer instance/* fanout */
  agentRegistry?: AgentRegistry;
  /** Per-peer ACL: only paired peers may receive outbound messages */
  pairingStore?: PairingStore;
  /**
   * Audit-Hook (optional). Wird mit dem outbound message_id aufgerufen,
   * damit AGENT_MESSAGE_TX in das audit-log laeuft.
   */
  onSent?: (messageId: string, to: string) => void;
  /**
   * ADR-005a: Aufräumlauf (Vorschau oder Ausführung) für `POST /api/inbox/cleanup`.
   * Fehlt er, antwortet die Route 501.
   */
  runCleanup?: (apply: boolean) => unknown;
}

interface SendBody {
  to: string;
  body: string | Record<string, unknown>;
  subject?: string;
  in_reply_to?: string;
  /** ADR-005a: Ziel-Postfach auf dem Knoten von `to` (`codex`, `hermes`, …). */
  to_agent?: string;
  /** ADR-005a: eigenes Postfach des sendenden Agenten (für Antworten). */
  from_agent?: string;
}

/**
 * ADR-005a: Mesh-Peer zu einer Ziel-Adresse finden. Zuerst exakt über die normalisierte
 * URI (bisheriges Verhalten), sonst über die Knoten-Kennung unter den online-Peers —
 * damit `host/<PeerID>/agent/codex/instance/codex` den kanonischen Peer `node/<PeerID>`
 * findet und `host/<id>/agent/codex/…` den Legacy-Peer `host/<id>/agent/claude-code`.
 * Exportiert für Unit-Tests.
 */
export function resolveTargetPeer(
  mesh: Pick<MeshManager, 'getPeer' | 'getOnlinePeers'>,
  target: string,
): MeshPeer | undefined {
  const exact = mesh.getPeer(normalizeAgentId(target));
  if (exact) return exact;
  const wanted = nodeIdentifierOf(target);
  for (const peer of mesh.getOnlinePeers()) {
    try {
      if (nodeIdentifierOf(peer.agentId) === wanted) return peer;
    } catch {
      // nicht parsebare Peer-ID → überspringen
    }
  }
  return undefined;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_LIMIT = 500;
const MAX_ACK_REASON_CHARS = 200;

/**
 * Entschaerft den ACK-Grund eines Peers (Design-Notiz
 * `docs/architecture/ack-reason-propagation-2026-11-18.md` §2.2).
 *
 * `reason` ist FREMDTEXT: er stammt vom entfernten Daemon und landet in
 * unserem Log und in der HTTP-Antwort. Nach `10-sicherheit.md` §10.3 wird
 * Fremdtext entschaerft angezeigt, nie uebernommen wie er kommt.
 *
 * Schritte (Reihenfolge ist bedeutsam):
 *  1. Zeilen-/Tab-Trenner → EIN Leerzeichen. Nicht ersatzlos loeschen, sonst
 *     verschmelzen mehrzeilige Fremdmeldungen zu einem Wort (CR MEDIUM-1.3).
 *     Enthaelt auch NEL (U+0085) und die Unicode-Trenner U+2028/U+2029, die
 *     viele Log-Viewer als Zeilenumbruch rendern.
 *  2. Entfernen: C0 + DEL + C1 (U+0080–U+009F — U+009B ist 8-Bit-CSI, wirkt in
 *     manchen Terminals wie `ESC [`) sowie BiDi-Overrides/Isolate
 *     (U+202A–U+202E, U+2066–U+2069), die optisches Log-Spoofing erlauben.
 *     ZWNJ/ZWJ (U+200C/U+200D) bleiben stehen: sie sind in persischen,
 *     arabischen und indischen Schriften sowie in Emoji-Sequenzen echter Text.
 *  3. Kuerzen auf MAX_ACK_REASON_CHARS **Codepoints** via `Array.from` — ein
 *     `slice()` auf UTF-16-Code-Units kann ein Surrogatpaar zerschneiden und
 *     damit selbst ungueltiges UTF-16 erzeugen (CR MEDIUM-1.3).
 *
 * Rueckgabe `undefined` heisst: Feld weglassen (kein `null`, kein `""`) —
 * aeltere Peers ohne `reason` bleiben so byte-gleich zu vorher.
 */
function sanitizeAckReason(reason: unknown): string | undefined {
  if (typeof reason !== 'string') return undefined;
  const cleaned = reason
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  if (cleaned === '') return undefined;
  return Array.from(cleaned).slice(0, MAX_ACK_REASON_CHARS).join('').trimEnd();
}

/**
 * Pruefen ob Aufrufer eine lokale (loopback) Connection hat.
 *
 * SECURITY (PR #79 GPT-5.4 retro CRITICAL): Die Inbox-Routes sind nur fuer
 * den lokalen MCP-Stdio-Server gedacht (Codex/Claude auf demselben Host).
 * Remote-Inbox-Zugriff wuerde die Daemon-Signatur als Oracle verfuegbar
 * machen: /api/inbox/send nutzt ownPrivateKeyPem um Envelopes zu signieren,
 * jeder Aufrufer kann dann Nachrichten als "ich selbst" senden.
 *
 * Deshalb: requireLocal() rejectet non-loopback Aufrufer mit 403, bevor
 * irgendwelche Inbox-Operationen ausgefuehrt werden.
 */
function requireLocal(request: FastifyRequest, reply: FastifyReply): boolean {
  const ip = request.ip;
  const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!isLocal) {
    void reply.code(403).send({ error: 'inbox API is local-only', remote: ip });
    return false;
  }
  return true;
}

/**
 * ADR-005: centralised validation for the `for_instance` query
 * parameter. Both `GET /api/inbox` and `GET /api/inbox/unread`
 * accept it, so the same regex gate lives here instead of being
 * duplicated at each call site. (Gemini-Pro CR 2026-04-09, LOW.)
 *
 * Uses `SPIFFE_COMPONENT_REGEX` imported from `spiffe-uri.ts` so
 * the API-layer validation stays in lock-step with the core URI
 * parser. Any drift would create an asymmetric write/read hole
 * (Gemini-Pro PC finding 2026-04-09, HIGH — caught mid-fix).
 *
 * CR #375 Runde 4: `isValidMailboxName` ist ein echter Teilbereich von
 * `SPIFFE_COMPONENT_REGEX` (`[A-Za-z0-9._-]{1,64}` ohne reservierte und
 * Punktnamen gegen `[A-Za-z0-9._-]+`). Die frühere zweite Prüfung war damit
 * nicht mehr erreichbar und ist entfallen; die Kopplung an den URI-Parser
 * sichert jetzt `assertMailboxSubsetOfSpiffe()` beim Laden des Moduls, damit
 * ein Auseinanderlaufen der beiden Muster sofort auffällt statt still ein
 * Schreib-/Leseloch zu öffnen.
 */
/**
 * CR #375 Runde 4: Zusicherung beim Laden — jeder Name, den `isValidMailboxName`
 * durchlässt, muss auch `SPIFFE_COMPONENT_REGEX` genügen. Sonst wäre die
 * Postfach-Validierung kein Teilbereich der URI-Validierung mehr.
 */
function assertMailboxSubsetOfSpiffe(): void {
  for (const probe of ['a', 'codex', 'claude-code-1fce80b4', 'a.b', 'x_1', 'A-0.9']) {
    if (isValidMailboxName(probe) && !SPIFFE_COMPONENT_REGEX.test(probe)) {
      throw new Error(`mailbox regex drifted from SPIFFE component regex: ${probe}`);
    }
  }
}
assertMailboxSubsetOfSpiffe();

function validateInstanceParam(
  instance: unknown,
  reply: FastifyReply,
): instance is string | undefined {
  if (instance === undefined) return true;
  // CR #375: `typeof` zuerst. `MAILBOX_NAME_REGEX.test(true)` wuerde den Wert zu
  // "true" wandeln, die Regex passieren und erst beim SQLite-Bind als TypeError
  // (HTTP 500) auffallen. Der Leerstring wird hier ebenfalls abgewiesen, statt
  // weiter oben per `|| undefined` still zur ungefilterten Sicht zu werden.
  if (!isValidMailboxName(instance)) {
    void reply.code(400).send({
      error: `for_instance must match ${MAILBOX_NAME_REGEX.source} and must not be a reserved name`,
    });
    return false;
  }
  return true;
}

/**
 * CR #375: `for_instance` aus Query oder Body lesen, ohne falsy-Werte still zu
 * schlucken. Nur ein **fehlendes** Feld ist `undefined`; `""`, `false` oder `0`
 * bleiben erhalten und laufen damit in `validateInstanceParam` auf HTTP 400.
 */
function readForInstance(source: Record<string, unknown> | undefined): unknown {
  const raw = source?.['for_instance'];
  return raw === undefined || raw === null ? undefined : raw;
}

export function registerInboxApi(server: FastifyInstance, deps: InboxApiDeps): void {
  const { runCleanup } = deps;
  const { inbox, mesh, ownAgentId, ownInboxUris, ownPrivateKeyPem, tlsDispatcher, rateLimiter, log, eventBus, agentRegistry, pairingStore, onSent } = deps;

  /**
   * Rate-Limiting Gate. Nutzt den vorhandenen RateLimiter aus dem Daemon
   * (falls uebergeben), mit Caller-IP als Key. Verhindert, dass ein
   * kompromittierter/fehlerhafter MCP-Client den Inbox-SQLite flooden kann.
   */
  const ownUris: readonly string[] = ownInboxUris && ownInboxUris.length > 0 ? ownInboxUris : [ownAgentId];

  function checkRate(request: FastifyRequest, reply: FastifyReply, op: string): boolean {
    if (!rateLimiter) return true;
    const key = `inbox:${op}:${request.ip}`;
    if (!rateLimiter.allow(key)) {
      void reply.code(429).send({ error: 'Too Many Requests', op });
      return false;
    }
    return true;
  }

  // ---- POST /api/inbox/send ----
  server.post('/api/inbox/send', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    if (!checkRate(request, reply, 'send')) return;
    const body = request.body as SendBody | undefined;
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ error: 'missing JSON body' });
    }
    if (!body.to || typeof body.to !== 'string') {
      return reply.code(400).send({ error: 'missing or invalid `to` (target SPIFFE-URI)' });
    }
    if (body.body === undefined || body.body === null) {
      return reply.code(400).send({ error: 'missing `body`' });
    }

    // ADR-005: normalise the target so the loopback-check and peer
    // lookup both work on the 3-component (cert-attested) form,
    // independent of whether the caller passed an `/instance/<id>`
    // tail. Without this, a send to
    //     spiffe://thinklocal/host/X/agent/Y/instance/alpha
    // against an own agent id of
    //     spiffe://thinklocal/host/X/agent/Y
    // would fall through to the remote peer path and fail with 404.
    // (GPT-5.4 gotcha, consensus 2026-04-08.)
    // ADR-005a: `to_agent` adressiert ein benanntes Postfach auf dem Knoten von `to`.
    if (body.to_agent !== undefined && !isValidMailboxName(body.to_agent)) {
      return reply
        .code(400)
        .send({ error: `to_agent must match ${MAILBOX_NAME_REGEX.source} and must not be a reserved name` });
    }
    if (body.from_agent !== undefined && !isValidMailboxName(body.from_agent)) {
      return reply
        .code(400)
        .send({ error: `from_agent must match ${MAILBOX_NAME_REGEX.source} and must not be a reserved name` });
    }
    let target = body.to;
    let normalizedTo: string;
    // CR #375 Runde 6: Eine Rundruf-Adresse ist KEINE gültige SPIFFE-URI — weder `*` als
    // Instanz noch `*` als Agententyp passt auf `SPIFFE_COMPONENT_REGEX`. Für die Prüfung
    // wird deshalb eine Sonde mit Platzhaltern gebaut; aus ihr kommen Knoten-Kennung und
    // gewünschter Agententyp. Runde 5 hatte nur das `/instance/*` abgeschnitten, womit
    // `…/agent/*/instance/*` weiter an HTTP 400 scheiterte und eine Rundruf-Adresse ohne
    // `agentRegistry` in den Remote-Pfad durchfiel (dort warf `resolveTargetPeer`
    // ungefangen → HTTP 500).
    const isBroadcast = body.to.endsWith('/instance/*');
    let broadcastProbe = '';
    let broadcastWantedType: string | undefined;
    try {
      if (body.to_agent !== undefined) {
        if (isBroadcast) {
          return reply.code(400).send({ error: 'to_agent cannot be combined with a broadcast target' });
        }
        target = buildMailboxUri(body.to, body.to_agent);
      }
      if (isBroadcast) {
        broadcastProbe = body.to.replace(/\/instance\/\*$/, '/instance/x').replace(/\/agent\/\*\//, '/agent/x/');
        const parsed = parseSpiffeUri(broadcastProbe);
        broadcastWantedType =
          parsed.kind === 'host' && !body.to.includes('/agent/*/') ? parsed.agentType : undefined;
        normalizedTo = normalizeAgentId(broadcastProbe);
      } else {
        normalizedTo = normalizeAgentId(target);
      }
    } catch (err) {
      const msg = err instanceof SpiffeUriError ? err.message : String(err);
      return reply.code(400).send({ error: `invalid target SPIFFE-URI: ${msg}` });
    }
    if (isBroadcast) {
      // Ein Rundruf gilt nur den Postfächern DIESES Rechners; eine fremde Knoten-Kennung
      // wurde sonst still lokal zugestellt und als Erfolg gemeldet.
      if (!isAddressedToSelf(broadcastProbe, ownUris)) {
        return reply.code(400).send({ error: 'broadcast targets only this node' });
      }
      if (!agentRegistry) {
        return reply.code(501).send({ error: 'broadcast requires the local agent registry' });
      }
    }
    // CR #375 Runde 4: Auch eine direkt in `to` übergebene 4-Komponenten-Adresse muss einen
    // gültigen Postfachnamen tragen. Bisher prüfte nur `to_agent`; `…/instance/haus` oder
    // `…/instance/.foo` kam durch, wurde remote signiert und verschickt und lokal von
    // `store()` erst beim Speichern abgelehnt. Broadcast (`/instance/*`) bleibt ausgenommen.
    if (!target.endsWith('/instance/*')) {
      const targetInstance = getAgentInstance(target);
      if (targetInstance !== undefined && !isValidMailboxName(targetInstance)) {
        return reply.code(400).send({
          error: `invalid mailbox name in target URI: must match ${MAILBOX_NAME_REGEX.source} and must not be a reserved name`,
        });
      }
    }

    const bodyStr = typeof body.body === 'string' ? body.body : JSON.stringify(body.body);
    if (Buffer.byteLength(bodyStr, 'utf-8') > MAX_BODY_BYTES) {
      return reply.code(413).send({ error: `body exceeds ${MAX_BODY_BYTES} bytes` });
    }
    if (body.subject && body.subject.length > 200) {
      return reply.code(400).send({ error: 'subject exceeds 200 chars' });
    }

    // Build payload first (we need it for both loopback and remote paths)
    const messageId = randomUUID();
    const payload: AgentMessagePayload = {
      message_id: messageId,
      to: target,
      subject: body.subject,
      body: body.body,
      in_reply_to: body.in_reply_to,
      sent_at: new Date().toISOString(),
      ...(body.from_agent !== undefined ? { from_mailbox: body.from_agent } : {}),
    };

    // ---- BROADCAST PATH ----
    if (isBroadcast && agentRegistry) {
      // ADR-005a (Hermes-Befund B3 vom 18.11.): nur Instanzen des adressierten
      // Agententyps; `agent/*/instance/*` erreicht alle.
      const wantedType = broadcastWantedType;
      const instances = agentRegistry
        .list()
        .filter((inst) => wantedType === undefined || inst.agentType === wantedType);
      const results: Array<{ instance_id: string; status: string }> = [];
      for (const inst of instances) {
        // CR #375 Runde 6: je Instanz eine GÜLTIGE Adresse bauen. `${normalizedTo}/instance/<id>`
        // ergab bei einer kanonischen Knoten-URI (`node/<PeerID>`) eine Adresse ohne
        // Agententyp, die `store()` nicht einordnen kann.
        const targetPayload: AgentMessagePayload = {
          ...payload,
          message_id: randomUUID(),
          to: buildMailboxUri(broadcastProbe, inst.instanceId, inst.agentType),
        };
        // CR #375 Runde 5: den tatsaechlichen Ausgang melden statt pauschal 'delivered'.
        const r = inbox.store(ownAgentId, targetPayload);
        results.push({ instance_id: inst.instanceId, status: r.status });
      }
      log?.info({ to: body.to, fanout: results.length }, 'AGENT_MESSAGE broadcast');
      eventBus?.emit('inbox:new', { from: ownAgentId, message_id: messageId, to: body.to, broadcast: true, fanout: results.length });
      return { status: 'sent', delivery: 'broadcast', message_id: messageId, sent_at: payload.sent_at, fanout: results };
    }

    // ---- LOOPBACK PATH ----
    // Multiple agents (Claude Code, Codex, Gemini CLI, ...) can share one
    // daemon. They all see the same SPIFFE-URI from the daemon's perspective.
    // When an agent sends to its own daemon's URI, we MUST NOT route through
    // the network — there's no peer to talk to. We store the message directly
    // in the local inbox so the recipient (= a sibling agent on the same host)
    // can read it via read_inbox.
    //
    // ADR-005: compare against the normalised 3-component URI so a
    // 4-component target like `spiffe://…/agent/claude-code/instance/alpha`
    // also resolves to loopback when alpha runs on this daemon.
    if (normalizedTo === ownAgentId || isAddressedToSelf(target, ownUris)) {
      const result = inbox.store(ownAgentId, payload);
      log?.info(
        {
          to: target,
          normalized_to: normalizedTo,
          message_id: messageId,
          subject: body.subject ?? null,
          mode: 'loopback',
        },
        'AGENT_MESSAGE loopback (sibling-agent on same daemon)',
      );
      // CR #375 Runde 4: Eine von `store()` abgelehnte Nachricht ist nicht gesendet. Vorher
      // schrieb dieser Pfad `AGENT_MESSAGE_TX` ins Audit und meldete HTTP 200 `sent`.
      if (result.status === 'rejected') {
        return reply.code(400).send({
          error: 'message rejected by inbox',
          reason: result.reason ?? 'rejected',
          message_id: messageId,
        });
      }
      onSent?.(messageId, target);
      // ADR-004 Phase 3: Push-Notification fuer loopback-Zustellung
      if (result.status === 'delivered') {
        eventBus?.emit('inbox:new', {
          from: ownAgentId,
          message_id: messageId,
          subject: body.subject ?? null,
          to: target,
          // ADR-043 (TL-11): Ziel-Instanz für den Wake-Emitter (additiv; null = daemon-level → kein Wake).
          // CR #375 Runde 3: das TATSÄCHLICH gespeicherte Postfach, nicht der rohe Name aus der
          // Zieladresse — bei Umleitung in den Hausbriefkasten liegt die Nachricht dort nicht.
          to_agent_instance: result.to_agent_instance ?? null,
        });
      }
      return {
        status: 'sent',
        delivery: 'loopback',
        to: target,
        message_id: messageId,
        sent_at: payload.sent_at,
        inbox_status: result.status,
        ...(result.reason !== undefined ? { inbox_reason: result.reason } : {}),
      };
    }

    // ---- REMOTE PEER PATH ----
    // Use the normalised URI for peer lookup — the mesh key is the
    // 3-component daemon URI, not the 4-component instance URI.
    const peer = resolveTargetPeer(mesh, target);
    if (!peer || !peer.endpoint) {
      return reply.code(404).send({
        error: 'peer not found in mesh',
        target,
        hint: 'Use discover_peers to see known agents',
      });
    }

    // SECURITY: Per-peer ACL — only send messages to paired peers.
    // The incoming path (onMessage in index.ts) already checks isPaired(),
    // but the outbound path must also gate on pairing status to prevent a
    // local MCP client from sending messages to discovered-but-unpaired nodes.
    if (pairingStore && !pairingStore.isPaired(normalizedTo) && !pairingStore.isPaired(peer.agentId)) {
      log?.warn({ to: target, normalizedTo, peer: peer.agentId }, 'outbound AGENT_MESSAGE blocked: peer not paired');
      return reply.code(403).send({
        error: 'peer not paired',
        target: body.to,
        hint: 'Use start_pairing to establish trust with this peer first',
      });
    }

    // Sign and serialize
    const envelope = createEnvelope(MessageType.AGENT_MESSAGE, ownAgentId, payload, {
      ttl_ms: 60_000,
    });
    const signed = encodeAndSign(envelope, ownPrivateKeyPem);
    const wireBody = serializeSignedMessage(signed);

    try {
      const res = await fetch(`${peer.endpoint}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/cbor' },
        body: Buffer.from(wireBody),
        signal: AbortSignal.timeout(10_000),
        dispatcher: tlsDispatcher,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return reply.code(502).send({
          error: 'peer rejected message',
          status: res.status,
          detail: text.slice(0, 500),
        });
      }

      // ACK-Signaturpruefung: Peer-PublicKey aus AgentCard + Envelope decode.
      let ackVerified = false;
      let ackStatus: string | undefined;
      let ackReason: string | undefined;
      try {
        const ackBody = new Uint8Array(await res.arrayBuffer());
        const peerInfo = mesh.getPeer(peer.agentId) ?? peer;
        const peerPublicKey = peerInfo?.agentCard?.publicKey;
        if (peerPublicKey && ackBody.length > 0) {
          const signed = deserializeSignedMessage(ackBody);
          const ackEnvelope = decodeAndVerify(signed, peerPublicKey);
          if (!ackEnvelope) throw new Error('ACK signature verification failed');
          const ackPayload = ackEnvelope.payload as AgentMessageAckPayload;
          ackVerified = true;
          ackStatus = ackPayload.status;
          ackReason = sanitizeAckReason(ackPayload.reason);
          log?.info(
            {
              to: body.to,
              message_id: messageId,
              ack_verified: true,
              ack_status: ackPayload.status,
              // CR LOW-3: auch im Log-Objekt per Conditional Spread, damit es
              // ohne `reason` identisch zu vorher bleibt (In-Memory-Handler und
              // `toHaveBeenCalledWith`-Tests sehen sonst `ack_reason: undefined`).
              ...(ackReason !== undefined ? { ack_reason: ackReason } : {}),
            },
            'AGENT_MESSAGE + ACK verifiziert',
          );
        } else {
          log?.info({ to: body.to, message_id: messageId }, 'AGENT_MESSAGE gesendet (kein Peer-PublicKey)');
        }
      } catch (ackErr) {
        log?.warn({ to: body.to, message_id: messageId, err: ackErr instanceof Error ? ackErr.message : String(ackErr) }, 'ACK-Signatur ungueltig');
      }
      onSent?.(messageId, target);
      return {
        status: 'sent',
        delivery: 'remote',
        to: target,
        message_id: messageId,
        sent_at: payload.sent_at,
        peer_status: res.status,
        ack_verified: ackVerified,
        ack_status: ackStatus,
        // Additiv: nur gesetzt wenn der Peer einen nicht-leeren Grund lieferte (I2).
        // `undefined` wird von Fastify nicht serialisiert → Antwort bleibt fuer
        // aeltere Peers byte-gleich zu vorher.
        ...(ackReason !== undefined ? { ack_reason: ackReason } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.warn({ to: body.to, err: msg }, 'AGENT_MESSAGE konnte nicht zugestellt werden');
      return reply.code(502).send({
        error: 'send failed',
        detail: msg,
      });
    }
  });

  // ---- GET /api/inbox ----
  //
  // ADR-005 query parameters:
  //   for_instance    — limit results to messages addressed to this
  //                     4th-component instance id. Omit to see all.
  //   include_legacy  — include pre-migration (NULL) rows when
  //                     for_instance is set. Default: false.
  server.get('/api/inbox', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    if (!checkRate(request, reply, 'list')) return;
    const query = request.query as Record<string, string | undefined>;

    // SECURITY (GPT-5.4 retro MEDIUM): validate limit to prevent large SQLite reads
    let limit: number | undefined;
    if (query['limit']) {
      const parsed = Number(query['limit']);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        return reply.code(400).send({ error: `limit must be integer in [1, ${MAX_LIMIT}]` });
      }
      limit = parsed;
    }

    // ADR-005: validate for_instance to defend against SQL injection via
    // query params. The instance id is stored as an opaque token in
    // SQLite, but a hostile value would still poison the prepared-
    // statement placeholder cache, so we reject anything not matching
    // our canonical regex before reaching the store layer.
    const forInstance = readForInstance(query);
    if (!validateInstanceParam(forInstance, reply)) return;
    // ADR-005a: Hausbriefkasten ist in der Postfach-Sicht standardmäßig dabei (B3);
    // nur `include_legacy=false` blendet ihn aus.
    const includeLegacy = query['include_legacy'] !== 'false';

    const messages = inbox.list({
      unreadOnly: query['unread'] === 'true',
      fromAgent: query['from'] || undefined,
      limit,
      includeArchived: query['include_archived'] === 'true',
      forInstance,
      includeLegacy,
    });
    return {
      count: messages.length,
      unread_total: forInstance ? inbox.unreadCount({ forInstance, includeLegacy }) : inbox.unreadCount(),
      for_instance: forInstance ?? null,
      include_legacy: includeLegacy,
      messages: messages.map((m) => {
        // ADR-038 (TL-12): einen signierten Auftrag beim Lesen RE-VERIFIZIEREN — gegen den
        // gespeicherten, immutable `signer_pubkey`. Der Leser bekommt das LIVE-Verdikt (`verify_verdict`),
        // nicht bloß das gespeicherte Flag: ein auf der Platte manipulierter Auftrag zeigt hier `INVALID`.
        // `verifyStoredOrder` ist fail-closed und wirft nie (eine bösartige Zeile legt die Liste nicht lahm).
        const isOrder = m.is_order === 1;
        return {
          message_id: m.message_id,
          from: m.from_agent,
          to: m.to_agent,
          to_instance: m.to_agent_instance,
          // ADR-005a: lesbare Zuordnung — Postfachname oder `haus` (an den Rechner allgemein / Altbestand)
          mailbox: m.to_agent_instance ?? 'haus',
          from_instance: m.from_agent_instance ?? null,
          // ADR-005a: von der Müllsammlung aus diesem aufgelösten Postfach in den Hausbriefkasten verschoben
          moved_from: m.moved_from_instance ?? null,
          subject: m.subject,
          body: tryParseJson(m.body),
          in_reply_to: m.in_reply_to,
          sent_at: m.sent_at,
          received_at: m.received_at,
          read: m.read_at !== null,
          read_at: m.read_at,
          is_order: isOrder,
          order: isOrder
            ? {
                verify_verdict: inbox.verifyStoredOrder(m).verdict,
                signer_spiffe: m.signer_spiffe,
                signer_keyid: m.signer_keyid,
                order_nonce: m.order_nonce,
                trust_status: m.trust_status,
              }
            : null,
        };
      }),
    };
  });

  /**
   * ADR-005a (Hermes-Befund B4): mark-read und archive nur für den Empfänger.
   *   - mit `for_instance`: eigene Post und Hausbriefkasten (dort nur für dieses Postfach);
   *     an ein ANDERES Postfach adressierte Post → 403.
   *   - ohne `for_instance` (Altclient): nur Hausbriefkasten, und zwar im Postfach `(legacy)`;
   *     an ein Postfach adressierte Post → 403, damit ein Altclient sie nicht wegliest.
   * Grenze: Der Postfachname ist nicht zertifikatsbestätigt; das schützt vor Versehen,
   * nicht vor einem böswilligen lokalen Prozess (siehe ADR-005a).
   */
  function recipientGate(
    messageId: string,
    forInstance: string | undefined,
    reply: FastifyReply,
  ): boolean {
    const row = inbox.findByMessageId(messageId);
    if (!row) return true; // „not_found" meldet der Aufrufer wie bisher
    if (row.to_agent_instance === null) return true;
    if (forInstance !== undefined && row.to_agent_instance === forInstance) return true;
    // CR #375: `mailbox` NICHT mitsenden — das verriet dem Aufrufer den fremden
    // Postfachnamen, den er gerade nicht kennen durfte.
    void reply.code(403).send({
      error: 'message is addressed to another mailbox',
      message_id: messageId,
      hint: 'only the recipient may mark-read or archive; pass for_instance=<own mailbox>',
    });
    return false;
  }

  // ---- POST /api/inbox/mark-read ----
  server.post('/api/inbox/mark-read', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    if (!checkRate(request, reply, 'mark-read')) return;
    const body = request.body as Record<string, unknown> | undefined;
    if (typeof body?.['message_id'] !== 'string' || body['message_id'] === '') {
      return reply.code(400).send({ error: 'missing message_id' });
    }
    const messageId = body['message_id'];
    const forInstance = readForInstance(body);
    if (!validateInstanceParam(forInstance, reply)) return;
    if (!recipientGate(messageId, forInstance, reply)) return;
    const ok = inbox.markRead(messageId, forInstance);
    return { status: ok ? 'marked_read' : 'not_found_or_already_read', message_id: messageId };
  });

  // ---- POST /api/inbox/archive ----
  server.post('/api/inbox/archive', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    if (!checkRate(request, reply, 'archive')) return;
    const body = request.body as Record<string, unknown> | undefined;
    if (typeof body?.['message_id'] !== 'string' || body['message_id'] === '') {
      return reply.code(400).send({ error: 'missing message_id' });
    }
    const messageId = body['message_id'];
    const forInstance = readForInstance(body);
    if (!validateInstanceParam(forInstance, reply)) return;
    if (!recipientGate(messageId, forInstance, reply)) return;
    const ok = inbox.archive(messageId, forInstance);
    return { status: ok ? 'archived' : 'not_found', message_id: messageId };
  });

  // ---- POST /api/inbox/cleanup ----
  // ADR-005a: Müll leeren. Ohne `apply: true` nur Vorschau (Anzahl und Größe je Postfach und Schritt).
  server.post('/api/inbox/cleanup', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    if (!checkRate(request, reply, 'cleanup')) return;
    if (!runCleanup) return reply.code(501).send({ error: 'cleanup not configured' });
    const body = (request.body ?? {}) as { apply?: unknown };
    return runCleanup(body.apply === true);
  });

  // ---- GET /api/inbox/mailboxes ----
  // ADR-005a: welche Postfächer gibt es auf diesem Knoten? Vereinigung aus registrierten
  // (gerade laufenden) Agenten und Postfächern mit Post. Lokal-only wie alle Inbox-Routen.
  server.get('/api/inbox/mailboxes', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    if (!checkRate(request, reply, 'list')) return;
    const addressOf = (name: string): string | null => {
      try {
        return buildMailboxUri(ownAgentId, name);
      } catch {
        return null;
      }
    };
    const { mailboxes, house } = collectMailboxes(agentRegistry, inbox);
    return {
      node: ownAgentId,
      mailboxes: mailboxes.map((m) => ({ ...m, address: addressOf(m.mailbox) })),
      house,
    };
  });

  // ---- GET /api/inbox/unread ----
  //
  // ADR-005: accepts `for_instance` + `include_legacy` query params,
  // same semantics as GET /api/inbox. Back-compat: `from=<uri>` still
  // filters by sender.
  server.get('/api/inbox/unread', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requireLocal(request, reply)) return;
    if (!checkRate(request, reply, 'unread')) return;
    const query = request.query as Record<string, string | undefined>;
    const forInstance = readForInstance(query);
    if (!validateInstanceParam(forInstance, reply)) return;
    const includeLegacy = query['include_legacy'] !== 'false';
    return {
      unread_count: inbox.unreadCount({
        fromAgent: query['from'] || undefined,
        forInstance,
        includeLegacy,
      }),
    };
  });
}

function tryParseJson(s: string): unknown {
  try {
    const parsed = JSON.parse(s);
    return typeof parsed === 'object' ? parsed : s;
  } catch {
    return s;
  }
}
