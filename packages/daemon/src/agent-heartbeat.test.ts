// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
import { describe, it, expect, vi } from 'vitest';
import { startHeartbeat, resolveMailboxName } from './agent-heartbeat.js';

const noTimer = {
  setIntervalFn: (() => ({ unref: () => undefined })) as unknown as typeof setInterval,
  clearIntervalFn: (() => undefined) as unknown as typeof clearInterval,
};

describe('ADR-005a Heartbeat (B2)', () => {
  it('schickt Heartbeats, ohne neu zu registrieren, solange der Daemon 200 sagt', async () => {
    const heartbeat = vi.fn(async () => 200);
    const register = vi.fn(async () => 200);
    const h = startHeartbeat({ heartbeat, register, intervalMs: 5000, ...noTimer });
    await h.tick();
    await h.tick();
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(register).not.toHaveBeenCalled();
  });

  it('registriert neu, wenn der Daemon den Eintrag geräumt hat (404)', async () => {
    const events: string[] = [];
    const h = startHeartbeat({
      heartbeat: async () => 404,
      register: async () => 200,
      intervalMs: 5000,
      onEvent: (e) => events.push(e),
      ...noTimer,
    });
    await h.tick();
    expect(events).toEqual(['reregistered']);
  });

  it('übersteht Transportfehler (Daemon kurz weg) ohne zu werfen', async () => {
    const events: string[] = [];
    const h = startHeartbeat({
      heartbeat: async () => {
        throw new Error('ECONNREFUSED');
      },
      register: async () => 200,
      intervalMs: 5000,
      onEvent: (e) => events.push(e),
      ...noTimer,
    });
    await expect(h.tick()).resolves.toBeUndefined();
    expect(events).toEqual(['heartbeat_error']);
  });

  it('nutzt ein vernünftiges Intervall auch bei unsinniger Vorgabe', () => {
    const setIntervalFn = vi.fn(() => ({ unref: () => undefined })) as unknown as typeof setInterval;
    startHeartbeat({ heartbeat: async () => 200, register: async () => 200, intervalMs: 0, setIntervalFn });
    expect((setIntervalFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toBe(5000);
  });
});

describe('ADR-005a Postfachname', () => {
  it('TLMCP_AGENT_NAME hat Vorrang', () => {
    expect(resolveMailboxName({ TLMCP_AGENT_NAME: 'claude-hausmusik', TLMCP_AGENT_TYPE: 'claude-code' })).toBe(
      'claude-hausmusik',
    );
  });
  it('sonst der Agententyp (codex)', () => {
    expect(resolveMailboxName({ TLMCP_AGENT_TYPE: 'codex' })).toBe('codex');
  });
  it('ungültige Namen fallen zurück, Standard ist claude-code', () => {
    expect(resolveMailboxName({ TLMCP_AGENT_NAME: 'tmux:1%2' })).toBe('claude-code');
    expect(resolveMailboxName({})).toBe('claude-code');
  });
});
