// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * keychain.test.ts — die Vault-Passphrase darf nie im Log und nie in argv landen.
 *
 * Anlass (14.12.2026): Scheiterte `security add-generic-password`, loggte der Daemon
 * das Fehlerobjekt von execFileSync. Dessen `cmd`, `spawnargs`, `message` und
 * `stack` enthielten die Befehlszeile samt `-w <passphrase>` — bei jedem Start
 * (MacBook seit Mai 2026, M6 seit November 2026; Exit-Code 195 = OSStatus -61).
 */
import { describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import type { ExecFileSyncOptions } from 'node:child_process';
import pino from 'pino';
import {
  KEYCHAIN_SET_FAILED_MSG,
  LinuxSecretStore,
  MACOS_MAX_VALUE_LEN,
  MacOSKeychain,
  keychainErrorCode,
  securityOsStatus,
  type ExecFileSyncFn,
  type StdinRunFn,
} from './keychain.js';

const SECRET = 'a3f1c0ffee5eed1234567890abcdef00a3f1c0ffee5eed1234567890abcdef00';

interface Call { file: string; args: readonly string[]; input?: string }

/** Echter pino-Logger (inkl. err-Serializer), der alle Zeilen einsammelt. */
function captureLogger(): { log: pino.Logger; text: () => string } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void { lines.push(chunk.toString()); cb(); },
  });
  return { log: pino({ level: 'debug' }, stream), text: (): string => lines.join('') };
}

/** Fehler in der Form, die execFileSync wirft — mit dem Geheimnis in allen Feldern. */
function execError(file: string, args: readonly string[], status: number): Error {
  const cmd = [file, ...args].join(' ');
  const err = new Error(`Command failed: ${cmd}`) as Error & Record<string, unknown>;
  err.status = status;
  err.signal = null;
  err.cmd = cmd;
  err.spawnargs = [file, ...args];
  err.stdout = Buffer.from('');
  err.stderr = Buffer.from(`security: SecKeychainItemCreateFromContent: ${SECRET}`);
  return err;
}

/**
 * Nachbau von `security` mit Speicher. `security -i` liest die Kommandozeile von
 * stdin und dekodiert `-X <hex>`; `find-generic-password -w` gibt den Wert mit
 * Zeilenumbruch aus. `addResult` erlaubt, Fehler von `security -i` vorzugeben.
 */
function fakeSecurity(opts: {
  addResult?: { status: number | null; stderr: string; error?: Error };
  readBack?: (stored: string | null) => string | null;
  deleteFails?: boolean;
} = {}): { exec: ExecFileSyncFn; run: StdinRunFn; calls: Call[]; stored: () => string | null } {
  const calls: Call[] = [];
  let stored: string | null = null;
  const run: StdinRunFn = (file, args, input) => {
    calls.push({ file, args, input });
    if (opts.addResult) return opts.addResult;
    const m = /-X ([0-9a-f]+)\n$/.exec(input);
    stored = m ? Buffer.from(m[1] ?? '', 'hex').toString('utf8') : null;
    return { status: 0, stderr: '' };
  };
  const exec: ExecFileSyncFn = (file, args, options: ExecFileSyncOptions) => {
    calls.push({ file, args, input: typeof options.input === 'string' ? options.input : undefined });
    if (args[0] === 'find-generic-password') {
      const v = opts.readBack ? opts.readBack(stored) : stored;
      if (v === null) throw execError(file, args, 44);
      return Buffer.from(`${v}\n`);
    }
    if (args[0] === 'delete-generic-password') {
      if (opts.deleteFails) throw execError(file, args, 1);
      stored = null;
    }
    return Buffer.from('');
  };
  return { exec, run, calls, stored: (): string | null => stored };
}

function argvOf(calls: Call[]): string {
  return calls.map((c) => [c.file, ...c.args].join(' ')).join('\n');
}

describe('Pruefstand', () => {
  it('erkennt das alte Muster: ein geloggtes { err } enthaelt die Passphrase', () => {
    // Belegt, dass die Tests unten den frueheren Fehler fangen wuerden.
    const { log, text } = captureLogger();
    const err = execError('security', ['add-generic-password', '-w', SECRET, '-U'], 195);
    log.warn({ account: 'vault-passphrase', err }, 'Keychain: Speichern fehlgeschlagen');
    expect(text()).toContain(SECRET);
  });
});

