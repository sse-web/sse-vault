# Phase 2: Advanced Account & Vault Protection

Builds on Phase 1 (session registry, device management, security dashboard, backups). Nothing from Phase 1 was rebuilt;
it is extended: the dashboard gains breach monitoring and URL findings, the device/backup/PIN routes gain rate limits and
notifications, and the existing WebAuthn routes gain metadata and hardening.

> **Verification status:** see the last section. The production build, mobile builds and anything needing a real database,
> browser WebAuthn authenticator, email provider or HIBP network access were **not** run in the development environment.

## What already existed, and what changed

| Area | Existing | Phase 2 change |
|---|---|---|
| Breach check | HIBP k-anonymity on demand; Phase 1 made failures "unchecked" | Per-entry result cache (7 days, HMAC-keyed, no hashes), `force` re-check, opt-in scheduled checks, alert on *new* breached sets |
| URL safety | none | Local heuristic analyzer + warning dialog before opening saved URLs (web + mobile) + dashboard findings |
| Passkeys | Register/authenticate (public key only); unlimited unauthenticated bulk delete | Metadata, list/rename/remove API, PIN re-authentication to remove, signature-counter check, friendly errors, audit + notifications |
| Notifications | Three hard-coded emails (PIN reset/change, wrong PIN, export) | In-app + optional email notifications for 10 event types, per-event preferences, de-duplication |
| Rate limiting | PIN lockout only | Shared limiter on every sensitive endpoint |

---

## 1. Breach monitoring

**Privacy.** Passwords are decrypted server-side exactly as the vault already does for display. For each one the server computes SHA-1 and sends **only the first 5 hex characters** to `api.pwnedpasswords.com` (with `Add-Padding: true`); suffixes are compared locally. Plaintext passwords and full hashes never leave the server. Nothing is stored in plaintext: the cache holds `HMAC-SHA256(secret, sha1)` (truncated), entry id, count and timestamp, so a database leak cannot be used to crack weak passwords offline.

**Safe caching.** A result is reused for `BREACH_CACHE_HOURS` (default 168) while the entry's password is unchanged (the HMAC changes with the password). Failed lookups are never cached and are reported as *unchecked*, not safe. Manual checks also have a 30 s result reuse window, a per-user limit of 6 checks/hour, and `force: true` to bypass the cache.

**Scheduled checks (optional).** Off by default, per user opt-in (`PUT /api/vault/breach-monitor`). The server never runs anything by itself: an *external* scheduler must call `GET /api/cron/breach-monitor` with `Authorization: Bearer $CRON_SECRET`. Without `CRON_SECRET` the endpoint answers 503 and the UI says so. Per run: at most `BREACH_CRON_MAX_USERS` users and ~50 s; each user is leased (`nextRunAt` pushed 30 min) before processing so overlapping runs cannot double-check; failures retry in 1 h; a notification is sent only when the *set* of breached entries is new (de-duplicated by set hash). To keep alerts possible without a session, the account email is stored in `breachMonitor.notifyEmail` while monitoring is on and removed when it is turned off.

Vercel Cron example (add to `vercel.json` yourself; it is deliberately not enabled by default):
```json
{ "crons": [{ "path": "/api/cron/breach-monitor", "schedule": "0 4 * * *" }] }
```
Any other scheduler works the same way (GitHub Actions `curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/cron/breach-monitor`).

**Display and actions.** The Security Dashboard lists affected entries ("Seen N×"), links each to its entry, shows partial/complete status and age, and a *Critical* recommendation "Change N breached passwords".

## 2. Phishing protection

`src/lib/url-safety.ts` (shared by web and mobile) analyses the **address only**, locally. Signals (each with a plain-language explanation):

*Warnings*: look-alike characters (`paypa1`, `rnicrosoft`), one-letter typos of popular or **your own saved** domains, brand used as a subdomain of another site (`paypal.com.evil.net`), brand + sign-in words or risky ending, mixed-alphabet (homograph) names, `user@host` trick, bare IP hosts, `javascript:`/`data:`/`file:` links (blocked, never opened), unparseable addresses.
*Cautions*: plain `http`, unusual port, link shorteners, risky endings (`.zip`, `.tk`, …), many subdomains/hyphens/very long names, sign-in words in the domain, non-English characters, entry named like a brand but pointing elsewhere.

