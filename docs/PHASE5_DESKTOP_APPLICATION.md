# Phase 5: Desktop application

An Electron app for Windows, macOS and Linux in `desktop/`. It is a client of the **existing** API: same SSE Accounts
sign-in, same vault items, same PIN, same device list. No backend was duplicated; the web and mobile apps are unchanged
(apart from one shared bug fix, below).

## What was verified, and what was not

Read this first. This was built on a Linux sandbox with **no network access, no Electron, and no GUI**, so nothing was
ever launched.

| Area | Status |
|---|---|
| Security logic: auto-lock timer, clipboard guard, step-up gate, session-storage policy, config limits, URL/navigation policy, IPC input validation, TOTP (RFC 6238 vectors), search, redaction | **Unit tested** (`tests/phase5-desktop-core.test.ts`, 39 tests) |
| Application flows: sign-in, restore, PIN unlock, lock wipes, 401/423 handling, sign-out, copy/clear, create/update/conflict, step-up, device revoke, update notice | **Tested end to end against a fake server** using the real API client and controller (`tests/phase5-desktop-controller.test.ts`, 27 tests) |
| Loopback sign-in listener (real HTTP server on 127.0.0.1: state check, Host check, single use, redirect away from the token) | **Tested** (in the core tests) |
| Server additions (`desktop-auth`, `desktop-release`) | Helper functions **tested**. The Next.js **routes were not executed** (`zod`/`mongodb` are not installed in the sandbox; 4 older test files fail to load for the same reason on the original zip). Run `npm ci && npm test` |
| Electron wiring, preload, React UI | **Type-checked against stubs and syntax-checked; never run.** Static guard-rail tests (10) check window flags, CSP, no network/storage in the renderer, one handler per IPC channel, fuses config |
| OS secure storage (DPAPI / Keychain / libsecret / KWallet), tray, native menus, global shortcut, power events, screen-capture protection, fuses, installers, signing, notarization | **Not tested. Written from the Electron documentation. Treat each as "needs a pass on that OS".** See the checklist at the end |

Do not describe any of the "not tested" items as working until someone has run the checklist on real machines.

## Architecture

```
 ┌──────────── Renderer (React, sandboxed, no Node, no network) ───────────┐
 │  sees only: redacted list, one revealed secret at a time, state/events  │
 └──────────────▲──────────────────────────────────────────────────────────┘
        contextBridge: fixed table of named calls (src/preload, src/core/ipc.ts)
 ┌──────────────┴──────────── Main process ────────────────────────────────┐
 │  DesktopController (src/core/controller.ts): ALL logic that touches     │
 │  secrets. Validates every argument. Holds the decrypted vault in memory.│
 │  VaultApiClient ──HTTPS──► existing SSE Vault API (Bearer + native hdr) │
 │  SessionStore ──► Electron safeStorage ──► OS keychain (or nothing)     │
 │  ClipboardGuard · AutoLockTimer · StepUpGate · loopback sign-in         │
 └──────────────────────────────────────────────────────────────────────────┘
```

* **Why Electron**: one codebase for the three platforms, `safeStorage` for OS-backed encryption, mature packaging and
  signing tooling, and the team already writes TypeScript/React. Tauri would give a smaller binary but needs a Rust
  toolchain and a second language for all the security-sensitive code. The cost of Electron is size and a bigger
  attack surface, which is why it is locked down (below).
* **Reused API surface** (no new vault endpoints): `/api/me`, `/api/vault` (GET/POST), `/api/vault/{id}` (PATCH/DELETE),
  `/api/vault/bulk`, `/api/vault/pin`, `/api/vault/reauth`, `/api/vault/devices*`, `/api/vault/export`, `/api/auth/logout`.
  Same headers as the mobile apps (`Authorization: Bearer`, `x-sse-client: native`, `x-vault-pin-token`).
  Edits send `baseUpdatedAt` (Phase 4), so a desktop edit can never silently overwrite a newer one: a conflict is shown
  and nothing is overwritten. Creates carry an idempotency token.
