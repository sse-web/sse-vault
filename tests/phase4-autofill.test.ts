import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { matchEntries, registrableDomain, type AutofillRules } from "../mobile/src/lib/autofill-match";
import { extractDomainKey } from "../mobile/src/lib/domain";

const shared = join(__dirname, "..", "mobile", "plugins", "autofill-shared");
const rules = JSON.parse(readFileSync(join(shared, "autofill-rules.json"), "utf8")) as AutofillRules;
const fixtures = JSON.parse(readFileSync(join(shared, "match-fixtures.json"), "utf8")) as {
  entries: Array<{ id: string; domainKey: string; appName: string; linkedPackages?: string[] }>;
  cases: Array<{ name: string; request: any; exact: string[]; possible: string[]; insecure: boolean }>;
};

for (const c of fixtures.cases) {
  test(`autofill match: ${c.name}`, () => {
    const r = matchEntries(fixtures.entries, c.request, rules);
    assert.deepEqual(r.exact.sort(), [...c.exact].sort());
    assert.deepEqual(r.possible.sort(), [...c.possible].sort());
    assert.equal(r.insecure, c.insecure);
  });
}

test("the shared rules never drift from the app's own domain normalisation (extractDomainKey)", () => {
  const hosts = [
    "github.com", "www.github.com", "login.github.com", "accounts.google.com", "mail.google.com", "gmail.com", "youtu.be", "twitter.com",
    "www.bbc.co.uk", "foo.bar.co.in", "my-app.vercel.app", "a.b.my-app.vercel.app", "x.netlify.app", "user.github.io", "outlook.com",
    "login.live.com", "example.com", "a.b.c.example.org", "localhost", "192.168.1.5", "shop.amazon.in", "m.facebook.com",
  ];
  for (const h of hosts) assert.equal(registrableDomain(h, rules), extractDomainKey(h), `mismatch for ${h}`);
});

test("rules file contains the data the native code needs", () => {
  assert.ok(rules.browserPackages.includes("com.android.chrome"));
  assert.equal(rules.packageDomains["com.github.android"], "github.com");
  assert.ok(rules.multiPartTlds.includes("co.uk"));
});

import { createHash } from "node:crypto";
import { contentMaxWidth, gridColumns, hitSlopFor, windowClass } from "../mobile/src/lib/responsive";

test("the iOS extension's bundled rules are identical to the shared rules", () => {
  const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
  assert.equal(
    sha(join(__dirname, "..", "mobile", "targets", "autofill", "autofill-rules.json")),
    sha(join(shared, "autofill-rules.json")),
    "run: cp mobile/plugins/autofill-shared/autofill-rules.json mobile/targets/autofill/"
  );
});

/* ---------- responsive layout helpers ---------- */

test("window size classes follow the Material breakpoints", () => {
  assert.equal(windowClass(360), "compact");
  assert.equal(windowClass(599), "compact");
  assert.equal(windowClass(600), "medium");
  assert.equal(windowClass(839), "medium");
  assert.equal(windowClass(840), "expanded");
  assert.equal(windowClass(NaN), "compact");
});

test("content column is capped on larger windows and untouched on phones", () => {
  assert.equal(contentMaxWidth("compact"), undefined);
  assert.equal(contentMaxWidth("medium"), 640);
  assert.equal(contentMaxWidth("expanded"), 760);
});

test("grid columns grow with width and never drop below one", () => {
  assert.equal(gridColumns(360), 1);
  assert.equal(gridColumns(0), 1);
  assert.equal(gridColumns(900), 2);
  assert.ok(gridColumns(1400) >= 3);
});

test("hitSlop brings small controls up to the 48dp touch target", () => {
  assert.deepEqual(hitSlopFor(24), { top: 12, bottom: 12, left: 12, right: 12 });
  assert.deepEqual(hitSlopFor(48), { top: 0, bottom: 0, left: 0, right: 0 });
  assert.deepEqual(hitSlopFor(60), { top: 0, bottom: 0, left: 0, right: 0 });
});
