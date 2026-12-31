# TwitchAdBlock

A **uBlock Origin** filter list for Twitch plus a small worker-hook scriptlet, `scriptlets/twitch-adblock.js`, that stops live video ads (preroll/midroll) as well as display ads.

It is built from scratch and tested against live logged-in Twitch in Chromium (2026-12-18).

> **AI disclosure:** This project — code, filter list, tests, and documentation — was written with the help of an AI coding assistant. It has been tested live by the project owner but has not been independently audited. Review the code and use it at your own risk.

## What's in here

| Path | What it is |
| --- | --- |
| `filters/twitch-adblock.txt` | The filter list: network rules, cosmetic rules, and `twitch.tv##+js(twitch-adblock)`. |
| `scriptlets/twitch-adblock.js` | Our worker-hook scriptlet. Declares legacy uBO resource `twitch-adblock.js text/javascript`. |
| `tools/serve.mjs` | Optional localhost server for testing edits locally. Not needed when installing from the GitHub URLs below. |
| `tools/verify.mjs` | Static and synthetic verification using uBO's own parser, the real scriptlet functions and uBO's static network engine. |
| `tools/strip-test.mjs` | Replays every media playlist in a local capture through the real `stripLiveAdPlaylist()` (offline). |
| `tools/capture.mjs` | Raw-CDP Chromium capture tool with `--inject` to test a scriptlet on live Twitch. |
| `tools/player-type-monitor.mjs` | Polls HLS sessions for different `playerType`s (used to compare `site` vs `embed` sessions live). |
| `tools/chrome-path.mjs` | Finds Chrome/Chromium/Edge for the research tools; override with `CHROME_PATH`. |
| `tools/login.mjs`, `tools/probe.mjs` | Visible Chromium login helper for the persistent test profile and an older page probe. |

`evidence/`, `logs/`, `.cache/`, `node_modules/`, `*.har` and `*.log` are gitignored. Captures and browser profiles are **local-only and sensitive**: they contain Twitch tokens/cookies. Never commit or share them.

## Install

Requires desktop **uBlock Origin** (not uBO Lite — Lite cannot load `userResourcesLocation`). Do not run this alongside another Twitch ad blocker or another Twitch ad-blocking userscript.

**No Node.js, npm, or local server is needed to use the filter.** Install directly from GitHub:

1. uBO dashboard → **Filter lists** → **Import…** → paste
   `https://raw.githubusercontent.com/NakedTrashPanda/TAB/main/filters/twitch-adblock.txt` → **Apply changes**.
   (Alternatively paste the contents of `filters/twitch-adblock.txt` into **My filters**.)
2. uBO dashboard → **Settings** → enable **I am an advanced user** → click the cog icon → in the advanced settings box, set this line (the setting name is followed by its value):
   ```
   userResourcesLocation https://raw.githubusercontent.com/NakedTrashPanda/TAB/main/scriptlets/twitch-adblock.js
   ```
3. Disable and re-enable uBlock Origin (or restart the browser). In Firefox, fully restarting uBO after changing `userResourcesLocation` is the reliable way.
4. Reload a live Twitch channel. Open DevTools console (F12). You should see lines like:
   ```
   [TAB] wrapped Twitch worker (98 chars)
   [TAB] clean master: login=<channel> playerType=embed variants=5 len=...
   ```
   `wrapped Twitch worker` proves the worker hook ran. `clean master` proves the ad-free HLS master was fetched and handed to the IVS player.

If you paste the list into My filters instead of importing it, the scriptlet still works as long as uBO can fetch the `userResourcesLocation` URL. If you edit files locally and want uBO to load your working copy instead of GitHub, you can run `node tools/serve.mjs` (Node built-ins only, no `npm install` needed) and point both URLs at `http://127.0.0.1:8787/...`.

## What gets blocked, and how

