# Smile Media Streamer for Android

A native Android app (Java, no third-party libraries, Android 7+) that connects to the PC running Smile Media Streamer. Like the desktop app, it shows the server's own UI (`public/`), so every library, player and settings feature works the same. On top of that it adds what a phone needs:

| Feature | Where |
|---|---|
| First-run screen to pick the PC (address, or the `svv://connect?server=…` link on the `/android` page) | `MainActivity.showSetup` |
| Back button steps back like Esc on the desktop (dialog → player → details → library) | `MainActivity.onBackPressed` → `window.__androidBack` (`public/android.js`) |
| Fullscreen in landscape, immersive | `Chrome.onShowCustomView` |
| Media notification, lock-screen and headset/Bluetooth controls, background playback | `PlaybackService` ↔ `window.__androidMedia` |
| Picture-in-picture when you leave the app while a video plays (the phone's mini player) | `onUserLeaveHint`, `window.__androidPip` |
| Screen stays on while playing | `Bridge.keepScreenOn` |
| ⬇ Download and backups saved to Downloads/Smile Media Streamer | `MainActivity.download` |
| Restore from file (file picker) | `Chrome.onShowFileChooser` |
| "Can't reach your PC" screen with Retry / Open Tailscale / Change PC | `MainActivity.showError` |
| App updates from the PC (`/android/version.json`) | `MainActivity.checkUpdate` |
| Wake the PC (Wake-on-LAN) from the "Can't reach your PC" screen or the offline page; home network only | `MainActivity.sendWake`/`wakeAndWait`, `Bridge.saveWake`, `/api/wol` |
| Phone as a remote, casting to TVs: done by the PC through the same web UI (no native code); the app leaves the remote's device list while in the background and not playing | `public/remote.js`, `public/android.js` |
| Share sheet (watch-together invites) and a notification for "Continue … on this phone?" while in the background | `Bridge.share`, `Bridge.notify`, `public/mobile.js` |
| The phone's own player (android.media.MediaPlayer): sound-track choice, more formats; position handed back to the page | `NativePlayerActivity`, `Bridge.playNative`, `window.__androidNativeDone` |
| New-episode alerts while the app is closed: hourly JobScheduler job polling `/api/alerts` with an alerts-only token | `AlertJobService`, `Bridge.setAlerts`, `/api/alert-token` |
| Android TV: LEANBACK launcher + banner, media keys to the player, D-pad spatial navigation and a larger layout (`body.tv-app`) | `MainActivity.isTv`/`mediaKey`, `public/android.js` |
| A tapped notification opens that video | `takeOpenVideo` → `window.__androidOpen` |
| Adopts the desktop app's own preferences (section, sort, volume, Adult blur): on sign-in when they changed, or on request | `adoptDesktopPrefs` (`public/android.js`), `/api/device-prefs` |

The page talks to the app through `window.android` (`MainActivity.Bridge`). The bridge only answers pages from the PC the app is connected to; links to other sites open in the phone's browser.

## How phones get it

The server offers the app at `<address>/android/` (no sign-in needed; only home-network and tailnet devices can reach the server anyway). The first time an Android phone's browser opens the app over Tailscale, a **Get the Android app** card offers it once (`offerApp` in `public/android.js`, using `client` from `/api/status`). Settings → This phone app (inside the app) has Change PC, Check for app update and Open Tailscale.

## Building

    npm run android

This runs `tools/build-android.js`: aapt2 → javac → d8 → zipalign → apksigner, with no Gradle. It writes `apk/SmileVideoViewer.apk` and `apk/version.json`. `apk/` is in `package.json` `build.files`, so the desktop installer serves the app too. The version comes from `package.json` (0.5.0, 2nd build → versionCode 2050002; every rebuild of the same version counts as newer). The versionCode starts at 2,000,000 because the numbers went back from 1.x to 0.x after phones already had 1.4.0 (versionCode 1040019), and Android refuses an update with a lower versionCode, so run `npm run android` before `npm run dist` whenever the version changes, and installed apps will offer the update.

- **SDK:** `android/sdk/` holds the two SDK parts it needs, kept inside the project: `platforms/android-35` and `build-tools/35.0.1`, downloaded from dl.google.com/android/repository under the Android SDK License. Failing that, it uses `ANDROID_HOME`, `ANDROID_SDK_ROOT` or `%LOCALAPPDATA%\Android\Sdk`.
- **JDK:** 17 or newer (`JAVA_HOME`, or `C:\Program Files\Java\jdk-17`).
- **Signing key:** `android/signing/release.keystore` and its password (`signing.json`) are made on the first build. **Back them up and keep them private.** Phones only install updates signed with the same key. If the key is lost, everyone has to uninstall the app and install it again.

Launcher icon: `public/icon-512.png` (copied in at build time). Accent color: `android/res/values/styles.xml` and `ACCENT` in `MainActivity` (keep them in step with `--brand` in `public/branding.css`).