Where it shows: opening a saved URL from an entry card or domain page (web `SafeLink`) and from entry/domain screens (mobile `openSavedUrl`) shows a dialog with the reasons and **Go back / Copy / Open anyway** when anything is flagged; clean addresses open directly. The Security Dashboard lists flagged saved addresses.

**What it does not do.** It never says a site is safe (a clean result reads "no warning signs found … does not guarantee"), it has no reputation feed, and its registrable-domain logic uses a small suffix list rather than the full Public Suffix List. Expect some false positives (for example a legitimate `cloudflare-dns.com` is a *caution*) and false negatives. No URL, domain or hash is sent to any third party. Optional external reputation services were intentionally not added.

## 3. Passkey manager

Only **public** credential data is stored (`credentialId`, public key, algorithm); the private key never leaves the authenticator, so nothing secret exists to store in plaintext. The new list API returns neither the public key nor the raw credential id (an opaque 24-hex id instead).

| Endpoint | Behaviour |
|---|---|
| `GET /api/vault/passkeys` | label, created, last used, use count, attachment (built-in/security key), transports, algorithm, created-from device |
| `PATCH /api/vault/passkeys/{id}` `{label}` | rename (validated, no re-auth: cosmetic) |
| `DELETE /api/vault/passkeys/{id}` | **requires `x-vault-reauth`** |
| `DELETE /api/vault/webauthn/register` (legacy) | now also requires `x-vault-reauth` (previously unauthenticated beyond an unlocked vault) |
| `POST /api/vault/reauth` `{pin}` | verifies the Vault PIN, returns a 5-minute token bound to user **and** session |

Re-authentication shares the PIN's persistent wrong-attempt counter and 2-minute lockout (so it cannot be used to brute-force the PIN), is rate-limited, and a lockout raises a `suspicious_activity` notification. Authentication hardening: the signature counter must keep increasing (non-counting authenticators that always report 0 are fine), regression is rejected with an audit event + alert; repeated failures are rate-limited; every response carries a machine-readable `code` (`CHALLENGE_EXPIRED`, `UNKNOWN_CREDENTIAL`, `INVALID_ASSERTION`, `COUNTER_REGRESSION`, `RATE_LIMITED`, ...). The browser client maps `NotAllowedError`, `InvalidStateError`, `NotSupportedError`, `SecurityError`, `ConstraintError` to actionable messages. Existing credentials keep working (new fields are optional). *Not changed:* attestation is still not verified at registration (pre-existing); counters only start protecting a credential after its first counting use.

## 4. Security notifications

Events: new device sign-in, device signed out, all other devices signed out, Vault PIN changed, PIN reset, suspicious activity (PIN/re-auth lockouts, repeated wrong backup passphrases, rejected passkey), passkey added/removed, backup exported, breached passwords found.

* **Channels:** in-app (web `/vault/notifications`, mobile Settings → Security notifications) and optional email through the existing SSE Accounts email API (needs `SSE_EMAIL_CLIENT_ID/SECRET`). The existing master switch *Email security alerts* still turns all email off.
* **Preferences:** `GET/PUT /api/vault/notification-preferences`, strict validation (unknown events/extra keys rejected). *PIN changed, PIN reset, Backup exported* already send their own email through the pre-existing code paths; here they are in-app only, so nobody gets two emails.
* **No duplicates:** unique index on `(userId, dedupeKey)`; keys are per object/time-bucket (e.g. `new_device:<sessionId>`, `pin_lockout:<hour>`, `breach:<set hash>`).
* **No sensitive content:** only event type, device label (e.g. "Chrome on Windows") and time. Never entry names, URLs, usernames, passwords or counts of specific items.
* **Failure isolation:** `notify()` never throws; a failing email or database cannot break sign-in, revoke, PIN change, etc.
* **New-device rule:** the first-ever session of an account is not "new"; a session is new when no other session ever had the same client + platform + device label (registry history is ~44 days).

