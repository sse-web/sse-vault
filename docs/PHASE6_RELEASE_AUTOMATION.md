# Phase 6: Release & Deployment Automation

This phase **extends the workflow that already existed** (`app-update.yml`: classify, then OTA, or Android → iOS →
release). It does not replace it, and the existing inputs, triggers, tag names (`vX.Y.Z`, `ota-vX.Y.Z-N`),
release-notes behaviour and the way `/api/apk/latest` finds the APK are unchanged.

> **What could and could not be tested.** Everything that runs as Node or Python (the six release scripts, the
> workflow validator, the repo lint) is covered by automated tests (see *Verification*). **The workflows themselves have
> never run on GitHub Actions, and nothing here has talked to EAS, GitHub Releases, Vercel, Expo's update servers, Apple or
> Google.** See *First-run checklist* before relying on any of it, especially rollback.

## 1. Workflow map

```
verify-web.yml  (pull_request, push to main, and called by app-update.yml)
   typecheck → repository lint → workflow validation → unit tests → production build

app-update.yml  (workflow_dispatch, unchanged inputs)
   classify ──► NO_CHANGE ─► no_change (explains why nothing ran)
      │
      ├─ OTA ─► verify_web ─► ota_update ──────────────────────────────────────────────┐
      │            publish → read group → record in version history → verify availability │
      │            → (optional auto-rollback) → manifest → OTA record                     │
      │                                                                                  ▼
      └─ NATIVE ► verify_web ─┬─► android_build (signed APK + differential patch + clean-env verification) ──┬─► publish_release ─► verify_release ─► notify_release
                              ├─► android_aab_build (signed AAB archive, separated job) ─────────────────────┤
                              └─► ios_build (only if credentials exist) ─────────────────────────────────────┘
                                APK checks        IPA checks   one release:        assets ↔ manifest      once per
                                (apksigner,       (only if     APK + IPA +         + live web check       verified release
                                 aapt2, size)      credentials  manifest + sums
                                                   exist)
   pipeline_status (always): one verdict; red unless every REQUIRED job for this run type succeeded

ota-rollback.yml        manual: previous-good | specific-group | embedded, typed confirmation, dry run
deployment-verify.yml   on a successful Vercel production deployment, on demand, or called by a release
release-notify.yml      on a human-published release (e.g. a reviewed desktop draft) or manual resend
desktop-release.yml     existing template; now verifies installers and writes the same manifest
```

Only the matching branch runs: `ota_update` needs `type == 'OTA'`; `android_build` needs `type == 'NATIVE'`; iOS and the
release job follow Android; the release job waits for **both** native builds. The APK and IPA are attached to the **same** release
(`softprops/action-gh-release`, `make_latest: true`).

### iOS is optional only when it is *configured* to be
iOS builds run on EAS's Apple infrastructure (as before), so no self-hosted macOS runner is needed. If the Expo credentials are
missing (`EXPO_TOKEN`, `EAS_PROJECT_ID`, `mobile/eas.json`) or `IOS_BUILD_ENABLED=false`, the iOS job is **skipped on purpose**, a warning is
raised, and the release notes say "iOS build not included: <reason>". If iOS is enabled and **fails**, nothing is published (the release job
requires `ios_build.result == 'success'` unless iOS was intentionally disabled). Behaviour change: previously a missing `EXPO_TOKEN`
failed the pipeline halfway; now it produces an explicit Android-only release.

## 2. Repository secrets and variables

Nothing is hard-coded; signing material only ever comes from `secrets.*`. The validator and `lint-repo.mjs` fail on private keys, tokens, webhook URLs
and key files in the tree.