* **Shared types**: `desktop/src/core/types.ts` imports the vault types type-only from `mobile/src/types.ts`, so the
  desktop client cannot drift from the contract the other clients use.

## Sign-in (SSE Accounts OAuth preserved)

1. The app starts a one-shot HTTP listener on `127.0.0.1:<random port>` with a random `state`.
2. It opens the normal sign-in in the **system browser**: `/api/auth/login?desktop=1&desktop_redirect=http://127.0.0.1:PORT/callback&desktop_state=...`.
   The OAuth flow with SSE Accounts (PKCE, server-side client secret) is the unchanged existing flow; the desktop app never sees
   the SSE account password and no OAuth client secret is shipped in the app.
3. The server registers a session with device class **desktop** (this class already existed in Phase 1's device model)
   and redirects the browser to the loopback URL with the session token.
4. The listener checks the `Host` header (DNS-rebinding), compares `state` in constant time, accepts **one** callback,
   immediately redirects the browser to a static "signed in" page (so the token is not left in the address bar/history) and shuts down.
5. The app calls `/api/me`, saves the token (see below) and shows the **PIN screen**. A saved session never skips the PIN.

Why loopback and not a custom URL scheme (as the mobile apps use): any installed program can register a custom scheme;
a loopback port is claimed by the app for the duration of the sign-in, and no OS protocol registration is needed (unreliable
on Linux desktops and portable Windows builds). The server validates the redirect twice and accepts **only**
`http://127.0.0.1:<1024-65535>/callback` (no query, no userinfo, no other host), so it cannot be used as an open redirect.

Residual risk (inherent to loopback flows, RFC 8252): another program running as the same user can *start* a sign-in itself;
the user still has to complete it in the browser, and the new device appears by name in *Devices & sessions*.

## Security model

| Asset | Where it lives | Protection |
|---|---|---|
| Session token | Main-process memory; on disk only as `session.bin` | Encrypted with Electron `safeStorage` (Windows DPAPI, macOS Keychain, Linux libsecret/KWallet). **Not written** if OS encryption is unavailable or Linux reports the `basic_text` backend (that is not encryption). Bound to the server URL. Never sent to the renderer |
| Vault PIN | Typed in the UI, sent to the server, discarded | Never stored, never logged |
| PIN-unlock token | Main-process memory only | Dropped on lock |
| Decrypted vault | Main-process memory only while unlocked | Wiped on lock, sign-out, session end and quit. **No local vault cache, nothing is stored in clear or encrypted on disk** (so the app needs a connection) |
| Renderer's copy | Redacted list (no passwords/notes/TOTP seeds/hidden fields). A secret is fetched only when the user presses Show or Copy, shown 15 s, then dropped | Lock/sign-out also clears it |
| Clipboard | OS clipboard | Cleared after N seconds *only if it still holds what we copied*; cleared on lock, sign-out, quit. Only a SHA-256 digest of the secret is kept to recognise it |
| Preferences | `config.json` | Non-secret, validated and clamped on every read; no "never lock", no "never clear clipboard" |

**No plaintext passwords are stored locally.** On disk the app has: `config.json` (preferences), `session.bin` (OS-encrypted
token, only when the OS can protect it), Electron's own cache folders (the app uses no cookies, localStorage or IndexedDB;
a test forbids them in the renderer). Exports are written only when the user picks a location (mode 0600) and are
passphrase-encrypted by default; plain JSON/CSV needs an explicit acknowledgement.

**Sensitive actions need the PIN again** (server endpoint `/api/vault/reauth`, then a configurable 1-30 minute window):
export, revoking one/all other devices, and making any security setting *weaker* (longer auto-lock, longer clipboard time,
turning off lock-on-sleep or screen-capture protection). Wallet/card secrets are not displayed on desktop at all.

