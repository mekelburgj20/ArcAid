---
paths:
  - "src/services/CabinetFrame*.ts"
  - "src/services/cabinetFrameTypes.ts"
  - "src/utils/cabinetDots.ts"
  - "src/utils/cabinetScreens.ts"
  - "src/services/CabinetMenuBoardService.ts"
  - "src/utils/cabinetMenuBoard.ts"
  - "admin-ui/src/pages/CabinetFrame.tsx"
  - "admin-ui/src/components/cabinetFrame/**"
  - "admin-ui/src/components/WitnessCabinetScreens.tsx"
  - "admin-ui/src/lib/cabinetFrame*.ts"
---
# Cabinet frames (W132) — rules

The Legends Pinball backglass and DMD show pictures arcaid.app draws (ADR 0046, `docs/cabinet-frames-plan.md`); the Witness tile downloads and shows them. Witness devices, routing and attempts are in `witness.md` / `attempts.md`.

## Server (W132.2, v2.289.0, ADR 0046)
- **The data contract is `src/services/cabinetFrameTypes.ts` ≡ `admin-ui/src/lib/cabinetFrameTypes.ts`** (identical below the header; change both). Every string is display-ready; the page formats nothing but layout. Bump `CABINET_FRAME_STYLE_VERSION` when the page's look changes, or old pictures stay.
- **Screens are for the device's CURRENT player** (`WitnessPlaySessionService.playingAs`; the preview passes the caller), resolved ONCE in `CabinetFrameService.context` and threaded through every read. Never the pairing account by default.
- **No new queries for what exists:** open cards = `openGamesForDevice` + `orderTileCards`; boards = `LeaderboardService.getForGame`; attempts = `deviceAttemptsLeft`; routed rooms = `ActivityLogService.roomsForDevice`; events = `EventLobbyService.eventIdsForDevice` (shared with the check-in lobby); last score = `WitnessTileService.lastScoreBlock`. Nothing in a screen read writes (never `checkinFromWitness`).
- **Never a raw id in a picture:** board names go through `boardName` (`A PLAYER` when nothing resolves). **No running clock in a picture:** `endsText` is hour-bucketed or a clock time; seconds tick only in the dot lines.
- **Frame id = sha256 over kind, screen, JSON(data), style version; first 32 hex** (`cabinetFrameId`). Ids are validated (`isCabinetFrameId`) before they touch a path.
- **The manifest (`GET /witness/frames`) is flat strings for the tile's naive reader:** no URL, no `"` or `\`; dot text only through `dotsString` / `dotText` (`src/utils/cabinetDots.ts`, the one sanitizer for dots). It writes nothing but render jobs (no last-seen, check-in or clock offset).
- **Pair pictures live in their own store** (`data/cabinet-frames/pair/`): the public `/witness/pair-frames` routes (per-IP `cabinetPairFramesLimiter`, code = `CODE_ALPHABET` x `PAIRING_CODE_LEN` or 400) can never serve a player's picture.
- **`witness_device_players.cabinet_screens` (migration 228) is read only through `parseCabinetScreens`** (`src/utils/cabinetScreens.ts`; NULL = every screen, 10 s; seconds 6..30; unknown keys dropped; `[]` = all off). Player routes: `/api/me/witness-devices/:deviceId/cabinet-screens|cabinet-frames[/<id>.jpg]`, caller must be on the device (404).
- **`CabinetFrameRenderer`:** one shared Chromium (`--disable-dev-shm-usage`, service workers blocked), one render at a time through a de-duplicating queue (cap 200), 20 s budget, idle close 5 min, JPEG q85, temp file + rename, read touches mtime, prune at 7 days / 500 MB. **Inert under vitest** unless a test calls `setForTests({ capture })`.

