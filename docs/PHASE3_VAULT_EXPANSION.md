# Phase 3: Vault Expansion

Digital wallet, secure-note improvements, folders and tags, and a rebuilt secure sharing system. Builds on Phases 1 and 2
(session registry, reauthentication, rate limiting, notifications, audit events).

> **Verification status:** see the last section. The production build, the mobile builds, a real MongoDB, a real browser
> (WebCrypto share page) and real devices were **not** available in the development environment.

## What already existed, and what changed

| Area | Existing | Phase 3 |
|---|---|---|
| Payment cards | `entryType: "card"` with `cardDetails`, returned in full in every list | Same type, now a **wallet record** with a `walletKind` (card, bank, identity, other). Sensitive fields masked by default; PIN re-authentication to reveal or change |
| Notes | `entryType: "note"`, plain text in `encryptedNotes` | Optional **Markdown ("rich text")** format with a safe renderer, tags, folder, search over note text |
| Favorites / archive / categories | existing | unchanged (reused) |
| Organisation | `category` only | **Folders** and **tags** |
| Sharing | one-time link with the token in the URL **path**, the server could derive the key from it, no revoke, no audit, included card data | New system (key only in the URL **fragment**, revocation, expiry, view limits, passcode, audit). Old links keep working until they expire |
| Attachments | none | **Not implemented** (see below) |

## 1. Digital wallet

**Model and backward compatibility.** 102 places in the web and mobile code depend on `entryType`, so wallet records stay
`entryType: "card"` and gain `walletKind`. Existing cards have no `walletKind` and are read as `card`; their data stays in
`encryptedCardDetails` untouched. Bank / identity / other details live in a new `encryptedWalletDetails` (encrypted JSON,
the same AES-256-GCM scheme and key handling as every other secret, including key rotation: `/api/vault/reencrypt` was
extended to rotate this field too, otherwise a key rotation would have stranded it).

**Kinds and data minimisation** (`src/lib/wallet.ts`): card (holder, number, expiry, optional CVV, billing ZIP), bank (bank, holder,
account number, routing/sort/IFSC, IBAN, SWIFT), identity (document type, name, number, country, expiry; references only, never
scans), other (provider, reference, validity, optional secret). No online-banking passwords, no card PINs. Unknown keys are
rejected, lengths and patterns enforced; restoring old/odd data from a backup uses a lenient mode so legacy records are never
refused.

