# SSE Vault update system

Two kinds of releases reach the Android app:

| | **OTA update** | **APK update** |
|---|---|---|
| What changes | JavaScript/TypeScript source, JSON, images/fonts (not the app icon/splash) | Anything else: new/updated native modules, permissions, plugins, `app.json` config, icon, Kotlin code |
| Delivered by | EAS Update (Expo's hosting) | GitHub Releases + in-app APK installer |
| User experience | Downloads silently; "Update downloaded, tap to restart"; applied automatically the next time the vault locks | "Update available" dialog, download, Android installer |
| Workflow | **Publish OTA update (Android app)** | **Build SSE Vault native app (APK)** |
| Git tag | `ota-vX.Y.Z` (pre-release, notes only) | `vX.Y.Z` (the release the APK checker reads) |

`mobile/scripts/classify-update.mjs` decides which one a change needs. It compares your code with the **last APK release tag** (the build users actually have), not with the previous commit.

## Versions

- `expo.version` in `mobile/app.json` (and `mobile/package.json`): the **content version**. Bump it for **every** release, OTA or APK. It must equal the newest version in `CHANGELOG.md`.
- `expo.runtimeVersion` in `mobile/app.json`: the **native compatibility version**. Bump it **only** when a release needs a new APK, and set it to that APK's version. An OTA bundle is only delivered to APKs with the same runtimeVersion.
- The classifier fails the build (`--strict`) if native files changed but `runtimeVersion` was not bumped.

### v3.0.0 major native release

- The web, mobile, and desktop package versions are aligned to `3.0.0`.
- `mobile/app.json` uses `expo.version: 3.0.0` and `expo.runtimeVersion: 3.0.0`.
- This release changes native/mobile capabilities, so it requires a new native Android/iOS build; it must not be delivered as an OTA-only update to binaries running the `2.6.0` runtime.
- Android's configured version code is `30000` (the current GitHub Actions APK workflow assigns its final CI version code during the build). iOS uses build number `30000`.
- Install the v3.0.0 native build before receiving OTA updates published for runtime `3.0.0`.

## Release steps

1. Add a section to the top of `CHANGELOG.md` (`## [x.y.z] - YYYY-MM-DD`, with `### Added/Changed/Fixed/Security` bullets).
2. Set the same `x.y.z` in `mobile/app.json` and `mobile/package.json`. For an APK release also set `expo.runtimeVersion` to `x.y.z`.
3. `node scripts/changelog.mjs generate` and commit (this refreshes the in-app **What's new** data for web and app).
4. Deploy the web app first if the backend API changed.
5. Publish:
   - **Only JS changed** -> GitHub -> Actions -> **Publish OTA update (Android app)** -> Run workflow.
   - **Native changed** -> publish a GitHub release tagged `vX.Y.Z` (or run **Build SSE Vault native app (APK)**).

To see what the classifier thinks locally:

```sh
node mobile/scripts/classify-update.mjs        # prints OTA | NATIVE | NO_CHANGE, reasons on stderr
```

## Release notes (`CHANGELOG.md` is the source of truth)

Both workflows have a **notes_source** option:

| Option | Result |
|---|---|
| `changelog` (default) | The `## [x.y.z]` section of `CHANGELOG.md` |
| `changelog+generated` | The changelog section, followed by GitHub's auto-generated notes (PR titles / commits) |
| `generated` | Only GitHub's auto-generated notes |
| `custom` | The Markdown typed into `custom_notes` |

The same section feeds the in-app update dialog (APK) and the **What's new** screen (web and app).
If you publish a GitHub release by hand (release event) the `changelog` source is used; if the version has no section the workflow falls back to generated notes.

## One-time OTA setup

OTA stays **disabled** (the app behaves like before) until you do this:

1. Create a free account at expo.dev and a project (`npx eas-cli login`, then `cd mobile && npx eas-cli init`). Note the **project id** (a UUID).
2. In GitHub -> Settings -> Secrets and variables -> Actions add:
   - variable (or secret) `EAS_PROJECT_ID` = the project id
   - secret `EXPO_TOKEN` = an access token from expo.dev -> Account settings -> Access tokens
3. Build and install **one APK that contains the OTA client** (this release, 2.5.0, is that APK). Only APKs built after step 2 receive OTA updates.
4. From then on, JS-only releases use the OTA workflow.

CI writes the project id into `app.json` inside the runner only (`mobile/scripts/configure-ota.mjs`); nothing secret is committed.

## Gotchas

- **Never re-run the APK workflow with a version that already has a release.** The `vX.Y.Z` tag stays on the OLD commit, so the OTA classifier would compare against the wrong code. Always give every APK build a new version.
- If the OTA classifier compares against the wrong base, run the OTA workflow with **base_ref** = the commit SHA (or tag) your installed APK was built from.
- Settings → About shows the installed APK's **runtime** and whether instant updates are active. The OTA workflow publishes for the `expo.runtimeVersion` in `mobile/app.json`; those two must match.

## How the APK updater works

1. The app asks `/api/apk/latest` (web backend) for the latest full GitHub release (pre-releases such as OTA records are ignored).
2. If its version is higher than the installed APK's version it offers the update, downloads the APK (progress bar, size check, re-used if already downloaded) and opens Android's installer.
3. Native Android signing must always use the same keystore.

## Auto-lock (for reference)

The vault locks only when the app/tab has been in the **background** for the chosen time (or is closed). The server's unlock session is a 12-hour safety ceiling, not the auto-lock timer.

## Deploy order

Backend/API changes first (Vercel), then the app release.

---

## Release automation (Phase 6)

The release pipeline now verifies every build, records OTA versions for rollback, publishes a checksummed
manifest with each release, verifies the published release and the live web deployment, and announces
verified releases once. The authoritative description (workflow map, required secrets and variables,
rollback runbook and its limits, manifest format, first-run checklist) is in
[`docs/PHASE6_RELEASE_AUTOMATION.md`](../docs/PHASE6_RELEASE_AUTOMATION.md).

Quick reference:
* Release / OTA: Actions → **SSE Vault App Update & Release** (same inputs as before).
* Bad OTA update: Actions → **OTA Rollback** (try **dry run** first).
* Check production: Actions → **Verify Deployment**.