describe('keychainErrorCode / securityOsStatus', () => {
  it('liefert Exit-Code, errno-Code oder Signal, nie Text', () => {
    expect(keychainErrorCode(execError('security', ['-w', SECRET], 195))).toBe(195);
    expect(keychainErrorCode(Object.assign(new Error(SECRET), { code: 'ETIMEDOUT' }))).toBe('ETIMEDOUT');
    expect(keychainErrorCode(Object.assign(new Error(SECRET), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })))
      .toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    expect(keychainErrorCode(Object.assign(new Error(SECRET), { signal: 'SIGTERM' }))).toBe('SIGTERM');
    expect(keychainErrorCode(Object.assign(new Error(SECRET), { code: SECRET }))).toBe('unbekannt');
    expect(keychainErrorCode(Object.assign(new Error(SECRET), { status: Number.NaN }))).toBe('unbekannt');
    expect(keychainErrorCode('string')).toBe('unbekannt');
    expect(keychainErrorCode(undefined)).toBe('unbekannt');
  });

  it('liest nur die Ziffern des OSStatus aus stderr', () => {
    expect(securityOsStatus('security: …: Write permissions error.\nadd-generic-password: returned -61\n')).toBe(-61);
    expect(securityOsStatus('add-generic-password: returned -2147415734\n')).toBe(-2147415734);
    expect(securityOsStatus(`kein code ${SECRET}`)).toBeNull();
  });
});

describe('MacOSKeychain.set', () => {
  it('Fehlschlag (OSStatus -61): Log enthaelt Meldung und Code, aber nie die Passphrase', () => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity({
      addResult: { status: 0, stderr: 'security: SecKeychainItemCreateFromContent (<default>): Write permissions error.\nadd-generic-password: returned -61\n' },
    });
    const ok = new MacOSKeychain(log, sec.exec, sec.run).set('vault-passphrase', SECRET);

    expect(ok).toBe(false);
    const out = text();
    expect(out).toContain(KEYCHAIN_SET_FAILED_MSG);
    expect(out).toContain('"code":-61');
    expect(out).toContain('"account":"vault-passphrase"');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(SECRET.slice(0, 16));
    expect(out).not.toContain(Buffer.from(SECRET).toString('hex').slice(0, 16));
    expect(out).not.toContain('"err"');
    expect(out).not.toContain('add-generic-password');
  });

  it('Timeout: Code ETIMEDOUT, kein Wert im Log', () => {
    const { log, text } = captureLogger();
    const error = Object.assign(new Error(`spawnSync security ETIMEDOUT ${SECRET}`), { code: 'ETIMEDOUT' });
    const sec = fakeSecurity({ addResult: { status: null, stderr: '', error } });

    expect(new MacOSKeychain(log, sec.exec, sec.run).set('vault-passphrase', SECRET)).toBe(false);
    expect(text()).toContain('"code":"ETIMEDOUT"');
    expect(text()).not.toContain(SECRET);
  });

  it('stderr ohne `returned`: Code STDERR, bestehender Eintrag bleibt unangetastet', () => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity({
      addResult: { status: 0, stderr: `usage: add-generic-password … ${SECRET}\n` },
      readBack: () => 'alter-gueltiger-wert',
    });

    expect(new MacOSKeychain(log, sec.exec, sec.run).set('vault-passphrase', SECRET)).toBe(false);
    expect(sec.calls.map((c) => c.args[0])).toEqual(['-i']);
    expect(text()).toContain('"code":"STDERR"');
    expect(text()).not.toContain(SECRET);
  });

  it('Abbruch per Signal: Code ist das Signal', () => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity({ addResult: { status: null, stderr: '' } });
    const run: StdinRunFn = () => ({ status: null, signal: 'SIGKILL', stderr: '' });

    expect(new MacOSKeychain(log, sec.exec, run).set('vault-passphrase', SECRET)).toBe(false);
    expect(text()).toContain('"code":"SIGKILL"');
  });

  it('Sonderzeichen im Wert laufen ueber -X unveraendert durch', () => {
    const sec = fakeSecurity();
    const kc = new MacOSKeychain(undefined, sec.exec, sec.run);
    const value = 'a "b" \\c $d \'e\' #f';

    expect(kc.set('vault-passphrase', value)).toBe(true);
    expect(sec.stored()).toBe(value);
    expect(sec.calls[0]?.input).toMatch(/^add-generic-password -s thinklocal-mcp -a vault-passphrase -U -X [0-9a-f]+\n$/);
  });

  it('Wert geht hex-kodiert per stdin an `security -i`, nie in argv (ps); kein delete vorab', () => {
    const sec = fakeSecurity();
    expect(new MacOSKeychain(undefined, sec.exec, sec.run).set('vault-passphrase', SECRET)).toBe(true);

    expect(sec.calls[0]?.args).toEqual(['-i']);
    expect(sec.calls[0]?.input).toBe(
      `add-generic-password -s thinklocal-mcp -a vault-passphrase -U -X ${Buffer.from(SECRET).toString('hex')}\n`,
    );
    expect(argvOf(sec.calls)).not.toContain(SECRET);
    expect(sec.calls.some((c) => c.args[0] === 'delete-generic-password')).toBe(false);
  });

  it('Erfolg: true, Gegenprobe gelesen, kein Wert im Log', () => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity();
    const kc = new MacOSKeychain(log, sec.exec, sec.run);

    expect(kc.set('vault-passphrase', SECRET)).toBe(true);
    expect(kc.get('vault-passphrase')).toBe(SECRET);
    expect(text()).not.toContain(SECRET);
    expect(text()).not.toContain(KEYCHAIN_SET_FAILED_MSG);
  });

  it('Grenzwerte: Laenge bis MACOS_MAX_VALUE_LEN, ein Zeichen mehr abgelehnt', () => {
    const sec = fakeSecurity();
    const kc = new MacOSKeychain(undefined, sec.exec, sec.run);
    expect(kc.set('a', 'x'.repeat(MACOS_MAX_VALUE_LEN))).toBe(true);
    expect(kc.set('a', 'x'.repeat(MACOS_MAX_VALUE_LEN + 1))).toBe(false);
  });

  it.each([
    ['leer', ''],
    ['Zeilenumbruch', 'zeile1\nzeile2'],
    ['Wagenruecklauf', 'a\rb'],
    ['NUL', 'a\0b'],
    ['Leerzeichen am Rand', ' geheim '],
    ['Nicht-ASCII', 'geheimä'],
  ])('lehnt ungeeignete Werte ab (%s), ohne security aufzurufen', (_name, value) => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity();
    expect(new MacOSKeychain(log, sec.exec, sec.run).set('vault-passphrase', value)).toBe(false);
    expect(sec.calls).toHaveLength(0);
    expect(text()).toContain('"code":"WERT_UNGEEIGNET"');
  });

  it('lehnt Konto-Namen ab, die den Parser von `security -i` stoeren koennten', () => {
    const sec = fakeSecurity();
    const kc = new MacOSKeychain(undefined, sec.exec, sec.run);
    expect(kc.set('a b -X 00', SECRET)).toBe(false);
    expect(kc.set('-X', SECRET)).toBe(false);
    expect(kc.set('x'.repeat(65), SECRET)).toBe(false);
    expect(sec.calls).toHaveLength(0);
  });

  it('Gegenprobe liest anderen Wert: false, Code GEGENPROBE, Eintrag entfernt', () => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity({ readBack: () => 'etwas-anderes' });

    expect(new MacOSKeychain(log, sec.exec, sec.run).set('vault-passphrase', SECRET)).toBe(false);
    expect(sec.calls.map((c) => c.args[0])).toEqual(['-i', 'find-generic-password', 'delete-generic-password']);
    expect(sec.stored()).toBeNull();
    expect(text()).toContain('"code":"GEGENPROBE"');
    expect(text()).not.toContain(SECRET);
  });

  it('Gegenprobe liest nichts: false, Code GEGENPROBE, kein Aufraeumen noetig', () => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity({ readBack: () => null });

    expect(new MacOSKeychain(log, sec.exec, sec.run).set('vault-passphrase', SECRET)).toBe(false);
    expect(sec.calls.map((c) => c.args[0])).toEqual(['-i', 'find-generic-password']);
    expect(text()).toContain('"code":"GEGENPROBE"');
  });

  it('Aufraeumen nach Gegenprobe scheitert: Fehler GEGENPROBE_AUFRAEUMEN, kein Wert im Log', () => {
    const { log, text } = captureLogger();
    const sec = fakeSecurity({ readBack: () => 'etwas-anderes', deleteFails: true });

    expect(new MacOSKeychain(log, sec.exec, sec.run).set('vault-passphrase', SECRET)).toBe(false);
    expect(text()).toContain('"code":"GEGENPROBE_AUFRAEUMEN"');
    expect(text()).toContain('"level":50');
    expect(text()).not.toContain(SECRET);
  });
});

