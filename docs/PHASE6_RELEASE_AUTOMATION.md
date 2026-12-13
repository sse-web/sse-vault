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
   typecheck → repo lint → workflow validation → unit tests → (ESLint if configured) → production build

app-update.yml  (workflow_dispatch, unchanged inputs)
   classify ──► NO_CHANGE ─► no_change (explains why nothing ran)
      │
      ├─ OTA ─► verify_web ─► ota_update ──────────────────────────────────────────────┐
      │            publish → read group → record in version history → verify availability │
      │            → (optional auto-rollback) → manifest → OTA record                     │
      │                                                                                  ▼
      └─ NATIVE ► verify_web ─► android_build ─► ios_build ─► publish_release ─► verify_release ─► notify_release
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
| `RELEASE_WEBHOOK_URL` | app-update, release-notify | Discord / Slack / generic JSON webhook for release announcements (optional) |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`, `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | desktop-release | Desktop code signing/notarization (existing template, optional) |

### Variables (Settings → Secrets and variables → Actions → Variables)
| Variable | Default | Purpose |
|---|---|---|
| `EAS_PROJECT_ID` | (secret) | EAS project id |
| `EAS_CLI_VERSION` | `latest` | **Set this to a pinned version** (for example `16.3.0`). `latest` can change a release between runs |
| `WEB_BASE_URL` | unset | Production URL, for example `https://vault.example.com`. Enables live web verification in the release and in `deployment-verify.yml` |
| `IOS_BUILD_ENABLED` | enabled | `false` skips the iOS build on purpose |
| `ANDROID_CERT_SHA256` | unset | SHA-256 of your release signing certificate. When set, a release signed with a *different* key fails (an APK signed with another key cannot be installed over the old app) |
| `MOBILE_TYPECHECK_REQUIRED` | `false` | `true` makes the mobile `tsc` step blocking (it was warnings-only before; the mobile project currently has known type noise) |
| `OTA_PLATFORMS` | `android,ios` | Platforms an OTA publish must contain |
| `OTA_PROBE` | `warn` | `required` / `warn` / `off`: whether the check that Expo's servers actually serve the new update must pass |
| `OTA_AUTO_ROLLBACK` | `false` | `true`: if a published OTA update fails verification, republish the last verified one automatically |
| `VERCEL_PRODUCTION_ENVIRONMENT` | `Production` | Environment name Vercel reports for production deployments |

## 3. Build verification (what fails the pipeline)

`verify-web.yml` (required before any OTA or native build): `npm run typecheck`, `scripts/release/lint-repo.mjs`, workflow validation,
`npm test` (includes the desktop/mobile logic tests), ESLint **only if** the project has a config, `npm run build` with placeholder env vars, and a check
that `.next/BUILD_ID` exists. Native builds add: structural APK check (zip, `AndroidManifest.xml`, `classes.dex`, size), **`apksigner verify`**,
`aapt2` check of package name and `versionName`, optional signing-certificate pin (`ANDROID_CERT_SHA256`); IPA structural check
(`Payload/*.app/Info.plist`). The release job then writes the manifest + `SHA256SUMS.txt`, **re-verifies every checksum against the files**, and only then publishes.

**Linting.** The project has *no ESLint configuration or dependency* (`npm run lint` = `next lint` has nothing to run, so it cannot be a gate). ESLint is not added
here because that needs a lockfile update that could not be done offline. In its place `scripts/release/lint-repo.mjs` enforces the things that actually broke builds:
Next.js route files may export only handlers/config (an extra export, such as a helper, fails `next build`), key JSON files must parse, and no credentials or key files may be committed.
To adopt ESLint later: add `eslint` + `eslint-config-next` and an `eslint.config.mjs`; the workflow starts running it automatically.

**Install.** `package-lock.json` is listed in `.gitignore`, so it is not in a clean checkout and `npm ci` (and `cache: npm`) cannot work. The workflows therefore use
`npm ci` only when a lockfile exists, otherwise `npm install`. (`desktop-release.yml` used `npm ci` + `cache: npm` and would have failed on a clean checkout; fixed.) Committing the lockfile is the better long-term fix.

## 4. OTA update tracking and rollback

### Tracking
Every OTA publish records `{ groupId, version, runtimeVersion, commit, platforms, publishedAt, status }` in a per-channel JSON file stored as an asset of a release tagged
**`ota-state`** (prerelease; the Android updater only reads `/releases/latest`, so it is invisible to it). Statuses: `published` → `verified` or `failed` (→ `rolled_back`). The file also
names the group currently *served*, so "last known good" is always the newest **verified** earlier group for the same runtime version. Publishes and rollbacks share one concurrency group per channel.
Each OTA publish also attaches a `release-manifest.json` to its `ota-vX.Y.Z-N` record.