### Secrets
| Secret | Used by | Purpose |
|---|---|---|
| `EXPO_TOKEN` | app-update, ota-rollback | EAS access (OTA publish, iOS build, rollback) |
| `EAS_PROJECT_ID` | app-update, ota-rollback | (also accepted as a variable) EAS project |
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` | app-update | Android release signing (existing) |
| `MANIFEST_SIGNING_PRIVATE_KEY` | app-update | Ed25519 private key (PEM or base64 PKCS#8 / 32-byte seed) used to sign `release-manifest.json` — kept strictly separate from the Android APK keystore |
| `RELEASE_WEBHOOK_URL` | app-update, release-notify | Discord / Slack / generic JSON webhook for release announcements (optional) |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`, `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | desktop-release | Desktop code signing/notarization (existing template, optional) |

### Variables (Settings → Secrets and variables → Actions → Variables)
| Variable | Default | Purpose |
|---|---|---|
| `EAS_PROJECT_ID` | (secret) | EAS project id |
| `EAS_CLI_VERSION` | `latest` | **Set this to a pinned version** (for example `16.3.0`). `latest` can change a release between runs |
| `WEB_BASE_URL` | required for native release | Production URL, for example `https://vault.example.com`. Native release verification fails if this is unset; also used by `deployment-verify.yml` |
| `IOS_BUILD_ENABLED` | enabled | `false` skips the iOS build on purpose |
| `ANDROID_CERT_SHA256` | unset | SHA-256 of your release signing certificate. When set, a release signed with a *different* key fails (an APK signed with another key cannot be installed over the old app) |
| `MOBILE_TYPECHECK_REQUIRED` | `false` | `true` makes the mobile `tsc` step blocking (it was warnings-only before; the mobile project currently has known type noise) |
| `OTA_PLATFORMS` | `android,ios` | Platforms an OTA publish must contain |
| `OTA_AUTO_ROLLBACK` | `false` | `true`: if a published OTA update fails verification, republish the last verified one automatically |
| `VERCEL_PRODUCTION_ENVIRONMENT` | `Production` | Environment name Vercel reports for production deployments |
| `MANIFEST_SIGNING_PUBLIC_KEY` | unset | Base64 Ed25519 public key embedded into the Android app via `mobile/scripts/configure-ota.mjs` and used by `verify_release` to verify signed manifests |
| `PATCH_MIN_SAVINGS_PERCENT` | `15` | Minimum download-size savings percentage required before publishing a differential `.ssediff` patch instead of full-APK-only distribution |
| `REQUIRE_SIGNED_MANIFEST` | `false` | `true` makes `MANIFEST_SIGNING_PRIVATE_KEY` mandatory during `publish_release` (fails the release if the key is unset) |

## 3. Build verification (what fails the pipeline)