| Layer | What handles it | Verified on live page? |
| --- | --- | --- |
| Twitch ad decision server (CSAI display/outstream) | `||edge.ads.twitch.tv^$domain=twitch.tv` | Yes: `/ads/format` (`DIRECTORY_BANNER`), `/ads` (`OUTSTREAM_BROWSE_PAGE_VIDEO`) |
| Amazon Ads creatives + pixels | `||amazon-adsystem.com^$3p,domain=twitch.tv` | Yes: `s.amazon-adsystem.com/iui3`/`/iu3`, `aax-us-east.amazon-adsystem.com/x/px/...` |
| Nielsen ad measurement | `||imrworldwide.com^$3p,domain=twitch.tv` | Yes: `*.darnuid.imrworldwide.com`, `secure-sts-prod.imrworldwide.com` |
| Stream display ad (squeezeback) | `##.stream-display-ad__wrapper`, `##[data-test-selector="sda-wrapper"]` + children | Yes |
| Directory banner slot | `##[data-a-target="browse-banner-ad-slot"]` | Yes |
| Front-page headliner ad | `##[data-a-target="frontpage-headliner"][aria-label="Advertisement"]` | Yes (only while it is an ad) |
| "Learn more about this ad" button | `##button[aria-label="Learn more about this ad"]` | Upstream EasyList rule |
| "Disable your adblocker / get Turbo" wall | `##.video-player__overlay .player-overlay-background:has(...)` | Upstream uBO uAssets rule |
| **Live preroll + midroll video ads (SSAI stitched into HLS)** | `twitch.tv##+js(twitch-adblock)` → our worker-hook scriptlet | **Yes** — live A/B session test + headed playback capture (see below) |
| Video ads delivered by CSAI (`edge.ads.twitch.tv` midroll) | Network rules block the ad decision request; no separate scriptlet stub yet | Network requests verified blocked; live CSAI video midroll not re-tested end-to-end |

No promoted/sponsored stream rules were added: signed-out probes of the directory, front page and a live channel showed none, and guessed selectors risk hiding real content.

## How the scriptlet works

Twitch's live player runs its HLS engine inside a dedicated blob Worker (IVS WASM worker), so page-level `fetch`/XHR hooks never see playlists. `scriptlets/twitch-adblock.js` wraps `window.Worker`:

- For blob worker URLs on `*.twitch.tv`, it reads the worker bootstrap synchronously, prepends a self-contained `workerPatch(stripLiveAdPlaylist)` function, and starts the wrapped source from a new blob URL with the original `Worker` options.
- Inside that worker it overrides `self.fetch`:
  1. **Clean master (primary):** when Twitch's IVS player requests `usher.ttvnw.net/api/v2/channel/hls/<login>.m3u8`, the worker requests a PlaybackAccessToken for an `embed` player session, fetches the resulting clean HLS master, and returns it in place of the original response (status/headers/`url` preserved). Twitch creates separate per-player-type playback sessions; in live monitoring, `site` sessions received SSAI breaks while `embed`, `popout`, `mobile` and `autoplay`/`picture-by-picture` sessions stayed ad-free. `embed` still gets the full 5-variant ladder including 1080p60. If the usher/token request fails (e.g. channel went offline → 404), it falls back to the original request.
  2. **Playlist stripper (fallback/safety):** for live media playlists from `*.playlist.ttvnw.net` it removes any server-stitched ad segments left in a playlist, keeping clean playlists untouched and passing VOD/master/ended playlists through:
     - only segments titled `live` outside ad breaks are kept; ad titles (e.g. `Amazon|...`, `DCM|...`, `InnovidAds|...`) are dropped;
     - `live|ads` shape keeps the leading live run and drops the ad tail;
     - `ads|live` shape keeps the trailing live run and renumbers `#EXT-X-MEDIA-SEQUENCE` so the live edge is continuous;
     - ad-only polls return the last known-good clean playlist (or a header-only live playlist if none was seen yet) so the player keeps polling;
     - ad DATERANGEs (`twitch-stitched-ad`, `twitch-maf-ad`, `twitch-ad-quartile`), CUE tags, discontinuities and prefetch hints are dropped; general DATERANGEs (`timestamp`, `twitch-session`, `twitch-trigger`) and `twitch-stream-source="live"` are kept.

No player reloads, backup streams, overlays, or visual UI are used.

## Verification and live-test results

```
npm run verify
```

