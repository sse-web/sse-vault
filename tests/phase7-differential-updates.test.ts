import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as apkDiffMod from "../scripts/release/apk-diff.mjs";
import * as manifestSignMod from "../scripts/release/manifest-sign.mjs";
import * as releaseManifestMod from "../scripts/release/release-manifest.mjs";
import * as verifyArtifactMod from "../scripts/release/verify-artifact.mjs";
import {
  PATCH_ALGORITHM_SSEDIFF_V1,
  resolveAndroidUpdatePlan,
  verifySignedManifest,
  type SignedReleaseManifest,
} from "../src/lib/update-manifest";

const apkDiff: any = apkDiffMod;
const manifestSign: any = manifestSignMod;
const releaseManifest: any = releaseManifestMod;
const verifyArtifact: any = verifyArtifactMod;

const hasKeytool = spawnSync("keytool", ["-help"]).status !== null;
const hasJarsigner = spawnSync("jarsigner", ["-help"]).status !== null;
const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;
const hasPythonZip = spawnSync("python3", ["-c", "import zipfile"]).status === 0;

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Builds a valid ZIP-formatted APK with AndroidManifest.xml, classes.dex, and
 * realistic payload data, then signs it with a real RSA keystore via jarsigner
 * so tests exercise actual signed APKs rather than arbitrary dummy blobs.
 */
function buildSignedTestApk(opts: {
  dir: string;
  name: string;
  keystorePath: string;
  alias: string;
  storePass: string;
  versionTag: string;
  sharedPayload: Buffer;
  deltaPayload: Buffer;
}): string {
  const apkPath = join(opts.dir, opts.name);
  const py = `
import zipfile, sys
out_path, ver_tag, shared_path, delta_path = sys.argv[1:5]
with open(shared_path, 'rb') as f: shared = f.read()
with open(delta_path, 'rb') as f: delta = f.read()
with zipfile.ZipFile(out_path, 'w', compression=zipfile.ZIP_STORED) as zf:
    zf.writestr('AndroidManifest.xml', b'\\x03\\x00\\x08\\x00com.sse.vault:' + ver_tag.encode())
    zf.writestr('classes.dex', b'dex\\n035\\x00' + shared + delta)
    zf.writestr('resources.arsc', b'RES\\x00' + shared[:65536])
`;
  const sharedFile = join(opts.dir, `${opts.name}.shared.bin`);
  const deltaFile = join(opts.dir, `${opts.name}.delta.bin`);
  writeFileSync(sharedFile, opts.sharedPayload);
  writeFileSync(deltaFile, opts.deltaPayload);

  const z = spawnSync("python3", ["-c", py, apkPath, opts.versionTag, sharedFile, deltaFile], {
    encoding: "utf8",
  });
  assert.equal(z.status, 0, `zip creation failed: ${z.stderr}`);

  if (hasJarsigner && hasKeytool && opts.keystorePath) {
    const s = spawnSync(
      "jarsigner",
      [
        "-keystore",
        opts.keystorePath,
        "-storepass",
        opts.storePass,
        "-keypass",
        opts.storePass,
        "-sigalg",
        "SHA256withRSA",
        "-digestalg",
        "SHA-256",
        apkPath,
        opts.alias,
      ],
      { encoding: "utf8" }
    );
    assert.equal(s.status, 0, `jarsigner failed: ${s.stderr || s.stdout}`);
    const v = spawnSync("jarsigner", ["-verify", apkPath], { encoding: "utf8" });
    assert.equal(v.status, 0, `jarsigner -verify failed: ${v.stderr || v.stdout}`);
  } else {
    // Sign APK ZIP with real RSA-2048 PKCS#7 META-INF/CERT.RSA via OpenSSL
    const keyFile = join(opts.dir, "test-sign.key");
    const certFile = join(opts.dir, "test-sign.crt");
    if (!spawnSync("test", ["-f", keyFile]).status === false) {
      /* noop */
    }
    const signPy = `
import zipfile, hashlib, base64, subprocess, sys, os
apk_path, key_file, cert_file = sys.argv[1:4]
if not os.path.exists(key_file):
    subprocess.check_call(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", key_file, "-out", cert_file, "-days", "30", "-subj", "/CN=SSE Vault Test"])
entries = []
with zipfile.ZipFile(apk_path, "r") as zf:
    for info in zf.infolist():
        data = zf.read(info.filename)
        digest = base64.b64encode(hashlib.sha256(data).digest()).decode()
        entries.append(f"Name: {info.filename}\r\nSHA-256-Digest: {digest}\r\n\r\n")
mf = ("Manifest-Version: 1.0\r\nCreated-By: SSE-Vault-Test\r\n\r\n" + "".join(entries)).encode()
sf_digest = base64.b64encode(hashlib.sha256(mf).digest()).decode()
sf = f"Signature-Version: 1.0\r\nSHA-256-Digest-Manifest: {sf_digest}\r\n\r\n".encode()
sf_path = apk_path + ".sf"
rsa_path = apk_path + ".rsa"
open(sf_path, "wb").write(sf)
subprocess.check_call(["openssl", "cms", "-sign", "-binary", "-in", sf_path, "-signer", cert_file,
    "-inkey", key_file, "-outform", "DER", "-out", rsa_path])
with zipfile.ZipFile(apk_path, "a", compression=zipfile.ZIP_STORED) as zf:
    zf.writestr("META-INF/MANIFEST.MF", mf)
    zf.writestr("META-INF/CERT.SF", sf)
    zf.writestr("META-INF/CERT.RSA", open(rsa_path, "rb").read())
`;
    const r = spawnSync("python3", ["-c", signPy, apkPath, keyFile, certFile], { encoding: "utf8" });
    assert.equal(r.status, 0, `openssl apk sign failed: ${r.stderr}`);
  }
  return apkPath;
}

