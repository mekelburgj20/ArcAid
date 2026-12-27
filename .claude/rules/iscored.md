---
paths:
  - "src/engine/IScored*.ts"
  - "src/engine/ScoreSyncPoller.ts"
  - "src/engine/TournamentEngine.ts"
  - "src/engine/TimeoutManager.ts"
  - "src/engine/gameCreation.ts"
  - "src/engine/Scheduler.ts"
  - "src/services/IScored*.ts"
  - "src/utils/iscored*.ts"
---
# iScored integration, session registry, snapshots, cleanup — rules

Loads when you touch the iScored clients, sync poller, tournament engine/cleanup, or iScored credentials. Cross-cutting invariants live in the root CLAUDE.md; this file is the detail for this domain.

## API vs Playwright
- **`IScoredApiClient` (HTTP, fast) is the default for score read/write.** `IScoredClient` (Playwright) is required for game management (hide/create/delete) and is the fallback when the API can't satisfy a call. `ISCORED_API_ENABLED` gates the path.
- **`ScoreSyncPoller` runs continuous background sync** (default 10s tick) with pause/resume during maintenance. Settings hot-reload through `SettingsService`.

## Session registry
- **Every Playwright iScored mutation goes through `IScoredSessionRegistry.withSession(creds, fn)`** (singleton, `src/engine/IScoredSessionRegistry.ts`). Calls for the same iScored account chain serially, one `fn` at a time per account; the client is held across calls within a 1.5s idle TTL so cron-fire batches reuse one Playwright login. (v2.10.0, ADR 0012)
- **`new IScoredClient(...)` is allowed only inside the registry's `acquireClient`.** Every other call site (TournamentEngine, TimeoutManager, gameCreation, IScoredSubmitSync, the four rooms.ts admin endpoints, the four Discord commands, the admin backup endpoint) acquires sessions via the registry. Per-call clients caused dropdown-state-flip contention (rtx_pinball Wed 22:00 fire): `IScoredClient.deleteGame` short-circuited with `Game '<name>' not found in dropdown. Skipping delete.` and the local DB went HIDDEN while iScored kept the entry.
- **A non-production copy opens no session (X4):** `withSession` throws `OutboundBlockedError` before `fn` runs (a failed login to its caller), and `syncScoreToIScored` / every `IScoredApiClient` write is refused; reads stay open. Rules in `discord.md` ("Non-production copies").
- **`deleteGame` returns `Promise<boolean>`.** `false` = dropdown short-circuit (entity not found), `true` = completed delete. Callers (`runCleanup`, `deleteGameCompletely`, the rooms.ts admin endpoints) branch on the result and log accurately.

## Board creation on activation
- **The web Activate button and the web win pick never wait on iScored (v2.238.1, F10).** They commit `activateGame` with no `iscored_id`, answer, then call `createIScoredBoardAfterActivation` (`src/engine/iscoredBoardAfterActivation.ts`): build, `UPDATE games SET iscored_id = ? WHERE id = ? AND iscored_id IS NULL`, reorder. A failure is an `iscored_board_failed` problem row naming Game States -> Create on iScored, never a refusal. Building inside the request outran Cloudflare's 100 s cut (HTTP 524) and refused the activation on any iScored error (ProBros 2026-11-10). Discord `/activate-game` / `/pick-game` still build first (Discord defers up to 15 min).
- **An empty lineup is zero games, not an error.** `navigateToLineup` waits for rows before the visible check (an empty `<ul>` is never "visible"), and accepts "empty" only when `getGameNames` confirms it (`isConfirmedEmptyGameList`); `createGame` picks its new row by name when the ID-diff finds several (`pickCreatedGameRow`).
- **Every new board entry goes through `createIScoredGame`** (`src/engine/iscoredGameCreate.ts`, F1), never `client.createGame` directly (snapshot restore excepted). It reuses an open same-name entry only when Arcaid made it (`iscored_created_games`, written only with ids `createGame` returned), no other `games` row of any status holds it, and either it was made for this same game or it is over 10 minutes old, has no other tag and no scores. Anything else gets a new entry: an adopted entry is later locked and deleted, so an entry made by hand or by a group sharing the board is never adopted. Repairing a dead link (`recreate` with an old id) is always new.
- **`IScoredClient.createGame` never presses Create twice blind:** once it was pressed, a retry reloads the board and looks first, and stops when the board cannot tell.

