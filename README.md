# PEVA Livestream Viewer

Watch Pittsburgh Elite practice livestreams (BoxCast) with a calendar of blocks, scrub/rewind, highlights, offline saves, clip export and casting.

```
web/       The app (installable PWA – works in Chrome, Edge, Safari, iOS, Android)
desktop/   Windows + Mac installers (Electron wrapper around web/, adds built-in Chromecast)
.github/   Workflow that builds both installers
```

## First run
Open **Settings** and enter the stream password. It is checked locally against the same password hash the official page uses, and stored only on your device.

## What it does
- **Watch**: live-now cards for all five courts; month calendar → day → practice block → court. Past blocks play from BoxCast's recording (they are kept for roughly a year).
- **Live**: while you watch, the app keeps a copy on your device (Settings → live capture), so you can scrub back, and it survives closing the app. Joining late? Choose *Catch up from the start* (BoxCast only keeps about the last 3 hours of a live block).
- **Highlights**: ★ Highlight (or `H`) marks the moment; add a note, jump back, export a clip (default 15 s before / 15 s after – change in Settings). Clips and full videos export as MP4 (or raw TS).
- **Save block for offline**: downloads a finished block to the device (quality in Settings; ~3 GB per 2 h at 720p).
- **Saved** tab: everything stored on the device.
- **Shortcuts**: Space/K play · J/L ±10 s · ←/→ ±5 s · `,` `.` frame step · H highlight · `[` `]` speed · M mute · F fullscreen.

## iPhone / iPad
Open the site in **Safari** → Share → **Add to Home Screen**. Installed this way iOS keeps saved video and highlights (plain Safari tabs can be cleared after 7 days of non-use). Safari uses Apple's native player, so AirPlay works; use the ⛶ button for fullscreen. Exporting very large full-block videos can run out of memory on iOS — clips are fine.

## Sharing with other parents
The stream password is **not** stored in this repo. Each person can type it in Settings once, or you can send a private one-tap setup link: `https://<your-site>/#pw=PASSWORD`. The part after `#` never leaves the phone; the app stores it and removes it from the address bar. Only send it to people who already have the PEVA password.

## Run / install the web app
`web/` is static. Serve it from `http://localhost` for testing (`python -m http.server 5173 --directory web`) or host it on any HTTPS static host (GitHub Pages, Netlify, …). In Chrome/Edge use *Install app*; on iPhone/iPad Safari use *Share → Add to Home Screen*. Hosting it on HTTPS is what makes it installable on phones.

## Casting
| Where | Chromecast | AirPlay |
|---|---|---|
| Chrome / Edge (web app) | ✓ Cast button (Google Cast) | – |
| Safari / iOS / iPadOS (web app) | – | ✓ AirPlay button |
| Windows / Mac installer | ✓ Cast button (built-in discovery) | – (use the Safari web app) |

Casting hands the TV the online BoxCast stream, so it needs the block to be live or recorded online. Blocks that exist only on your device can't be cast; use *Cast tab* in Chrome's menu for those.

## Desktop installers
Needs Node 20+.
```
cd desktop
npm install
npm run dist        # Windows: dist/*.exe   macOS: dist/*.dmg (must be built on a Mac)
```
Or let GitHub build them: the **Build desktop installers** workflow runs on every change to `web/` or `desktop/`, builds the Windows `.exe` and universal macOS `.dmg`, and publishes them to one rolling release. These links never change and need no sign-in:

- Windows: https://github.com/jamescneville/peva-livestream-viewer/releases/latest/download/PEVA-Livestream-Viewer-windows.exe
- Mac: https://github.com/jamescneville/peva-livestream-viewer/releases/latest/download/PEVA-Livestream-Viewer-mac.dmg
Installers are **unsigned**: Windows SmartScreen shows "More info → Run anyway", and on macOS right-click the app → Open the first time. Signing needs a paid certificate/Apple Developer account.
