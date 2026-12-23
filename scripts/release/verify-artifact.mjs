#!/usr/bin/env node
/**
 * Structural verification of a built release file (no signing keys needed).
 *
 *   node scripts/release/verify-artifact.mjs --file X.apk --kind apk [--min-size 5000000] [--expect-name SSE-Vault-2.7.0.apk]
 *
 * apk       : valid zip, contains AndroidManifest.xml and at least one classes*.dex
 * aab       : valid zip, contains base/manifest/AndroidManifest.xml and BundleConfig.pb
 * apk-patch : valid SSEDIFF1 header
 * ipa       : valid zip, contains Payload/<name>.app/Info.plist (warns when there is no embedded.mobileprovision)
 * zip/exe/dmg/AppImage/deb : size and extension only
 *
 * Signature verification is deliberately NOT done here: the workflow runs
 * `apksigner verify` for APKs, `jarsigner -verify` for AABs, and iOS signing is checked by EAS.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib.mjs";
import { parsePatchHeader } from "./apk-diff.mjs";

/** Entry names of a zip, read from the central directory (stored/deflated alike). */
export function listZipEntries(buf) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip file (no end-of-central-directory record)");
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let n = 0; n < total; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error("Corrupt zip central directory");
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    names.push(buf.toString("utf8", off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const EXT = {
  apk: ".apk",
  aab: ".aab",
  "apk-patch": ".ssediff",
  ipa: ".ipa",
  exe: ".exe",
  dmg: ".dmg",
  appimage: ".appimage",
  deb: ".deb",
  zip: ".zip",
  rpm: ".rpm",
  "tar.gz": ".tar.gz",
  tgz: ".tgz",
};

export function verifyArtifact({ file, kind, minSize = 1_000_000, expectName = null }) {
  const errors = [];
  const warnings = [];
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return { ok: false, errors: [`${file} does not exist`], warnings };
  }
  if (size < minSize) errors.push(`${basename(file)} is only ${size} bytes (minimum ${minSize}); the build probably produced a stub`);
  if (expectName && basename(file) !== expectName) errors.push(`file name is ${basename(file)}, expected ${expectName}`);
  const k = kind.toLowerCase();
  const actualExt = file.toLowerCase().endsWith(".tar.gz") ? ".tar.gz" : extname(file).toLowerCase();
  if (EXT[k] && actualExt !== EXT[k]) errors.push(`extension ${actualExt} does not match kind ${k}`);

  if (k === "apk" || k === "aab" || k === "ipa") {
    try {
      const names = listZipEntries(readFileSync(file));
      if (k === "apk") {
        if (!names.includes("AndroidManifest.xml")) errors.push("APK has no AndroidManifest.xml");
        if (!names.some((n) => /^classes\d*\.dex$/.test(n))) errors.push("APK has no classes.dex");
      } else if (k === "aab") {
        if (!names.includes("base/manifest/AndroidManifest.xml")) errors.push("AAB has no base/manifest/AndroidManifest.xml");
        if (!names.includes("BundleConfig.pb")) errors.push("AAB has no BundleConfig.pb");
      } else {
        const app = names.find((n) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(n));
        if (!app) errors.push("IPA has no Payload/<App>.app/Info.plist");
        else if (!names.some((n) => n.startsWith(app.replace("Info.plist", "")) && n.endsWith("embedded.mobileprovision"))) {
          warnings.push("IPA has no embedded.mobileprovision (normal for some App Store/TestFlight builds, wrong for ad-hoc installs)");
        }
      }
    } catch (e) {
      errors.push(`${basename(file)} is not a readable zip: ${e.message}`);
    }
  } else if (k === "apk-patch") {
    try {
      parsePatchHeader(readFileSync(file));
    } catch (e) {
      errors.push(`${basename(file)} is not a valid differential patch: ${e.message}`);
    }
  }
  return { ok: errors.length === 0, errors, warnings, sizeBytes: size };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  const r = verifyArtifact({
    file: a.file,
    kind: a.kind,
    minSize: a["min-size"] ? Number(a["min-size"]) : undefined,
    expectName: a["expect-name"] || null,
  });
  for (const w of r.warnings) console.log(`::warning::${w}`);
  for (const e of r.errors) console.error(`::error::${e}`);
  console.log(r.ok ? `OK ${a.file} (${r.sizeBytes} bytes)` : `FAILED ${a.file}`);
  process.exit(r.ok ? 0 : 1);
}
