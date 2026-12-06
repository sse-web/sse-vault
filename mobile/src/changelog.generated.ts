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

export const LATEST_VERSION = "2.6.2";

export const CHANGELOG: ChangelogEntry[] = [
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
