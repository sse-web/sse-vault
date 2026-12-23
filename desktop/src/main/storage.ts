import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG, sanitizeConfig } from "../core/config";
import type { DesktopConfig } from "../core/types";
import type { SessionFile } from "../core/session-store";

/** Writes via a temp file + rename so a crash can never leave a half-written config/session file. Owner-only permissions. */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

export function fileSessionStore(file: string): SessionFile {
  return {
    read: () => {
      try {
        return fs.readFileSync(file);
      } catch {
        return null;
      }
    },
    write: (d) => writeFileAtomic(file, d),
    remove: () => {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

/** Non-secret preferences only (theme, timeouts...). Validated on every read, so a hand-edited file cannot inject values. */
export class ConfigStore {
  private cur: DesktopConfig = DEFAULT_CONFIG;
  constructor(private readonly file: string) {
    try {
      this.cur = sanitizeConfig(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      this.cur = { ...DEFAULT_CONFIG };
    }
  }
  get(): DesktopConfig {
    return this.cur;
  }
  set(c: DesktopConfig) {
    this.cur = sanitizeConfig(c);
    try {
      writeFileAtomic(this.file, JSON.stringify(this.cur, null, 2));
    } catch {
      /* preferences are best effort */
    }
  }
}
