# Changelog

All notable changes to SSE Vault (web app and Android app) are listed here, newest first.

This file is the **single source of truth** for release notes. Every release's notes
(GitHub release body, in-app update dialog and the in-app **What's new** screen) are
generated from it by `scripts/changelog.mjs`.

How to add a release:

1. Add a new `## [x.y.z] - YYYY-MM-DD` section at the top (use `### Added`, `### Changed`,
   `### Fixed`, `### Security` groups; one bullet per change, written for end users).
2. Bump `expo.version` in `mobile/app.json` (and `mobile/package.json`) to the same `x.y.z`.
3. Run `node scripts/changelog.mjs generate` and commit the generated files.
4. Publish (see `mobile/UPDATE_SYSTEM.md`): OTA update for JS-only changes, APK for native changes.

## [2.6.2] - 2026-12-06

### Added
- Settings → About now also shows which runtime the app was built with and whether instant (over-the-air) updates are active.

### Fixed
- Corrected the release notes of version 2.6.0 shown in What's new.

## [2.6.1] - 2026-12-06

First over-the-air update.

### Added
- Settings → About now shows the app version and whether you are running the built-in bundle or an update delivered over the air.

### Fixed
- Changing the email-alert setting no longer fails after a PIN check (a missing storage key caused an error).

## [2.6.0] - 2026-12-06

First build with instant (over-the-air) updates switched on.

### Added
- The Android app can now receive small improvements and fixes in the background, without installing a new APK.

## [2.5.0] - 2026-12-06

Liquid Glass theme, smoother animations, a safer auto-lock and over-the-air updates.

### Added
- **Liquid Glass theme**: an iOS-style frosted glass look with translucent cards, blurred backgrounds and soft highlights. Pick it under Settings → Theme (web and app).
- **Animated tab changes**: screens now fade and slide when you switch tabs, and the floating navigation bar animates the selected tab.
- **What's new**: after every update the app and website show what changed. You can reopen it any time from Settings (app) or the account menu (web).
- **Over-the-air (OTA) updates** for the Android app: small fixes and improvements can now arrive without installing a new APK.
- Release notes now come from `CHANGELOG.md`, with an optional auto-generated GitHub notes mode.

### Changed
- Swipe actions slide in smoothly behind translucent cards.
- The update checker ignores pre-release suffixes when comparing versions.

### Fixed
- **The vault no longer locks itself while you are using it.** It now locks only when the app (or browser tab) has been in the background for your chosen time, or when it is closed. Before, the unlock session expired silently after the auto-lock time and you only noticed when saving something.
- If a session does end, the lock screen now appears immediately with a clear message.

## [2.4.0] - 2026-12-05

### Added
- **Floating navigation** on the website and in the app, with a centre "+" button; it hides while scrolling or typing.
- **Archive**: hide entries from daily views without deleting them. Archived entries are excluded from 2FA, security checks and Autofill, and can be restored any time.
- **Swipe actions**: swipe a card right to archive, left to move to Trash, with Undo. Turn them on or off (and choose which actions) in Settings.
- Archive screen on the website and in the app.

### Changed
- Update downloads are checked for completeness and an already-downloaded update is reused instead of downloading again on every launch.

### Security
- The APK download route now only serves the latest published release.

### Fixed
- Opening "Add" from the Trash page on the website no longer treats "trash" as a site name.

## [2.3.0] and earlier

See the GitHub releases page for older versions.
