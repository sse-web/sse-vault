import type { Category, ItemInput } from "./types";
import { normalizeEntryUrl } from "./security-policy";
import type { CopyField } from "./types";
import { LIMITS } from "./config";

/** The renderer is untrusted input to the main process. Everything crossing IPC is validated here. */
export class ValidationError extends Error {}

const CATEGORIES = new Set(["personal", "work", "dev", "gaming", "finance", "social", "other"]);
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

export function parseId(v: unknown): string {
  if (typeof v !== "string" || !ID_RE.test(v)) throw new ValidationError("Invalid id.");
  return v;
}

export function parsePin(v: unknown): string {
  if (typeof v !== "string" || !/^\d{6}$/.test(v)) throw new ValidationError("Enter your 6-digit PIN.");
  return v;
}

export function parseCopyField(v: unknown): CopyField {
  if (typeof v === "string" && (["password", "totp", "notes", "username", "email", "url"].includes(v) || /^custom:\d{1,2}$/.test(v))) {
    return v as CopyField;
  }
  throw new ValidationError("Invalid field.");
}

function str(v: unknown, max: number, name: string, { allowEmpty = true } = {}): string {
  if (typeof v !== "string") throw new ValidationError(`${name} must be text.`);
  if (v.length > max) throw new ValidationError(`${name} is too long (max ${max}).`);
  if (!allowEmpty && v.trim() === "") throw new ValidationError(`${name} is required.`);
  return v;
}

/**
 * Only whitelisted login/note fields are accepted. Card/wallet fields, security codes and any unknown key are rejected,
 * so the desktop app cannot be used (or tricked) into sending data the server treats as sensitive.
 */
export function parseItemInput(raw: unknown, mode: "create" | "update"): ItemInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("Invalid entry.");
  const r = raw as Record<string, unknown>;
  const allowed = new Set(["entryType", "label", "url", "authType", "oauthProvider", "category", "email", "username", "password", "totpSecret", "notes", "favorite", "tags", "folderId", "customFields", "hasPasskey", "noteFormat"]);
  for (const k of Object.keys(r)) if (!allowed.has(k)) throw new ValidationError(`Field not allowed: ${k}`);

  const out: ItemInput = {};
  if (r.entryType !== undefined) {
    if (r.entryType !== "login" && r.entryType !== "note") throw new ValidationError("Only logins and notes can be created on desktop.");
    out.entryType = r.entryType;
  } else if (mode === "create") out.entryType = "login";
  if (r.label !== undefined) out.label = str(r.label, 120, "Name").trim();
  if (r.url !== undefined) {
    const t = str(r.url, 2048, "Website");
    if (t.trim() === "") out.url = "";
    else {
      const n = normalizeEntryUrl(t);
      if (!n) throw new ValidationError("Enter a valid website address (http or https).");
      out.url = n;
    }
  }
  if (r.authType !== undefined) {
    if (r.authType !== "password" && r.authType !== "oauth") throw new ValidationError("Invalid sign-in type.");
    out.authType = r.authType;
  }
  if (r.oauthProvider !== undefined) out.oauthProvider = str(r.oauthProvider, 60, "Provider");
  if (r.category !== undefined) {
    if (typeof r.category !== "string" || !CATEGORIES.has(r.category)) throw new ValidationError("Invalid category.");
    out.category = r.category as Category;
  }
  if (r.email !== undefined) out.email = str(r.email, 254, "Email").trim();
  if (r.username !== undefined) out.username = str(r.username, 254, "Username").trim();
  if (r.password !== undefined) out.password = str(r.password, 1024, "Password");
  if (r.totpSecret !== undefined) out.totpSecret = str(r.totpSecret, 512, "2FA secret").trim();
  if (r.notes !== undefined) out.notes = str(r.notes, 20_000, "Notes");
  if (r.favorite !== undefined) {
    if (typeof r.favorite !== "boolean") throw new ValidationError("Invalid favourite flag.");
    out.favorite = r.favorite;
  }
  if (r.hasPasskey !== undefined) {
    if (typeof r.hasPasskey !== "boolean") throw new ValidationError("Invalid passkey flag.");
    out.hasPasskey = r.hasPasskey;
  }
  if (r.noteFormat !== undefined) {
    if (r.noteFormat !== "plain" && r.noteFormat !== "markdown") throw new ValidationError("Invalid note format.");
    out.noteFormat = r.noteFormat;
  }
  if (r.tags !== undefined) {
    if (!Array.isArray(r.tags) || r.tags.length > 20) throw new ValidationError("Too many tags.");
    out.tags = r.tags.map((t) => str(t, 40, "Tag").trim()).filter(Boolean);
  }
  if (r.folderId !== undefined) out.folderId = r.folderId === null ? null : parseId(r.folderId);
  if (r.customFields !== undefined) {
    if (!Array.isArray(r.customFields) || r.customFields.length > 20) throw new ValidationError("Too many custom fields.");
    out.customFields = r.customFields.map((f, n) => {
      if (!f || typeof f !== "object") throw new ValidationError("Invalid custom field.");
      const o = f as Record<string, unknown>;
      return {
        id: typeof o.id === "string" && o.id.length <= 64 ? o.id : `cf_${n}`,
        label: str(o.label ?? "", 60, "Field name").trim(),
        value: str(o.value ?? "", 2000, "Field value"),
        hidden: o.hidden === true,
      };
    });
  }
  if (mode === "create" && !(out.label || out.url)) throw new ValidationError("Give the entry a name or a website.");
  return out;
}

export function parseConfigPatch(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("Invalid settings.");
  return raw as Record<string, unknown>;
}

export const _limits = LIMITS;
