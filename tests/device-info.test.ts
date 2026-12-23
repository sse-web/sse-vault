import test from "node:test";
import assert from "node:assert/strict";
import { describeDevice, maskIp, sanitizeLabel } from "../src/lib/device-info";

test("parses desktop Chrome / Edge / Firefox / Safari", () => {
  assert.equal(describeDevice({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64) AppleWebKit Chrome/126.0.0.0 Safari/537.36" }).deviceName, "Chrome on Windows");
  assert.equal(describeDevice({ userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/126.0 Safari/537.36 Edg/126.0" }).deviceName, "Edge on Windows");
  assert.equal(describeDevice({ userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0" }).deviceName, "Firefox on Linux");
  const safari = describeDevice({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605 Version/17.4 Safari/605.1.15" });
  assert.equal(safari.deviceName, "Safari on macOS");
  assert.equal(safari.deviceType, "desktop");
});

test("detects mobile and tablet", () => {
  assert.equal(describeDevice({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4) AppleWebKit Version/17.4 Mobile Safari/604.1" }).deviceType, "mobile");
  assert.equal(describeDevice({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_4) AppleWebKit Version/17.4 Safari/604.1" }).deviceType, "tablet");
  assert.equal(describeDevice({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) Chrome/126 Mobile Safari/537.36" }).platform, "android");
});

test("native sign-ins use the app's hints, not the system browser's user agent", () => {
  const d = describeDevice({
    native: true,
    userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/126 Mobile",
    hints: { deviceName: "Pixel 7", platform: "android", appVersion: "2.7.0" },
  });
  assert.equal(d.client, "native");
  assert.equal(d.deviceName, "Pixel 7");
  assert.equal(d.browser, "SSE Vault app 2.7.0");
  assert.equal(d.deviceType, "mobile");
});

test("labels are sanitized (control chars, bidi, length)", () => {
  assert.equal(sanitizeLabel("Pixel\u0000 7\u202e evil"), "Pixel 7 evil");
  assert.equal(sanitizeLabel("x".repeat(200)).length, 60);
  assert.equal(sanitizeLabel(undefined), "");
  assert.equal(describeDevice({ native: true, hints: { deviceName: "<img src=x onerror=1>", appVersion: "1.0; DROP" } }).appVersion, null);
});

test("IP addresses are reduced to a coarse hint", () => {
  assert.equal(maskIp("203.0.113.77"), "203.0.113.x");
  assert.equal(maskIp("203.0.113.77, 10.0.0.1"), "203.0.113.x");
  assert.equal(maskIp("2001:db8:abcd:12::1"), "2001:db8:abcd::x");
  assert.equal(maskIp("999.1.1.1"), null);
  assert.equal(maskIp("not an ip"), null);
  assert.equal(maskIp(null), null);
});