## 5. Rate limiting and audit

`src/lib/rate-limit.ts`: Mongo-backed fixed window, keyed by user id, fails open on storage errors (PIN brute-force protection does not depend on it). Responses: `429 { code: "RATE_LIMITED", retryAfterSec }` + `Retry-After`.

| Action | Limit |
|---|---|
| Breach check | 6 / hour |
| Breach monitor settings | 20 / 10 min |
| Backup verify / import / export | 8 / 12 / 8 per 10 min |
| Device revoke (one / all others) | 20 / 10 min |
| Passkey register / rename / remove | 15 / 10 min |
| PIN re-authentication | 10 / 10 min (+ PIN lockout) |
| Notification preferences / mark-read | 30 / 120 per 10 min |
| Passkey sign-in failures | 10 / 10 min |

New audit events (`vault_activity_logs`, 24 h retention as before): `breach_check`, `breach_monitor`, `notification_prefs`, `passkey_removed`, `passkey_renamed`, `passkey_rejected`, plus Phase 1's session/backup events.

---

## Database changes

New collections (indexes are created automatically on first use; `mongosh` equivalents below):

```js
// vault_rate_limits  (_id = "<scope>:<userId>:<windowStart>")
db.vault_rate_limits.createIndex({ expiresAt: 1 }, { name: "vault_rate_limits_ttl", expireAfterSeconds: 0 })

// vault_notifications
db.vault_notifications.createIndex({ userId: 1, dedupeKey: 1 }, { name: "vault_notifications_dedupe_unique", unique: true })
db.vault_notifications.createIndex({ userId: 1, hidden: 1, createdAt: -1 }, { name: "vault_notifications_user_recent" })
db.vault_notifications.createIndex({ expiresAt: 1 }, { name: "vault_notifications_ttl", expireAfterSeconds: 0 })   // 90 days

// vault_breach_cache
db.vault_breach_cache.createIndex({ userId: 1, entryId: 1 }, { name: "vault_breach_cache_user_entry", unique: true })
db.vault_breach_cache.createIndex({ expiresAt: 1 }, { name: "vault_breach_cache_ttl", expireAfterSeconds: 0 })
```

`vault_pin_configs` (existing; new optional fields, no migration): `notificationPrefs`, `breachMonitor { enabled, frequency, notifyEmail, notifyName, nextRunAt, lastRunAt, lastError }`, and inside each `webauthnCredentials[]`: `lastUsedAt, useCount, signCount, attachment, transports, createdFrom`. Existing credentials simply lack them.

## Environment variables (all optional)

| Variable | Default | Purpose |
|---|---|---|
| `CRON_SECRET` | empty (scheduler disabled) | Bearer secret for `GET /api/cron/breach-monitor` |
| `BREACH_CRON_MAX_USERS` | 20 | users per scheduled run |
| `BREACH_CACHE_HOURS` | 168 | reuse period for unchanged-password results |

Email alerts reuse `SSE_EMAIL_CLIENT_ID` / `SSE_EMAIL_CLIENT_SECRET`. Phase 1 variables unchanged.

## API reference (new/changed)

All require a session and an unlocked vault unless noted; all `no-store`; errors are `{ error, code }`.