**Masked by default, authentication to reveal.**
* Lists show only a recognisable summary (`Visa ending 4242`, `HDFC · account ending 6789`), never full numbers, expiry, CVV or holder names.
* Clients that send `x-vault-wallet-masked: 1` (the current web app and mobile app) receive **no** sensitive wallet fields at all. Plaintext stays out of the browser/app until asked for.
* `POST /api/vault/{id}/reveal` returns the details of one record. It requires `x-vault-reauth` (a 5-minute, session-bound token minted by `POST /api/vault/reauth` after PIN entry, with the PIN's lockout), is rate limited, ownership-filtered and audited (`wallet_reveal`, kind only).
* **Changing** wallet details (PATCH with `walletDetails`) also requires the token. Editing the name, tags or folder does not.
* In the UI revealed values auto-hide after 30 seconds; copying goes through the existing clipboard auto-clear.
* Older app versions do not send the header and keep receiving the previous full payload so they do not break. Set `WALLET_LEGACY_CARD_PAYLOAD=false` to force masking for everyone once old clients are gone.
* Wallet records can **never** be shared and are excluded from share creation server-side.

Search and filtering: wallet records are searchable by name/summary/tags/folder; a **Wallet** filter tab replaces the old *Cards* one. Backups include wallet details (an encrypted backup is the intended way to move them).

## 2. Secure notes

* `noteFormat: "plain" | "markdown"`. Existing notes are `plain` and untouched.
* Markdown subset (`src/lib/markdown-lite.ts`): headings, bold, italic, inline/blocked code, lists, checklists, quotes, rules, `http/https/mailto` links. The parser produces an AST, **never HTML**; renderers build elements themselves, so notes cannot inject markup or script; `javascript:`/`data:` links are dropped to plain text.
* Category (existing), tags, folder, favorite and archive (both existing) apply to notes. Notes are searched by decrypted text client-side.
* The 5000-character limit is unchanged.

**Attachments were deliberately not built.** The brief allows them only if secure encrypted storage can be implemented. This architecture
encrypts on the server with one shared key and stores everything inside MongoDB documents; there is no blob storage, no per-item key
and no client-side encryption. Files would have to live in 16 MB-limited documents behind the platform's request-size limits, without
the isolation or recoverability that such data needs. Doing it properly (object storage + per-file keys + quotas + virus/size policy) is a
separate piece of work, so it was left out rather than shipped half-secure.

## 3. Folders and tags

* `vault_folders` (name, colour, case-insensitive unique per user, max 50). Entries get `folderId` (string or null) and `tags` (max 10, normalised lower-case, max 30 chars each).
* **Tags and folder names are not encrypted** (like the existing `category` and `label`) so lists can filter cheaply; the UI says so.
* API: folders CRUD, `GET /api/vault/tags`, `PATCH`/`POST` accept `folderId`/`tags`, `POST /api/vault/bulk` has new `move`, `addTags`, `removeTags` actions. Every folder id from a request is checked for ownership (foreign and unknown ids give the same answer); every bulk query is filtered by owner.
* **Deleting a folder never deletes entries.** The server moves all its entries (including trashed ones) to "No folder" first, then removes the empty folder. There is no option that deletes contents. The UI confirmation states this.
* Filtering and search by folder or tag on web (chips, clickable tags) and mobile (chip row); bulk "Move to folder" and "+ Tag" in web select mode.
* Backups carry the folder **name** (ids are meaningless across accounts); restore reuses or creates folders by name and removes folders it created if the restore is rolled back.

## 4. Secure sharing

**Security model** (`src/lib/share-service.ts`):
1. The owner picks fields; the **server** reads the owner's own entry (strict ownership, not in trash), builds the payload and encrypts it with a fresh random AES-256-GCM key (id bound as additional data).
2. The key is returned once and appears only in the **URL fragment**: `https://host/s/<id>#<key>`. Browsers never send the fragment to servers, proxies, CDNs, logs or analytics; it is not stored. A database leak or log review cannot decrypt a share.
3. The recipient page reads the key, removes it from the address bar immediately, and decrypts locally with WebCrypto. The page sets `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex` and `Cache-Control: no-store`.
4. Opening the page does **not** consume a view; only pressing *Reveal* (a POST) does, so link-preview bots and prefetchers cannot burn a one-time link.
5. Access rules are enforced server-side before any ciphertext is released: expiry (10 min, 1 h, 24 h, 7 d, 30 d), maximum opens (1-100), optional passcode (scrypt-hashed, 5 wrong attempts lock the link for 15 minutes), revocation. Views are consumed by one atomic conditional update, so concurrent requests cannot exceed the limit.
6. When the last view is used, or the link is revoked, the ciphertext is erased immediately; metadata is purged by a TTL index 30 days after expiry.
7. **Auditing:** `created`, `viewed`, `denied_passcode`, `denied_locked`, `denied_unavailable`, `revoked`, each with a time, a device label and a coarse network hint (IPv4 /24); no full IPs, passcodes, keys or content. The owner sees the log under *Shared links*. Events are kept 90 days.
8. Rate limits: creation 20 / 10 min; public access 20 / 10 min per (hashed client, link).

What a share contains: only the fields the owner ticked (username, email, password, website, notes, custom fields; for notes the body). A **snapshot**: later edits do not change it. Maximum 50 active links per user. Not shareable: wallet records, entries that cannot be decrypted.

**Understandable and safe for recipients.** The page explains what is happening, warns before using a view, handles missing/cut-off links ("the part after # is missing"), wrong passcodes, expired/used links (one generic message: it does not reveal which), and reminds them to save the secret in their own password manager.

**Existing sharing.** `POST /api/vault/share` keeps its old request/response contract (`{itemId, expiresMinutes: "10"|"60"|"1440"}` -> `{url, expiresAt}`), so the existing mobile app and web modal keep working; it now creates *new-format* links (1 open by default). The old consume endpoint and `/share/<token>` page are untouched, so links created before the upgrade still work until they expire (they lived at most 24 h). Those legacy links still carry their token in the URL path, which is exactly why new ones no longer do.

**Limits.** A link is only as private as the channel it is sent over, and anyone who has the full link (and passcode) can open it until a view is used up. The key cannot be recovered: a lost link must be revoked and recreated. Sending the passcode through a different channel is recommended (the UI says so).

## Database changes

New collections (indexes are created automatically on first use; `mongosh` equivalents):
```js
// vault_folders
db.vault_folders.createIndex({ ownerUserId: 1, nameKey: 1 }, { name: "vault_folders_owner_name_unique", unique: true })
// vault_items (existing collection): new optional fields + indexes
db.vault_items.createIndex({ ownerUserId: 1, folderId: 1 }, { name: "vault_items_owner_folder" })
db.vault_items.createIndex({ ownerUserId: 1, tags: 1 },     { name: "vault_items_owner_tags" })
// vault_secure_shares  (_id = 22-char share id)
db.vault_secure_shares.createIndex({ ownerUserId: 1, createdAt: -1 }, { name: "vault_secure_shares_owner" })
db.vault_secure_shares.createIndex({ purgeAt: 1 }, { name: "vault_secure_shares_ttl", expireAfterSeconds: 0 })
// vault_share_events
db.vault_share_events.createIndex({ shareId: 1, at: -1 },       { name: "vault_share_events_share" })
db.vault_share_events.createIndex({ ownerUserId: 1, at: -1 },   { name: "vault_share_events_owner" })
db.vault_share_events.createIndex({ expiresAt: 1 }, { name: "vault_share_events_ttl", expireAfterSeconds: 0 })   // 90 days
```
`vault_items` new optional fields (no migration, absent = defaults): `walletKind`, `encryptedWalletDetails`, `tags`, `folderId`, `noteFormat`.
The legacy `vault_shares` collection is not touched.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `WALLET_LEGACY_CARD_PAYLOAD` | `true` | `false` forces masked wallet data for every client |

## API reference (new/changed)

All session-based endpoints need an unlocked vault; errors are `{ error, code }`.

| Method & path | Notes |
|---|---|
| `POST /api/vault` / `PATCH /api/vault/{id}` | accept `walletKind`, `walletDetails`, `tags`, `folderId`, `noteFormat`. Wallet changes on PATCH: `403 REAUTH_REQUIRED` without `x-vault-reauth` |
| `GET /api/vault` | header `x-vault-wallet-masked: 1` withholds sensitive wallet fields (also on trash, codes, create and update responses) |
| `POST /api/vault/{id}/reveal` | header `x-vault-reauth`; `{ walletKind, walletDetails, sensitiveKeys }`; `404` for foreign ids |
| `GET/POST /api/vault/folders`, `PATCH/DELETE /api/vault/folders/{id}` | DELETE keeps entries (`{ unfiledCount }`); `409` duplicate name |
| `GET /api/vault/tags` | `{ tags: [{ tag, count }] }` |
| `POST /api/vault/bulk` | new actions `move {folderId\|null}`, `addTags {tags}`, `removeTags {tags}` |
| `POST /api/vault/share` | `{ itemId, expiresMinutes?, maxViews?, fields?, passcode? }` -> `{ url, shareId, expiresAt, maxViews, hasPasscode, fields }` (key only inside `url`'s fragment) |
| `GET /api/vault/shares`, `DELETE /api/vault/shares/{id}`, `GET /api/vault/shares/{id}/events` | owner management and audit |
| `GET /api/s/{id}` | **public**; `{ available, requiresPasscode, expiresAt, viewsLeft }`; never consumes a view |
| `POST /api/s/{id}/access` `{ passcode? }` | **public**; `{ iv, ciphertext, viewsLeft, expiresAt }`; `401 PASSCODE_REQUIRED/WRONG`, `429 LOCKED/RATE_LIMITED`, `404 UNAVAILABLE` |

## Files

**New:** `src/lib/{wallet,organize,markdown-lite,folders,vault-fields,share-service}.ts`; `src/app/api/vault/{folders,folders/[id],tags,[id]/reveal,shares,shares/[id],shares/[id]/events}/route.ts`; `src/app/api/s/[id]/route.ts`, `src/app/api/s/[id]/access/route.ts`; `src/app/s/[id]/page.tsx`; `src/app/vault/shares/page.tsx`; `src/components/{ReauthDialog,WalletFields,WalletRecordBlock,TagInput,MarkdownView,FolderBar,SharedLinksManager}.tsx`; `mobile/src/{reauth.tsx,WalletBlock.tsx,MarkdownText.tsx,lib/{wallet,organize,markdown-lite}.ts,screens/{Folders,SharedLinks}.tsx}`; `tests/phase3.test.ts`; this document.

**Modified:** `src/lib/{vault-types,vault-serializer,import-schema,rate-limit,activity,mongodb,api-registry}.ts`; `src/app/api/vault/{route,[id]/route,[id]/codes/route,bulk,share,trash,import,export,reencrypt}/route.ts`; `src/components/{VaultContext,VaultItemModal,VaultEntryCard,ShareSecretModal,VaultShell}.tsx`; `src/app/vault/page.tsx`; `next.config.ts` (secret-page headers); `mobile/{App.tsx,src/{api,types,vault}.ts(x),screens/{Detail,Form,Home,Settings}.tsx}`; `tests/helpers.ts`; `.env.example`.

## Correction to Phase 2

While wiring Phase 3 I found a mistake in my own Phase 2 delivery: the "encrypted backup created" notification had been attached to the **plain-text** JSON/CSV export handler instead of the encrypted one. It is now fixed: the plain export raises an accurate "unencrypted export downloaded" alert and the encrypted export raises the encrypted-backup alert (`src/app/api/vault/export/route.ts`). The Phase 1 mobile Devices screen also used a non-existent colour token (`c.textMuted`, now `c.muted`) in the Phase 1 delivery; Phase 2 already had that fixed.

## Behaviour changes to know about

* Wallet details are no longer present in list responses for the current web and mobile apps; viewing or editing them asks for the PIN (cached for ~4.5 minutes). Editing wallet details offline is not possible (it needs a live PIN check) and is never queued.
* Mobile caches only a masked summary of wallet records (and offline-created wallet placeholders carry no secrets).
* New share links look different (`/s/<id>#<key>`), open once by default, and show only the chosen fields.
* The home filter tab *Cards* is now *Wallet*; *Notes* is added on web.
* Older apps keep working (see `WALLET_LEGACY_CARD_PAYLOAD`), but show bank/identity/other records as empty cards and have no folder/tag/wallet UI until updated. All mobile changes are JavaScript-only (OTA eligible, no new native modules).

## Verification status

| Check | Result |
|---|---|
| Unit tests (`npm test`) | **91 / 91 pass** (this phase adds 20): wallet validation and masking (summaries never contain numbers/CVV/expiry/names), tag/folder normalisation, safe Markdown, share encryption round-trip + AAD binding, DB-never-holds-key/plaintext/passcode, one-time and concurrent view limits, expiry, revocation + ownership, passcode lockout, audit hints, folder ownership and "delete never deletes entries", backup round-trip of wallet/tags/folders/note format, lenient legacy restore |
| TypeScript (`src/lib`, `src/app/api`, `tests`) | Clean against **stub** typings for `next` and `mongodb` (real packages unavailable offline). This caught one real bug during development (a missing constant). Not a substitute for `npm run typecheck` |
| All 195 web + mobile source files | Parsed with esbuild: no syntax errors. React/Next/React-Native typings were unavailable, so TSX and mobile files are **not type-checked** |
| `next build`, mobile typecheck/build | **Not run** |
| Real MongoDB (aggregation counts, unique indexes, TTL, true concurrency of the atomic view counter), real browser WebCrypto on `/s/<id>`, PIN flow end to end, real devices | **Not run** |

Run before release: `npm install && npm run typecheck && npm test && npm run build`; `cd mobile && npm install && npm run typecheck`.
Manual checks worth doing: create a share with a passcode and open it in a private window (confirm the address bar loses the `#key`, a wrong passcode counts down, the second open of a one-time link says unavailable); revoke a link and reload it; add a bank record, reload, confirm the list shows only "account ending ####", reveal with the PIN, wait 30 s for auto-hide; delete a folder that has entries and confirm they appear under "No folder"; restore an old (v1/v2) backup and one made after this change.