Runs 34 checks: scriptlet resource header (`twitch-adblock.js text/javascript`), a simulation of uBO's legacy resource parser (a blank line ends a resource, so the scriptlet must stay free of blank lines), JS syntax, test-hook API (`stripLiveAdPlaylist`, `workerPatch`), every filter line parsed by uBO's `AstFilterParser`, `+js(twitch-adblock)` present and legacy third-party trigger/hide-overlay rules absent, 6 synthetic playlist-stripper regression fixtures run through the real scriptlet function, and the list loaded into uBO's real static network engine (`@gorhill/ubo-core`) against a request matrix (ad requests blocked; Twitch pages, GQL, usher, playlist, cloudfront segment and other normal requests allowed).

Offline replay against real captured playlists (captures are not committed; generate one locally with `tools/capture.mjs`):

```
node tools/strip-test.mjs evidence/<capture>.json
```

A local 2026-12-17 TheBurntPeanut SSAI capture contains 142 clean polls, 44 ad+live polls and 146 ad-only polls; all strip without residual ad markers (`failures=0`).

Live test (logged-in Chromium, 2026-12-18; captures and logs are local-only and not committed):

- Headed capture of `https://www.twitch.tv/theburntpeanut` (later auto-followed streamer rerun `theburntpeanut_247`, then `xqc`) with `--inject scriptlets/twitch-adblock.js` ran 600s. The scriptlet wrapped the IVS workers and fetched clean embed masters for every channel. The capture recorded **322 media playlists, 0 ad-bearing**, playback advanced smoothly (a separate 540s run reached `currentTime` 539.5s with zero stall), and channel switches were handled, including a graceful fallback when one channel ended (usher 404).
- Concurrently, `player-type-monitor.mjs` ran `site,site,embed,embed` sessions for 660s on TheBurntPeanut. A real SSAI break hit **both `site` sessions** around 49s (`AD+LIVE` → `ADONLY` → `AD+LIVE` → clean at ~229s), while **both `embed` sessions stayed clean (0 ads)** throughout. The capture was playing TheBurntPeanut during that same break with continuous playback and zero ad requests.
- The automated live playback test injects the scriptlet via CDP (the capture browser has no uBO extension installed). Firefox/uBO injection of the same legacy resource has also been exercised manually; if the scriptlet is updated, reload the resource as described above.

## Caveats

- **Twitch changes are the main risk.** The clean `embed` playback session behavior is observed current behavior, not a contract; Twitch could start stitching ads into every player type. The playlist stripper remains as fallback, but during a break where the source playlist contains ads and no live content, stripping alone cannot create video and the player may wait until live segments return. That is why the clean-master swap is the primary mechanism.
- **Live channels only** for the scriptlet hook. VODs, clips and offline/master-ended playlists pass through unchanged.
- **CSAI video ads:** `edge.ads.twitch.tv` network rules block the decision/display requests. If Twitch still inserts a CSAI midroll through another route, a trusted `prevent-fetch` stub for `edge.ads.twitch.tv/ads` is a possible next addition but is not built yet. Check DevTools Network for `edge.ads.twitch.tv` if you see a non-stitched ad.
- **uBO scriptlet cache:** the filter list refreshes automatically, but `userResourcesLocation` is not an auto-updating filter list. After a new scriptlet version is pushed to GitHub (or if you edit the local file), restart/re-enable uBO (or restart Firefox) so it fetches the updated resource. Keep the GitHub URL (or your local server) reachable at that moment.
- **Legacy resource format:** `scriptlets/twitch-adblock.js` must contain no blank lines after its resource header. uBO's legacy `userResourcesLocation` parser treats a blank line as the end of the resource and would silently truncate the scriptlet. `npm run verify` checks this.
- **Only one Twitch ad blocker at a time.** Conflicts include TTV LOL PRO, Purple AdBlock, TTV-AB, TwitchNoSub (older), 7TV (per upstream), and other Twitch ad-blocking scripts.
- **Allow `usher.ttvnw.net`, `*.playlist.ttvnw.net`, `gql.twitch.tv`:** the filter list leaves usher/playlists/GQL/segments allowed (checked by `npm run verify`). A third-party blocker that breaks those sites will stop the scriptlet from working.
- **Only tested in a US logged-in setup.** Ads and layouts differ by account (Turbo/sub), region and extensions. No mobile support.
- **Sponsored streams** (streamer-read or on-screen promotions) are not blocked.

