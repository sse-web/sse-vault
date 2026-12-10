import { createHash } from "node:crypto";

export interface ClipboardLike {
  readText(): string;
  writeText(text: string): void;
  clear(): void;
}
export interface GuardTimers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * Puts a secret on the clipboard and removes it again.
 *
 *  - The clipboard is cleared after `seconds`, but ONLY if it still holds what we put there. If the user copied
 *    something else in the meantime, their data is left alone.
 *  - Only a SHA-256 digest of the secret is kept (to recognise it later), never the secret itself.
 *  - A newer copy cancels the older timer. `clearNow()` is used on lock, sign-out and quit.
 *
 * Limits (documented, not hidden): other apps can read the clipboard while the secret is on it, and Windows
 * clipboard history / cloud clipboard or a clipboard manager may keep a copy that this class cannot remove.
 */
export class ClipboardGuard {
  private handle: unknown = null;
  private lastDigest: string | null = null;
  private expiresAt: number | null = null;

  constructor(
    private readonly clipboard: ClipboardLike,
    private readonly timers: GuardTimers,
    private readonly onChange?: (state: { active: boolean; expiresAt: number | null }) => void
  ) {}

  copy(text: string, seconds: number): { expiresAt: number } {
    this.cancelTimer();
    this.clipboard.writeText(text);
    this.lastDigest = digest(text);
    const ms = Math.max(1, seconds) * 1000;
    this.expiresAt = this.timers.now() + ms;
    this.handle = this.timers.setTimeout(() => {
      this.handle = null;
      this.clearIfOurs();
    }, ms);
    this.onChange?.({ active: true, expiresAt: this.expiresAt });
    return { expiresAt: this.expiresAt };
  }

  /** Clears the clipboard if (and only if) it still contains the last secret we copied. Returns true if cleared. */
  clearNow(): boolean {
    this.cancelTimer();
    return this.clearIfOurs();
  }

  get active() {
    return this.lastDigest !== null;
  }

  private clearIfOurs(): boolean {
    let cleared = false;
    if (this.lastDigest !== null) {
      let current = "";
      try {
        current = this.clipboard.readText();
      } catch {
        current = "";
      }
      if (current !== "" && digest(current) === this.lastDigest) {
        this.clipboard.clear();
        cleared = true;
      }
    }
    this.lastDigest = null;
    this.expiresAt = null;
    this.onChange?.({ active: false, expiresAt: null });
    return cleared;
  }

  private cancelTimer() {
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }
}
