/**
 * Reference implementation of credential matching for autofill.
 *
 * The Android service (SseAutofillMatcher.kt) and the iOS extension (Matcher.swift) implement the
 * SAME algorithm over the SAME data (plugins/autofill-shared/autofill-rules.json) and are checked against
 * the SAME fixtures (plugins/autofill-shared/match-fixtures.json). This file is what the fixtures are
 * verified against in CI (`tests/phase4-autofill.test.ts`).
 *
 * Security rules (each one closes a real phishing / leak path):
 *  1. A website matches only on the registrable domain being EQUAL (`paypal.com.evil.com` is `evil.com`;
 *     `evilpaypal.com` is not `paypal.com`). No substring or "ends with" matching.
 *  2. Plain-http pages never get credentials offered (an on-path attacker could read them).
 *  3. A native app matches only through (a) an explicit package -> site mapping, or (b) a link the user created
 *     by picking the entry for that package. Guessing from the package name is allowed ONLY as a lower-confidence
 *     "possible" suggestion that appears inside the authenticated picker, never as an automatic fill, and only on
 *     whole-word equality (no substring), so `com.evil.paypalfake` cannot pull in PayPal credentials.
 *  4. A browser without a reported web domain matches nothing.
 */

export interface AutofillRules {
  multiPartTlds: string[];
  platformHostSuffixes: string[];
  domainAliases: Record<string, string>;
  browserPackages: string[];
  packageDomains: Record<string, string>;
}

export interface MatchEntry {
  id: string;
  domainKey: string;
  appName: string;
  /** Android package names the user explicitly linked to this entry. */
  linkedPackages?: string[];
}

export interface MatchRequest {
  webDomain?: string | null;
  webScheme?: string | null;
  packageName?: string | null;
}

export interface MatchResult {
  /** Safe to offer after authentication. */
  exact: string[];
  /** Weak guesses: only shown inside the authenticated picker, clearly marked. */
  possible: string[];
  /** The page is plain http, so nothing is offered. */
  insecure: boolean;
}

const GENERIC_PKG_SEGMENTS = new Set([
  "com", "org", "net", "io", "in", "co", "app", "android", "mobile", "client", "official", "free", "pro", "lite", "beta", "dev", "www", "ios", "main", "prod",
]);

export function registrableDomain(input: string | null | undefined, rules: AutofillRules): string {
  let host = (input || "").trim().toLowerCase();
  if (!host) return "";
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0];
  host = host.replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
  if (!host) return "";
  if (host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  if (rules.domainAliases[host]) return rules.domainAliases[host];
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join(".");
  if (rules.platformHostSuffixes.includes(lastTwo)) return parts.slice(-3).join(".");
  if (rules.multiPartTlds.includes(lastTwo) && parts.length >= 3) {
    const root3 = parts.slice(-3).join(".");
    return rules.domainAliases[root3] || root3;
  }
  return rules.domainAliases[lastTwo] || lastTwo;
}

const isLocalOrIp = (h: string) => h === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(h);

export function matchEntries(entries: MatchEntry[], req: MatchRequest, rules: AutofillRules): MatchResult {
  const out: MatchResult = { exact: [], possible: [], insecure: false };
  const pkg = (req.packageName || "").trim().toLowerCase();
  const isBrowser = pkg !== "" && rules.browserPackages.includes(pkg);
  const target = registrableDomain(req.webDomain, rules);
  const domainOf = (e: MatchEntry) => registrableDomain(e.domainKey, rules);

  if (target) {
    if ((req.webScheme || "").toLowerCase() === "http" && !isLocalOrIp(target)) {
      out.insecure = true;
      return out;
    }
    out.exact = entries.filter((e) => domainOf(e) !== "" && domainOf(e) === target).map((e) => e.id);
    return out;
  }
  if (!pkg || isBrowser) return out; // rule 4

  const linked = entries.filter((e) => (e.linkedPackages || []).map((p) => p.toLowerCase()).includes(pkg)).map((e) => e.id);
  const mappedDomain = rules.packageDomains[pkg];
  const mapped = mappedDomain
    ? entries.filter((e) => domainOf(e) === registrableDomain(mappedDomain, rules)).map((e) => e.id)
    : [];
  out.exact = Array.from(new Set([...linked, ...mapped]));
  if (out.exact.length > 0) return out;

  const tokens = pkg.split(".").filter((t) => t.length >= 4 && !GENERIC_PKG_SEGMENTS.has(t));
  if (tokens.length > 0) {
    out.possible = entries
      .filter((e) => {
        const base = domainOf(e).split(".")[0] || "";
        const app = e.appName.toLowerCase().replace(/[^a-z0-9]/g, "");
        return tokens.some((t) => (base.length >= 4 && t === base) || (app.length >= 4 && t === app));
      })
      .map((e) => e.id);
  }
  return out;
}