## Notification-gated polling
- **Each tick fetches iScored's static `/notifications/rooms/room_<roomID>.txt` per account;** the expensive `getAllScores` fires only when the body changed or the 10 min backstop elapsed. `IScoredNotificationGate` owns the cache + decision. (v2.10.0; reason: 500K queries/month vs ~10 real scores, iScored asked 2026-04-29.)
- **roomID is auto-discovered** from the public `roomCommands.php?c=getRoomInfo&user=<slug>` endpoint at first poll (undocumented, not under `/api/`, used by iScored's own iframe). `ISCORED_ROOM_ID` env overrides for the env-fallback account only. Discovery failure = one-time WARN + backstop-only polling for that account.
- **Backstop interval** is `ISCORED_API_POLL_BACKSTOP_MS` (default 600000).

## Room snapshots
- **iScored has no undo, so every destructive path snapshots the room first.** `IScoredSnapshotService.captureBeforeMutation(client, creds, reason, roomIds)` is called INSIDE the existing `withSession` callback (reuses the session) at `runMaintenanceInternal`, standalone `runCleanup`, `deleteGameCompletely`, `unpinGameFromScoreboard`, both admin game deletes and the reconcile POST. (v2.117.0)
- **Add the hook to any new path that calls `deleteGame`.** Lock/hide toggles are reversible and deliberately unhooked.
- **Capture never throws into the caller** (ERROR log, mutation proceeds) and is debounced per account (`creds.username` lowercased, 10 min default) so a multi-tournament cron wave writes one file.
- **Snapshot = `data/iscored-snapshots/<gameroom>/<ts>.json`:** games with hidden/locked/tags via `getGamesOnIScored()` + scores via the public `getAllScores` (shared normaliser `normalizeIScoredScoreResponse` in `src/utils/iscoredScores.ts`); no photos/styles/score ids.
- **Schedule and UI:** nightly 04:00 sweep + 30-day prune in `Scheduler.startIScoredSnapshotCron`; super-admin list/snapshot-now/download/delete/restore on `/admin/backups`.
- **Restore recreates only games MISSING on iScored** (name-matched, apostrophes stripped), replays per-player bests while the game is open, then applies hidden/locked, and re-links `games.iscored_id` old to new. Dates and ids are not preservable (the API accepts name+score only).
- **Under vitest the capture is inert unless the test calls `setRootForTests`** — otherwise unrelated maintenance tests reach the real iScored API with `.env` creds.
- **Settings:** `ISCORED_SNAPSHOTS_ENABLED` (default on) / `ISCORED_SNAPSHOT_DEBOUNCE_MS` / `ISCORED_SNAPSHOT_RETENTION_DAYS` — env or global settings, no UI.

## Per-room delete kill-switch
- **`ISCORED_ALLOW_DELETE='false'` in `game_room_settings` means NO code path may `deleteGame` on iScored for that room.** `iscoredDeletesAllowed(roomId)` in `src/utils/iscoredCreds.ts` is checked BEFORE any session is acquired, at all seven `deleteGame` call sites: cleanup archives locally only; deleteGameCompletely/unpin/admin removes report `iscoredStatus:'skipped'`; sync-iscored `delete` + Reconcile POST return 409. (v2.120.0)
- **Lock/hide/create/submit/reorder are unaffected.**
- **Cleanup rule `never`** is the same per tournament: `runCleanup` archives locally and deletes nothing, whatever rule its caller passes, and Reconcile keeps those games.
- **An entry another ACTIVE, QUEUED or SCHEDULED game uses is never deleted (F15):** every `deleteGame` caller checks `iscoredEntryInUse(iscoredId, gameId)` too. Cleanup archives locally, the removals report `iscoredStatus:'shared'`, the Game States `delete` action returns 409.
- **Any new `deleteGame` caller must check it** (and add the snapshot hook). It exists because rooms can bridge to an iScored board they don't own (rtx_pinball -> the RTX group's `RTX_Pinball` room, 2026-08-20); their historical boards must survive Arcaid's cleanup rules.

