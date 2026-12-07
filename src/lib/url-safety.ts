/**
 * Phishing / misleading-URL heuristics.
 *
 * IMPORTANT LIMITS (also shown to users):
 *  - This is a set of local heuristics, not a reputation service. A URL with no
 *    signals is NOT guaranteed safe; a URL with signals is not guaranteed
 *    malicious. The wording in the UI reflects that.
 *  - Registrable-domain detection uses a small built-in list of multi-part
 *    suffixes (co.uk, com.au, ...) instead of the full Public Suffix List, so
 *    unusual suffixes may be misjudged.
 *
 * Privacy: everything runs locally (browser, app or server process) on the
 * URL string. No URL, domain or hash is sent to any third party.
 */

export type UrlRiskLevel = "none" | "caution" | "warning";
export type SignalSeverity = "caution" | "warning";

export interface UrlSignal {
  code: string;
  severity: SignalSeverity;
  title: string;
  /** Plain-language reason, safe to show to users. */
  explanation: string;
}

export interface UrlAnalysis {
  input: string;
  normalizedUrl: string | null;
  host: string | null;
  registrableDomain: string | null;
  level: UrlRiskLevel;
  signals: UrlSignal[];
  /** True for schemes that must never be opened from the vault (javascript:, data:, file:, ...). */
  blocked: boolean;
}

export interface AnalyzeContext {
  /** The user's own saved domains (local comparison only). */
  knownDomains?: string[];
  /** The entry's display name, e.g. "PayPal". */
  label?: string;
}

/* -------------------------------------------------------------------------- */
/* Data                                                                       */
/* -------------------------------------------------------------------------- */

const MULTI_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.in", "co.kr",
  "com.br", "com.mx", "com.ar", "com.tr", "co.za", "com.sg", "com.hk", "com.cn", "com.tw", "com.my", "com.ph",
  "com.pk", "com.ng", "com.eg", "co.id", "co.il", "com.ua", "com.pl", "co.th",
]);

export const POPULAR_DOMAINS: readonly string[] = [
  "google.com", "gmail.com", "youtube.com", "facebook.com", "instagram.com", "whatsapp.com", "twitter.com", "x.com",
  "linkedin.com", "microsoft.com", "live.com", "outlook.com", "office.com", "microsoftonline.com", "apple.com",
  "icloud.com", "amazon.com", "paypal.com", "ebay.com", "netflix.com", "spotify.com", "github.com", "gitlab.com",
  "dropbox.com", "adobe.com", "discord.com", "reddit.com", "twitch.tv", "steampowered.com", "steamcommunity.com",
  "epicgames.com", "roblox.com", "coinbase.com", "binance.com", "kraken.com", "chase.com", "bankofamerica.com",
  "wellsfargo.com", "citibank.com", "americanexpress.com", "capitalone.com", "stripe.com", "shopify.com",
  "cloudflare.com", "zoom.us", "slack.com", "notion.so", "openai.com", "anthropic.com", "telegram.org", "tiktok.com",
  "pinterest.com", "snapchat.com", "yahoo.com", "proton.me", "protonmail.com", "walmart.com", "target.com",
  "bestbuy.com", "flipkart.com", "paytm.com", "phonepe.com", "hdfcbank.com", "icicibank.com", "onlinesbi.com",
  "irs.gov", "usps.com", "fedex.com", "ups.com", "dhl.com", "docusign.com", "playstation.com", "xbox.com",
  "nintendo.com", "booking.com", "airbnb.com", "uber.com", "wise.com", "revolut.com", "mastercard.com", "visa.com",
  "samsung.com", "dell.com", "hp.com", "intel.com", "nvidia.com", "mozilla.org", "wordpress.com", "godaddy.com",
  "namecheap.com", "ssevault.com", "sseaccounts.com",
];

const BRAND_LABELS: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>();
  for (const d of POPULAR_DOMAINS) {
    const reg = registrableOf(d);
    const label = labelOf(reg);
    if (!m.has(label)) m.set(label, reg);
  }
  return m;
})();

const RISKY_TLDS = new Set([
  "tk", "ml", "ga", "cf", "gq", "top", "xyz", "click", "zip", "mov", "work", "support", "buzz", "rest", "cam",
  "icu", "monster", "country", "kim", "loan", "men", "review", "stream", "download", "racing", "win", "bid",
]);

const SHORTENERS = new Set([
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly", "rebrand.ly", "cutt.ly", "shorturl.at",
  "tiny.cc", "rb.gy", "lnkd.in", "s.id",
]);

