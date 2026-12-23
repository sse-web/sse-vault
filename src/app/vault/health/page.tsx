"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Flame,
  HelpCircle,
  KeyRound,
  Loader2,
  Lock,
  LogIn,
  Monitor,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { SiteIcon } from "@/components/SiteIcon";
import { KeyRecoveryBanner } from "@/components/KeyRecoveryBanner";
import { BreachMonitorCard } from "@/components/BreachMonitorCard";
import { analyzeUrl } from "@/lib/url-safety";
import {
  analyzeSecurity,
  type AuditItem,
  type FactorStatus,
  type Severity,
} from "@/lib/security-score";
import type {
  SecurityOverviewDTO,
  StoredBreachSummaryDTO,
} from "@/lib/device-types";

type OverviewState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: SecurityOverviewDTO & { unavailable?: string[] } };

const SEVERITY_STYLE: Record<Severity, string> = {
  critical: "border-rose-500/50 bg-rose-500/10 text-rose-400",
  high: "border-orange-500/50 bg-orange-500/10 text-orange-400",
  medium: "border-amber-500/50 bg-amber-500/10 text-amber-500",
  low: "border-cyan-500/40 bg-cyan-500/10 text-cyan-400",
  info: "border-zinc-500/40 bg-zinc-500/10 text-zinc-400",
};

const FACTOR_COLOR: Record<FactorStatus, string> = {
  good: "#10b981",
  warn: "#f59e0b",
  bad: "#ef4444",
  unknown: "#71717a",
};

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function ItemLink({ item, children }: { item: AuditItem; children?: React.ReactNode }) {
  return (
    <Link
      href={`/vault/${encodeURIComponent(item.domainKey)}`}
      className="vault-inset flex min-w-0 items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 hover:border-amber-500"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <SiteIcon domainOrUrl={item.domainKey} label={item.appName} size="sm" />
        <div className="min-w-0 flex-1">
          <div className="vault-text-primary truncate text-xs font-bold">{item.appName}</div>
          <div className="vault-text-muted truncate font-mono text-[11px]">
            {item.email || item.username || item.label}
          </div>
        </div>
      </div>
      {children ?? <ArrowRight className="vault-text-muted h-3.5 w-3.5 shrink-0" />}
    </Link>
  );
}

function FindingSection(props: {
  icon: React.ReactNode;
  tone: string;
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="vault-card space-y-3 rounded-3xl p-4 sm:p-5">
      <div className={`flex items-center gap-2 text-sm font-extrabold ${props.tone}`}>
        {props.icon}
        <span>{props.title}</span>
      </div>
      {props.hint && <p className="vault-text-muted text-[11px] leading-relaxed">{props.hint}</p>}
      <div className="space-y-2">{props.children}</div>
    </section>
  );
}

