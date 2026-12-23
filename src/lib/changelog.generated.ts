// AUTO-GENERATED from CHANGELOG.md by scripts/changelog.mjs. Do not edit by hand.
// Run: node scripts/changelog.mjs generate

export interface ChangelogSection {
  title: string;
  items: string[];
}

export interface ChangelogEntry {
  version: string;
  date: string | null;
  summary: string;
  sections: ChangelogSection[];
}

export const LATEST_VERSION = "3.1.0";

export const CHANGELOG: ChangelogEntry[] = [
  {
    "version": "3.1.0",
    "date": "2026-12-23",
    "summary": "Desktop packaging expansion, differential updater fixes, and release workflow updates.",
    "sections": [
      {
        "title": "Added",
        "items": [
          "**Expanded desktop formats**: added Windows portable `.exe` and `.zip`, plus Linux `.rpm`, `.zip`, and `.tar.gz` alongside `.AppImage`, `.deb`, and macOS `.dmg`/`.zip` builds (`x64` and `arm64`).",
          "**Unified release workflow**: integrated Windows, macOS laptop, and Linux desktop builds directly into `app-update.yml` in parallel with Android APK/AAB releases."
        ]
      },
      {
        "title": "Changed",
        "items": [
          "**Removed mobile iOS builds**: removed mobile `.ipa` build jobs from `app-update.yml` and defaulted `OTA_PLATFORMS` to `android`."
        ]
      },
      {
        "title": "Fixed",
        "items": [
          "**Desktop release workflow parsing**: moved `secrets.*` references out of `strategy.matrix` into step `env:` blocks in `desktop-release.yml`.",
          "**Differential updater compatibility check**: `resolveAndroidUpdatePlan` now returns `incompatible` instead of `full-apk` when the package ID or signing certificate mismatches.",
          "**Test assertions**: fixed `phase6-workflows.test.ts` and `phase7-differential-updates.test.ts` assertions so all checks pass cleanly."
        ]
      }
    ]
  },
  {
    "version": "3.0.0",
    "date": "2026-12-13",
    "summary": "A major SSE Vault update focused on stronger account protection, a more capable vault, expanded device support and a more reliable update and release experience.",
    "sections": [
      {
        "title": "Added",
        "items": [
          "**Advanced Security Dashboard**: review your security score, password strength, reused or weak passwords, available account-protection options, security activity and recommended actions.",
          "**Breach monitoring**: check for potentially exposed passwords using a privacy-preserving approach, review affected entries and get guidance on what to update.",
          "**Phishing protection**: receive warnings about suspicious saved website addresses, lookalike domains and potentially misleading links before opening them.",
          "**Device management**: view registered devices and session activity, revoke an individual device session, or sign out other sessions while keeping the current session active.",
          "**Passkey management**: view available passkey information and manage registered passkeys with appropriate account verification.",
          "**Security notifications**: review important account events, manage notification preferences and track read and unread alerts.",
          "**Digital Wallet**: organize supported payment, bank and identity-reference records alongside your other vault items, with sensitive information protected and masked by default.",
          "**Secure Notes improvements**: organize notes with structured content, categories, tags, favorites and archive options.",
          "**Custom folders and tags**: organize different vault item types, move entries between folders and filter your vault by tags.",
          "**Secure sharing**: share selected vault entries through controlled links with encryption, access restrictions, expiry and revocation support.",
          "**Android Autofill improvements**: improve login detection, website and app matching, account selection and protected credential retrieval.",
          "**iOS Password AutoFill support**: add the native integration and platform configuration needed for supported iOS Password AutoFill workflows.",
          "**Advanced device sync**: improve sync status, retry handling, offline behavior and conflict handling across supported devices.",
          "**Desktop application**: add a desktop experience targeting Windows and macOS, with Linux support where practical, using the existing vault services.",
          "**Release manifest and verification**: add versioned release information and checks for published builds, manifests and artifact integrity."
        ]
      },
      {
        "title": "Changed",
        "items": [
          "Security-sensitive actions use stronger authorization and validation, with reauthentication where appropriate.",
          "Vault organization, search and navigation are expanded to support additional item types and workflows.",
          "Device and session handling is designed to work across supported web and native clients.",
          "Backup import and restoration receive additional format, compatibility and integrity checks before existing vault data is changed.",
          "The release workflow separates OTA-compatible updates from changes that require native application builds.",
          "Build and release automation is expanded to validate application code and release artifacts before publication."
        ]
      },
      {
        "title": "Fixed",
        "items": [
          "Improve handling and user feedback for invalid backup files, incorrect passphrases and incomplete imports.",
          "Improve error, loading, empty and offline states across the expanded vault and device workflows.",
          "Improve handling of expired or revoked sessions during protected actions and synchronization.",
          "Add safeguards intended to prevent duplicate security notifications and duplicate release publication.",
          "Improve update failure reporting and rollback status where the platform's update mechanism supports it."
        ]
      },
      {
        "title": "Security",
        "items": [
          "Breach checks are designed not to send plaintext passwords to third-party breach-checking services.",
          "Sensitive wallet and shared-vault data must remain encrypted and must not be exposed in URLs, logs or analytics.",
          "Device revocation and sharing expiry/revocation are enforced server-side rather than relying only on interface state.",
          "Backup restoration validates input before applying changes to existing vault data.",
          "Desktop session data uses operating-system secure storage where supported; plaintext passwords are not intended to be stored locally.",
          "Release credentials and signing secrets are kept in protected CI/CD secrets rather than hardcoded in workflow files.",
          "Security checks provide risk indicators and recommendations; they do not guarantee that an account or website is completely safe."
        ]
      },
      {
        "title": "Platform & release notes",
        "items": [
          "Web and Android remain part of the existing SSE Vault experience.",
          "iOS AutoFill and desktop packaging require their respective native configuration and platform testing.",
          "Android/iOS native builds, Apple signing and provisioning, desktop signing, and platform-specific rollback behavior depend on the relevant build runners and credentials.",
          "Some scheduled checks, external integrations and platform capabilities may require configuration before they are available."
        ]
      }
    ]
  },
  {
    "version": "2.6.2",
    "date": "2026-12-06",
    "summary": "",
    "sections": [
      {
        "title": "Added",
        "items": [
          "Settings → About now also shows which runtime the app was built with and whether instant (over-the-air) updates are active."
        ]
      },
      {
        "title": "Fixed",
        "items": [
          "Corrected the release notes of version 2.6.0 shown in What's new."
        ]
      }
    ]
  },
  {
    "version": "2.6.1",
    "date": "2026-12-06",
    "summary": "First over-the-air update.",
    "sections": [
      {
        "title": "Added",
        "items": [
          "Settings → About now shows the app version and whether you are running the built-in bundle or an update delivered over the air."
        ]
      },
      {
        "title": "Fixed",
        "items": [
          "Changing the email-alert setting no longer fails after a PIN check (a missing storage key caused an error)."
        ]
      }
    ]
  },
  {
    "version": "2.6.0",
    "date": "2026-12-06",
    "summary": "First build with instant (over-the-air) updates switched on.",
    "sections": [
      {
        "title": "Added",
        "items": [
          "The Android app can now receive small improvements and fixes in the background, without installing a new APK."
        ]
      }
    ]
  },
  {
    "version": "2.5.0",
    "date": "2026-12-06",
    "summary": "Liquid Glass theme, smoother animations, a safer auto-lock and over-the-air updates.",
    "sections": [
      {
        "title": "Added",
        "items": [
          "**Liquid Glass theme**: an iOS-style frosted glass look with translucent cards, blurred backgrounds and soft highlights. Pick it under Settings → Theme (web and app).",
          "**Animated tab changes**: screens now fade and slide when you switch tabs, and the floating navigation bar animates the selected tab.",
          "**What's new**: after every update the app and website show what changed. You can reopen it any time from Settings (app) or the account menu (web).",
          "**Over-the-air (OTA) updates** for the Android app: small fixes and improvements can now arrive without installing a new APK.",
          "Release notes now come from `CHANGELOG.md`, with an optional auto-generated GitHub notes mode."
        ]
      },
      {
        "title": "Changed",
        "items": [
          "Swipe actions slide in smoothly behind translucent cards.",
          "The update checker ignores pre-release suffixes when comparing versions."
        ]
      },
      {
        "title": "Fixed",
        "items": [
          "**The vault no longer locks itself while you are using it.** It now locks only when the app (or browser tab) has been in the background for your chosen time, or when it is closed. Before, the unlock session expired silently after the auto-lock time and you only noticed when saving something.",
          "If a session does end, the lock screen now appears immediately with a clear message."
        ]
      }
    ]
  },
  {
    "version": "2.4.0",
    "date": "2026-12-05",
    "summary": "",
    "sections": [
      {
        "title": "Added",
        "items": [
          "**Floating navigation** on the website and in the app, with a centre \"+\" button; it hides while scrolling or typing.",
          "**Archive**: hide entries from daily views without deleting them. Archived entries are excluded from 2FA, security checks and Autofill, and can be restored any time.",
          "**Swipe actions**: swipe a card right to archive, left to move to Trash, with Undo. Turn them on or off (and choose which actions) in Settings.",
          "Archive screen on the website and in the app."
        ]
      },
      {
        "title": "Changed",
        "items": [
          "Update downloads are checked for completeness and an already-downloaded update is reused instead of downloading again on every launch."
        ]
      },
      {
        "title": "Security",
        "items": [
          "The APK download route now only serves the latest published release."
        ]
      },
      {
        "title": "Fixed",
        "items": [
          "Opening \"Add\" from the Trash page on the website no longer treats \"trash\" as a site name."
        ]
      }
    ]
  }
];