function createTestKeystore(dir: string, filename: string, alias: string, storePass: string): string {
  const ksPath = join(dir, filename);
  const r = spawnSync(
    "keytool",
    [
      "-genkeypair",
      "-v",
      "-keystore",
      ksPath,
      "-alias",
      alias,
      "-keyalg",
      "RSA",
      "-keysize",
      "2048",
      "-validity",
      "365",
      "-storepass",
      storePass,
      "-keypass",
      storePass,
      "-dname",
      `CN=SSE Vault Test ${alias}, OU=Engineering, O=SSE, L=Test, ST=Test, C=US`,
    ],
    { encoding: "utf8" }
  );
  assert.equal(r.status, 0, `keytool failed: ${r.stderr || r.stdout}`);
  return ksPath;
}

test(
  "real signed APKs: differential patch generation, byte-for-byte reconstruction, SHA-256 & jarsigner verification",
  { skip: !((hasKeytool && hasJarsigner && hasPythonZip) || (hasOpenssl && hasPythonZip)) },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "sse-diff-signed-"));
    try {
      const storePass = "test-pass-1234";
      const ksPath = hasJarsigner && hasKeytool ? createTestKeystore(dir, "release.jks", "ssevault", storePass) : "";
      // 384 KB shared incompressible core + small 4 KB version-specific delta
      const sharedCore = randomBytes(384 * 1024);
      const baseApk = buildSignedTestApk({
        dir,
        name: "SSE-Vault-2.9.0.apk",
        keystorePath: ksPath,
        alias: "ssevault",
        storePass,
        versionTag: "2.9.0",
        sharedPayload: sharedCore,
        deltaPayload: Buffer.alloc(4096, 0x41),
      });
      const targetApk = buildSignedTestApk({
        dir,
        name: "SSE-Vault-3.0.0.apk",
        keystorePath: ksPath,
        alias: "ssevault",
        storePass,
        versionTag: "3.0.0",
        sharedPayload: sharedCore,
        deltaPayload: Buffer.alloc(4096, 0x42),
      });

      const patchPath = join(dir, "SSE-Vault-2.9.0-to-3.0.0.ssediff");
      const meta = apkDiff.generateAndVerifyPatch({
        basePath: baseApk,
        targetPath: targetApk,
        outPatchPath: patchPath,
        minSavingsPercent: 15,
      });

      assert.equal(meta.verifiedExactMatch, true);
      assert.equal(meta.beneficial, true, "Patch should achieve >15% download savings");
      assert.ok(meta.savingsPercent >= 50, `Expected high savings, got ${meta.savingsPercent}%`);
      assert.equal(meta.baseSha256, sha256(readFileSync(baseApk)));
      assert.equal(meta.targetSha256, sha256(readFileSync(targetApk)));
      assert.equal(meta.patchSha256, sha256(readFileSync(patchPath)));

      // Clean-environment reconstruction & exact byte-for-byte comparison
      const reconstructedPath = join(dir, "reconstructed.apk");
      const rebuilt = apkDiff.applyDiffBuffer(readFileSync(baseApk), readFileSync(patchPath));
      writeFileSync(reconstructedPath, rebuilt);
      assert.equal(sha256(rebuilt), meta.targetSha256);

      const targetBytes = readFileSync(targetApk);
      const reconstructedBytes = readFileSync(reconstructedPath);
      assert.equal(
        Buffer.compare(reconstructedBytes, targetBytes),
        0,
        "Reconstructed APK must be byte-for-byte identical to target signed APK"
      );

      // Reconstructed APK retains valid signature
      if (hasJarsigner) {
        const verifyJar = spawnSync("jarsigner", ["-verify", "-strict", reconstructedPath], {
          encoding: "utf8",
        });
        assert.equal(verifyJar.status, 0, "Reconstructed APK signature must verify cleanly");
      } else {
        const verifyPy = `
import zipfile, subprocess, sys
apk_path, cert_file = sys.argv[1:3]
with zipfile.ZipFile(apk_path, "r") as zf:
    sf = zf.read("META-INF/CERT.SF")
    sig = zf.read("META-INF/CERT.RSA")
open(apk_path + ".v.sf", "wb").write(sf)
open(apk_path + ".v.rsa", "wb").write(sig)
subprocess.check_call(["openssl", "cms", "-verify", "-binary", "-inform", "DER",
    "-in", apk_path + ".v.rsa", "-content", apk_path + ".v.sf",
    "-certfile", cert_file, "-CAfile", cert_file, "-noverify", "-out", "/dev/null"])
`;
        const verifyCms = spawnSync("python3", ["-c", verifyPy, reconstructedPath, join(dir, "test-sign.crt")], {
          encoding: "utf8",
        });
        assert.equal(verifyCms.status, 0, `Reconstructed APK PKCS#7 signature failed: ${verifyCms.stderr}`);
      }

      // Structural validator accepts the patch artifact
      const patchCheck = verifyArtifact.verifyArtifact({ file: patchPath, kind: "apk-patch", minSize: 64 });
      assert.equal(patchCheck.ok, true, JSON.stringify(patchCheck));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test("size-savings gate rejects patches that do not provide meaningful download savings", () => {
  const smallBenefit = apkDiff.evaluatePatchBenefit(920, 1000, 15);
  assert.equal(smallBenefit.beneficial, false);
  assert.equal(smallBenefit.savingsPercent, 8);

  const largerThanFull = apkDiff.evaluatePatchBenefit(1100, 1000, 15);
  assert.equal(largerThanFull.beneficial, false);

  const meaningful = apkDiff.evaluatePatchBenefit(400, 1000, 15);
  assert.equal(meaningful.beneficial, true);
  assert.equal(meaningful.savingsPercent, 60);
});

test("base APK mismatch, corrupted patch, and interrupted/truncated patch fail safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "sse-diff-err-"));
  try {
    const shared = randomBytes(128 * 1024);
    const baseBuf = Buffer.concat([shared, Buffer.from("base-v1")]);
    const targetBuf = Buffer.concat([shared, Buffer.from("target-v2")]);
    const wrongBaseBuf = Buffer.concat([shared, Buffer.from("wrong-base")]);

    const basePath = join(dir, "base.apk");
    const targetPath = join(dir, "target.apk");
    const wrongBasePath = join(dir, "wrong-base.apk");
    const patchPath = join(dir, "delta.ssediff");
    const outPath = join(dir, "out.apk");

    writeFileSync(basePath, baseBuf);
    writeFileSync(targetPath, targetBuf);
    writeFileSync(wrongBasePath, wrongBaseBuf);

    const patchBuf = apkDiff.createDiffBuffer(readFileSync(basePath), readFileSync(targetPath));
    writeFileSync(patchPath, patchBuf);

    // 1. Base APK mismatch
    assert.throws(
      () => apkDiff.applyDiffBuffer(readFileSync(wrongBasePath), patchBuf),
      /Base APK (size|SHA-256) mismatch/
    );

    // 2. Corrupted patch payload (flip a byte in the compressed body)
    const corrupt = Buffer.from(patchBuf);
    corrupt[corrupt.length - 10] ^= 0xff;
    assert.throws(() => apkDiff.applyDiffBuffer(readFileSync(basePath), corrupt));

    // 3. Interrupted / truncated download
    const truncated = patchBuf.subarray(0, 40);
    assert.throws(() => apkDiff.applyDiffBuffer(readFileSync(basePath), truncated));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Ed25519 manifest signing verifies valid manifests and rejects tampered or wrong-key manifests", () => {
  const keys = manifestSign.generateEd25519KeyPair();
  const otherKeys = manifestSign.generateEd25519KeyPair();

  const unsignedManifest: SignedReleaseManifest = {
    schemaVersion: 1,
    product: "sse-vault",
    release: {
      version: "3.0.0",
      tag: "v3.0.0",
      date: "2026-06-01T00:00:00.000Z",
      channel: "production",
      commit: "a".repeat(40),
      type: "native",
      notes: { url: "https://github.com/sse-web/sse-vault/releases/tag/v3.0.0", sha256: null },
      runUrl: null,
    },
    artifacts: [],
  };

  const signed = manifestSign.signManifest(unsignedManifest, keys.privateKeyPem);
  assert.equal(signed.signature.algorithm, "ed25519");
  assert.ok(signed.signature.value.length > 20);

  // Valid signature passes both Node script and backend TS verifier
  assert.equal(manifestSign.verifyManifestSignature(signed, keys.publicKeyBase64).valid, true);
  assert.equal(verifySignedManifest(signed, keys.publicKeyBase64).valid, true);

  // Tampering with any field fails verification
  const tampered = structuredClone(signed);
  tampered.release.version = "9.9.9";
  assert.equal(manifestSign.verifyManifestSignature(tampered, keys.publicKeyBase64).valid, false);
  assert.equal(verifySignedManifest(tampered, keys.publicKeyBase64).valid, false);

  // Wrong public key fails verification
  assert.equal(verifySignedManifest(signed, otherKeys.publicKeyBase64).valid, false);

  // Missing signature fails verification
  assert.equal(verifySignedManifest(unsignedManifest, keys.publicKeyBase64).valid, false);
});

test("compatibility planner: selects differential patch when all checks pass, falls back to full APK on any mismatch", () => {
  const baseHash = "a".repeat(64);
  const targetHash = "b".repeat(64);
  const patchHash = "c".repeat(64);
  const certHash = "d".repeat(64);

  const manifest: SignedReleaseManifest = {
    schemaVersion: 1,
    product: "sse-vault",
    release: {
      version: "3.0.0",
      tag: "v3.0.0",
      date: "2026-06-01T00:00:00.000Z",
      channel: "production",
      commit: "1".repeat(40),
      type: "native",
      notes: { url: "https://github.com/sse-web/sse-vault/releases/tag/v3.0.0", sha256: null },
      runUrl: null,
    },
    artifacts: [],
    androidUpdate: {
      packageId: "com.sse.vault",
      targetVersion: "3.0.0",
      targetVersionCode: 30000,
      minSupportedVersion: "2.5.0",
      minSupportedAndroidSdk: 24,
      mandatory: false,
      releaseNotes: "Differential update test",
      releaseTimestamp: "2026-06-01T00:00:00.000Z",
      apk: {
        filename: "SSE-Vault-3.0.0.apk",
        url: "https://cdn.example.com/SSE-Vault-3.0.0.apk",
        sha256: targetHash,
        sizeBytes: 50_000_000,
        signingCertSha256: certHash,
      },
      aab: {
        filename: "SSE-Vault-3.0.0.aab",
        url: "https://cdn.example.com/SSE-Vault-3.0.0.aab",
        sha256: "e".repeat(64),
        sizeBytes: 42_000_000,
      },
      patches: [
        {
          algorithm: PATCH_ALGORITHM_SSEDIFF_V1,
          formatVersion: 1,
          baseVersion: "2.9.0",
          baseVersionCode: 29000,
          baseApkSha256: baseHash,
          targetVersion: "3.0.0",
          targetVersionCode: 30000,
          targetApkSha256: targetHash,
          patchFilename: "SSE-Vault-2.9.0-to-3.0.0.ssediff",
          patchUrl: "https://cdn.example.com/SSE-Vault-2.9.0-to-3.0.0.ssediff",
          patchSha256: patchHash,
          patchSizeBytes: 8_000_000,
          fullApkSizeBytes: 50_000_000,
          savingsBytes: 42_000_000,
          savingsPercent: 84,
        },
      ],
      compatibility: {
        supportedAlgorithms: [PATCH_ALGORITHM_SSEDIFF_V1],
        signingCertSha256: certHash,
        runtimeVersion: "3.0.0",
        channel: "production",
      },
    },
  };

  // 1. Exact match -> differential patch
  const okPlan = resolveAndroidUpdatePlan(manifest, {
    currentVersion: "2.9.0",
    currentVersionCode: 29000,
    baseApkSha256: baseHash,
    signingCertSha256: certHash,
    packageId: "com.sse.vault",
    androidSdk: 34,
    supportedAlgorithms: [PATCH_ALGORITHM_SSEDIFF_V1],
  });
  assert.equal(okPlan.updateAvailable, true);
  assert.equal(okPlan.mode, "patch");
  assert.equal(okPlan.patch?.savingsPercent, 84);
  assert.equal(okPlan.mandatory, false);

  // 2. Base APK SHA-256 mismatch -> full APK fallback
  const badBasePlan = resolveAndroidUpdatePlan(manifest, {
    currentVersion: "2.9.0",
    baseApkSha256: "f".repeat(64),
    signingCertSha256: certHash,
    packageId: "com.sse.vault",
    androidSdk: 34,
  });
  assert.equal(badBasePlan.mode, "full-apk");
  assert.equal(badBasePlan.patch, null);
  assert.match(badBasePlan.fallbackReason || "", /SHA-256|hash/i);

  // 3. Signing certificate mismatch -> incompatible
  const badCertPlan = resolveAndroidUpdatePlan(manifest, {
    currentVersion: "2.9.0",
    baseApkSha256: baseHash,
    signingCertSha256: "9".repeat(64),
    packageId: "com.sse.vault",
    androidSdk: 34,
  });
  assert.equal(badCertPlan.mode, "incompatible");
  assert.equal(badCertPlan.updateAvailable, false);

  // 4. Package ID mismatch -> incompatible
  const badPkgPlan = resolveAndroidUpdatePlan(manifest, {
    currentVersion: "2.9.0",
    baseApkSha256: baseHash,
    signingCertSha256: certHash,
    packageId: "com.other.app",
    androidSdk: 34,
  });
  assert.equal(badPkgPlan.mode, "incompatible");

  // 5. Minimum Android SDK not met -> incompatible
  const oldSdkPlan = resolveAndroidUpdatePlan(manifest, {
    currentVersion: "2.9.0",
    androidSdk: 21,
  });
  assert.equal(oldSdkPlan.mode, "incompatible");

  // 6. Older version below minSupportedVersion -> mandatory full APK update
  const oldVerPlan = resolveAndroidUpdatePlan(manifest, {
    currentVersion: "2.4.0",
    signingCertSha256: certHash,
    packageId: "com.sse.vault",
    androidSdk: 34,
  });
  assert.equal(oldVerPlan.mode, "full-apk");
  assert.equal(oldVerPlan.mandatory, true);

  // 7. Already on target version -> up-to-date
  const sameVerPlan = resolveAndroidUpdatePlan(manifest, {
    currentVersion: "3.0.0",
    currentVersionCode: 30000,
    signingCertSha256: certHash,
    packageId: "com.sse.vault",
    androidSdk: 34,
  });
  assert.equal(sameVerPlan.mode, "up-to-date");
  assert.equal(sameVerPlan.updateAvailable, false);
});

test("release-manifest.mjs builds, signs, and verifies a manifest with APK, AAB, and differential patch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sse-rel-manifest-"));
  try {
    const apkFile = join(dir, "SSE-Vault-3.0.0.apk");
    const aabFile = join(dir, "SSE-Vault-3.0.0.aab");
    const patchFile = join(dir, "SSE-Vault-2.9.0-to-3.0.0.ssediff");
    writeFileSync(apkFile, Buffer.from("PK\x03\x04apk-bytes"));
    writeFileSync(aabFile, Buffer.from("PK\x03\x04aab-bytes"));
    writeFileSync(patchFile, Buffer.from("SSEDIFF1patch-bytes"));

    const keys = manifestSign.generateEd25519KeyPair();
    const manifest = await releaseManifest.buildManifest({
      version: "3.0.0",
      tag: "v3.0.0",
      commit: "a".repeat(40),
      repo: "sse-web/sse-vault",
      policy: {
        minSupportedVersion: { android: "2.5.0", ios: null, desktop: null },
        android: { packageId: "com.sse.vault", minSupportedAndroidSdk: 24, mandatory: false },
      },
      artifacts: [
        { platform: "android", kind: "apk", path: apkFile, runtimeVersion: "3.0.0" },
        { platform: "android", kind: "aab", path: aabFile, runtimeVersion: "3.0.0" },
        { platform: "android", kind: "apk-patch", path: patchFile, runtimeVersion: "3.0.0" },
      ],
      androidMeta: {
        packageId: "com.sse.vault",
        targetVersionCode: 30000,
        minSupportedAndroidSdk: 24,
        signingCertSha256: "d".repeat(64),
        patches: [ {
          algorithm: PATCH_ALGORITHM_SSEDIFF_V1,
          formatVersion: 1,
          baseVersion: "2.9.0",
          baseVersionCode: 29000,
          baseApkSha256: "a".repeat(64),
          targetApkSha256: sha256(readFileSync(apkFile)),
          patchFilename: "SSE-Vault-2.9.0-to-3.0.0.ssediff",
          patchSha256: sha256(readFileSync(patchFile)),
          patchSizeBytes: statSync(patchFile).size,
          fullApkSizeBytes: statSync(apkFile).size,
          savingsBytes: 100,
          savingsPercent: 50,
        }],
      },
    });

    const signed = manifestSign.signManifest(manifest, keys.privateKeyPem);
    assert.deepEqual(releaseManifest.validateManifest(signed), []);
    assert.deepEqual(await releaseManifest.verifyManifestFiles(signed, dir), []);
    assert.equal(manifestSign.verifyManifestSignature(signed, keys.publicKeyBase64).valid, true);
    assert.equal(signed.androidUpdate.aab.filename, "SSE-Vault-3.0.0.aab");
    assert.equal(signed.androidUpdate.patches.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app-update.yml integrates differential patch verification, separated AAB build, and manifest signing", () => {
  const yml = readFileSync(".github/workflows/app-update.yml", "utf8");
  assert.match(yml, /android_aab_build:/);
  assert.match(yml, /scripts\/release\/apk-diff\.mjs/);
  assert.match(yml, /scripts\/release\/manifest-sign\.mjs/);
  assert.match(yml, /apksigner" verify.*reconstructed/i);
  assert.match(yml, /MANIFEST_SIGNING_PRIVATE_KEY/);
  assert.match(yml, /MANIFEST_SIGNING_PUBLIC_KEY/);
});