## The page (W132.3, v2.290.0)
- `/cabinet-frame` (`pages/CabinetFrame.tsx`) is the page the server's headless browser screenshots: standalone, lazy, no layout, no auth, no fetch. It reads `window.__CABINET_FRAME__` (`CabinetFrameInput`), draws screen x kind at exactly 1920x1080 (backglass, `--aw-scale` 0.82) or 1920x1200 (DMD, 1.45) and sets `window.__cabinetFrameReady = true` once the kit stylesheets, the fonts and every image have loaded or failed. The kit's sizes resolve at `:root`, so the page sets the scale on `documentElement`.
- Every string arrives display-ready (names resolved, times formatted in the room's zone): the page lays out and formats nothing, and an empty name reads "A PLAYER", never an id.
- Screens are in `components/cabinetFrame/` (`Backglass.tsx`, `Dmd.tsx`, `shared.tsx`) with the kit's classes and `cabinetFrame.css` (kit tokens only, no hex or rgb; a translucent kit colour is a `color-mix`). The reference is the Display Lab's `frames-src/studio.html`; the renders matched it to under half a percent of pixels. `.cf-root` sets `box-sizing: content-box` and `line-height: normal`, because the lab drew without the site's reset; a `cf-` override of a kit class is written `.cf-root .cf-x`, because the kit stylesheet loads after the bundle and wins a tie.
- No running clocks in a picture (an event shows its start or end as a clock time). The DMD's dot window is an empty framed box at `CABINET_DMD_DOT_RECT`; `pair` has none. A title never ellipsises: `FitTitle` shrinks it to 60%, then wraps (the DMD title to two lines at most, at the largest size that fits). A picture is a still: nothing in it scrolls; only the dot window is live. A `practice` card says PRACTICE in a larger attention chip.
- **The cabinet's window hides part of the DMD panel** (W145, v2.311.1): on a 4KP about 70 px at the top and 75 at the bottom of the 1200 (photo 2026-12-12; rows 68 to 1125 show). `components/cabinetFrame/dmdLayout.ts` holds that window and the header, title and footer positions; anything a player reads stays inside it with `DMD_MARGIN` to spare. Moving the dot window is a server-only change (the cabinet takes the rect from the manifest) plus a style version bump.
- **Every fitted piece registers its fit (`cabinetFrame/fit.ts`) and the page calls `refitAll()` on the final layout before it sets ready.** A fit at mount or on `document.fonts.ready` alone can run before the kit's sizes exist (it did whenever Google Fonts failed in the server's browser) and the wrong picture is then kept under its id. A new fitted part must call `registerFit`. To reproduce a load-order fault, render with requests blocked or delayed (Playwright `page.route`).
- Opened with no frame injected, it shows a sample of each screen with a switcher (`?screen=&kind=`), fed by `lib/cabinetFrameSamples.ts`.
- **The renderer's browser context must block service workers** (`serviceWorkers: 'block'`): `index.html` registers `sw.js`, which caches `/api/catalogue-images/` and would serve a stale picture. `/cabinet-frame` is in `RESERVED_ROOM_SLUGS` and `lib/routeClass.ts` so it is never read as a room.

## The cabinet (W132.4, Arcaid Witness 1.2.0)
- The tile (never the beacon) shows the pictures while it is open: `CabinetScreens` fetches the manifest and the JPEGs into `/tmp/aw-beacon/frames`, decodes off the main thread and hands them to `ScreenOut` (backglass image, DMD dots over the picture); the Arcaid badge until a screen can show. Every step writes one `tile: cabinet screens…` / `tile: cabinet frames…` line to `data/witness.log`: read that first when a cabinet shows only the badge.
- **A screen's two pictures decode in the order `FramePair.h` sets** (backglass, then the DMD when the backglass is not wanted or decoded), covered by `cabinet_test` (build 2 gated the DMD on a result that needed the DMD, so nothing showed).
- libgbm / libEGL / libGLESv2 are loaded at run time (`GfxDyn`), so the beacon never depends on them; `scripts/check-sdl.sh` fails the build on any SDL symbol the cabinet's SDL lacks (the cabinet SDL predates 2.0.10).

## The launcher menu (W132.8, v2.295.0; cabinet 1.3.0)
- `GET /api/witness/menu-board` (device auth, read-only) answers the WHOLE `data/leaderboard.json` the AtGames launcher draws while the tile is highlighted; the cabinet writes it verbatim. The board is the current player's last-played OPEN card (`CabinetMenuBoardService`), or an empty list, never a stale board. Every line goes through `menuBoardJson` (`src/utils/cabinetMenuBoard.ts`): printable ASCII, cut to the launcher's measured widths, never an ellipsis. The launcher re-sorts by score, so one board only, with honest scores. Findings: `docs/cabinet-frames-plan.md` "The launcher menu".

## The player's panel
- `components/WitnessCabinetScreens.tsx`, under each cabinet (not a PC) in Account Settings: a switch per `CABINET_SCREEN_CHOICES` item, seconds per screen (6 to 30), saved by `PUT /api/me/witness-devices/:deviceId/cabinet-screens`, and a preview strip from `GET .../cabinet-frames`. At least one screen stays on. The preview pictures need the player token, so they are fetched as blobs (an `<img>` cannot send a header).