**Locking**: manual (`Ctrl/⌘ L`, button, tray), inactivity (1-240 min, never longer than the server's own unlock window),
system sleep / screen lock (on by default), minimize/hide (optional), server 423, and quit. Starting the app always lands on the PIN screen.

**Sessions**: a 401 anywhere deletes the saved token and returns to sign-in with an explanation (it may have been revoked
from another device). Sign-out first revokes the session on the server, then forgets it locally. A wrong PIN on `/api/vault/reauth`
is answered with 401 by the server; both this client and the mobile client previously treated that like a dead session
(a typo would have signed the user out). Fixed in both.

**Electron hardening** (static tests guard these): `sandbox`, `contextIsolation`, no Node integration, DevTools off when packaged,
CSP (no remote code, `connect-src 'none'`: the renderer cannot reach the network at all), all remote requests from the renderer
blocked, navigation and `window.open` denied, `<webview>` and all permissions denied, IPC accepted only from our own window,
argument validation for every call, `shell.openExternal` only for validated https URLs on an allowlist (or http/https entry
websites), single-instance lock, Electron fuses (no `RunAsNode`, no `--inspect`, no `NODE_OPTIONS`, ASAR integrity, load only from ASAR).
In packaged builds the server URL is a compile-time constant: neither a config file nor an environment variable can redirect the session token.

### Known limits (not hidden)

* Malware running as **you** can read process memory, the clipboard and keystrokes. `safeStorage` protects against other
  OS users and offline disk access, not against that.
* Clipboard: other programs, Windows clipboard history/cloud clipboard and clipboard managers may keep a copy the app cannot remove.
* "Hide from screenshots and screen sharing" uses `setContentProtection`. Behaviour differs by OS and capture tool, and on some Linux setups it does nothing.
* Memory may be paged to disk/hibernation by the OS.
* Updates are **notification only**: the app does not download, verify or run installers. It opens the release page in your browser.
* No offline mode, no browser autofill/extension integration, no PIN creation (do it in the web/mobile app first), no card/wallet display, no trash/restore screen, no passkey use.
* The global shortcut may not work on Wayland. Some Linux desktops have no tray; the app then quits when its window is closed.
* The renderer shows a revealed secret for 15 seconds; a screen reader will read it while visible.

## Using it

| Shortcut | Action | | Shortcut | Action |
|---|---|---|---|---|
| `Ctrl/⌘ F` | Search | | `Ctrl/⌘ Shift C` | Copy password |
| `Ctrl/⌘ N` | New entry | | `Ctrl/⌘ Shift U` | Copy username |
| `Ctrl/⌘ L` | Lock | | `Ctrl/⌘ Shift T` | Copy one-time code |
| `Ctrl/⌘ ,` | Settings | | `Ctrl/⌘ Shift O` | Open website |
| `↑ / ↓`, `Enter`, `Esc` | Move, copy password, clear search | | `Ctrl/⌘ Shift Space` | Show window (optional global shortcut) |

Tray: open, lock now, quit. Theme: match system, dark or light. Update notices: a banner with "What's new" and "Download" (opens the browser).

## Server changes (all additive)

* `GET /api/auth/login`: optional `desktop=1&desktop_redirect&desktop_state` (validated by `src/lib/desktop-auth.ts`); the callback registers a `desktop` device and redirects to the loopback listener. Web and mobile flows are untouched.
* `GET /api/desktop/latest`: public release metadata for the desktop app, from the same GitHub repo as the APK feed (`src/lib/desktop-release.ts`). Desktop releases are tagged **`desktop-vX.Y.Z`**.
* The Android feed (`/api/apk/latest`) now ignores `desktop-v*` releases, so publishing a desktop release can never offer an installer to the Android app.
* Mobile `api.ts`: a wrong PIN on `/api/vault/reauth` no longer signs the user out.

## Build and run

Prerequisites: Node 20+. Linux runtime: a Secret Service keyring (`gnome-keyring`) or KWallet, otherwise the session is kept in memory only.

```
cd desktop && npm install
npm run typecheck                    # against the real Electron/React typings (first real check of the main/renderer code)
SSE_VAULT_API_BASE=http://127.0.0.1:3000 npm run dev
npm run dist:win | dist:mac | dist:linux     # build each on its own OS
```

First thing to do on a machine with network access: `npm run typecheck && npm run build`, and fix anything the real Electron typings or versions
flag (I used `electron ^33`, `electron-builder ^25`, `vite ^5`, `@electron/fuses ^1.8`; versions and a few API names such as
`safeStorage.getSelectedStorageBackend` were not checked offline). The production server URL is `desktop/src/core/build-config.ts`.

## Packaging and signing

Installers are produced by electron-builder (`desktop/electron-builder.yml`). Build each OS on that OS (or use `.github/workflows/desktop-release.yml`, a template that has not been run).

**Windows (NSIS, x64 + arm64).** Unsigned installers work but trigger SmartScreen "unknown publisher". Sign with an Authenticode
certificate: set `CSC_LINK` (path/URL/base64 of the `.pfx`) and `CSC_KEY_PASSWORD`; for cloud/HSM signing (Azure Trusted Signing, EV tokens)
use electron-builder's `win.azureSignOptions` or a custom `sign` hook. Reputation with SmartScreen builds up over time even when signed (EV certificates get it immediately).

**macOS (dmg + zip, arm64 + x64).** Requires an Apple Developer account ($99/yr), a **Developer ID Application** certificate (`CSC_LINK`/`CSC_KEY_PASSWORD`
for the `.p12`), and notarization credentials: `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (or an App Store Connect API key). Hardened
runtime is on; the only entitlement is `allow-jit` (`build/entitlements.mac.plist`). Without signing/notarization Gatekeeper blocks the app on other Macs.
`@electron/fuses` runs in `afterPack` **before** signing; keep that order.

**Linux (AppImage + deb, x64 + arm64).** No OS-level signing. Publish `SHA256SUMS.txt` (the workflow creates it) and ideally a detached GPG signature. Secret storage depends on the user's keyring (see above).

**Releases and updates.** Tag `desktop-vX.Y.Z`, upload the installers, publish the release (draft in the workflow, publish by hand) and **do not mark it as the repository's "latest"**
(the Android updater reads `/releases/latest`; the guard added in this phase is a second line of defence). Pre-releases and drafts are ignored by `/api/desktop/latest`.
`checkUpdates` can be turned off by the user. In-app auto-install is intentionally not implemented; if it is added later it must verify signatures (electron-updater) and was not part of this phase.

## Test checklist (needs real machines)

Run on Windows 11, macOS (Apple Silicon and Intel if supported), and Ubuntu with GNOME (and one KDE/Wayland system):

1. **Install** the installers; confirm the signature/notarization status you expect.
2. **Sign in**: the browser opens, signing in lands on "Signed in", the app shows the PIN screen; the device appears as a desktop device in the web *Devices* list with a sensible name.
3. **Secure storage**: quit and relaunch: the PIN screen appears without signing in again. Inspect `session.bin` (userData folder): it must not contain the token in clear. On Linux without a keyring: the app must say the sign-in is not saved and ask to sign in on every launch.
4. **Lock**: inactivity (set 1 min), `Ctrl/⌘ L`, system sleep, lock screen, minimize (with the option). After each, list and passwords must be gone and the PIN required.
5. **Clipboard**: copy a password, wait for the countdown, confirm it is cleared; copy something else first and confirm it is left alone; lock and quit and confirm clearing.
6. **Sensitive actions**: export and device revoke ask for the PIN; a wrong PIN does **not** sign you out; weakening the auto-lock asks for the PIN.
7. **Revocation**: from the web, revoke the desktop session while the app is open: the next action returns it to the sign-in screen with the explanation.
8. **Conflict**: edit the same entry in the web app and the desktop app; the desktop edit must report the conflict and not overwrite.
9. **Tray, menu accelerators, global shortcut, theme switching, start at login, minimize to tray**; screen-capture protection with your capture tools.
10. **Updates**: publish a test `desktop-v9.9.9` draft-then-release and confirm the banner appears, the buttons open the browser, and that the Android app does **not** offer it.
11. **Accessibility**: keyboard-only navigation of the list and dialogs; a screen reader (NVDA/VoiceOver/Orca); 200% scaling; reduced-motion setting.
12. **Packaged build hardening**: DevTools cannot be opened; `ELECTRON_RUN_AS_NODE=1` has no effect; modifying `app.asar` makes the app refuse to start.
