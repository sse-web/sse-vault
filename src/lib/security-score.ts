/**
 * Security Dashboard scoring (pure, no I/O, unit-tested).
 *
 * Model: nine factors, each worth a fixed number of points (total 100).
 * A factor's penalty is proportional to the share of applicable items that
 * are affected (at least 1 point when anything is affected). Factors whose data
 * is unavailable ("unknown": breach check never run, sessions failed to load)
 * are EXCLUDED from both the earned and the maximum points, and the score is
 * `earned / max * 100`. The UI states this explicitly, so an unchecked area is
 * never silently counted as safe or as unsafe.
 */

import { evaluatePasswordStrength } from "./domain";
import type {
  SecurityOverviewDTO,
  StoredBreachSummaryDTO,
} from "./device-types";

export type FactorId =
  | "weak"
  | "reused"
  | "breached"
  | "twofa"
  | "recoveryCodes"
  | "account"
  | "sessions"
  | "backup"
  | "keyHealth";

export type FactorStatus = "good" | "warn" | "bad" | "unknown";
export type Severity = "critical" | "high" | "medium" | "low" | "info";

export interface AuditItem {
  id: string;
  entryType: "login" | "note" | "card";
  authType: "password" | "oauth";
  password: string | null;
  totpSecret: string | null;
  hasPasskey: boolean;
  domainKey: string;
  appName: string;
  label: string;
  email: string | null;
  username: string | null;
  securityCodes: Array<{ used: boolean }>;
  decryptionStatus: string;
}

export interface ScoreFactor {
  id: FactorId;
  title: string;
  max: number;
  earned: number;
  status: FactorStatus;
  /** Plain-language "how this was calculated" line. */
  explanation: string;
  affected: number;
  applicable: number;
}

export interface Recommendation {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  action: { label: string; href: string } | null;
}

export interface SecurityAnalysis {
  score: number;
  grade: "Excellent" | "Good" | "Fair" | "At risk";
  /** Share of the full 100 points that could actually be assessed. */
  coveragePercent: number;
  factors: ScoreFactor[];
  weakPasswords: AuditItem[];
  reusedGroups: AuditItem[][];
  reusedCount: number;
  /** Password logins with neither TOTP nor a passkey. */
  missingTwoFactor: AuditItem[];
  /** Password logins that have TOTP but no passkey (informational). */
  missingPasskeyOnly: AuditItem[];
  lowCodes: Array<{ item: AuditItem; left: number; total: number }>;
  breachedItems: Array<{ item: AuditItem; count: number }>;
  oauthCount: number;
  loginCount: number;
  recommendations: Recommendation[];
  /** Pending checks that would sharpen the score. */
  pending: Array<"breach" | "sessions">;
}

export interface AnalyzeInput {
  items: AuditItem[];
  overview: Pick<SecurityOverviewDTO, "account" | "sessions" | "backup"> | null;
  breach: StoredBreachSummaryDTO | null;
  now?: number;
}

const DAY = 24 * 60 * 60 * 1000;
export const BACKUP_STALE_DAYS = 30;

export function gradeFor(score: number): SecurityAnalysis["grade"] {
  if (score >= 90) return "Excellent";
  if (score >= 75) return "Good";
  if (score >= 55) return "Fair";
  return "At risk";
}

function proportional(max: number, affected: number, applicable: number): number {
  if (applicable <= 0 || affected <= 0) return 0;
  const raw = Math.round(max * Math.min(1, affected / applicable));
  return Math.min(max, Math.max(1, raw));
}

function status(penalty: number, max: number): FactorStatus {
  if (penalty <= 0) return "good";
  return penalty >= max * 0.5 ? "bad" : "warn";
}

