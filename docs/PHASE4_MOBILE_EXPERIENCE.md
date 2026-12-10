# Phase 4: Mobile experience

Android autofill hardening, native iOS AutoFill, conflict-safe multi-device sync, and responsive/accessible mobile UI.
SSE Accounts OAuth, the vault encryption, the PIN/session architecture and the vault item format are unchanged.

## What was verified, and what was not

| Area | Status in this delivery |
|---|---|
| Sync engine (queue, retries, conflicts, duplicates, revocation) | **Unit tested** (33 tests, pure TypeScript, `tests/phase4-sync.test.ts`) |
| Credential matching rules (phishing/lookalike cases) | **Unit tested** (TypeScript reference + responsive helpers, 29 tests, `tests/phase4-autofill.test.ts`) |
| Responsive helpers | **Unit tested** |
| Mobile TS/TSX | Syntax-checked; `vault.tsx`, `offline.ts`, `api.ts`, engine type-checked against stubs. Not built with Metro |
| Server changes (`src/lib/sync.ts`, PATCH/POST routes) | Helper functions unit tested. **Routes not executed**: `zod`/`mongodb` are not installed in the authoring sandbox (4 older test files fail to load there for the same reason, identically on the original Phase 3 zip). Run `npm ci && npm test` |
| Android Kotlin (service, activity, matcher, store) | **Not compiled, not run on a device.** Brace/paren balance checked only. JVM test provided |
| iOS Swift (extension + Expo module) and `@bacons/apple-targets` wiring | **Not compiled.** Needs macOS + Xcode + Apple signing |

Treat every native item as "written, needs a build and a device pass". Section "Test checklist" lists what to try.

## What requires what

| Feature | Expo Go | Dev build / EAS native build | Apple signing | Real-device test |
|---|---|---|---|---|
| Sync engine, conflicts UI, sync bar, retry | works (JS) | works | no | recommended |
| Responsive layouts, nav rail, accessibility, state views | works (JS) | works | no | yes (tablet/foldable, TalkBack, VoiceOver) |
| `orientation: default`, `supportsTablet`, Info.plist/entitlements | no | **yes** (native config change; not OTA) | iOS: yes | yes |
| Android autofill changes | no | **yes** (`expo prebuild` + Gradle) | no | **yes** (Chrome, a native app, a multi-account site) |
| iOS AutoFill extension + module | no | **yes, macOS/EAS** | **yes** | **yes** (simulator cannot fully test AutoFill providers) |

JS-only changes can ship via EAS Update to an already-installed Phase 3 native build, **except** the parts that import `expo-modules-core`'s `requireOptionalNativeModule` (resolved at runtime; returns null without the iOS module) and `AppState`/`useWindowDimensions` (already in React Native). Orientation/tablet settings need a new native build.

## 1. Sync

### Server (additive, backwards compatible)
* `PATCH /api/vault/{id}` accepts optional `baseUpdatedAt`. If the stored entry changed since, the response is `409 { code: "SYNC_CONFLICT", item }` and **nothing is written**. The check is part of the write filter, so two simultaneous writers cannot both succeed. Omitting the field keeps the old last-write-wins behaviour, so older apps keep working.
* `POST /api/vault` accepts optional `clientRequestId` (`[A-Za-z0-9_-]{8,64}`). A retry returns the existing entry (`deduplicated: true`). A partial unique index (`vault_items_owner_client_request`) is created lazily; it also covers two concurrent retries.
* Revoked sessions: unchanged server-side (Phase 1 session registry already rejects them with 401). The client now stops on the first 401 and refuses to send anything once `tokens.session` is gone.