## Troubleshooting

Open Twitch on the channel tab, press F12 and open the **Console** tab (not Network; worker-side lines may only be in the Browser Console via Ctrl+Shift+J), filter by `[TAB]`, reload a live channel.

- **No `[TAB] wrapped Twitch worker` line** → uBO did not inject the scriptlet. Check in order: `https://raw.githubusercontent.com/NakedTrashPanda/TAB/main/scriptlets/twitch-adblock.js` loads in a browser tab and its first line is `twitch-adblock.js text/javascript`; uBO → Settings → advanced cog shows the line `userResourcesLocation https://raw.githubusercontent.com/NakedTrashPanda/TAB/main/scriptlets/twitch-adblock.js`; you are on desktop uBO (not Lite); uBO was disabled/re-enabled (or Firefox restarted) after saving; the list is imported/enabled and is **Version 2.0.1** containing `twitch.tv##+js(twitch-adblock)` (click Update now on the custom list if it still has an older list); no other Twitch ad blocker or userscript is active. The filter line silently does nothing if the resource cannot be resolved. If you edited the scriptlet file (or run a local server), make sure no blank lines were added and the URL points to your local copy.
- **`wrapped Twitch worker` appears but no `clean master`** → look for `[TAB] clean master failed (...)` right before it. Common causes: channel is offline/ended (usher returns 404; fallback original is expected), or GQL/usher requests are blocked by another extension/network rule. Reload the channel; if the page player itself works, `gql.twitch.tv` and `usher.ttvnw.net` must be reachable.
- **`clean master` appears but ads still play** → check whether the console also shows `[TAB] playlist: in=... -> out=... live=...` (stripper acted) or no playlist lines (all clean). Capture the browser Network HAR and `[TAB]` lines locally; Twitch may have changed session behavior. Do not run another ad blocker alongside this one.
- **Player freezes during a break** → note whether `[TAB] playlist:` lines show `(held last clean)` for a long time; that is the stripper-only fallback waiting for live segments, meaning the clean-master path did not engage for that session. Check for `clean master failed` in the console and whether `playerType=embed` succeeded.

## Development tools

```
# verification (the only command that needs `npm install`, for @gorhill/ubo-core)
npm install
npm run verify

# offline replays / analysis (Node built-ins only; captures are local-sensitive and not committed)
node tools/strip-test.mjs evidence/<capture>.json [--dump <tMs>]
node tools/playlist-timeline.mjs evidence/<capture>.json --all
node tools/playlist-dump.mjs evidence/<capture>.json <tMs> [maxLines]
node tools/hls-report.mjs evidence/<capture>.json

# live headed Chromium capture with scriptlet injected (requires logged-in persistent profile)
node tools/capture.mjs "https://www.twitch.tv/<channel>" 600000 --headed --inject scriptlets/twitch-adblock.js

# compare player-type sessions live (writes evidence/session-monitor.log)
node tools/player-type-monitor.mjs <channelLogin> 600000 site,site,embed,embed
```

`tools/login.mjs` opens the visible persistent Chromium profile once so you can log in; `tools/serve.mjs` (`node tools/serve.mjs`) serves the repo on `127.0.0.1:8787` if you want to test local edits. The research tools auto-detect Playwright Chromium, Chrome or Edge; set `CHROME_PATH` if needed. Kill leftover Chromium processes using `evidence/chromium-profile` before starting a long capture. Captures/logs in `evidence/` contain live tokens and cookies; keep them local and never share `.har`, capture JSON or profile files.

## Credits

- Upstream rules copied unchanged from EasyList and uBlock Origin uAssets are noted inline in the filter list.
- `@gorhill/ubo-core` (GPL-3.0-or-later) is a dev dependency used only by `tools/verify.mjs`.

## License

MIT — see [`LICENSE`](LICENSE).

This project was written with AI assistance; see the AI disclosure at the top of this README.
