# SSE Vault Update System

SSE Vault delivers two distinct update types under a **single unified update UI** in the Android app so users never have to guess which update button to tap:

| | **Instant (OTA) update** | **Native APK / Differential update** |
|---|---|---|
| What changes | JavaScript/TypeScript source, JSON, images/fonts (not app icon/splash) | Native modules, permissions, plugins, `app.json` config, icon, Kotlin code |
| Delivered by | EAS Update (`mobile/src/ota.tsx`) | Self-hosted `/api/apk/*` + GitHub Releases / CDN (`mobile/src/Update.tsx`) |
| Native download mode | JS bundle delta | Binary differential patch (`.ssediff`) between signed APKs, with automatic full signed APK fallback |
| User experience | One "Check for updates" control & one top bar: if an OTA update is available it downloads and prompts "Tap to restart"; otherwise it checks for a differential/full APK update | Shows current/target version, full APK size vs. patch size, estimated download savings, live download/patch/verification progress, release notes, and Android installer prompt |
| Git tag | `ota-vX.Y.Z-N` (pre-release, notes + OTA manifest) | `vX.Y.Z` (the release `/api/apk/latest` and `/api/apk/manifest` read) |

Internally, OTA updates (`expo-updates`) and native binary updates (`SseUpdaterModule`) remain completely separate with independent version tracking (`expo.runtimeVersion` vs. native `versionName`/`versionCode`). OTA updates never modify or interfere with native APK update state.

`mobile/scripts/classify-update.mjs` decides which release path a change needs by comparing against the **last APK release tag**.

## Versions

- `expo.version` in `mobile/app.json` (and `mobile/package.json`): the **content version**. Bump it for **every** release, OTA or native. It must match the newest section in `CHANGELOG.md`.
- `expo.runtimeVersion` in `mobile/app.json`: the **native compatibility version**. Bump it **only** when a release needs a new APK, and set it to that APK's version. An OTA bundle only reaches APKs with the same `runtimeVersion`.
- The classifier fails the build (`--strict`) if native files changed without bumping `runtimeVersion`.

## How the Differential APK Updater Works

1. **Inspection**: `SseUpdaterModule.getInstalledAppInfo()` reads the installed signed APK's package ID (`com.sse.vault`), `versionName`, `versionCode`, Android SDK level, SHA-256 of the installed base APK (`ApplicationInfo.sourceDir`), and SHA-256 of the installed signing certificate.
2. **Manifest & Plan Fetch**: `mobile/src/updates.ts` queries `GET /api/apk/latest` with those parameters. The backend resolves a compatibility plan (`patch`, `full-apk`, or `incompatible`) without writing to MongoDB.
3. **Manifest Signature Verification**: When `MANIFEST_SIGNING_PUBLIC_KEY` was embedded at build time (`expo.extra.manifestPublicKey`), `SseManifestVerifier.kt` verifies the Ed25519 signature over the canonical manifest JSON before trusting any download URL, hash, or version instruction. Invalid or tampered manifests are rejected.
4. **Compatibility Gate**: A differential patch is used **only** when all checks pass:
   - Installed base version matches `patch.baseVersion`.
   - Installed base APK SHA-256 matches `patch.baseApkSha256`.
   - Package ID matches `com.sse.vault`.
   - Target version is newer than the installed version.
   - Signing certificate SHA-256 matches the installed app.
   - Patch algorithm (`ssediff-v1`) is supported and Android SDK meets `minSupportedAndroidSdk`.
5. **Streaming Patch Application & Verification**:
   - The app downloads the compressed `.ssediff` patch over HTTPS to an atomic temporary file.
   - `SseDiffPatcher.kt` verifies patch SHA-256, verifies installed base APK SHA-256, applies the patch in streaming fashion to a `.tmp` file, verifies reconstructed target APK SHA-256, and atomically renames it into place.
   - `SseManifestVerifier.kt` inspects the reconstructed APK archive to confirm package ID, newer `versionCode`, and matching signing certificate.
6. **Automatic Full-APK Fallback**: If any patch check, download, or reconstruction step fails, temporary files are cleaned up and the app automatically falls back to downloading and verifying the full signed APK.
7. **Installation**: The verified APK is handed to Android's `ACTION_INSTALL_PACKAGE` via `FileProvider`, respecting Android's "Allow from this source" permission and user confirmation dialog.

## APK vs. AAB Distribution

- **APK (`SSE-Vault-<version>.apk`)**: Built and signed in `android_build`. Primary artifact for self-hosted direct installation, differential `.ssediff` patch generation, and full-APK fallback.
- **AAB (`SSE-Vault-<version>.aab`)**: Built and signed in a separate `android_aab_build` job and attached to the GitHub release for archiving and store/bundletool workflows. The mobile app never attempts to install an AAB directly.

## One-Time Setup (OTA + Signed Differential Manifests)

1. **OTA (optional)**:
   - Configure `EAS_PROJECT_ID` (variable or secret) and `EXPO_TOKEN` (secret) in GitHub Actions.
2. **Ed25519 Manifest Signing (recommended for production)**:
   - Run `node scripts/release/manifest-sign.mjs keygen` locally.
   - Add the private key as GitHub Actions secret `MANIFEST_SIGNING_PRIVATE_KEY` (separate from the Android APK keystore).
   - Add the base64 public key as GitHub Actions variable `MANIFEST_SIGNING_PUBLIC_KEY`.
   - Optionally set `REQUIRE_SIGNED_MANIFEST=true` and `PATCH_MIN_SAVINGS_PERCENT=15` in GitHub Actions variables.
3. **Optional CDN**:
   - Set `APK_CDN_BASE_URL` in the web backend environment if hosting APK/patch/AAB binaries on a CDN or object storage mirror instead of serving directly from GitHub Releases.

## Troubleshooting & Recovery

- **Patch fell back to full APK**: Happens safely whenever the installed APK was built locally with a different signature, skipped a release version (base APK hash mismatch), or the download was interrupted. No user action is required.
- **Manifest signature rejected**: Confirm `MANIFEST_SIGNING_PUBLIC_KEY` embedded in the installed APK matches `MANIFEST_SIGNING_PRIVATE_KEY` used by GitHub Actions.
- **Installation blocked on Android**: Enable "Allow from this source" for SSE Vault when prompted; returning to SSE Vault automatically resumes installation.
- **Rollback**: Android blocks installing a lower `versionCode` over a higher one. To roll back a native release, unpublish/draft the faulty GitHub release and publish a higher-version signed release. For JS-only issues, run Actions → **OTA Rollback**.
- **Full CI/CD reference**: See [`docs/PHASE6_RELEASE_AUTOMATION.md`](../docs/PHASE6_RELEASE_AUTOMATION.md).
