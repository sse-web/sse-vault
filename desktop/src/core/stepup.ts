/**
 * "Step-up" re-authentication for sensitive actions (export, revoking devices, weakening security settings, ...).
 *
 * The desktop app asks for the vault PIN again unless it was confirmed within the last `windowMs`. The PIN is checked
 * by the existing server endpoint (POST /api/vault/reauth); this class only remembers WHEN that last succeeded and the
 * short-lived reauth token the server returned (needed for server-enforced actions such as wallet reveal).
 * Nothing here is persisted; locking clears it.
 */
export class StepUpGate {
  private verifiedAt: number | null = null;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** True if a PIN confirmation within the window already covers this action. */
  isFresh(windowMs: number): boolean {
    return this.verifiedAt !== null && this.now() - this.verifiedAt <= windowMs;
  }

  record(reauthToken: string, expiresInSec: number) {
    this.verifiedAt = this.now();
    this.token = { value: reauthToken, expiresAt: this.now() + Math.max(0, expiresInSec) * 1000 };
  }

  /** The server reauth token, if it has not expired yet. */
  currentToken(): string | null {
    if (!this.token) return null;
    if (this.now() >= this.token.expiresAt) {
      this.token = null;
      return null;
    }
    return this.token.value;
  }

  reset() {
    this.verifiedAt = null;
    this.token = null;
  }
}