| Method & path | Request | Response / notes |
|---|---|---|
| `POST /api/vault/reauth` | `{ pin: "6 digits" }` | `{ reauthToken, expiresAt, expiresInSec }` · `401 WRONG_PIN` · `429 LOCKED / RATE_LIMITED` |
| `GET /api/vault/passkeys` | - | `{ passkeys: PasskeyDTO[], max: 8 }` |
| `PATCH /api/vault/passkeys/{id}` | `{ label }` | `{ passkey }` · `404 NOT_FOUND` |
| `DELETE /api/vault/passkeys/{id}` | header `x-vault-reauth` | `{ ok, remaining }` · `403 REAUTH_REQUIRED` |
| `POST /api/vault/webauthn/register` | adds optional `attachment`, `transports[]` | unchanged otherwise; `code` on errors |
| `GET /api/vault/notifications?limit&unread=1` | - | `{ notifications[], unreadCount }` |
| `POST /api/vault/notifications` | `{action:"read",ids[]}` or `{action:"read_all"}` | `{ updated }` |
| `GET/PUT /api/vault/notification-preferences` | `{ events: { <type>: {inApp,email} } }` | `{ emailConfigured, emailMasterEnabled, events[] }` |
| `POST /api/vault/breach-check` | `{ force?: boolean }` | adds `cacheHits`, `source`; `429 RATE_LIMITED` |
| `GET/PUT /api/vault/breach-monitor` | `{ enabled, frequency }` | `{ enabled, frequency, lastRunAt, nextRunAt, lastError, schedulerConfigured }` |
| `GET /api/cron/breach-monitor` | header `Authorization: Bearer $CRON_SECRET` | `{ due, processed, alerted, failed }` · `503` if unconfigured · `401` bad secret. **Not session-based.** |

## Files

**New:** `src/lib/{rate-limit,notifications,reauth,breach,url-safety}.ts`; `src/app/api/vault/{reauth,passkeys,passkeys/[id],notifications,notification-preferences,breach-monitor}/route.ts`; `src/app/api/cron/breach-monitor/route.ts`; `src/components/{PasskeyManager,NotificationCenter,BreachMonitorCard,SafeLink}.tsx`; `src/app/vault/notifications/page.tsx`; `mobile/src/{safeOpen.ts,lib/url-safety.ts,screens/Notifications.tsx}`; `tests/{phase2,url-safety}.test.ts`; this document.

**Modified:** `src/lib/{webauthn,webauthn-client,activity,mongodb,session-registry,api-registry}.ts`; `src/app/api/vault/{webauthn/register,webauthn/authenticate,breach-check,devices/[id],devices/revoke-others,backup/verify,import,export,pin}/route.ts`; `src/app/api/auth/callback/sse/route.ts`; `src/app/vault/{settings,health,[domain]}/page.tsx`; `src/components/{VaultShell,VaultEntryCard}.tsx`; `mobile/{App.tsx,src/api.ts,src/screens/{Detail,Domain,Settings,Devices}.tsx}`; `tests/helpers.ts`; `.env.example`.

Behaviour changes: removing a passkey now needs the Vault PIN (old clients calling the bulk `DELETE` get `403 REAUTH_REQUIRED`); an older mobile app keeps working (no new required fields) but has no notifications screen or URL warning until updated. All mobile changes are JavaScript-only (OTA-eligible).

## Verification status

| Check | Result |
|---|---|
| Unit tests (`npm test`) | **71 / 71 pass**: rate limiter, notification de-dup/preferences/failure isolation, re-auth token binding, breach k-anonymity + cache + failure handling, passkey DTO/counter logic, URL analyzer (incl. false-positive spot checks) + all Phase 1 tests |
| TypeScript (`src/lib`, `src/app/api`, `tests`) | Checked with `tsc` against **stub** typings for `next`/`mongodb`: clean. Not a replacement for `npm run typecheck` |
| React/TSX + mobile files | Syntax-parsed with esbuild only; **not type-checked** |
| `next build`, mobile typecheck/build | **Not run** (no network to install dependencies) |
| Real MongoDB, SSE email API, HIBP, browser WebAuthn authenticators, scheduler/cron | **Not run** |

Before release: `npm install && npm run typecheck && npm test && npm run build`; `cd mobile && npm install && npm run typecheck`. Manual checks worth doing: register + rename + remove a passkey (PIN prompt appears; wrong PIN counts toward lockout); sign in from a second browser and confirm a "New device" alert; revoke it and confirm the alert and 401 on its next request; open a saved `http://paypa1.com` entry and confirm the warning dialog; with `CRON_SECRET` set, call the cron endpoint with and without the bearer header.