export function analyzeSecurity(input: AnalyzeInput): SecurityAnalysis {
  const now = input.now ?? Date.now();
  const { items, overview, breach } = input;

  const logins = items.filter((i) => i.entryType === "login");
  const pwLogins = logins.filter((i) => i.authType === "password");
  const withPassword = pwLogins.filter((i) => Boolean(i.password));
  const oauthCount = logins.filter((i) => i.authType === "oauth").length;

  const weakPasswords = withPassword.filter(
    (i) => evaluatePasswordStrength(i.password as string).score <= 2
  );

  const pwMap = new Map<string, AuditItem[]>();
  for (const i of withPassword) {
    const list = pwMap.get(i.password as string) || [];
    list.push(i);
    pwMap.set(i.password as string, list);
  }
  const reusedGroups = Array.from(pwMap.values()).filter((g) => g.length > 1);
  const reusedCount = reusedGroups.reduce((n, g) => n + g.length, 0);

  const missingTwoFactor = pwLogins.filter((i) => !i.totpSecret && !i.hasPasskey);
  const missingPasskeyOnly = pwLogins.filter((i) => i.totpSecret && !i.hasPasskey);

  const withCodes = items.filter((i) => i.securityCodes.length > 0);
  const lowCodes = withCodes
    .map((item) => ({
      item,
      left: item.securityCodes.filter((c) => !c.used).length,
      total: item.securityCodes.length,
    }))
    .filter((x) => x.left <= 2);

  const lockedCount = items.filter((i) => i.decryptionStatus === "locked").length;
  const recoveredCount = items.filter(
    (i) => i.decryptionStatus === "recovered_db_hex" || i.decryptionStatus === "recovered_legacy_env"
  ).length;

  const byId = new Map(items.map((i) => [i.id, i]));
  const breachedItems = (breach?.compromised || [])
    .map((c) => ({ item: byId.get(c.id) as AuditItem | undefined, count: c.count }))
    .filter((x): x is { item: AuditItem; count: number } => Boolean(x.item));

  const factors: ScoreFactor[] = [];
  const push = (f: Omit<ScoreFactor, "earned" | "status"> & { penalty: number; unknown?: boolean }) => {
    const { penalty, unknown, ...rest } = f;
    factors.push({
      ...rest,
      earned: unknown ? 0 : rest.max - penalty,
      status: unknown ? "unknown" : status(penalty, rest.max),
    });
  };

  // 1. Weak passwords (20)
  push({
    id: "weak",
    title: "Password strength",
    max: 20,
    penalty: proportional(20, weakPasswords.length, withPassword.length),
    unknown: withPassword.length === 0,
    affected: weakPasswords.length,
    applicable: withPassword.length,
    explanation:
      withPassword.length === 0
        ? "No saved passwords to assess yet."
        : `${weakPasswords.length} of ${withPassword.length} saved passwords rate Weak or Fair. Points lost are proportional to that share.`,
  });

  // 2. Reused passwords (15)
  push({
    id: "reused",
    title: "Unique passwords",
    max: 15,
    penalty: proportional(15, reusedCount, withPassword.length),
    unknown: withPassword.length === 0,
    affected: reusedCount,
    applicable: withPassword.length,
    explanation:
      withPassword.length === 0
        ? "No saved passwords to compare yet."
        : `${reusedCount} of ${withPassword.length} passwords are shared with at least one other account.`,
  });

  // 3. Breached passwords (20) - unknown until a check has run
  const breachChecked = breach ? breach.checkedCount : 0;
  push({
    id: "breached",
    title: "Known data breaches",
    max: 20,
    penalty: proportional(20, breachedItems.length, Math.max(breachChecked, 1)),
    unknown: !breach || breach.checkedCount === 0,
    affected: breachedItems.length,
    applicable: breachChecked,
    explanation: !breach
      ? "Run a breach check to include this factor. Until then it is left out of your score, not counted as safe."
      : `${breachedItems.length} of ${breach.checkedCount} checked passwords appeared in public breaches${
          breach.uncheckedCount > 0 ? ` (${breach.uncheckedCount} could not be checked)` : ""
        }.`,
  });

  // 4. Two-factor / passkey coverage (15)
  push({
    id: "twofa",
    title: "2FA & passkey coverage",
    max: 15,
    penalty: proportional(15, missingTwoFactor.length, pwLogins.length),
    unknown: pwLogins.length === 0,
    affected: missingTwoFactor.length,
    applicable: pwLogins.length,
    explanation:
      pwLogins.length === 0
        ? "No password logins to assess."
        : `${missingTwoFactor.length} of ${pwLogins.length} password logins have neither a TOTP secret nor a passkey recorded.`,
  });

  // 5. Recovery codes (5)
  push({
    id: "recoveryCodes",
    title: "Recovery codes",
    max: 5,
    penalty: proportional(5, lowCodes.length, withCodes.length),
    unknown: withCodes.length === 0,
    affected: lowCodes.length,
    applicable: withCodes.length,
    explanation:
      withCodes.length === 0
        ? "No recovery codes stored."
        : `${lowCodes.length} of ${withCodes.length} entries have 2 or fewer unused recovery codes left.`,
  });

  // 6. Vault account protection (10)
  if (overview) {
    const a = overview.account;
    let penalty = 0;
    const notes: string[] = [];
    if (a.webAuthnCount === 0) {
      penalty += 4;
      notes.push("no passkey/security key for unlocking (-4)");
    }
    if (!a.hasSecurityQuestions) {
      penalty += 3;
      notes.push("no recovery questions set (-3)");
    }
    if (a.autoLockMinutes === 0 || a.autoLockMinutes > 15) {
      penalty += 3;
      notes.push("auto-lock is off or longer than 15 minutes (-3)");
    }
    push({
      id: "account",
      title: "Vault protection",
      max: 10,
      penalty,
      affected: notes.length,
      applicable: 3,
      explanation: notes.length ? `Missing: ${notes.join("; ")}.` : "PIN, passkey unlock, recovery and auto-lock are all configured.",
    });
  } else {
    push({ id: "account", title: "Vault protection", max: 10, penalty: 0, unknown: true, affected: 0, applicable: 0, explanation: "Account settings could not be loaded." });
  }

  // 7. Sessions & devices (5)
  if (overview?.sessions) {
    const s = overview.sessions;
    let penalty = 0;
    if (s.staleOtherCount > 0) penalty += 3;
    if (s.otherActiveCount > 5) penalty += 2;
    push({
      id: "sessions",
      title: "Signed-in devices",
      max: 5,
      penalty,
      affected: s.staleOtherCount + (s.otherActiveCount > 5 ? 1 : 0),
      applicable: s.activeCount,
      explanation:
        penalty === 0
          ? `${s.activeCount} active session(s), none idle for over 14 days.`
          : `${s.staleOtherCount} other session(s) unused for 14+ days; ${s.otherActiveCount} other active session(s) in total.`,
    });
  } else {
    push({ id: "sessions", title: "Signed-in devices", max: 5, penalty: 0, unknown: true, affected: 0, applicable: 0, explanation: "Device sessions could not be loaded." });
  }

  // 8. Backups (5)
  if (overview) {
    const last = overview.backup.lastEncryptedBackupAt;
    const ageDays = last ? (now - new Date(last).getTime()) / DAY : Infinity;
    const stale = ageDays > BACKUP_STALE_DAYS;
    push({
      id: "backup",
      title: "Encrypted backup",
      max: 5,
      penalty: stale ? 5 : 0,
      affected: stale ? 1 : 0,
      applicable: 1,
      explanation: !last
        ? "No encrypted backup has been exported yet."
        : stale
          ? `Your last encrypted backup was ${Math.floor(ageDays)} days ago.`
          : `Last encrypted backup ${Math.floor(ageDays)} day(s) ago.`,
    });
  } else {
    push({ id: "backup", title: "Encrypted backup", max: 5, penalty: 0, unknown: true, affected: 0, applicable: 0, explanation: "Backup status could not be loaded." });
  }

  // 9. Key health (5)
  push({
    id: "keyHealth",
    title: "Encryption key health",
    max: 5,
    penalty: lockedCount > 0 ? 5 : recoveredCount > 0 ? 2 : 0,
    unknown: items.length === 0,
    affected: lockedCount + recoveredCount,
    applicable: items.length,
    explanation:
      lockedCount > 0
        ? `${lockedCount} entr${lockedCount === 1 ? "y" : "ies"} cannot be decrypted with the current key.`
        : recoveredCount > 0
          ? `${recoveredCount} entr${recoveredCount === 1 ? "y was" : "ies were"} recovered with an older key and should be re-encrypted.`
          : "All entries decrypt with the current key.",
  });

  const known = factors.filter((f) => f.status !== "unknown");
  const maxKnown = known.reduce((n, f) => n + f.max, 0);
  const earned = known.reduce((n, f) => n + f.earned, 0);
  const score = maxKnown > 0 ? Math.round((earned / maxKnown) * 100) : 100;

  const recommendations = buildRecommendations({
    weakPasswords, reusedGroups, reusedCount, missingTwoFactor, missingPasskeyOnly, lowCodes,
    breachedItems, breach, overview, lockedCount, recoveredCount, now,
  });

  const pending: SecurityAnalysis["pending"] = [];
  if (!breach || breach.checkedCount === 0) pending.push("breach");
  if (!overview?.sessions) pending.push("sessions");

  return {
    score,
    grade: gradeFor(score),
    coveragePercent: maxKnown,
    factors,
    weakPasswords,
    reusedGroups,
    reusedCount,
    missingTwoFactor,
    missingPasskeyOnly,
    lowCodes,
    breachedItems,
    oauthCount,
    loginCount: logins.length,
    recommendations,
    pending,
  };
}

