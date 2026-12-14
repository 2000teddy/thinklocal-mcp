// Copyright (c) 2026 Christian — ThinkLocal/ThinkHub. Licensed under the Elastic License 2.0 (ELv2). See LICENSE.
/**
 * keychain.ts — OS-Keychain-Integration (macOS Keychain + Linux libsecret)
 *
 * Keine native npm-Dependencies — nutzt System-Befehle:
 * - macOS: `security` CLI (Keychain Access)
 * - Linux: `secret-tool` CLI (libsecret / GNOME Keyring)
 *
 * SECURITY: Alle Befehle nutzen execFileSync (Array-Argumente)
 * statt execSync (Shell-String) um Shell-Injection zu verhindern.
 *
 * Fallback: Wenn Keychain nicht verfuegbar, wird null zurueckgegeben
 * und der Vault nutzt die Datei-basierte Verschluesselung.
 */

import { execFileSync, spawnSync, type ExecFileSyncOptions } from 'node:child_process';
import { platform } from 'node:os';
import type { Logger } from 'pino';

const SERVICE_NAME = 'thinklocal-mcp';
const PLATFORM = platform();

/** Signatur von execFileSync, austauschbar fuer Tests. */
export type ExecFileSyncFn = (
  file: string,
  args: readonly string[],
  options: ExecFileSyncOptions,
) => Buffer | string;

/** Ergebnis eines Aufrufs mit stdin-Eingabe; stderr wird nur nach Codes durchsucht. */
export interface StdinRunResult {
  status: number | null;
  signal?: string | null;
  stderr: string;
  error?: Error;
}

/** Fuehrt `file args` mit `input` auf stdin aus (stdout verworfen, stderr gesammelt). */
export type StdinRunFn = (file: string, args: readonly string[], input: string) => StdinRunResult;

const defaultStdinRun: StdinRunFn = (file, args, input) => {
  const r = spawnSync(file, [...args], {
    input, encoding: 'utf8', stdio: ['pipe', 'ignore', 'pipe'], timeout: 5000,
  });
  return {
    status: r.status, signal: r.signal, stderr: r.stderr ?? '', ...(r.error ? { error: r.error } : {}),
  };
};

/**
 * Hoechstlaenge fuer macOS-Werte. `security -i` mit `-X <hex>` speichert laengere
 * Werte unverkuerzt (gemessen 14.12.2026 mit 2000 Zeichen). Die Grenze haelt die
 * Kommandozeile auch mit dem laengsten Konto-Namen unter 4096 Bytes.
 */
export const MACOS_MAX_VALUE_LEN = 1900;

/** Logmeldung bei fehlgeschlagener Speicherung – ohne Wert, ohne Befehlszeile. */
export const KEYCHAIN_SET_FAILED_MSG = 'Keychain: Schlüsselbund-Speicherung fehlgeschlagen';

/** Konto-Namen, die unverfaelscht durch den Parser von `security -i` gehen. */
const SAFE_ACCOUNT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

/**
 * Werte, die `find-generic-password -w` unveraendert zurueckgibt: druckbares ASCII
 * ohne Leerraum am Rand (`get()` trimmt; Nicht-ASCII gibt `security` als Hex aus).
 */
const SAFE_MACOS_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

/**
 * Liefert nur ein unbedenkliches Fehlermerkmal (Exit-Code, errno-Code oder Signal).
 *
 * SECURITY: Das Fehlerobjekt von execFileSync darf NIE geloggt werden. `cmd`,
 * `spawnargs`, `message` und `stack` enthalten die komplette Befehlszeile – frueher
 * samt Vault-Passphrase (`-w <wert>`), die so bei jedem Daemon-Start im Log landete.
 */
export function keychainErrorCode(err: unknown): number | string {
  if (err && typeof err === 'object') {
    const e = err as { status?: unknown; code?: unknown; signal?: unknown };
    if (Number.isInteger(e.status)) return e.status as number;
    if (typeof e.code === 'string' && /^E[A-Z0-9_]{1,48}$/.test(e.code)) return e.code;
    if (typeof e.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(e.signal)) return e.signal;
  }
  return 'unbekannt';
}

/** OSStatus aus der stderr-Zeile `add-generic-password: returned -61` (nur Ziffern, 32 Bit). */
export function securityOsStatus(stderr: string): number | null {
  const m = /returned (-?\d{1,10})\b/.exec(stderr);
  return m ? Number(m[1]) : null;
}

export interface KeychainStore {
  /** Speichert einen Wert im OS-Keychain */
  set(account: string, value: string): boolean;
  /** Liest einen Wert aus dem OS-Keychain */
  get(account: string): string | null;
  /** Loescht einen Wert aus dem OS-Keychain */
  delete(account: string): boolean;
  /** Prueft ob der Keychain verfuegbar ist */
  isAvailable(): boolean;
}

/**
 * Erstellt einen Keychain-Store fuer die aktuelle Plattform.
 * Gibt null zurueck wenn keine Keychain verfuegbar ist.
 */
export function createKeychainStore(log?: Logger): KeychainStore | null {
  if (PLATFORM === 'darwin') {
    const store = new MacOSKeychain(log);
    if (store.isAvailable()) return store;
  } else if (PLATFORM === 'linux') {
    const store = new LinuxSecretStore(log);
    if (store.isAvailable()) return store;
  }
  log?.debug({ platform: PLATFORM }, 'Kein OS-Keychain verfuegbar — Datei-Fallback');
  return null;
}