const PHISH_WORDS = [
  "login", "signin", "verify", "verification", "secure", "security", "account", "update", "wallet", "billing",
  "support", "recover", "unlock", "confirm", "password", "auth",
];

/* -------------------------------------------------------------------------- */
/* Domain helpers                                                             */
/* -------------------------------------------------------------------------- */

export function registrableOf(host: string): string {
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const last2 = labels.slice(-2).join(".");
  if (MULTI_PART_SUFFIXES.has(last2)) return labels.slice(-3).join(".");
  return last2;
}

function labelOf(registrable: string): string {
  const parts = registrable.split(".");
  if (parts.length >= 3 && MULTI_PART_SUFFIXES.has(parts.slice(-2).join("."))) return parts[parts.length - 3];
  return parts[0] ?? registrable;
}

function tldOf(host: string): string {
  const parts = host.split(".");
  return parts[parts.length - 1] ?? "";
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Collapse look-alike characters so "paypa1" and "paypal" compare equal. */
export function skeleton(label: string): string {
  return label
    .toLowerCase()
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/cl/g, "d")
    .replace(/[0]/g, "o")
    .replace(/[1|!i]/g, "l")
    .replace(/3/g, "e")
    .replace(/[5$]/g, "s")
    .replace(/4/g, "a")
    .replace(/7/g, "t")
    .replace(/[-_.]/g, "");
}

/* -------------------------------------------------------------------------- */
/* Punycode (RFC 3492) decoder, so IDN hosts can be inspected in any runtime   */
/* -------------------------------------------------------------------------- */

export function punycodeDecode(input: string): string {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  let n = 128, i = 0, bias = 72;
  const out: number[] = [];
  let basic = input.lastIndexOf("-");
  if (basic < 0) basic = 0;
  for (let j = 0; j < basic; j++) out.push(input.charCodeAt(j));
  const adapt = (delta: number, numPoints: number, first: boolean) => {
    let k = 0;
    delta = first ? Math.floor(delta / damp) : delta >> 1;
    delta += Math.floor(delta / numPoints);
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    return Math.floor(k + ((base - tMin + 1) * delta) / (delta + skew));
  };
  for (let idx = basic > 0 ? basic + 1 : 0; idx < input.length; ) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      if (idx >= input.length) throw new Error("punycode: bad input");
      const c = input.charCodeAt(idx++);
      const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base;
      if (digit >= base) throw new Error("punycode: bad digit");
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const len = out.length + 1;
    bias = adapt(i - oldi, len, oldi === 0);
    n += Math.floor(i / len);
    i %= len;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}

function decodeHost(host: string): string {
  return host
    .split(".")
    .map((l) => {
      if (!l.startsWith("xn--")) return l;
      try {
        return punycodeDecode(l.slice(4));
      } catch {
        return l;
      }
    })
    .join(".");
}

function scriptsIn(label: string): Set<string> {
  const s = new Set<string>();
  for (const ch of label) {
    if (/[a-z0-9-]/i.test(ch)) s.add("latin");
    else if (/\p{Script=Cyrillic}/u.test(ch)) s.add("cyrillic");
    else if (/\p{Script=Greek}/u.test(ch)) s.add("greek");
    else if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch)) s.add("cjk");
    else if (/\p{Script=Arabic}/u.test(ch)) s.add("arabic");
    else if (/\p{Script=Latin}/u.test(ch)) s.add("latin-ext");
    else s.add("other");
  }
  return s;
}

/* -------------------------------------------------------------------------- */
/* Analysis                                                                   */
/* -------------------------------------------------------------------------- */

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function parseUrl(raw: string): URL | null {
  const t = raw.trim();
  if (!t) return null;
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(t)) return new URL(t);
    return new URL(`https://${t.replace(/^\/\//, "")}`);
  } catch {
    return null;
  }
}