`verify-web.yml` (required before any OTA or native build): `npm run typecheck`, `npm run lint` (the repository's dependency-free lint gate checks Next.js route exports, key JSON files, and committed credentials/signing material), workflow validation,
`npm test` (includes the desktop/mobile logic tests), `npm run build` with placeholder env vars, and a check
that `.next/BUILD_ID` exists. A separate ESLint package/config is not included; the configured lint command is the repository-specific lint gate. Native builds add: structural APK check (zip, `AndroidManifest.xml`, `classes.dex`, size), **`apksigner verify`**,
`aapt2` check of package name and `versionName`, optional signing-certificate pin (`ANDROID_CERT_SHA256`); IPA structural check
(`Payload/*.app/Info.plist`). The release job then writes the manifest + `SHA256SUMS.txt`, **re-verifies every checksum against the files**, and only then publishes.

**Linting.** `npm run lint` now runs `scripts/release/lint-repo.mjs` as a required CI gate. This is a focused repository lint, not ESLint: it checks Next.js route exports, required JSON files, credential-like strings, and signing key files. ESLint itself is not configured in this delivery because package installation was unavailable in the editing environment; no unverified dependencies were added.

**Install.** `package-lock.json` is no longer ignored and is included in this project archive. The web and desktop workflows require it and use `npm ci` for reproducible clean installs. Commit the lockfile to GitHub along with these changes.

## 4. OTA update tracking and rollback

### Tracking
Every OTA publish records `{ groupId, version, runtimeVersion, commit, platforms, publishedAt, status }` in a per-channel JSON file stored as an asset of a release tagged
**`ota-state`** (prerelease; the Android updater only reads `/releases/latest`, so it is invisible to it). Statuses: `published` → `verified` or `failed` (→ `rolled_back`). The file also
names the group currently *served*, so "last known good" is always the newest **verified** earlier group for the same runtime version. Publishes and rollbacks share one concurrency group per channel.
Each OTA publish also attaches a `release-manifest.json` to its `ota-vX.Y.Z-N` record.

### How a failed update is detected (and how it is not)
Detected **by the pipeline**: EAS output has no update group, is missing a platform, or targets the wrong runtime; the group cannot be looked up (`eas update:view`);
the channel does not serve the new update to each platform (the Expo manifest probe is mandatory).
**Not detectable here:** an update that publishes fine and then crashes or misbehaves on users' devices. This repository has no crash/health telemetry from devices, so such a failure is
discovered by people, after which you run **OTA Rollback**. A "failed" status therefore means "failed *our* verification".

### Runbook
1. Actions → **OTA Rollback** → *Run workflow*. Pick the channel, mode, a reason; first tick **dry run** (prints the plan and the exact `eas` command, changes nothing).
2. Run again without dry run, typing `ROLLBACK` in `confirm`.
   * `previous-good`: republishes the newest verified earlier update as a *new* update on the channel.
   * `specific-group`: republishes a group you name (must be in the recorded history, same runtime, not failed).
   * `embedded`: serves the bundle shipped inside the installed binaries (use when there is no verified earlier update).
3. The workflow verifies the channel afterwards and saves the new state.

With `OTA_AUTO_ROLLBACK=true` a failed verification triggers the same `previous-good` rollback automatically, and the job still ends **red** so the failure is never hidden.

### Rollback limitations (read before an emergency)
* **Only JavaScript and assets roll back.** Native code, permissions, config plugins and iOS/Android extensions (for example the Phase 4 AutoFill pieces) are part of the binary. A bad *binary* needs a new, higher-version binary.
* **Android (sideloaded APK):** Android refuses to install a lower `versionCode` over a higher one, so a bad APK is "rolled back" by releasing a **newer** version that contains the old code. Deleting or drafting the bad GitHub release makes `/api/apk/latest` offer the previous APK to devices that have not updated yet; it does not downgrade anyone who already installed it.
* **iOS:** the same: a new build number is required; TestFlight/App Store builds are not replaced instantly.
* **OTA delivery is not instant:** a republished update is a new update that devices download on their next check/launch and apply on a following launch. Devices that never reopen the app keep what they have.
* **Launch crashes:** Expo documents that a downloaded update which fails to start falls back to a working bundle. This pipeline cannot observe or test that behaviour.
* **Runtime versions:** updates only reach binaries with a matching `runtimeVersion`; the tooling refuses to roll back across runtimes.
* **History starts at adoption:** only updates published by this workflow after Phase 6 are in the history. Before the first one is *verified* there is nothing for `previous-good` to restore (use `embedded`).
* **The EAS CLI commands are unverified.** `update:republish --group` and `update:roll-back-to-embedded --channel --runtime-version` are built in one reviewed function (`easRepublishArgs` / `easEmbeddedArgs` in `scripts/release/ota-state.mjs`). They could not be run here; check them against `eas update:republish --help` for the version you pin, and rehearse with **dry run**.

## 5. Release manifest

One `release-manifest.json` per release, attached to the GitHub release next to `SHA256SUMS.txt`. Schema version 1:

```json
{
  "schemaVersion": 1,
  "product": "sse-vault",
  "release": {
    "version": "2.7.0",
    "tag": "v2.7.0",
    "date": "2026-01-15T10:20:30.000Z",
    "channel": "production",
    "commit": "0123456789abcdef0123456789abcdef01234567",
    "type": "native",
    "notes": { "url": "https://github.com/OWNER/REPO/releases/tag/v2.7.0", "sha256": "<sha256 of the notes text or null>" },
    "runUrl": "https://github.com/OWNER/REPO/actions/runs/123"
  },
  "artifacts": [
    {
      "platform": "android",
      "kind": "apk",
      "filename": "SSE-Vault-2.7.0.apk",
      "sha256": "<64 hex>",
      "sizeBytes": 61234567,
      "minSupportedVersion": null,
      "runtimeVersion": "2.6.0",
      "downloadUrl": "https://github.com/OWNER/REPO/releases/download/v2.7.0/SSE-Vault-2.7.0.apk"
    }
  ]
}
```
* `platform`: `android | ios | windows | macos | linux`. `kind`: `apk | ipa | installer | ota-update | checksums`.
* `minSupportedVersion` comes from `release-policy.json` (per platform, `null` = not enforced). It is a product decision and is never inferred. It must not be newer than the release itself.
* **OTA records** (`release.type: "ota"`): `filename`, `sha256`, `sizeBytes` and `downloadUrl` are `null`; instead `updateGroupId`, `updateId` (per platform) and `runtimeVersion` identify the update; `minSupportedVersion` defaults to the runtime version because an OTA bundle only reaches binaries of that runtime.
* Desktop releases list every installer (arm64 and x64 are separate entries), tag `desktop-vX.Y.Z`.
* CLI: `release-manifest.mjs generate | generate-ota | validate | verify | checksums`. `verify` recomputes every size and SHA-256.

## 6. Deployment verification

`scripts/release/verify-deployment.mjs`: a run is **VERIFIED only if every required check passed**; otherwise exit code 1, `::error::` annotations, a job-summary table, and (for the web) a GitHub issue labelled `deployment-failure`. Informational checks only ever produce warnings and are labelled as such.

| Profile | Required checks |
|---|---|
| `web` | served over HTTPS; `/api/health` is 200, `ok:true`, database connected, **all configuration flags present**, `no-store`; sign-in page renders; `/api/endpoints`; `/api/me` answers anonymously as signed-out; **vault APIs return 401 to anonymous callers** (`/api/vault`, devices, security-overview, notifications, shares: a 200 is reported as an auth bypass); share-link hardening (unknown id → generic 404, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex` on `/s/<id>`); optionally the **deployed commit** equals the expected one. Informational: `/api/apk/latest` (including "reports version X" after a release; it reads GitHub's cached "latest"), `/api/desktop/latest` |
| `ota` | EAS reported an update for every required platform and the right runtime; `eas update:view` finds the group. The *served-update probe* (Expo's manifest endpoint answers with the new update id per platform) is mandatory |
| `release` | release exists, is published (not draft), has every artifact + manifest + checksums, sizes match, and **each downloaded file's SHA-256 equals the manifest** |

`/api/health` now also reports `deployment.commit` (first 7 chars of `VERCEL_GIT_COMMIT_SHA`) so the check can confirm *which* build answered. Web checks retry (default 5×10 s, release uses 8×15 s) to allow propagation.

**What it cannot prove.** It cannot see browsers, mobile devices or logged-in behaviour; the OTA probe's request format follows Expo's documented update protocol but was **not run against Expo's servers**; a Vercel *Deployment Protection* wall (HTTP 401 everywhere) would make every check fail, so use the production domain in `WEB_BASE_URL`, not a per-deployment URL.

## 7. Release notifications

Sent once per verified release (`notify_release`), or for human-published releases via `release-notify.yml`. Message = version, date, platforms (from the manifest), link, and the first ~600 characters of the release notes, built from an allow-list. Everything passes through a redactor (tokens, private keys, the webhook URL itself). **Duplicates:** a `release-notification.json` marker asset is uploaded to the release after a successful send; a release that has it is never announced again (re-runs included). A failing webhook never fails a release (it is reported in the summary). No `RELEASE_WEBHOOK_URL` → a notice, no error. Discord and Slack webhooks are formatted natively; any other URL receives plain JSON (`event: "release.published"`).
Note: releases created with `GITHUB_TOKEN` do not trigger other workflows, so `app-update.yml` announces its own releases; `release-notify.yml` covers releases published by a person.

## 8. Problems found in the existing setup (and what was done)

| Finding | Action |
|---|---|
| `package-lock.json` was git-ignored, making clean installs non-reproducible | removed it from `.gitignore`; web and desktop workflows require the committed lockfile and use `npm ci` |
| `npm run lint` (`next lint`) had no ESLint config/dependency | changed it to the dependency-free repository lint gate (`lint-repo.mjs`); this is not a substitute for full ESLint |
| `NO_CHANGE` classification made the run silently green with every job skipped | explicit `no_change` job + summary |
| `eas-cli@latest` unpinned in four places | `EAS_CLI_VERSION` variable (still defaults to `latest`: **set it**) |
| A missing `EXPO_TOKEN` failed the native pipeline halfway, after the APK was built | detected up front; iOS skipped explicitly, or run fails before building |
| `desktop-release.yml` had no `concurrency` | added |
| `/api/health` is public and returns the active key fingerprint, the SSO issuer and raw `dbError` text | **not changed** (the checks rely on its configuration flags). Consider trimming `dbError`/fingerprint, or protecting the endpoint, later |
| Desktop installers are verified for existence/size/checksum only; Windows/macOS signatures cannot be checked on an Ubuntu runner | documented |

## 9. First-run checklist (nothing below has been exercised)

1. Set `EAS_CLI_VERSION`, `WEB_BASE_URL`, and (recommended) `ANDROID_CERT_SHA256`; add `RELEASE_WEBHOOK_URL` if you want announcements.
2. Merge a pull request and confirm **Verify Web** is green (it also validates the workflow files).
3. Run **App Update & Release** for an OTA change on a throwaway channel. OTA verification now requires `eas update:view` to succeed and the Expo update manifest probe to serve the exact published update for every required platform. Check: the `ota-state` release appears with `ota-state-<channel>.json`; the group is `verified`; the `ota-vX.Y.Z-N` record has `release-manifest.json`.
4. Run **OTA Rollback** with `dry_run`, then for real on that throwaway channel; confirm the command and flags work with your pinned eas-cli, and that a device on the channel receives the rollback.
5. Set `WEB_BASE_URL` to the production HTTPS domain, then run a native release with iOS enabled and once with `IOS_BUILD_ENABLED=false`; a missing URL or failed live web/API/updater check now blocks publication verification. Check both the combined release and the "iOS not included" note, `SHA256SUMS.txt`, the manifest, the verification summary and the notification (and that re-running does not announce twice).
6. Trigger **Verify Deployment** manually against production; deliberately point it at a URL that is wrong to see the failure path and the issue it opens.

## 10. Verification performed here

| Check | Result |
|---|---|
| Automated tests for the release scripts (manifest, OTA state/rollback planning, EAS output parsing, artifact checks, deployment/OTA/release verification with fake network, notifications and redaction) | pass |
| Workflow validator (YAML, job graph, cycles, `needs`/`steps`/outputs contexts, reusable-workflow inputs, composite actions, pinned actions, credentials, concurrency) against the real workflows, plus 16 deliberately broken ones | pass |
| Test that `app-update.yml` has the required graph and that every secret/variable used is documented here | pass |
| Repo lint on the real repository | pass |
| Running any workflow on GitHub Actions; EAS publish/republish/rollback/embedded-rollback; Expo manifest probe; `apksigner`/`aapt2` steps; GitHub release asset download verification; webhook delivery; Vercel `deployment_status` trigger; issue creation | **not run** |
| `next build` / `npm run typecheck` | **not run here** (no dependencies could be installed); these run in `verify-web.yml` |

## 11. Files

**New:** `.github/workflows/{verify-web,deployment-verify,ota-rollback,release-notify}.yml`; `.github/actions/{ota-rollback,notify-release}/action.yml`;
`scripts/release/{lib,release-manifest,ota-state,parse-eas-update,verify-artifact,verify-deployment,release-notify,lint-repo}.mjs`, `scripts/release/validate-workflows.py`;
`release-policy.json`; `tests/phase6-release.test.ts`, `tests/phase6-workflows.test.ts`; this document.
**Modified:** `.github/workflows/app-update.yml`, `.github/workflows/desktop-release.yml`, `src/app/api/health/route.ts` (adds `deployment.commit`), `mobile/UPDATE_SYSTEM.md`.


## 12. Self-Hosted Differential APK Update System

Native Android releases now generate and verify binary differential patches alongside the signed APK and separated signed AAB build, allowing Android users to download only the binary delta between their installed signed APK and the new signed APK without depending on Google Play Store.

### Architecture
1. **Separated Android jobs in `app-update.yml`**:
   * `android_build`: builds and signs the release APK (`SSE-Vault-<version>.apk`), fetches the immediately previous published release's signed APK, runs `scripts/release/apk-diff.mjs` to generate a compressed `SSEDIFF1` binary patch (`SSE-Vault-<base>-to-<target>.ssediff`), reconstructs the target APK in a clean temporary directory, verifies byte-for-byte equality and SHA-256 against the newly built signed APK, and verifies the reconstructed APK's signing certificate with `apksigner verify`.
   * `android_aab_build`: runs in parallel with `android_build` to build and sign `SSE-Vault-<version>.aab` for archive/Play distribution without mixing AAB artifacts into direct APK installation.
   * **Meaningful-savings gate**: a differential patch is published only when it saves at least `PATCH_MIN_SAVINGS_PERCENT`% (default `15%`, configured in `release-policy.json` or repository variables) compared to the full signed APK. Otherwise, the manifest omits the patch and devices download the full signed APK.
2. **Ed25519 Signed Update Manifest (`scripts/release/manifest-sign.mjs`)**:
   * `release-manifest.json` includes an `androidUpdate` block containing `packageId`, `targetVersion`, `targetVersionCode`, `minSupportedVersion`, `minSupportedAndroidSdk`, `mandatory`, `releaseNotes`, `releaseTimestamp`, `apk` metadata (`url`, `sha256`, `sizeBytes`, `signingCertSha256`), optional `aab` metadata, `patches[]` (designed to support multi-version patch lists), and `compatibility`.
   * When `MANIFEST_SIGNING_PRIVATE_KEY` is configured (or required via `REQUIRE_SIGNED_MANIFEST=true`), `publish_release` signs the canonical JSON payload with Ed25519 (strictly separate from the Android APK keystore). `verify_release` verifies the signature against `MANIFEST_SIGNING_PUBLIC_KEY`.
   * Generate a dedicated keypair locally with `node scripts/release/manifest-sign.mjs keygen`. Never commit the private key.
3. **Self-Hosted Update Backend**:
   * `GET /api/apk/latest`: accepts installed client query parameters (`currentVersion`, `currentVersionCode`, `baseApkSha256`, `signingCertSha256`, `packageId`, `androidSdk`, `supportedAlgorithms`), fetches the latest GitHub Release and `release-manifest.json` (zero MongoDB writes), evaluates compatibility via `resolveAndroidUpdatePlan`, and returns `{ release, manifest, updatePlan, availability }`. Set `APK_CDN_BASE_URL` in Vercel/backend env to serve large binaries from a CDN or object storage mirror instead of GitHub Releases directly.
   * `GET /api/apk/manifest`: returns the verbatim signed `release-manifest.json` so mobile clients can verify its Ed25519 signature without proxy mutation.
   * `GET /api/apk/download?asset=apk|patch|aab&name=<filename>`: streams allow-listed release binaries (required for private repos; binaries are never stored in MongoDB).
4. **Expo Android Native Module (`mobile/plugins/updater-android/`)**:
   * `SseUpdaterModule.kt` inspects the installed signed APK (`sourceDir`, SHA-256, signing cert SHA-256, `versionCode`, Android SDK), verifies Ed25519 manifest signatures (`SseManifestVerifier.kt`), applies streaming `SSEDIFF1` patches (`SseDiffPatcher.kt`) using atomic `.tmp` files, validates reconstructed APK SHA-256 + package ID + version + signing certificate, and triggers Android's `ACTION_INSTALL_PACKAGE` / `FileProvider` flow.
   * Any patch mismatch, corruption, or verification error cleans up temporary files and automatically falls back to downloading and verifying the full signed APK.
5. **Rollback & Recovery**:
   * Android enforces monotonic `versionCode` and signature matching; silent APK downgrades are never promised or attempted.
   * To halt a bad native release, mark the GitHub release as draft/deleted (stopping new devices from seeing it) and ship a higher-version signed release.
   * OTA updates remain internally isolated (`mobile/src/ota.tsx`, `ota-rollback.yml`) and never overwrite native differential update state, while presenting a single unified update experience in Settings and the top status bar.
