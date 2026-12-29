# Steam Card Farmer

[English](README.md) · [Русский](README.ru.md)

A local Steam trading-card farmer with a Raycast-style liquid-glass window.
Sign in with a QR code (no password), the game queue comes from your badges
page, games farm one at a time (parallel farming kills drops), and your
account stays invisible. No Steam client window, no games installed.
Your PC just has to stay on while farming.

![Steam Card Farmer window](docs/screenshot-en.png)

## Why not ASF?

[ArchiSteamFarm](https://github.com/JustArchiNET/ArchiSteamFarm) is great
and mature, but it is a config-file tool. This one is the opposite bet:

- **QR sign-in, no password** — scan with the Steam mobile app, done.
  The session token is encrypted with Windows DPAPI.
- **Liquid-glass window** in the spirit of Raycast: current game, a live
  timer with a progress hairline to the next card, the queue, one button.
- **Multiple accounts** farming in parallel, like ASF bots, with a glass
  account switcher in the window.
- **Auto-update** from GitHub Releases — install once, updates arrive
  by themselves and never interrupt farming silently.
- **English / Russian** UI, picked from your system language, switchable
  in the footer.
- **Light in the background**: closing the window destroys it completely,
  only the farming core stays in the tray at ~0% CPU.

## Install (Windows)

Download `SteamCardFarmer-Setup-<version>.exe` from the latest
[release](https://github.com/midicowbell/steam-card-farmer/releases) and run
it: one click, no admin rights, shortcut included. After that the app
updates itself: it checks for new releases on launch and every few hours,
downloads in the background and shows a banner in the window —
"Update available · Restart". Farming is never interrupted silently;
the update installs on the button or on a normal quit. Accounts and
tokens survive updates.

A portable `SteamCardFarmer-<version>.exe` is in the same release if you
prefer no install; it does not auto-update.

The app is **not code-signed**, so Chrome may flag the download as
dangerous (Downloads → Keep) and Windows SmartScreen may warn on first
launch ("More info" → "Run anyway"). That is expected for a free
open-source build; the source is right here if you want to check or
build it yourself.

First launch shows a QR code in the window: scan it with the Steam mobile
app (Steam Guard → scan QR) and confirm. Your password never enters the
app. Session tokens are stored DPAPI-encrypted in `%APPDATA%`, bound to
your Windows user; if encryption is unavailable the app says so in the
window instead of pretending.

## What the window does

- Current game with cover art, elapsed timer and an estimate for the
  next card (~30 min from game start or the last drop), as a progress
  hairline under the header.
- Queue with covers: games and cards remaining, rough time to finish.
- Multiple accounts: "+ Add account" (QR sign-in), each farms in
  parallel; remove via the × on its pill or "Sign out" in the footer.
- Farm/Stop, collapsible log, autostart with Windows, tray with
  per-account status, Windows notifications on card drops and when
  the queue is done.
- If you launch a game on the same account yourself, farming pauses
  and resumes when you quit — your game is never kicked.

## Alternative: Docker / CLI

The same core runs headless (single account). With Docker Desktop:

```
docker pull ghcr.io/midicowbell/steam-card-farmer:latest
docker run -it --name steam-card-farmer -v ${PWD}/data:/app/data ghcr.io/midicowbell/steam-card-farmer:latest
```

First launch prints a QR code in the terminal (also saved as
`data/qr-login.png` if your console cannot show it). Stop with `Ctrl+C`;
the token in `data/` persists across runs. CLI language follows
`LANG`/`LANGUAGE` (`ru*` → Russian, otherwise English).

Without Docker you need Node.js 20+: `npm install && npm start`
(or double-click `start.bat` on Windows).

```
npm run list                    show the game queue and exit
npm run logout                  delete the saved token (QR sign-in again)
node src/index.js --appid 570   farm one specific game
node src/index.js --interval 10 check for drops every 10 minutes
FARM_BLACKLIST=570,730          AppIDs to skip
```

## How it works

- `src/farmer.js` — the core: `steam-user` connection,
  `gamesPlayed(appid)` tells Steam a game is running; check/advance
  loop, state and log events for the UI.
- `src/auth.js` — QR sign-in via `steam-session`, yields a refresh token.
- `src/badges.js` — parses the badges page (`/my/badges`) into the queue.
- `src/i18n.js` — English/Russian strings for the app and the core log.
- `electron/` — Raycast-style window, tray, notifications, DPAPI token
  storage, auto-update via `electron-updater`.

## Development

```
npm install
npm test          # badge parser, core on a fake Steam client, i18n, storage
npm run app       # run the Electron window from source
npm run dist:win  # build installer + portable exe into dist/
```

Releases with auto-update are published by pushing a `v<version>` tag:
GitHub Actions builds and uploads them to Releases.

## Safety and limits

- In the Electron app tokens are DPAPI-encrypted and bound to your
  Windows user. In CLI/Docker mode `data/session.json` is your logged-in
  Steam session in plain text: never share the `data/` folder and never
  commit it.
- Multiple accounts exist only in the Electron app; CLI/Docker stay
  single-account.
- Accounts with restricted drops (cards start dropping only after a few
  hours in a game) farm in plain order for now, without ASF-style
  batch playtime bumping.
- Limited accounts and Family Sharing do not drop cards.

## Disclaimer

This project is not affiliated with Valve or Steam. Automation of this
kind may formally conflict with Steam's rules; ASF has been used widely
for years, but Valve gives no guarantees. Use at your own risk, and do
not farm in-game items — that is definitely against the rules.

## License

[MIT](LICENSE)