### Client (`mobile/src/lib/sync-engine.ts`, `mobile/src/vault.tsx`)
* **Per-op persistence**: the queue is saved after every successful op; storage writes are atomic *mutations* applied to the current queue, so an edit saved during a sync run is never lost, and a crash cannot replay a finished op.
* **Fixes a Phase 3 data-loss bug**: if an offline-created entry failed to sync, later edits of it were silently dropped. They now wait and follow the entry to its real id.
* **Duplicates**: creates carry a stable `clientRequestId` for the first attempt and every retry.
* **Retries**: network errors, 408/425/429/5xx back off exponentially (2 s → 5 min, jitter). Other entries keep syncing; ops for the same entry stay in order. Foreground refresh at most every 30 s on resume, plus a 3-minute poll while open. "Sync now" ignores delays. (No NetInfo dependency: reconnect is detected by the retry timer, foreground refresh, and the existing Reconnect button.)
* **Conflicts**: edits record the entry's server `updatedAt` and the old value of each edited field. On 409 the engine merges field by field: untouched-elsewhere fields are applied, identical changes need nothing, and **fields changed on both sides are never guessed**: they go to *Settings → Sync status* with *Keep this device's version / Keep the other version / Keep both (saved as a "(my edit)" copy)*. An edit to an entry deleted elsewhere can be restored. Secrets are never displayed in that screen. Rejected changes (validation) are kept there too, never dropped.
* **Edits merge**: several queued edits of one entry become one op; create+delete of an unsynced entry cancels out.
* **Display**: a refresh overlays pending changes, so queued work never looks lost.
* **Status** (`deriveSyncStatus`): Up to date / Syncing / waiting / Will retry automatically / Offline / needs review / Signed out. Shown in a bar and in Sync status.

Deliberate trade-offs: unsent changes are wiped when a session is revoked/signed out (the offline store is deleted for security); wallet/card secret edits are not queued (they need live PIN re-authentication); quick actions on the web card (favourite/archive toggles) don't send a base version yet and stay last-write-wins; there is no delta sync (full list refresh).

## 2. Android autofill

Preserved: the `AutofillService` registration, KeyStore-encrypted index, save-request flow, and settings toggles.

Changed:
* **Fail-closed authentication.** Before, if "Require biometrics" was on but the phone had no screen lock, credentials were revealed without any check. Now nothing is shown and the user is told to set a screen lock.
* **Matching** (`SseAutofillMatcher.kt`, rules in `plugins/autofill-shared/autofill-rules.json`): registrable-domain *equality*. The old substring/`contains` matching could hand PayPal credentials to an app named `com.evil.paypalfake`; that case is now a test. Plain-http pages get nothing. Apps match through the built-in package map or a link the user creates; name-based guesses are only "possible matches" inside the authenticated picker.
* **Origin-aware parsing.** Each field keeps the web origin of its own node; fields are grouped by origin and only the group with the password is used, so an embedded third-party login form can't receive the page's credentials. Multi-step logins (username screen, then password screen) work; sign-up/"new password" fields only trigger Save; OTP, search, card and coupon fields are ignored.
* **Multiple accounts.** One match: filled after one authentication. Several: an in-app chooser ("Choose an account"), searchable, with the rest of the vault listed below. None: searchable picker with possible matches first.
* **Remember this app.** Picking an account for an app offers "Always / Just this once"; links are stored encrypted, survive syncs, and are cleared on sign-out.
* **Result type bug fixed**: response authentication must return a `FillResponse`; the picker previously returned a `Dataset`, which Android ignores.
* Picker blocks screenshots (`FLAG_SECURE`) and uses 48 dp targets and content descriptions.

Known limits: the authentication gate is an app-level check (BiometricPrompt with device-credential fallback), not a Keystore key that is cryptographically bound to the authentication; binding the index to a per-use auth key is a worthwhile follow-up. After the chooser, Android may still show its own one-item dropdown on some versions. Names of accounts are not shown before authentication by design.

Build/test: `npx expo prebuild --platform android --clean`, then `cd android && ./gradlew :app:testDebugUnitTest --tests "com.sse.vault.autofill.*"` (runs the shared fixtures against the Kotlin matcher).

## 3. iOS AutoFill

Architecture (`mobile/targets/autofill`, `mobile/modules/sse-autofill-ios`):
* **Extension** (`ASCredentialProviderViewController`, built by `@bacons/apple-targets`, type `credentials-provider`): list UI with search, QuickType support, Dynamic Type, VoiceOver labels.
* **App module** (Expo local module `SseAutofillIos`): writes each login to the **Keychain** (access group `$(AppIdentifierPrefix)com.sse.vault.shared`, `WhenUnlockedThisDeviceOnly`, not iCloud-synced) and registers `(domain, username, record id)` with `ASCredentialIdentityStore` for QuickType. Passwords never go into the identity store.
* **Same data and rules as Android**: identical payload (`buildAutofillPayload`), identical matching rules/fixtures (`Matcher.swift`). No separate vault format.
* **Authentication**: every fill requires Face ID / Touch ID with passcode fallback (`LAContext.deviceOwnerAuthentication`), including QuickType taps (`provideCredentialWithoutUserInteraction` always defers to the UI). No passcode on the device: fail closed. The vault PIN is not asked in the extension (same as Android).
* **Revocation bound**: the extension refuses to reveal anything that the app hasn't refreshed in **14 days** (`SseSharedStore.maxAgeSeconds`), because an extension can't ask the server whether the session was revoked. Sign-out clears the Keychain items and identities.
* **Matching limits (iOS platform)**: iOS gives providers a website domain/URL, never an app bundle id. Websites match as on Android. Apps match only if they declare an Associated Domain for the site; otherwise the user picks from the list.