function itemHref(i: AuditItem): string {
  return `/vault/${encodeURIComponent(i.domainKey)}`;
}

function buildRecommendations(ctx: {
  weakPasswords: AuditItem[];
  reusedGroups: AuditItem[][];
  reusedCount: number;
  missingTwoFactor: AuditItem[];
  missingPasskeyOnly: AuditItem[];
  lowCodes: Array<{ item: AuditItem; left: number; total: number }>;
  breachedItems: Array<{ item: AuditItem; count: number }>;
  breach: StoredBreachSummaryDTO | null;
  overview: AnalyzeInput["overview"];
  lockedCount: number;
  recoveredCount: number;
  now: number;
}): Recommendation[] {
  const r: Recommendation[] = [];

  if (ctx.breachedItems.length > 0) {
    r.push({
      id: "breached",
      severity: "critical",
      title: `Change ${ctx.breachedItems.length} breached password${ctx.breachedItems.length === 1 ? "" : "s"}`,
      detail: "These passwords appeared in public data breaches. Anyone can try them. Change them on each site first, then update the saved entry.",
      action: { label: "Review entries", href: itemHref(ctx.breachedItems[0].item) },
    });
  }
  if (ctx.lockedCount > 0) {
    r.push({
      id: "locked",
      severity: "critical",
      title: `${ctx.lockedCount} entr${ctx.lockedCount === 1 ? "y is" : "ies are"} locked`,
      detail: "They cannot be decrypted with the current encryption key. Restore the previous key to recover them.",
      action: { label: "Open key recovery", href: "/vault/settings#key-recovery" },
    });
  }
  if (ctx.reusedGroups.length > 0) {
    r.push({
      id: "reused",
      severity: "high",
      title: `Stop reusing ${ctx.reusedGroups.length} password${ctx.reusedGroups.length === 1 ? "" : "s"}`,
      detail: `${ctx.reusedCount} accounts share a password. If one site leaks it, every account using it is exposed.`,
      action: { label: "Fix first account", href: itemHref(ctx.reusedGroups[0][0]) },
    });
  }
  if (ctx.weakPasswords.length > 0) {
    r.push({
      id: "weak",
      severity: "high",
      title: `Strengthen ${ctx.weakPasswords.length} weak password${ctx.weakPasswords.length === 1 ? "" : "s"}`,
      detail: "Use the generator for long, random passwords (16+ characters).",
      action: { label: "Open first entry", href: itemHref(ctx.weakPasswords[0]) },
    });
  }
  if (ctx.missingTwoFactor.length > 0) {
    r.push({
      id: "twofa",
      severity: "medium",
      title: `Add 2FA or a passkey to ${ctx.missingTwoFactor.length} login${ctx.missingTwoFactor.length === 1 ? "" : "s"}`,
      detail: "Where a site supports it, save its TOTP secret in SSE Vault or mark that a passkey is registered.",
      action: { label: "Open first login", href: itemHref(ctx.missingTwoFactor[0]) },
    });
  }
  if (ctx.recoveredCount > 0) {
    r.push({
      id: "reencrypt",
      severity: "medium",
      title: "Re-encrypt entries recovered with an old key",
      detail: "Entries are readable only through a fallback key. Re-encrypt them with the current key.",
      action: { label: "Re-encrypt now", href: "/vault/settings#key-recovery" },
    });
  }
  if (ctx.lowCodes.length > 0) {
    r.push({
      id: "codes",
      severity: "medium",
      title: `${ctx.lowCodes.length} entr${ctx.lowCodes.length === 1 ? "y has" : "ies have"} few recovery codes left`,
      detail: "Generate new recovery codes on the site and import them before you run out.",
      action: { label: "Open entry", href: itemHref(ctx.lowCodes[0].item) },
    });
  }

  const o = ctx.overview;
  if (o) {
    if (o.account.webAuthnCount === 0) {
      r.push({ id: "passkey-unlock", severity: "medium", title: "Add a passkey or security key for unlocking", detail: "Unlock your vault with biometrics or a hardware key instead of typing your PIN.", action: { label: "Set up in settings", href: "/vault/settings" } });
    }
    if (!o.account.hasSecurityQuestions) {
      r.push({ id: "recovery", severity: "low", title: "Set up PIN recovery", detail: "Security questions let you reset a forgotten PIN without losing access.", action: { label: "Set up recovery", href: "/vault/settings" } });
    }
    if (o.account.autoLockMinutes === 0 || o.account.autoLockMinutes > 15) {
      r.push({ id: "autolock", severity: "low", title: "Shorten the auto-lock timer", detail: "Auto-lock protects your vault if you leave a device unattended.", action: { label: "Change auto-lock", href: "/vault/settings" } });
    }
    if (o.sessions && o.sessions.staleOtherCount > 0) {
      r.push({ id: "stale-sessions", severity: "medium", title: `${o.sessions.staleOtherCount} device${o.sessions.staleOtherCount === 1 ? "" : "s"} unused for 14+ days`, detail: "Sign out devices you no longer use or do not recognise.", action: { label: "Manage devices", href: "/vault/devices" } });
    }
    const last = o.backup.lastEncryptedBackupAt;
    const age = last ? (ctx.now - new Date(last).getTime()) / DAY : Infinity;
    if (age > BACKUP_STALE_DAYS) {
      r.push({ id: "backup", severity: "low", title: last ? "Your encrypted backup is out of date" : "Create your first encrypted backup", detail: "A backup lets you recover your vault if you lose access. Store it somewhere safe and remember the passphrase.", action: { label: "Create backup", href: "/vault/settings#backup" } });
    }
  }

  if (!ctx.breach || ctx.breach.checkedCount === 0) {
    r.push({ id: "run-breach", severity: "info", title: "Run a breach check", detail: "Check your passwords against known breaches. Only a 5-character hash prefix leaves our servers, never the password.", action: null });
  } else if (ctx.breach.status === "partial") {
    r.push({ id: "breach-partial", severity: "info", title: "Breach check was incomplete", detail: `${ctx.breach.uncheckedCount} password(s) could not be checked (the breach service did not respond). Run it again.`, action: null });
  }

  const order: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  return r.sort((a, b) => order[a.severity] - order[b.severity]);
}
