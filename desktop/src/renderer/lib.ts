import type { IpcResult } from "../core/ipc";

export class UiError extends Error {
  constructor(public code: string, message: string, public status?: number) {
    super(message);
  }
}

/** Unwraps the {ok,data|error} envelope every IPC call returns. */
export async function unwrap<T>(p: Promise<IpcResult<T>>): Promise<T> {
  const r = await p;
  if (r.ok) return r.data;
  throw new UiError(r.error.code, r.error.message, r.error.status);
}

export const sse = () => window.sse;

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : "Something went wrong.";
}

/** Random password from the OS CSPRNG (renderer-local: a freshly generated password is not a vault secret yet). */
export function generatePassword(length = 20): string {
  const sets = ["abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "!@#$%^&*-_=+?"];
  const all = sets.join("");
  const rnd = (n: number) => {
    const max = Math.floor(0x100000000 / n) * n; // rejection sampling: no modulo bias
    const a = new Uint32Array(1);
    do crypto.getRandomValues(a);
    while (a[0] >= max);
    return a[0] % n;
  };
  const out = sets.map((s) => s[rnd(s.length)]); // at least one of each class
  while (out.length < length) out.push(all[rnd(all.length)]);
  for (let i = out.length - 1; i > 0; i--) {
    const j = rnd(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join("");
}
