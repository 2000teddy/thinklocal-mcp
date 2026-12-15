// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * ADR-005a — Übersicht der Agenten-Postfächer eines Knotens.
 *
 * Ein Postfach existiert, sobald ein Agent unter seinem Namen registriert ist (online)
 * oder Post an diesen Namen vorliegt (auch wenn der Agent gerade nicht läuft). Die Liste
 * speist `GET /api/inbox/mailboxes` (lokal, mit Zählern) und die Agent-Card
 * (`capabilities.mailboxes`, für Peers, ohne Zähler).
 */
import type { AgentRegistry } from './agent-registry.js';
import type { AgentInbox } from './agent-inbox.js';

export interface MailboxInfo {
  mailbox: string;
  online: boolean;
  /** `fixed` bleibt, `ephemeral` wird nach Schonfrist aufgelöst; null = nur Post, nie angemeldet. */
  kind: 'fixed' | 'ephemeral' | null;
  last_seen_at: string | null;
  agent_type: string | null;
  total: number;
  unread: number;
}

export function collectMailboxes(
  registry: Pick<AgentRegistry, 'list'> | undefined,
  inbox: Pick<AgentInbox, 'listMailboxes'>,
): { mailboxes: MailboxInfo[]; house: { total: number; unread: number } } {
  const byName = new Map<string, MailboxInfo>();
  for (const inst of registry?.list() ?? []) {
    byName.set(inst.instanceId, {
      mailbox: inst.instanceId,
      online: true,
      kind: null,
      last_seen_at: new Date(inst.lastHeartbeatAt).toISOString(),
      agent_type: inst.agentType,
      total: 0,
      unread: 0,
    });
  }
  let house = { total: 0, unread: 0 };
  for (const row of inbox.listMailboxes()) {
    if (row.mailbox === null) {
      house = { total: row.total, unread: row.unread };
      continue;
    }
    const e = byName.get(row.mailbox) ?? {
      mailbox: row.mailbox,
      online: false,
      kind: null,
      last_seen_at: row.last_seen_at,
      agent_type: row.agent_type,
      total: 0,
      unread: 0,
    };
    e.kind = row.kind;
    if (!e.online) e.last_seen_at = row.last_seen_at;
    e.agent_type = e.agent_type ?? row.agent_type;
    e.total = row.total;
    e.unread = row.unread;
    byName.set(row.mailbox, e);
  }
  return {
    mailboxes: [...byName.values()].sort((a, b) => a.mailbox.localeCompare(b.mailbox)),
    house,
  };
}
