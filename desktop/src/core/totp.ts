import { createHmac } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(input: string): Buffer | null {
  const clean = input.replace(/[\s=-]/g, "").toUpperCase();
  if (!clean) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

interface TotpParams {
  secret: Buffer;
  digits: number;
  period: number;
  algorithm: "sha1" | "sha256" | "sha512";
}

/** Accepts a bare base32 secret or a full otpauth://totp/... URI (digits, period and algorithm are honoured). */
export function parseTotpSecret(input: string): TotpParams | null {
  const raw = input.trim();
  let secretText = raw;
  let digits = 6;
  let period = 30;
  let algorithm: TotpParams["algorithm"] = "sha1";
  if (/^otpauth:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      if (u.hostname.toLowerCase() !== "totp") return null;
      secretText = u.searchParams.get("secret") || "";
      const d = Number(u.searchParams.get("digits") || 6);
      const p = Number(u.searchParams.get("period") || 30);
      if (d === 6 || d === 7 || d === 8) digits = d;
      if (Number.isInteger(p) && p >= 10 && p <= 120) period = p;
      const a = (u.searchParams.get("algorithm") || "SHA1").toLowerCase();
      if (a === "sha1" || a === "sha256" || a === "sha512") algorithm = a;
    } catch {
      return null;
    }
  }
  const secret = base32Decode(secretText);
  if (!secret || secret.length < 10) return null;
  return { secret, digits, period, algorithm };
}

/** RFC 6238 time-based one-time password. */
export function totpCode(input: string, nowMs: number): { code: string; remainingSec: number; period: number } | null {
  const p = parseTotpSecret(input);
  if (!p) return null;
  const counter = Math.floor(nowMs / 1000 / p.period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(p.algorithm, p.secret).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  const code = String(bin % 10 ** p.digits).padStart(p.digits, "0");
  return { code, remainingSec: p.period - (Math.floor(nowMs / 1000) % p.period), period: p.period };
}
