/**
 * Persists the sign-in session token using the operating system's secret storage, or not at all.
 *
 * The caller injects a `SecretBox` (Electron's `safeStorage`: Windows DPAPI, macOS Keychain, Linux libsecret/kwallet)
 * and a tiny file API, so the policy below is unit tested without Electron.
 *
 * Policy:
 *  - If OS encryption is unavailable, or Linux fell back to the "basic_text" backend (which is NOT encryption), the
 *    token is NOT written to disk; the session lives in memory until the app quits.
 *  - The file is bound to the API base URL: a token saved for one server is never loaded for another.
 *  - Anything unreadable (corrupt, decrypted with another user's key, wrong version) is deleted, never trusted.
 *  - Only the session token is stored. The vault PIN, PIN-unlock token and vault data are never written to disk.
 */
export interface SecretBox {
  isAvailable(): boolean;
  /** Electron: safeStorage.getSelectedStorageBackend() on Linux ('basic_text', 'gnome_libsecret', 'kwallet5', ...); null elsewhere. */
  backend(): string | null;
  encrypt(plain: string): Uint8Array;
  decrypt(data: Uint8Array): string;
}
export interface SessionFile {
  read(): Uint8Array | null;
  write(data: Uint8Array): void;
  remove(): void;
}

const UNSAFE_BACKENDS = new Set(["basic_text", "unknown"]);
const VERSION = 1;

export interface PersistenceStatus {
  available: boolean;
  backend: string | null;
  reason: string | null;
}

export function persistenceStatus(box: SecretBox): PersistenceStatus {
  const backend = box.backend();
  if (!box.isAvailable()) {
    return { available: false, backend, reason: "Operating system secret storage is not available, so the session is kept in memory only." };
  }
  if (backend && UNSAFE_BACKENDS.has(backend)) {
    return {
      available: false,
      backend,
      reason: "No system keyring was found (the fallback would store the session without real encryption), so it is kept in memory only.",
    };
  }
  return { available: true, backend, reason: null };
}

export class SessionStore {
  constructor(private readonly box: SecretBox, private readonly file: SessionFile) {}

  status(): PersistenceStatus {
    return persistenceStatus(this.box);
  }

  /** Saves the token; returns false (and writes nothing) when persistence is not safe. */
  save(token: string, apiBase: string): boolean {
    if (!this.status().available) {
      this.file.remove(); // never leave an older file behind that could be loaded later
      return false;
    }
    const envelope = JSON.stringify({ v: VERSION, apiBase, savedAt: Date.now(), token });
    this.file.write(this.box.encrypt(envelope));
    return true;
  }

  load(apiBase: string): string | null {
    if (!this.status().available) return null;
    const data = this.file.read();
    if (!data) return null;
    try {
      const obj = JSON.parse(this.box.decrypt(data)) as { v?: number; apiBase?: string; token?: string };
      if (obj.v !== VERSION || typeof obj.token !== "string" || obj.token.length === 0 || obj.apiBase !== apiBase) {
        this.file.remove();
        return null;
      }
      return obj.token;
    } catch {
      this.file.remove();
      return null;
    }
  }

  exists(): boolean {
    return this.file.read() !== null;
  }

  clear() {
    this.file.remove();
  }
}