## Deactivate vs. Delete
Two distinct admin actions on an ACTIVE game, both on the Tournaments admin page.
- **Deactivate** — `TournamentEngine.deactivateGame()` and `processSlotMaintenance()` (cron rotation). End-of-round semantics:
  1. `finalSyncScoresForGame()` pulls iScored scores into `submissions` + `score_history` so anything between the last poll cycle and now is captured.
  2. `setGameStatus({ locked: true })` on iScored (skipped as `'shared'` when another ACTIVE row owns the same `iscored_id`, as `'open'` when the room's `ISCORED_LOCK_ON_COMPLETE` is `'false'`: `iscoredLocksOnComplete`; the poller then ignores that game, so play after the finish never changes a finished round).
  3. Mark COMPLETED. `iscored_id` is intentionally KEPT non-NULL so `runCleanup` can still delete the board.
- **`runCleanup` selects EVERY `COMPLETED` game with `round_no IS NULL`** (v2.155.6). A row with no `iscored_id` (room had iScored off when it activated) archives locally straight away; a row with one goes through the delete / kill-switch / shared-session paths; no iScored session is opened when nothing remote needs deleting. Do not re-add `AND iscored_id IS NOT NULL` (native-only rooms never archived; RTX Daily Grind, 2026-09-09).
- **Event rounds are never cleanup candidates** (the event clock owns them); `isDynastyBlocked` accepts an ARCHIVED previous slot for the same reason. Archiving NULLs the purged photo's url on `submissions` and `global_scores` too.
- **Discord `/run-cleanup force:true`** runs a `scheduled`-mode tournament's pass on demand (it otherwise fires only on its cron).
- **Delete** — `TournamentEngine.deleteGameCompletely()` at `DELETE /api/rooms/:roomId/games/:id`. Destructive variant for "wrong game in wrong tournament":
  1. Final sync (same as above).
  2. `deleteGame()` on iScored (also `'shared'`-guarded).
  3. Orphan local scores: `UPDATE submissions/score_history SET game_id = NULL` and `global_scores SET origin_game_id = NULL` (ADR 0005).
  4. `DELETE FROM games`.
  Score records are kept (personal history preserved); the games row and its leaderboard are gone.

## Poller dedup
- **The duplicate-DM bug (WHO dunnit / rtx_pinball, 2026-04-27) is killed by the SyncPoller's `ORDER BY`** (status pref then `created_at DESC`, see `ScoreSyncPoller.pollOneAccount`): even when legacy rows share an `iscored_id`, the poller picks the ACTIVE one and matches the existing `submissions` row by id.
- **A sync raises a `submissions` score, never lowers it (F13, v2.299.2).** Both readers, `pollOneAccount` and `finalSyncScoresForGame`, upsert with `WHERE excluded.score > submissions.score` and skip the entry (no `score_history` row, no lobby hook) when `changes` is 0. Never rely on the map read before the loop: a payload can hold two entries for one player (a repeated name, or two aliased names), and the close crowns its winner from `submissions` right after the final sync.
- **A Sanctioned card takes nothing from iScored (W147, owner 2026-12-26):** `pollOneAccount`, `finalSyncScoresForGame` and the close's empty-board winner fallback ask `checkSanctionedTypedSubmission` and skip the game, no tombstone, asked again every sync, so an OPEN card takes the scores once the tournament is not Sanctioned. `games.iscored_scores_refused` (migration 276, set by `TournamentService.update`) keeps a card that finished while Sanctioned as it was.
- **`finalSyncScoresForGame` is shared by Deactivate and Delete;** it never fires `LobbyFeedGenerator.onScoreSubmitted` (data capture only, no live events).