describe('LinuxSecretStore.set', () => {
  function linuxExec(fail: boolean): { exec: ExecFileSyncFn; calls: Call[] } {
    const calls: Call[] = [];
    let stored: string | null = null;
    const exec: ExecFileSyncFn = (file, args, options) => {
      const input = typeof options.input === 'string' ? options.input : undefined;
      calls.push({ file, args, input });
      if (args[0] === 'store') {
        if (fail) throw execError(file, [...args, input ?? ''], 1);
        stored = input ?? null;
        return Buffer.from('');
      }
      if (args[0] === 'lookup') return Buffer.from(stored ?? '');
      return Buffer.from('');
    };
    return { exec, calls };
  }

  it('Fehlschlag: Log enthaelt Meldung und Exit-Code, aber nie die Passphrase', () => {
    const { log, text } = captureLogger();
    const { exec, calls } = linuxExec(true);

    expect(new LinuxSecretStore(log, exec).set('vault-passphrase', SECRET)).toBe(false);
    const out = text();
    expect(out).toContain(KEYCHAIN_SET_FAILED_MSG);
    expect(out).toContain('"code":1');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('"err"');
    expect(argvOf(calls)).not.toContain(SECRET);
  });

  it('Erfolg: Wert per stdin, nicht in argv, wieder lesbar', () => {
    const { exec, calls } = linuxExec(false);
    const store = new LinuxSecretStore(undefined, exec);

    expect(store.set('vault-passphrase', SECRET)).toBe(true);
    expect(store.get('vault-passphrase')).toBe(SECRET);
    expect(argvOf(calls)).not.toContain(SECRET);
  });
});
