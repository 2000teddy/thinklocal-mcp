// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * ADR-005a (Hermes-Befund B2 vom 18.11.2026): Heartbeat-Schleife für mcp-stdio.
 *
 * Vorher registrierte sich mcp-stdio genau einmal und schickte nie einen Heartbeat. Die
 * Registry räumt nach `3 × heartbeat_interval_ms` (15 s) ab — gemessen: 150 Registrierungen,
 * 150 Räumungen, Lebensdauer 15–20 s, `/api/agent/instances` dauerhaft leer.
 *
 * Diese Schleife schickt alle `intervalMs` einen Heartbeat. Antwortet der Daemon mit 404
 * (Eintrag geräumt, z. B. nach Daemon-Neustart oder weil eine andere Sitzung desselben
 * Postfachnamens sich abgemeldet hat), meldet sie sich neu an. Transportfehler (Daemon
 * kurz weg) werden still übergangen; der nächste Takt versucht es wieder.
 *
 * Reine Logik, Netz und Timer injizierbar → ohne Daemon testbar.
 */

export interface HeartbeatDeps {
  /** POST /api/agent/heartbeat → HTTP-Status. Wirft bei Transportfehler. */
  heartbeat: () => Promise<number>;
  /** POST /api/agent/register → HTTP-Status. Wirft bei Transportfehler. */
  register: () => Promise<number>;
  intervalMs: number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onEvent?: (event: 'reregistered' | 'reregister_failed' | 'heartbeat_error', detail?: string) => void;
}

export interface HeartbeatHandle {
  stop: () => void;
  /** Einen Takt sofort ausführen (für Tests). */
  tick: () => Promise<void>;
}

export function startHeartbeat(deps: HeartbeatDeps): HeartbeatHandle {
  const setI = deps.setIntervalFn ?? setInterval;
  const clearI = deps.clearIntervalFn ?? clearInterval;
  const interval = Number.isFinite(deps.intervalMs) && deps.intervalMs >= 1000 ? deps.intervalMs : 5000;
  let running = false;

  const tick = async (): Promise<void> => {
    if (running) return; // kein Überlappen bei langsamem Daemon
    running = true;
    try {
      const status = await deps.heartbeat();
      if (status === 404) {
        try {
          const reg = await deps.register();
          deps.onEvent?.(reg >= 200 && reg < 300 ? 'reregistered' : 'reregister_failed', `HTTP ${reg}`);
        } catch (err) {
          deps.onEvent?.('reregister_failed', err instanceof Error ? err.message : String(err));
        }
      } else if (status < 200 || status >= 300) {
        deps.onEvent?.('heartbeat_error', `HTTP ${status}`);
      }
    } catch (err) {
      deps.onEvent?.('heartbeat_error', err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  };

  const timer = setI(() => void tick(), interval);
  if (typeof (timer as { unref?: () => unknown }).unref === 'function') {
    (timer as { unref: () => unknown }).unref();
  }
  return { stop: () => clearI(timer), tick };
}

/**
 * ADR-005a: Postfachname dieser mcp-stdio-Instanz bestimmen.
 * Reihenfolge: `TLMCP_AGENT_NAME` → `TLMCP_AGENT_TYPE` → `claude-code`.
 * Ungültige Werte (Zeichen außerhalb `[A-Za-z0-9._-]`, länger als 64) fallen auf den
 * nächsten Kandidaten zurück, statt den Start zu verhindern.
 */
export function resolveMailboxName(env: Record<string, string | undefined>): string {
  const ok = (v: string | undefined): v is string => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);
  if (ok(env['TLMCP_AGENT_NAME'])) return env['TLMCP_AGENT_NAME'];
  if (ok(env['TLMCP_AGENT_TYPE'])) return env['TLMCP_AGENT_TYPE'];
  return 'claude-code';
}