export function analyzeUrl(raw: string, ctx: AnalyzeContext = {}): UrlAnalysis {
  const base: UrlAnalysis = {
    input: raw,
    normalizedUrl: null,
    host: null,
    registrableDomain: null,
    level: "none",
    signals: [],
    blocked: false,
  };
  const signals: UrlSignal[] = [];
  const add = (code: string, severity: SignalSeverity, title: string, explanation: string) => {
    if (!signals.some((s) => s.code === code)) signals.push({ code, severity, title, explanation });
  };
  const finish = (): UrlAnalysis => ({
    ...base,
    signals,
    level: signals.some((s) => s.severity === "warning") ? "warning" : signals.length ? "caution" : "none",
  });

  const url = parseUrl(raw);
  if (!url) {
    add("unparseable", "warning", "This is not a valid web address", "SSE Vault could not read this as a normal web address, so it cannot be checked.");
    return finish();
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    base.blocked = true;
    base.normalizedUrl = url.protocol + "…";
    add("scheme", "warning", `Not a website link (${url.protocol.replace(":", "")})`, "Links like javascript:, data: or file: can run code or open local files. SSE Vault will not open them.");
    return finish();
  }

  const asciiHost = url.hostname.toLowerCase().replace(/\.$/, "");
  const unicodeHost = decodeHost(asciiHost);
  const registrable = registrableOf(unicodeHost);
  base.normalizedUrl = url.origin + (url.pathname === "/" ? "" : url.pathname);
  base.host = unicodeHost;
  base.registrableDomain = registrable;

  // --- protocol / structure ------------------------------------------------
  if (url.protocol === "http:" && asciiHost !== "localhost" && !asciiHost.endsWith(".local")) {
    add("no-https", "caution", "Connection is not encrypted (http)", "Anything you type on this page can be read or changed on the way. Legitimate sign-in pages use https.");
  }
  if (url.username || url.password) {
    add("userinfo", "warning", "Address contains a hidden login part (@)", `Everything before the "@" is ignored by the browser; the real site is ${asciiHost}. Attackers use this to make a link look like a trusted site.`);
  }
  if (IPV4.test(asciiHost) || asciiHost.includes(":") || /^\[/.test(url.host)) {
    add("ip-host", "warning", "Uses a numeric IP address instead of a name", "Real services almost always use a domain name. Sign-in pages on bare IP addresses are a common phishing pattern.");
    return finish();
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    add("port", "caution", `Unusual port (${url.port})`, "Normal websites rarely use a custom port. Make sure you expect this.");
  }
  const labels = unicodeHost.split(".");
  if (labels.length > 5) {
    add("deep-subdomain", "caution", "Unusually many subdomains", "Long chains of subdomains can hide the real site name at the end of a long address.");
  }
  if (unicodeHost.length > 60) {
    add("long-host", "caution", "Very long domain name", "Very long domain names are often used to bury the real site name.");
  }
  if (SHORTENERS.has(registrable)) {
    add("shortener", "caution", "Link shortener", "A shortened link hides its real destination. Open the original site directly if you can.");
  }
  const tld = tldOf(asciiHost);
  if (RISKY_TLDS.has(tld)) {
    add("risky-tld", "caution", `Uses the .${tld} ending`, `.${tld} addresses are cheap or free and are over-represented in scams. Many are fine, but check carefully.`);
  }

  // --- internationalised names -------------------------------------------
  if (asciiHost.split(".").some((l) => l.startsWith("xn--")) || /[^\x00-\x7f]/.test(unicodeHost)) {
    const mixed = labels.some((l) => {
      const sc = scriptsIn(l);
      return sc.has("latin") && (sc.has("cyrillic") || sc.has("greek"));
    });
    const confusableOnly = labels.some((l) => {
      const sc = scriptsIn(l);
      return !sc.has("latin") && (sc.has("cyrillic") || sc.has("greek"));
    });
    if (mixed) {
      add("homograph-mixed", "warning", "Mixes alphabets that look alike", `The name "${unicodeHost}" combines letters from different alphabets (for example Latin and Cyrillic). Attackers do this to imitate a real site.`);
    } else if (confusableOnly) {
      add("homograph-script", "caution", "Uses look-alike letters from another alphabet", "Cyrillic or Greek letters can be identical to Latin ones. Confirm this is the site you intend.");
    } else {
      add("idn", "caution", "International characters in the domain", "The domain contains non-English characters. That is normal for many sites but is also used for imitation.");
    }
  }

  // --- brand impersonation -------------------------------------------------
  const regLabel = labelOf(registrable);
  const hostNoReg = unicodeHost.slice(0, Math.max(0, unicodeHost.length - registrable.length));
  const known = (ctx.knownDomains ?? []).map((d) => registrableOf(d.toLowerCase())).filter(Boolean);
  const isKnownOrBrand = (r: string) => POPULAR_DOMAINS.includes(r) || known.includes(r);

  const candidates: Array<{ domain: string; label: string; source: "popular" | "vault" }> = [];
  for (const d of POPULAR_DOMAINS) candidates.push({ domain: registrableOf(d), label: labelOf(registrableOf(d)), source: "popular" });
  for (const d of known) if (!POPULAR_DOMAINS.includes(d)) candidates.push({ domain: d, label: labelOf(d), source: "vault" });

  if (!isKnownOrBrand(registrable)) {
    for (const c of candidates) {
      if (c.domain === registrable) continue;
      const where = c.source === "vault" ? `${c.domain}, which is saved in your vault` : c.domain;
      const sameLabel = regLabel === c.label;
      const skelEqual = skeleton(regLabel) === skeleton(c.label) && regLabel !== c.label && c.label.length >= 4;
      const dist = c.label.length >= 5 ? levenshtein(regLabel, c.label) : 99;

      if (skelEqual) {
        add(`lookalike:${c.domain}`, "warning", `Looks like ${c.domain}`, `"${registrable}" swaps characters that look alike (such as 0/o, 1/l, rn/m) to imitate ${where}.`);
      } else if (dist === 1 && Math.abs(regLabel.length - c.label.length) <= 1) {
        add(`typo:${c.domain}`, "warning", `One letter away from ${c.domain}`, `"${registrable}" differs from ${where} by a single character, a typical typo-squatting trick.`);
      } else if (dist === 2 && c.label.length >= 8) {
        add(`typo:${c.domain}`, "caution", `Very similar to ${c.domain}`, `"${registrable}" is only two characters different from ${where}.`);
      } else if (sameLabel && RISKY_TLDS.has(tld)) {
        add(`tld-swap:${c.domain}`, "warning", `${c.label} with a different ending`, `The name matches ${where} but ends in .${tld}, which the real site does not use.`);
      }
    }

    // Brand shown in a subdomain or path-like label of someone else's domain
    for (const c of candidates) {
      if (c.source !== "popular") continue;
      if (c.label.length < 5) continue;
      const inSub = hostNoReg.split(".").some((l) => l === c.label || l === c.domain.replace(/\./g, "-"));
      const fullInSub = hostNoReg.includes(c.domain);
      if (inSub || fullInSub) {
        add(`brand-subdomain:${c.domain}`, "warning", `Mentions ${c.domain} but belongs to ${registrable}`, `The real site here is "${registrable}". The "${c.label}" part is only a subdomain, which anyone can create.`);
      } else if (regLabel.includes(c.label) && regLabel !== c.label) {
        const hasWord = PHISH_WORDS.some((w) => regLabel.includes(w));
        add(
          `brand-embedded:${c.domain}`,
          hasWord || RISKY_TLDS.has(tld) ? "warning" : "caution",
          `Contains "${c.label}" but is not ${c.domain}`,
          `"${registrable}" includes the name of ${c.domain} to look official, but it is a different website.`
        );
      }
    }
  }

  // --- generic phishing wording -------------------------------------------
  const hyphens = (regLabel.match(/-/g) || []).length;
  if (hyphens >= 3) {
    add("many-hyphens", "caution", "Many hyphens in the name", "Names stuffed with hyphens and words like “secure” or “login” are a common phishing pattern.");
  }
  const wordsHit = PHISH_WORDS.filter((w) => regLabel.includes(w) || hostNoReg.includes(w));
  if (wordsHit.length > 0 && (hyphens >= 1 || wordsHit.length >= 2) && !isKnownOrBrand(registrable)) {
    add("phish-words", "caution", "Sign-in words in the domain name", `The address contains ${wordsHit.slice(0, 3).map((w) => `“${w}”`).join(", ")}. Legitimate services put these in the page path, not the domain name.`);
  }

  // --- entry name vs address ----------------------------------------------
  if (ctx.label) {
    const labelSkel = skeleton(ctx.label.replace(/[^a-z0-9]/gi, ""));
    for (const [brand, domain] of BRAND_LABELS) {
      if (brand.length >= 5 && labelSkel === skeleton(brand) && registrable !== domain && !isKnownOrBrand(registrable)) {
        add("label-mismatch", "caution", `Entry is named "${ctx.label}" but points elsewhere`, `This entry looks like ${domain}, but its saved address is ${registrable}. Check that the address is correct.`);
        break;
      }
    }
  }

  return finish();
}

/** One-line summary for badges. */
export function summarizeAnalysis(a: UrlAnalysis): string {
  if (a.level === "none") return "No warning signs found";
  const top = a.signals.find((s) => s.severity === "warning") ?? a.signals[0];
  return top.title;
}

/** Honest wording shown when nothing was flagged. */
export const NO_SIGNALS_NOTE =
  "No warning signs found in the address. This is a quick local check and does not guarantee that a website is safe.";