### Apple signing and provisioning
1. Apple Developer account (paid). Bundle ids: app `com.sse.vault`, extension `com.sse.vault.autofill` (change in `app.json` / `expo-target.config.js` together).
2. On the **extension's** App ID enable the **AutoFill Credential Provider** capability (entitlement `com.apple.developer.authentication-services.autofill-credential-provider`). Apple may require the capability to be requested/enabled in the portal for your team.
3. On **both** App IDs use the same Keychain access group: `$(AppIdentifierPrefix)com.sse.vault.shared` (Keychain Sharing; no portal toggle needed beyond the standard capability).
4. Each target needs its own provisioning profile. With EAS: `eas credentials`; if EAS doesn't detect the extension, add it under `extra.eas.build.experimental.ios.appExtensions` (target name `SseAutofill`, bundle id `com.sse.vault.autofill`) in `app.json`.
5. Build on macOS (`npx expo prebuild --platform ios && npx expo run:ios --device`) or `eas build -p ios`. **Expo Go cannot run this.** The Simulator can't reliably exercise third-party AutoFill providers; test on a device.
6. On device: Settings → General → AutoFill & Passwords → enable *SSE Vault*; open the app and unlock once to sync.

Version assumptions I could not verify offline: `@bacons/apple-targets ^0.2.0` (support for `type: "credentials-provider"` and the `entitlements`/`infoPlist` keys used in `expo-target.config.js`) and `expo-modules-core ~2.2.0` (SDK 52). Run `npx expo install expo-modules-core @bacons/apple-targets` and `npx expo prebuild --platform ios` first and adjust if the plugin API differs.

## 4. Mobile UI
* **Responsive**: window classes (compact < 600, medium < 840, expanded ≥ 840 dp). Content is centred in a readable column (640/760 dp); ≥ 840 dp swaps the floating pill for a **navigation rail**. Orientation is now unlocked and `supportsTablet` is on (needs a native build).
* **Navigation**: pill (phones) / rail (tablets, foldables, landscape) with `tab` roles and selected state.
* **Accessibility**: roles/labels/states on buttons, chips, rows, tabs, banners; 44-48 dp touch targets; live regions for sync, toasts and state views; font-scale caps on tight labels; **reduce-motion** respected (screen transitions and tab spring).
* **States**: shared `StateView` (loading/empty/error/offline); Home shows loading and error-with-retry; an error banner is tappable.
* **Web**: unchanged layout. Additive CSS: 44 px touch targets on coarse pointers, 16 px inputs on phones (no iOS zoom), safe-area padding, visible focus ring. The web edit form now sends `baseUpdatedAt` (409 → shows the newer version and keeps your form) and a `clientRequestId` for creates.

## Test checklist (devices)
1. **Sync**: edit the same entry on web and phone while the phone is in airplane mode → reconnect: different fields merge; same field shows in Sync status. Create offline, kill the app mid-sync, relaunch → one entry. Revoke the phone's session from the web → phone signs out, nothing more is sent.
2. **Android**: Chrome login with 1 / 2 / 0 matching accounts; a native app (pick once, choose "Always", retry); `http://` page shows nothing; no screen lock → "Screen lock required"; sign-up page only offers Save.
3. **iOS** (device): Safari login, QuickType suggestion, manual key-icon list, no passcode, airplane mode, app not opened for > 14 days.
4. **UI**: iPad / Android tablet / foldable / landscape; TalkBack and VoiceOver through tabs, sync bar, Sync status; system font 200 %; Remove animations on.

## Commands
```
npm test                                   # whole suite (needs npm ci for the server tests)
npx tsx --test tests/phase4-sync.test.ts tests/phase4-autofill.test.ts   # Phase 4 logic, no dependencies needed
cd mobile && npm install && npx expo prebuild --clean
cp mobile/plugins/autofill-shared/autofill-rules.json mobile/targets/autofill/   # after editing rules (a test enforces this)
```