export default function VaultHealthPage() {
  const {
    user,
    authLoading,
    items,
    vaultLoading,
    vaultError,
    refreshVault,
    openAddModal,
  } = useVault();

  const [overview, setOverview] = useState<OverviewState>({ kind: "loading" });
  const [breach, setBreach] = useState<StoredBreachSummaryDTO | null>(null);
  const [checking, setChecking] = useState(false);
  const [breachError, setBreachError] = useState<string | null>(null);
  const [showBreakdown, setShowBreakdown] = useState(false);

  const loadOverview = useCallback(async () => {
    setOverview({ kind: "loading" });
    try {
      const res = await fetch("/api/vault/security-overview", {
        credentials: "include",
        cache: "no-store",
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j) {
        setOverview({
          kind: "error",
          message:
            j?.error ||
            (res.status === 423
              ? "Unlock your vault to view the security dashboard."
              : "Could not load your security overview."),
        });
        return;
      }
      setOverview({ kind: "ready", data: j });
      setBreach(j.breach ?? null);
    } catch {
      setOverview({ kind: "error", message: "Network error while loading your security overview." });
    }
  }, []);

  useEffect(() => {
    if (user) void loadOverview();
  }, [user, loadOverview]);

  async function runBreachCheck() {
    setChecking(true);
    setBreachError(null);
    try {
      const res = await fetch("/api/vault/breach-check", {
        method: "POST",
        credentials: "include",
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j) {
        setBreachError(j?.error || "Could not check password breaches.");
        return;
      }
      setBreach({
        checkedAt: j.checkedAt || new Date().toISOString(),
        checkedCount: j.checkedCount || 0,
        compromised: j.compromised || [],
        uncheckedCount: j.uncheckedCount || 0,
        status: j.status === "partial" ? "partial" : "complete",
      });
    } catch {
      setBreachError("Network error while contacting the breach service.");
    } finally {
      setChecking(false);
    }
  }

  const analysis = useMemo(
    () =>
      analyzeSecurity({
        items: items as AuditItem[],
        overview: overview.kind === "ready" ? overview.data : null,
        breach,
      }),
    [items, overview, breach]
  );

  if (authLoading) {
    return (
      <div className="vault-text-muted py-20 text-center text-sm" role="status">
        <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" />
        Running security check...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="vault-card mx-auto mt-12 max-w-md rounded-3xl p-8 text-center">
        <Lock className="mx-auto mb-3 h-10 w-10 text-amber-500" />
        <Link
          href="/sign-in?next=/vault/health"
          className="inline-flex items-center gap-2 rounded-2xl bg-amber-500 px-5 py-2.5 text-xs font-extrabold text-zinc-950"
        >
          <LogIn className="h-4 w-4" />
          Sign in with SSE Accounts
        </Link>
      </div>
    );
  }

  if (vaultError && items.length === 0) {
    return (
      <div className="vault-card mx-auto mt-12 max-w-md space-y-3 rounded-3xl p-8 text-center" role="alert">
        <AlertTriangle className="mx-auto h-9 w-9 text-rose-500" />
        <p className="vault-text-primary text-sm font-bold">Could not load your vault</p>
        <p className="vault-text-muted text-xs">{vaultError}</p>
        <button
          type="button"
          onClick={() => void refreshVault()}
          className="inline-flex items-center gap-2 rounded-2xl bg-amber-500 px-4 py-2 text-xs font-extrabold text-zinc-950"
        >
          <RefreshCw className="h-4 w-4" /> Try again
        </button>
      </div>
    );
  }

  if (vaultLoading && items.length === 0) {
    return (
      <div className="vault-text-muted py-20 text-center text-sm" role="status">
        <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" />
        Analyzing your vault...
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="vault-card mx-auto mt-12 max-w-md space-y-3 rounded-3xl p-8 text-center">
        <ShieldCheck className="mx-auto h-10 w-10 text-amber-500" />
        <h1 className="vault-text-primary text-lg font-black">Nothing to analyze yet</h1>
        <p className="vault-text-muted text-xs">
          Add a few logins and SSE Vault will check them for weak or reused passwords, missing 2FA and known breaches.
        </p>
        <button
          type="button"
          onClick={() => openAddModal()}
          className="inline-flex items-center gap-2 rounded-2xl bg-amber-500 px-4 py-2 text-xs font-extrabold text-zinc-950"
        >
          <Plus className="h-4 w-4" /> Add your first entry
        </button>
      </div>
    );
  }

  const scoreColor = analysis.score >= 80 ? "#10b981" : analysis.score >= 55 ? "#f59e0b" : "#ef4444";
  const radius = 30;
  const circ = 2 * Math.PI * radius;
  const offset = circ * (1 - analysis.score / 100);
  const suspiciousUrls = items
    .filter((i) => i.entryType === "login")
    .map((i) => ({
      item: i as AuditItem,
      analysis: analyzeUrl(i.url, {
        label: i.appName,
        knownDomains: Array.from(new Set(items.map((x) => x.domainKey).filter((d) => d && d !== i.domainKey))),
      }),
    }))
    .filter((x) => x.analysis.level !== "none")
    .sort((a, b) => (a.analysis.level === b.analysis.level ? 0 : a.analysis.level === "warning" ? -1 : 1));
  const unavailable = overview.kind === "ready" ? overview.data.unavailable ?? [] : [];
  const noFindings =
    analysis.weakPasswords.length === 0 &&
    analysis.reusedGroups.length === 0 &&
    analysis.missingTwoFactor.length === 0 &&
    analysis.lowCodes.length === 0 &&
    analysis.breachedItems.length === 0;

  return (
    <div className="space-y-5 sm:space-y-6">
      <KeyRecoveryBanner />

      {/* Score banner */}
      <section className="vault-card flex flex-col justify-between gap-4 rounded-3xl p-5 sm:flex-row sm:items-center sm:p-6">
        <div className="flex min-w-0 items-center gap-4 sm:gap-5">
          <div
            className="relative flex h-18 w-18 shrink-0 items-center justify-center sm:h-20 sm:w-20"
            role="img"
            aria-label={`Security score ${analysis.score} out of 100, ${analysis.grade}`}
          >
            <svg className="h-full w-full -rotate-90" viewBox="0 0 72 72" aria-hidden="true">
              <circle cx="36" cy="36" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.14" strokeWidth="6" />
              <circle
                cx="36" cy="36" r={radius} fill="none" stroke={scoreColor} strokeWidth="6" strokeLinecap="round"
                strokeDasharray={circ} strokeDashoffset={offset} className="transition-all duration-700"
              />
            </svg>
            <span className="vault-text-primary absolute text-sm font-black sm:text-base">{analysis.score}</span>
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="vault-text-primary text-xl font-black sm:text-2xl">Security Dashboard</h1>
            <p className="mt-1 text-xs font-bold" style={{ color: scoreColor }}>
              {analysis.grade}
              {analysis.pending.length > 0 && (
                <span className="vault-text-muted font-medium"> · provisional, {analysis.coveragePercent}% of checks assessed</span>
              )}
            </p>
            <p className="vault-text-muted mt-1 text-xs leading-relaxed">
              {items.length} entr{items.length === 1 ? "y" : "ies"} analyzed ({analysis.oauthCount} OAuth sign-ins). Everything is analyzed on your device after decryption.
            </p>
          </div>
        </div>
        <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto">
          <button
            type="button"
            disabled={checking}
            onClick={runBreachCheck}
            className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-2xl bg-amber-500 px-4 py-2.5 text-xs font-extrabold text-zinc-950 shadow-md shadow-amber-500/20 hover:bg-amber-400 disabled:opacity-50 sm:flex-none"
          >
            {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <Flame className="h-4 w-4" />}
            {checking ? "Checking…" : "Check breaches"}
          </button>
          <Link
            href="/vault/devices"
            className="vault-inset vault-text-primary inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-2xl px-4 py-2.5 text-xs font-bold hover:border-amber-500 sm:flex-none"
          >
            <Monitor className="h-4 w-4 text-amber-500" /> Devices
          </Link>
        </div>
      </section>

      {/* Overview load problems */}
      {overview.kind === "loading" && (
        <div className="vault-text-muted flex items-center gap-2 text-xs" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading account security details…
        </div>
      )}
      {overview.kind === "error" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-500" role="alert">
          <span>
            {overview.message} Password findings below are still accurate; account, device and backup checks are excluded from the score.
          </span>
          <button type="button" onClick={() => void loadOverview()} className="inline-flex items-center gap-1 font-bold underline">
            <RefreshCw className="h-3 w-3" /> Retry
          </button>
        </div>
      )}
      {unavailable.length > 0 && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-500" role="alert">
          Some details could not be loaded ({unavailable.join(", ")}) and are excluded from your score.{" "}
          <button type="button" onClick={() => void loadOverview()} className="font-bold underline">Retry</button>
        </div>
      )}

      {/* Score breakdown */}
      <section className="vault-card rounded-3xl p-4 sm:p-5">
        <button
          type="button"
          onClick={() => setShowBreakdown((v) => !v)}
          aria-expanded={showBreakdown}
          className="flex min-h-11 w-full items-center justify-between gap-2 text-left"
        >
          <span className="vault-text-primary flex items-center gap-2 text-sm font-extrabold">
            <HelpCircle className="h-4 w-4 text-amber-500" /> How is my score calculated?
          </span>
          <ChevronDown className={`h-4 w-4 transition ${showBreakdown ? "rotate-180" : ""}`} />
        </button>
        {showBreakdown && (
          <div className="mt-3 space-y-3">
            <p className="vault-text-muted text-xs leading-relaxed">
              Nine checks are worth 100 points in total. Points are lost in proportion to how many of your entries are affected. A check that has no data yet (for example a breach check you have not run) is left out of both sides of the calculation, so it is never counted as safe or unsafe. Score = points earned ÷ points assessed.
            </p>
            <ul className="space-y-2.5">
              {analysis.factors.map((f) => (
                <li key={f.id} className="vault-inset rounded-2xl p-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="vault-text-primary font-bold">{f.title}</span>
                    <span className="font-mono text-[11px]" style={{ color: FACTOR_COLOR[f.status] }}>
                      {f.status === "unknown" ? "not assessed" : `${f.earned}/${f.max}`}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-500/20" aria-hidden="true">
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: f.status === "unknown" ? "0%" : `${(f.earned / f.max) * 100}%`,
                        background: FACTOR_COLOR[f.status],
                      }}
                    />
                  </div>
                  <p className="vault-text-muted mt-1.5 text-[11px] leading-relaxed">{f.explanation}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* Breach results */}
      {(breachError || breach) && (
        <section className="vault-card space-y-3 rounded-3xl border-rose-500/35 p-5" aria-live="polite">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-extrabold text-rose-500">
              <Flame className="h-4 w-4" /> Have I Been Pwned · k-anonymity check
            </h2>
            {breach && (
              <span className="vault-text-muted font-mono text-[10px]">
                {breach.checkedCount} checked · {timeAgo(breach.checkedAt)}
              </span>
            )}
          </div>
          {breachError && <p className="text-xs text-rose-400" role="alert">{breachError}</p>}
          {breach && breach.status === "partial" && (
            <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-500">
              {breach.uncheckedCount} password(s) could not be checked because the breach service did not respond. They are not counted as safe. Run the check again.
            </p>
          )}
          {breach && breach.compromised.length === 0 && breach.checkedCount > 0 && (
            <div className="flex items-center gap-2 rounded-2xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs font-semibold text-emerald-500">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              None of the {breach.checkedCount} checked passwords appeared in known data breaches. This does not guarantee they are safe elsewhere.
            </div>
          )}
          {analysis.breachedItems.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs text-rose-400">
                {analysis.breachedItems.length} password(s) found in public data breaches. Change them now:
              </p>
              {analysis.breachedItems.map(({ item, count }) => (
                <ItemLink key={item.id} item={item}>
                  <span className="shrink-0 rounded-full bg-rose-500/15 px-2.5 py-0.5 font-mono text-[10px] font-extrabold text-rose-400">
                    Seen {count.toLocaleString()}×
                  </span>
                </ItemLink>
              ))}
            </div>
          )}
        </section>
      )}

      <BreachMonitorCard />

      {/* Recommendations */}
      <section className="vault-card space-y-3 rounded-3xl p-4 sm:p-5">
        <h2 className="vault-text-primary flex items-center gap-2 text-sm font-extrabold">
          <ShieldCheck className="h-4 w-4 text-amber-500" /> Recommendations
        </h2>
        {analysis.recommendations.length === 0 ? (
          <div className="flex items-center gap-2 rounded-2xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs font-semibold text-emerald-500">
            <CheckCircle2 className="h-4 w-4 shrink-0" /> Nothing to fix right now. Keep it up!
          </div>
        ) : (
          <ul className="space-y-2">
            {analysis.recommendations.map((r) => (
              <li key={r.id} className={`rounded-2xl border p-3 ${SEVERITY_STYLE[r.severity]}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-extrabold">
                      <span className="mr-1.5 rounded-full bg-black/20 px-1.5 py-0.5 text-[9px] uppercase tracking-wider">{r.severity}</span>
                      {r.title}
                    </div>
                    <p className="vault-text-muted mt-1 text-[11px] leading-relaxed">{r.detail}</p>
                  </div>
                  {r.action ? (
                    <Link
                      href={r.action.href}
                      className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-xl bg-black/20 px-3 py-1.5 text-[11px] font-bold hover:bg-black/30"
                    >
                      {r.action.label} <ArrowRight className="h-3 w-3" />
                    </Link>
                  ) : r.id === "run-breach" || r.id === "breach-partial" ? (
                    <button
                      type="button"
                      onClick={runBreachCheck}
                      disabled={checking}
                      className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-xl bg-black/20 px-3 py-1.5 text-[11px] font-bold hover:bg-black/30 disabled:opacity-50"
                    >
                      Check now <ArrowRight className="h-3 w-3" />
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Counters */}
      <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 sm:gap-3" aria-label="Summary">
        {[
          { label: "Weak", value: analysis.weakPasswords.length, tone: "text-rose-500", Icon: ShieldAlert },
          { label: "Reused", value: analysis.reusedCount, tone: "text-amber-500", Icon: Copy },
          { label: "No 2FA/passkey", value: analysis.missingTwoFactor.length, tone: "text-cyan-500", Icon: Smartphone },
          { label: "Low codes", value: analysis.lowCodes.length, tone: "text-orange-500", Icon: KeyRound },
        ].map(({ label, value, tone, Icon }) => (
          <div key={label} className="vault-card min-w-0 rounded-2xl p-3.5 sm:p-4">
            <div className={`flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider ${tone}`}>
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{label}</span>
            </div>
            <div className="vault-text-primary mt-1 text-xl font-black sm:text-2xl">{value}</div>
          </div>
        ))}
      </section>

      {suspiciousUrls.length > 0 && (
        <FindingSection
          icon={<ShieldAlert className="h-4 w-4 shrink-0" />}
          tone="text-rose-500"
          title={`Saved addresses worth double-checking (${suspiciousUrls.length})`}
          hint="Automatic, local checks on the saved web address (nothing is sent anywhere). A flag is a prompt to verify, not proof of a scam, and an address with no flag is not guaranteed safe."
        >
          {suspiciousUrls.slice(0, 20).map(({ item, analysis: a }) => (
            <div key={item.id} className="vault-inset space-y-1.5 rounded-2xl p-3">
              <ItemLink item={item} />
              <ul className="space-y-1 pl-1">
                {a.signals.slice(0, 3).map((s) => (
                  <li key={s.code} className="text-[11px]">
                    <span className={s.severity === "warning" ? "font-bold text-rose-400" : "font-bold text-amber-400"}>{s.title}.</span>{" "}
                    <span className="vault-text-muted">{s.explanation}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </FindingSection>
      )}

      {/* Findings */}
      {noFindings ? (
        <div className="vault-card rounded-3xl p-8 text-center">
          <CheckCircle2 className="mx-auto mb-3 h-10 w-10 text-emerald-500" />
          <h2 className="vault-text-primary text-base font-extrabold">No password issues found</h2>
          <p className="vault-text-muted mt-1 text-xs">
            Your passwords are strong and unique, and logins have 2FA or a passkey recorded.
            {analysis.pending.includes("breach") && " Run a breach check to complete the picture."}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {analysis.weakPasswords.length > 0 && (
            <FindingSection icon={<AlertTriangle className="h-4 w-4 shrink-0" />} tone="text-rose-500" title={`Weak or fair passwords (${analysis.weakPasswords.length})`}>
              {analysis.weakPasswords.map((i) => (
                <ItemLink key={i.id} item={i}>
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-amber-500">
                    <span className="hidden sm:inline">Strengthen</span><ArrowRight className="h-3.5 w-3.5" />
                  </span>
                </ItemLink>
              ))}
            </FindingSection>
          )}

          {analysis.reusedGroups.length > 0 && (
            <FindingSection icon={<Copy className="h-4 w-4 shrink-0" />} tone="text-amber-500" title={`Reused passwords (${analysis.reusedGroups.length} ${analysis.reusedGroups.length === 1 ? "group" : "groups"})`}>
              {analysis.reusedGroups.map((grp, idx) => (
                <div key={idx} className="vault-inset space-y-2 rounded-2xl p-3">
                  <div className="vault-text-muted text-[10px] font-bold uppercase tracking-wider">
                    Same password on {grp.length} accounts
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {grp.map((i) => <ItemLink key={i.id} item={i} />)}
                  </div>
                </div>
              ))}
            </FindingSection>
          )}

          {analysis.missingTwoFactor.length > 0 && (
            <FindingSection
              icon={<Smartphone className="h-4 w-4 shrink-0" />}
              tone="text-cyan-500"
              title={`No TOTP or passkey recorded (${analysis.missingTwoFactor.length})`}
              hint="SSE Vault can only see what you saved: if a site's 2FA is set up elsewhere, add its TOTP secret or mark the passkey on the entry."
            >
              {analysis.missingTwoFactor.slice(0, 25).map((i) => <ItemLink key={i.id} item={i} />)}
              {analysis.missingTwoFactor.length > 25 && (
                <p className="vault-text-muted text-[11px]">…and {analysis.missingTwoFactor.length - 25} more.</p>
              )}
            </FindingSection>
          )}

          {analysis.missingPasskeyOnly.length > 0 && (
            <FindingSection
              icon={<KeyRound className="h-4 w-4 shrink-0" />}
              tone="text-zinc-400"
              title={`Could add a passkey (${analysis.missingPasskeyOnly.length})`}
              hint="These logins already have TOTP. A passkey is stronger against phishing, if the site supports it."
            >
              {analysis.missingPasskeyOnly.slice(0, 10).map((i) => <ItemLink key={i.id} item={i} />)}
            </FindingSection>
          )}

          {analysis.lowCodes.length > 0 && (
            <FindingSection icon={<ShieldCheck className="h-4 w-4 shrink-0" />} tone="text-orange-500" title={`Low recovery codes (${analysis.lowCodes.length})`}>
              {analysis.lowCodes.map(({ item, left, total }) => (
                <ItemLink key={item.id} item={item}>
                  <span className="shrink-0 text-xs font-bold text-orange-500">{left}/{total} left</span>
                </ItemLink>
              ))}
            </FindingSection>
          )}
        </div>
      )}

      {/* Recent security activity */}
      <section className="vault-card space-y-3 rounded-3xl p-4 sm:p-5">
        <h2 className="vault-text-primary flex items-center gap-2 text-sm font-extrabold">
          <Clock className="h-4 w-4 text-amber-500" /> Recent security activity
        </h2>
        {overview.kind === "loading" ? (
          <p className="vault-text-muted text-xs">Loading…</p>
        ) : overview.kind === "error" ? (
          <p className="vault-text-muted text-xs">Activity is unavailable right now.</p>
        ) : overview.data.activity.length === 0 ? (
          <p className="vault-text-muted text-xs">No recent security activity.</p>
        ) : (
          <ul className="space-y-1.5">
            {overview.data.activity.map((a) => (
              <li key={a.id} className="vault-inset flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-xs">
                <span className="vault-text-primary min-w-0 truncate">{a.label}</span>
                <span className="vault-text-muted shrink-0 font-mono text-[10px]">{timeAgo(a.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
        <Link href="/vault/devices" className="inline-flex items-center gap-1 text-xs font-bold text-amber-500">
          Manage signed-in devices <ArrowRight className="h-3 w-3" />
        </Link>
      </section>
    </div>
  );
}
