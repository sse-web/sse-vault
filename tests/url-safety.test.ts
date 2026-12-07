import test from "node:test";
import assert from "node:assert/strict";
import { analyzeUrl, levenshtein, punycodeDecode, registrableOf, skeleton } from "../src/lib/url-safety";

const codes = (u: string, ctx = {}) => analyzeUrl(u, ctx).signals.map((s) => s.code);
const level = (u: string, ctx = {}) => analyzeUrl(u, ctx).level;

test("well-known sites and their subdomains raise no signals", () => {
  for (const u of ["https://google.com", "https://mail.google.com/inbox", "github.com", "https://www.amazon.co.uk", "https://login.microsoftonline.com", "https://accounts.google.com/signin", "https://gist.github.com"]) {
    assert.equal(level(u), "none", u + " -> " + codes(u).join());
  }
});

test("character-swap lookalikes are warned", () => {
  assert.equal(level("https://paypa1.com"), "warning");
  assert.equal(level("https://rnicrosoft.com"), "warning");
  assert.equal(level("https://g00gle.com"), "warning");
  assert.ok(codes("https://paypa1.com").some((c) => c.startsWith("lookalike:paypal.com")));
});

test("typo-squats are warned", () => {
  assert.equal(level("https://gooogle.com"), "warning");
  assert.equal(level("https://githab.com"), "warning");
});

test("brand in a subdomain of someone else's domain is warned", () => {
  const a = analyzeUrl("https://paypal.com.secure-login.net/verify");
  assert.equal(a.level, "warning");
  assert.equal(a.registrableDomain, "secure-login.net");
  assert.ok(a.signals.some((s) => s.code.startsWith("brand-subdomain:paypal.com")));
});

test("brand embedded with phishing words is warned", () => {
  assert.equal(level("https://paypal-secure-login.com"), "warning");
  assert.equal(level("https://secure-netflix-billing.com"), "warning");
});

test("userinfo @ trick, IP hosts and dangerous schemes", () => {
  assert.ok(codes("https://google.com@evil.example/login").includes("userinfo"));
  assert.equal(level("http://192.168.1.10/login"), "warning");
  const js = analyzeUrl("javascript:alert(1)");
  assert.equal(js.blocked, true);
  assert.equal(js.level, "warning");
  assert.equal(analyzeUrl("data:text/html,<b>x</b>").blocked, true);
  assert.equal(analyzeUrl("file:///etc/passwd").blocked, true);
});

test("IDN homographs are detected (Cyrillic 'а' in apple)", () => {
  const a = analyzeUrl("https://xn--pple-43d.com"); // аpple.com (Cyrillic а)
  assert.notEqual(a.level, "none");
  assert.ok(a.signals.some((s) => s.code.startsWith("homograph") || s.code === "idn"));
  assert.equal(a.host, "\u0430pple.com");
});

test("mixed-script labels are a warning", () => {
  assert.ok(codes("https://xn--googl-4qf.com").some((c) => c === "homograph-mixed" || c === "homograph-script" || c === "idn"));
});

test("http, ports, shorteners and risky endings are cautions only", () => {
  assert.equal(level("http://example.org"), "caution");
  assert.equal(level("https://example.org:8443"), "caution");
  assert.equal(level("https://bit.ly/abc"), "caution");
  assert.equal(level("https://my-site.zip"), "caution");
  assert.equal(level("http://localhost:3000"), "caution"); // port only, no https complaint
});

test("lookalike of the user's own saved domains (local comparison)", () => {
  const ctx = { knownDomains: ["mycompany-portal.com"] };
  assert.equal(level("https://mycompany-porta1.com", ctx), "warning");
  assert.equal(level("https://mycompany-portal.com", ctx), "none");
});

test("entry name vs address mismatch is a caution", () => {
  const a = analyzeUrl("https://example-shop.com", { label: "PayPal" });
  assert.ok(a.signals.some((s) => s.code === "label-mismatch"));
  assert.equal(analyzeUrl("https://paypal.com", { label: "PayPal" }).level, "none");
});

test("garbage input never throws", () => {
  for (const u of ["", "   ", "http://", "::::", "https://exa mple.com", "\u0000"]) {
    assert.doesNotThrow(() => analyzeUrl(u));
  }
  assert.equal(analyzeUrl("").level, "warning");
});

test("helpers", () => {
  assert.equal(registrableOf("a.b.example.co.uk"), "example.co.uk");
  assert.equal(registrableOf("www.example.com"), "example.com");
  assert.equal(levenshtein("kitten", "sitting"), 3);
  assert.equal(skeleton("paypa1"), skeleton("paypal"));
  assert.equal(punycodeDecode("pple-43d"), "\u0430pple");
});
