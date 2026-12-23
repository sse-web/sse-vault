/**
 * Inactivity auto-lock. Timers and the clock are injected so the behaviour is deterministic in tests.
 *
 * `activity()` is called (throttled by the caller or not) for every user input in the app window. Instead of
 * re-arming a timer on every keystroke, one timer is armed for the full period; when it fires it checks how long
 * the user was really idle and re-arms for the remainder if they were active in between.
 */
export interface TimerApi {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export class AutoLockTimer {
  private handle: unknown = null;
  private lastActivity = 0;
  private periodMs = 0;
  private running = false;

  constructor(private readonly timers: TimerApi, private readonly onLock: () => void) {}

  get isRunning() {
    return this.running;
  }

  start(minutes: number) {
    this.stop();
    this.periodMs = Math.max(1, minutes) * 60_000;
    this.lastActivity = this.timers.now();
    this.running = true;
    this.arm(this.periodMs);
  }

  /** Changes the period without treating it as user activity. */
  setMinutes(minutes: number) {
    if (!this.running) return;
    this.periodMs = Math.max(1, minutes) * 60_000;
    this.clear();
    this.arm(Math.max(0, this.lastActivity + this.periodMs - this.timers.now()));
  }

  activity() {
    if (this.running) this.lastActivity = this.timers.now();
  }

  /** Milliseconds until the vault locks (null if not running). */
  remainingMs(): number | null {
    return this.running ? Math.max(0, this.lastActivity + this.periodMs - this.timers.now()) : null;
  }

  stop() {
    this.clear();
    this.running = false;
  }

  private clear() {
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }

  private arm(ms: number) {
    this.handle = this.timers.setTimeout(() => {
      this.handle = null;
      if (!this.running) return;
      const idle = this.timers.now() - this.lastActivity;
      if (idle >= this.periodMs) {
        this.running = false;
        this.onLock();
      } else {
        this.arm(this.periodMs - idle);
      }
    }, ms);
  }
}
