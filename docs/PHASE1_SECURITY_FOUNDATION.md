# Phase 1: Security Foundation

Advanced Security Dashboard, hardened encrypted backups, and server-side device/session management.

> **Verification status.** See [Verification](#verification) at the end. The production build and the native/mobile
> builds could **not** be run in the environment this was developed in (no network, no `npm install`), so they must be run
> in CI or locally before release.

---

## 1. Authentication architecture (what existed, what changed)

**Before.** The SSE Accounts OAuth callback (`/api/auth/callback/sse`) created a *stateless* AES-256-GCM encrypted payload
(`user`, OAuth `accessToken`/`refreshToken`, `scopes`, `expiresAt` = 30 days). The same payload was the web cookie
`sse_vault_session` **and** the native app's `Authorization: Bearer` token. Nothing was stored server-side, so a session
could not be listed or revoked, and logout only deleted the local cookie (a copied token stayed valid for 30 days).

**After.** Every session is also recorded in `vault_sessions`, and a token is only honoured while its record is `active`.

| Piece | Change |
|---|---|
| Token payload | gains `sid` (random 192-bit id) and `iat`. Backwards compatible: old payloads simply lack them. |
| `getSession()` (`src/lib/auth.ts`) | decrypts the token **and** validates it against the registry. Used by every existing API through `getVaultSession()` / `requireUnlockedVaultSession()`, so all endpoints enforce revocation with no per-route changes. Fails **closed** if the registry is unreachable (HTTP 5xx, never a silent bypass). |
| OAuth callback | registers the session *before* minting the token; sign-in fails if registration fails. Re-authenticating on the same browser (PIN reset) revokes the session it replaces. |
| Login route | the native app passes untrusted display labels (`device_name`, `platform`, `app_version`) and, for PIN reset, `replace_session`; carried in the existing encrypted OAuth-state cookie. |
| Logout | now revokes the server-side session (web cookie or Bearer) before clearing cookies. |
| Mobile | sends `x-sse-app-version`; sign-in sends device labels; new **Devices & sessions** screen. A revoked token gets HTTP 401, which the app already treats as "signed out" and clears local data. |

SSE Accounts OAuth (authorize URL, PKCE, token exchange, scopes, redirect URIs) is **unchanged**.

### Safe migration of existing sessions (no silent mass sign-out)

1. **Deploy** this version. Existing tokens have no `sid`, so they are *legacy* tokens. They keep working.
2. **Lazy adoption.** On first use a legacy token is inserted into `vault_sessions` under the deterministic key
   `sha256("legacy:" + rawToken)` (`legacy: true`, created time derived as `expiresAt − 30d`, shown as approximate in the UI).
   From then on it is listed and revocable, exactly like a new session.
3. **"Sign out all other devices" covers un-adopted legacy tokens too.** It writes a per-user cutoff
   (`vault_session_state.legacyCutoff`); a legacy token with no registry row whose derived issue time is before the cutoff is rejected.
4. **Retire legacy support** after 30 days (every legacy token has expired by then): set `SESSION_LEGACY_TOKENS=reject`.
5. **Rollback.** Reverting the code is safe: the old code ignores the extra payload fields and collections. Sessions revoked
   while Phase 1 was live would become valid again under the old code (its tokens are still cryptographically valid), so prefer
   rolling forward.

Users need to do nothing. No one is signed out by the deployment itself.

Note: rotating `SESSION_SECRET` still invalidates every token (pre-existing behaviour, unchanged).

---

## 2. Database changes

All collections live in the existing `MONGODB_DB_NAME` database. Indexes are created automatically (idempotent) the first
time the registry is used; the equivalent `mongosh` commands are below if you prefer to create them ahead of time.

### New collection `vault_sessions`

| Field | Notes |
|---|---|
| `userId` | owner (`sub`). **Every query filters by it.** |
| `publicId` | opaque 96-bit id exposed to clients (not a credential) |
| `sidHash` | `sha256("sid:"+sid)`, or `sha256("legacy:"+token)` for adopted legacy tokens. Raw session ids/tokens are never stored. |
| `legacy`, `status` (`active`/`revoked`), `revokedAt`, `revokedReason` | |
| `client` (`web`/`native`/`desktop`), `platform`, `deviceType`, `deviceName`, `browser`, `appVersion`, `userAgent` (≤200 chars) | display metadata only, never used for authorization |
| `ipHint` | coarse (`203.0.113.x`); disable with `SESSION_STORE_IP_HINT=false` |
| `createdAt`, `lastActiveAt` (written at most every 5 min), `expiresAt`, `purgeAt` (`expiresAt` + 14 days) | |

```js
db.vault_sessions.createIndex({ sidHash: 1 }, { name: "vault_sessions_sid_unique", unique: true })
db.vault_sessions.createIndex({ userId: 1, publicId: 1 }, { name: "vault_sessions_user_public_unique", unique: true })
db.vault_sessions.createIndex({ userId: 1, status: 1, lastActiveAt: -1 }, { name: "vault_sessions_user_status_active" })
db.vault_sessions.createIndex({ purgeAt: 1 }, { name: "vault_sessions_purge_ttl", expireAfterSeconds: 0 })
```

The TTL index removes a row only 14 days after the token itself expired, so a revoked row always outlives the token it blocks.

### New collection `vault_session_state` (one doc per user, `_id = userId`)

`{ legacyCutoff: Date, updatedAt: Date }`. No extra index needed (primary key).

### Existing collection `vault_pin_configs` (new optional fields, no migration needed)

| Field | Written by | Content |
|---|---|---|
| `lastBreachCheck` | `POST /api/vault/breach-check` | `{ checkedAt, checkedCount, compromised:[{id,count}], uncheckedCount, status }`. Entry ids and counts only: no passwords, no hashes. |
| `lastEncryptedBackupAt` | `POST /api/vault/export` | timestamp only |

### Existing collections unchanged

`vault_items` is not modified except that encrypted-backup restores now also write `encryptedCustomFields`, `encryptedCardDetails`
and `archivedAt` (fields that already exist on items created in the UI). `vault_activity_logs` keeps its 24 h TTL and
gains event names: `sign_out`, `session_revoked`, `sessions_revoked_all`, `backup_export`, `backup_verify`, `backup_import`, `backup_failed`.

---

## 3. New environment variables (all optional)

| Variable | Default | Purpose |
|---|---|---|
| `SESSION_LEGACY_TOKENS` | `allow` | `reject` refuses pre-registry tokens (set ~30 days after deploy) |
| `SESSION_MAX_ACTIVE` | `20` | cap on active sessions per user (oldest revoked first) |
| `SESSION_STORE_IP_HINT` | `true` | store a coarse network hint per session |
| `SESSION_VALIDATION_CACHE_MS` | `2000` | per-instance cache of successful session checks; `0` disables |

No new secrets. Existing `SESSION_SECRET`, `VAULT_ENCRYPTION_SECRET`, `MONGODB_URI` are reused.

---

## 4. API reference

All endpoints below require a valid session **and** an unlocked vault (`requireUnlockedVaultSession`), scope-enforcement
applies as for other vault routes, and responses are `Cache-Control: no-store`. There is no `userId` parameter anywhere:
ownership always comes from the server-validated session.

### Devices

| Method & path | Description |
|---|---|
| `GET /api/vault/devices` | `{ ok, currentSessionId, sessionLifetimeDays, sessions: DeviceSessionDTO[] }` (active + recently ended, max 100, newest activity first). |
| `DELETE /api/vault/devices/{id}` | Revoke one *other* session. `200 {ok, alreadyRevoked}`; `400 CURRENT_SESSION` (use sign-out); `400 INVALID_ID`; `404 NOT_FOUND` (unknown **and** other users' ids look identical); `423` vault locked; `503` registry unavailable. |
| `POST /api/vault/devices/revoke-others` | Revoke every other session. The protected session id is taken from the server session, never the body. `200 {ok, revokedCount, currentSessionId}`. |
| `POST /api/auth/logout` | Revokes the current session (cookie or Bearer) and clears cookies. Always `200`. |

`DeviceSessionDTO`: `id, current, status (active|revoked|expired), client (web|native|desktop), platform, deviceType, deviceName, browser, appVersion, ipHint, createdAt, createdApproximate, lastActiveAt, expiresAt, revokedAt, revokedReason`. It never contains tokens or the session secret.

`GET /api/me` additionally returns `user.sessionId` (this device's `id`).

### Security dashboard

| Method & path | Description |
|---|---|
| `GET /api/vault/security-overview` | `{ generatedAt, account{hasPin, autoLockMinutes, webAuthnCount, hasSecurityQuestions, emailAlertsEnabled, emailAlertsConfigured}, sessions{activeCount, otherActiveCount, staleOtherCount, lastSignInAt}\|null, backup{lastEncryptedBackupAt}, breach\|null, activity[], unavailable[] }`. Sections load independently; failed ones are named in `unavailable` and the rest is still returned. Contains no vault secrets. |
| `GET /api/vault/breach-check` | Last stored breach summary (no network call). |
| `POST /api/vault/breach-check` | Runs the HIBP k-anonymity check. Only the first 5 characters of each SHA-1 leave the server. Returns `{ ok, checkedAt, checkedCount, compromised[], uncheckedCount, status: complete\|partial, cached? }`. Lookups that fail are counted as **unchecked** (previously they were silently treated as safe). A result younger than 30 s is returned from cache. |

Score model (documented in the UI under *How is my score calculated?*, implemented in `src/lib/security-score.ts`):
nine factors worth 100 points (weak 20, reused 15, breached 20, 2FA/passkey 15, recovery codes 5, vault protection 10,
signed-in devices 5, backup 5, key health 5). Penalties are proportional to affected/applicable items. Factors with no data yet are
**excluded from both earned and available points** (never counted as safe or unsafe) and the header shows "provisional".

### Backups

| Method & path | Description |
|---|---|
| `POST /api/vault/export` `{passphrase, ids?}` | Creates a **v2** `.ssevault`. Passphrase ≥ 8 chars (was 6). |
| `POST /api/vault/backup/verify` `{encryptedBackup, passphrase?}` | Verifies without importing. Without a passphrase: format/version/header only (`stage:"header"`). With one: key check, authenticated decryption, checksum, entry count and validation of every entry (`stage:"full"`, counts only). |
| `POST /api/vault/import` | Unchanged request shape. For `{encryptedBackup, passphrase}` it now runs: header validation → key check → authenticated decrypt → checksum → validate **every** entry → preview/commit. |

Errors return `{ error, code, guidance, details? }` with HTTP 400. Codes: `BACKUP_TOO_LARGE`, `BACKUP_INVALID_JSON`,
`BACKUP_UNSUPPORTED_FORMAT`, `BACKUP_UNSUPPORTED_VERSION`, `BACKUP_MALFORMED`, `BACKUP_PASSPHRASE_REQUIRED`,
`BACKUP_PASSPHRASE_TOO_SHORT`, `BACKUP_WRONG_PASSPHRASE`, `BACKUP_WRONG_PASSPHRASE_OR_CORRUPTED` (v1 files only),
`BACKUP_CORRUPTED`, `BACKUP_INTEGRITY_FAILED`, `BACKUP_ENTRIES_INVALID`, `BACKUP_EMPTY`. `guidance` is user-facing recovery advice
and is shown in the web modal and mobile alerts. Messages never contain the passphrase or entry values.

**Format v2** (`version: 2`): PBKDF2-SHA256 600 000 iterations → 64 bytes (32 AES key + 32 key-check key); `kcv` = HMAC key check (separates *wrong
passphrase* from *corrupted file*); AES-256-GCM with the header (`format|version|kdf|iterations|createdAt|entryCount`) as AAD; plaintext
carries `schema`, `totalEntries` and a SHA-256 `checksum` over the canonicalised entries.
**v1 files** (120 000 iterations, no header authentication) are still readable; they cannot distinguish wrong passphrase from corruption and have no checksum.
Older app versions cannot read v2 files (they reject the version): update the app first.

**All-or-nothing restore.** One invalid entry rejects the whole backup. The commit builds every write first, then applies it with a
compensating rollback (inserted ids deleted, updated documents restored from snapshots), which works on standalone MongoDB and
replica sets alike. Restores now also keep card details, custom fields and archived state (the old restore silently dropped them).

---

## 5. Modified and new files

**New**
`src/lib/session-registry.ts`, `src/lib/device-info.ts`, `src/lib/device-types.ts`, `src/lib/security-score.ts`, `src/lib/import-schema.ts`,
`src/app/api/vault/devices/route.ts`, `src/app/api/vault/devices/[id]/route.ts`, `src/app/api/vault/devices/revoke-others/route.ts`,
`src/app/api/vault/backup/verify/route.ts`, `src/app/api/vault/security-overview/route.ts`,
`src/components/DeviceManager.tsx`, `src/app/vault/devices/page.tsx`,
`mobile/src/screens/Devices.tsx`, `tests/helpers.ts`, `tests/session-registry.test.ts`, `tests/device-info.test.ts`, `tests/backup.test.ts`,
`tests/security-score.test.ts`, `docs/PHASE1_SECURITY_FOUNDATION.md`

**Modified**
`src/lib/auth.ts`, `src/lib/session.ts`, `src/lib/mongodb.ts`, `src/lib/activity.ts`, `src/lib/backup-crypto.ts`, `src/lib/api-registry.ts`,
`src/app/api/auth/login/route.ts`, `src/app/api/auth/callback/sse/route.ts`, `src/app/api/auth/logout/route.ts`,
`src/app/api/vault/export/route.ts`, `src/app/api/vault/import/route.ts`, `src/app/api/vault/breach-check/route.ts`,
`src/app/vault/health/page.tsx` (rewritten: the existing dashboard, not a duplicate), `src/app/vault/settings/page.tsx`,
`src/components/VaultImportExportModal.tsx`, `src/components/VaultShell.tsx`,
`mobile/App.tsx`, `mobile/src/api.ts`, `mobile/src/auth.tsx`, `mobile/src/types.ts`, `mobile/src/screens/Settings.tsx`, `mobile/src/screens/Import.tsx`,
`package.json` (`test` script + `tsx` devDependency), `.env.example`

Behaviour changes worth knowing: the dashboard's old **Export JSON** (plaintext) button was replaced by a **Devices** shortcut (plaintext export is still in Settings and the Import/Export modal);
backup passphrase minimum is 8; the dashboard score is recalculated with the transparent model above, so existing users' numbers will change.

## 6. Mobile / native notes

All mobile changes are JavaScript-only (no new native modules, no new permissions), so they qualify for an OTA update under the existing
`classify-update` logic. The server stays compatible with older app versions: they keep working (adopted as legacy sessions) but show as
"Android device" until the app is updated, and they cannot read v2 backups.

---

## Verification

| Check | Result |
|---|---|
| Unit tests (`npm test`: session registry, device parsing, backup crypto/validation, score model) | **40/40 pass** |
| TypeScript on `src/lib`, `src/app/api`, `tests` | Checked with `tsc` **against stub typings** for `next` and `mongodb` (the real packages could not be installed offline): no errors in the new/changed code beyond stub-induced `any` noise. This is **not** a substitute for `npm run typecheck`. |
| React/TSX files (dashboard, device manager, modal, settings, shell, mobile screens) | Parsed with esbuild (syntax only). **Not type-checked** (React/Next/React-Native typings unavailable). |
| `next build` (production build) | **Not run.** |
| Mobile typecheck / Android build | **Not run.** |
| Real MongoDB (index creation, TTL, concurrent adoption, rollback on a replica set) | **Not run.** Logic is covered by an in-memory fake. |
| End-to-end OAuth sign-in against SSE Accounts, revocation across two real devices, HIBP network calls | **Not run.** |

Run before releasing: `npm install && npm run typecheck && npm test && npm run build`, `cd mobile && npm install && npm run typecheck`,
then a manual pass: sign in on two browsers, revoke one from the other, confirm the revoked one gets signed out on its next request.