### How a failed update is detected (and how it is not)
Detected **by the pipeline**: EAS output has no update group, is missing a platform, or targets the wrong runtime; the group cannot be looked up (`eas update:view`);
optionally the channel does not serve the new update to each platform (Expo manifest probe, `OTA_PROBE=required`).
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
| `ota` | EAS reported an update for every required platform and the right runtime; `eas update:view` finds the group. The *served-update probe* (Expo's manifest endpoint answers with the new update id per platform) is required only with `OTA_PROBE=required` |
| `release` | release exists, is published (not draft), has every artifact + manifest + checksums, sizes match, and **each downloaded file's SHA-256 equals the manifest** |

`/api/health` now also reports `deployment.commit` (first 7 chars of `VERCEL_GIT_COMMIT_SHA`) so the check can confirm *which* build answered. Web checks retry (default 5×10 s, release uses 8×15 s) to allow propagation.

**What it cannot prove.** It cannot see browsers, mobile devices or logged-in behaviour; the OTA probe's request format follows Expo's documented update protocol but was **not run against Expo's servers** (hence `warn` by default); a Vercel *Deployment Protection* wall (HTTP 401 everywhere) would make every check fail, so use the production domain in `WEB_BASE_URL`, not a per-deployment URL.

## 7. Release notifications

Sent once per verified release (`notify_release`), or for human-published releases via `release-notify.yml`. Message = version, date, platforms (from the manifest), link, and the first ~600 characters of the release notes, built from an allow-list. Everything passes through a redactor (tokens, private keys, the webhook URL itself). **Duplicates:** a `release-notification.json` marker asset is uploaded to the release after a successful send; a release that has it is never announced again (re-runs included). A failing webhook never fails a release (it is reported in the summary). No `RELEASE_WEBHOOK_URL` → a notice, no error. Discord and Slack webhooks are formatted natively; any other URL receives plain JSON (`event: "release.published"`).
Note: releases created with `GITHUB_TOKEN` do not trigger other workflows, so `app-update.yml` announces its own releases; `release-notify.yml` covers releases published by a person.

## 8. Problems found in the existing setup (and what was done)

| Finding | Action |
|---|---|
| `desktop-release.yml` ran `npm ci` + `cache: npm`, but `package-lock.json` is git-ignored → fails on a clean checkout | fixed (fallback to `npm install`); recommend committing the lockfile |
| `npm run lint` (`next lint`) has no ESLint config/dependency, so it cannot gate anything | replaced by dependency-free `lint-repo.mjs`; ESLint auto-runs once configured |
| `NO_CHANGE` classification made the run silently green with every job skipped | explicit `no_change` job + summary |
| `eas-cli@latest` unpinned in four places | `EAS_CLI_VERSION` variable (still defaults to `latest`: **set it**) |
| A missing `EXPO_TOKEN` failed the native pipeline halfway, after the APK was built | detected up front; iOS skipped explicitly, or run fails before building |
| `desktop-release.yml` had no `concurrency` | added |
| `/api/health` is public and returns the active key fingerprint, the SSO issuer and raw `dbError` text | **not changed** (the checks rely on its configuration flags). Consider trimming `dbError`/fingerprint, or protecting the endpoint, later |
| Desktop installers are verified for existence/size/checksum only; Windows/macOS signatures cannot be checked on an Ubuntu runner | documented |

## 9. First-run checklist (nothing below has been exercised)

1. Set `EAS_CLI_VERSION`, `WEB_BASE_URL`, and (recommended) `ANDROID_CERT_SHA256`; add `RELEASE_WEBHOOK_URL` if you want announcements.
2. Merge a pull request and confirm **Verify Web** is green (it also validates the workflow files).
3. Run **App Update & Release** for an OTA change on a throwaway channel. Check: the `ota-state` release appears with `ota-state-<channel>.json`; the group is `verified`; the `ota-vX.Y.Z-N` record has `release-manifest.json`.
4. Run **OTA Rollback** with `dry_run`, then for real on that throwaway channel; confirm the command and flags work with your pinned eas-cli, and that a device on the channel receives the rollback.
5. Run a native release with iOS enabled and once with `IOS_BUILD_ENABLED=false`; check both the combined release and the "iOS not included" note, `SHA256SUMS.txt`, the manifest, the verification summary and the notification (and that re-running does not announce twice).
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