// --- macOS Keychain (security CLI) ---

export class MacOSKeychain implements KeychainStore {
  constructor(
    private log?: Logger,
    private exec: ExecFileSyncFn = execFileSync,
    private run: StdinRunFn = defaultStdinRun,
  ) {}

  isAvailable(): boolean {
    try {
      this.exec('which', ['security'], { stdio: 'ignore', timeout: 5000 });
      return true;
    } catch { return false; }
  }

  set(account: string, value: string): boolean {
    if (!SAFE_ACCOUNT.test(account) || value.length > MACOS_MAX_VALUE_LEN || !SAFE_MACOS_VALUE.test(value)) {
      this.log?.warn({ account, code: 'WERT_UNGEEIGNET' }, KEYCHAIN_SET_FAILED_MSG);
      return false;
    }
    // SECURITY: Der Wert steht weder in argv (`ps`) noch in einem Fehlerobjekt.
    // Das Kommando geht per stdin an `security -i`, der Wert hex-kodiert (`-X`).
    // Nicht `-w` ohne Wert: dessen Prompt liest von /dev/tty, sobald ein Terminal
    // da ist (haengt dann bis zum Timeout), und kuerzt still auf 128 Zeichen.
    // `-U` aktualisiert einen vorhandenen Eintrag; kein delete vorab, damit ein
    // fehlgeschlagenes Schreiben den alten Eintrag nicht zerstoert.
    const hex = Buffer.from(value, 'utf8').toString('hex');
    const r = this.run('security', ['-i'], `add-generic-password -s ${SERVICE_NAME} -a ${account} -U -X ${hex}\n`);
    // `security -i` meldet Fehler nur auf stderr (Exit-Code ohne Terminal 0) und
    // schreibt im Erfolgsfall nichts dorthin (gemessen mit und ohne Terminal).
    // Jede stderr-Ausgabe gilt daher als Fehler; geloggt wird nur der Code.
    const osStatus = securityOsStatus(r.stderr);
    if (r.error || r.status !== 0 || r.stderr.trim() !== '') {
      const code = r.error
        ? keychainErrorCode(r.error)
        : (osStatus ?? (r.status !== 0 ? keychainErrorCode({ status: r.status, signal: r.signal }) : 'STDERR'));
      this.log?.warn({ account, code }, KEYCHAIN_SET_FAILED_MSG);
      return false;
    }
    // Gegenprobe: nur ein unveraendert lesbarer Wert gilt als gespeichert. Ein
    // abweichender Eintrag wird entfernt, sonst laese der naechste Start ihn als
    // (falsche) Passphrase, bevor er auf die Datei zurueckfaellt.
    const readBack = this.get(account);
    if (readBack !== value) {
      if (readBack === null || this.delete(account)) {
        this.log?.warn({ account, code: 'GEGENPROBE' }, KEYCHAIN_SET_FAILED_MSG);
      } else {
        this.log?.error({ account, code: 'GEGENPROBE_AUFRAEUMEN' }, KEYCHAIN_SET_FAILED_MSG);
      }
      return false;
    }
    this.log?.debug({ account }, 'Keychain: Wert gespeichert (macOS)');
    return true;
  }

  get(account: string): string | null {
    try {
      const result = this.exec('security', [
        'find-generic-password', '-s', SERVICE_NAME, '-a', account, '-w',
      ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      return result.toString().trim();
    } catch {
      return null;
    }
  }

  delete(account: string): boolean {
    try {
      this.exec('security', [
        'delete-generic-password', '-s', SERVICE_NAME, '-a', account,
      ], { stdio: 'ignore', timeout: 5000 });
      return true;
    } catch {
      return false; // Nicht vorhanden
    }
  }
}

// --- Linux Secret Store (secret-tool / libsecret) ---

export class LinuxSecretStore implements KeychainStore {
  constructor(
    private log?: Logger,
    private exec: ExecFileSyncFn = execFileSync,
  ) {}

  isAvailable(): boolean {
    try {
      this.exec('which', ['secret-tool'], { stdio: 'ignore', timeout: 5000 });
      return true;
    } catch { return false; }
  }

  set(account: string, value: string): boolean {
    try {
      // SECURITY: Wert via stdin uebergeben, nicht als Shell-Argument
      this.exec('secret-tool', [
        'store', '--label', `${SERVICE_NAME}: ${account}`,
        'service', SERVICE_NAME, 'account', account,
      ], { input: value, stdio: ['pipe', 'ignore', 'ignore'], timeout: 10_000 });
      this.log?.debug({ account }, 'Keychain: Wert gespeichert (Linux)');
      return true;
    } catch (err) {
      this.log?.warn({ account, code: keychainErrorCode(err) }, KEYCHAIN_SET_FAILED_MSG);
      return false;
    }
  }

  get(account: string): string | null {
    try {
      const result = this.exec('secret-tool', [
        'lookup', 'service', SERVICE_NAME, 'account', account,
      ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      const val = result.toString().trim();
      return val || null;
    } catch {
      return null;
    }
  }

  delete(account: string): boolean {
    try {
      this.exec('secret-tool', [
        'clear', 'service', SERVICE_NAME, 'account', account,
      ], { stdio: 'ignore', timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }
}
