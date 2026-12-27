---
paths:
  - "src/engine/TournamentEngine.ts"
  - "src/engine/Scheduler.ts"
  - "src/engine/TimeoutManager.ts"
  - "src/services/Tournament*.ts"
  - "src/services/PickQueue*.ts"
  - "src/services/GameCooldown*.ts"
  - "src/services/PickAlert*.ts"
  - "src/services/PickAccountLink*.ts"
  - "src/services/QueueLow*.ts"
  - "src/services/Ranking*.ts"
  - "src/services/RoomStatsService.ts"
  - "src/services/Dashboard*.ts"
  - "src/services/MaintenanceRun*.ts"
  - "src/services/OpsAlert*.ts"
  - "src/services/GameRoom*.ts"
  - "src/services/JoinRequest*.ts"
  - "src/services/RoomAccess*.ts"
  - "src/services/RoomMembership*.ts"
  - "src/services/RoomRoster*.ts"
  - "src/services/RotationAudit*.ts"
  - "src/services/CardOrder*.ts"
  - "src/utils/roomTimezone.ts"
  - "src/utils/queueOrder.ts"
  - "src/utils/cronUtils.ts"
  - "src/utils/discordRoomFilter.ts"
  - "src/utils/discordWriteTarget.ts"
  - "src/api/ogMeta.ts"
  - "admin-ui/src/components/TournamentForm.tsx"
  - "admin-ui/src/components/RotationLogPanel.tsx"
  - "admin-ui/src/components/ShareButton.tsx"
  - "admin-ui/src/components/RoomMessage*.tsx"
  - "admin-ui/src/hooks/useRoomMessage.ts"
  - "admin-ui/src/lib/timezone.ts"
  - "admin-ui/src/hooks/useRoomTimezone.ts"
---
# Rooms, membership, rotation engine, pick queue, rankings, ops — rules

Loads when you touch room membership/join policy, the tournament rotation engine, the pick queue, ranking groups, room timezone, or ops/health endpoints. Cross-cutting invariants live in the root CLAUDE.md; this file is the detail for this domain.

## Membership, privacy, join policy
- **Login is mandatory for web score submissions** (v2.79.0). The per-room `REQUIRE_DISCORD_LOGIN` setting and `conditionalRequireDiscordUser` middleware are retired (migration 138 deleted stored rows; `OrphanService` deleted; existing `orphaned_at` rows and every `orphaned_at IS NULL` filter stay untouched). Comments/tips need a login since v2.86.0 (`requireLinkedUser`), never room membership (`comments.md`).
- **Three orthogonal room settings:** `ROOM_LISTED`, `JOIN_POLICY`, `AUTO_APPROVE_GUILD_MEMBERS`.
  - `ROOM_LISTED` (default on): `'false'` drops the room from `GET /api/rooms` only; direct URL, portal and member `/api/me/rooms` visibility are unaffected. **It is the ONE listing switch** (v2.203.1): `game_rooms.is_public` mirrors it, written by the settings save, room create and the super-admin edit through `GameRoomService`. A writer that sets one without the other is the arcaid_witness_demo "toggle on, room hidden" bug reborn.
  - `AUTO_APPROVE_GUILD_MEMBERS`: approval rooms auto-approve join requests from linked-guild members via `JoinRequestService.tryAutoApprove` — identity-link-aware, bot-side `isMemberOfGuild` check, any uncertainty degrades to the manual queue, never auto-deny; audit row `resolved_by='auto:guild'`.
- **A Global read narrowed to one room (`?scope=<roomId>`) mounts `boardScopeGate`** (v2.313.1): it is outside `/rooms/:roomId`, so `roomVisibilityGate` never sees it, and a room scope includes scores kept off Global. The page sends the viewer's token for any room scope.
- **`JOIN_POLICY` has three values** (v2.213.0): `open` · `approval` (invisible to non-members; join through the admin queue) · `discord_role` ("open to view, Discord role to join").
  - `discord_role` VIEWS exactly like `open`: every view/listing reader (`roomVisibilityGate`, `canJoinRoomChannel`, OG meta, the public room list, the lobby feed gate, `RoomRosterService`'s mode) tests `=== 'approval'` only — keep it that way.
  - Joining reads `DISCORD_JOIN_ROLE_IDS` (`game_room_settings`, JSON array, parsed only by `parseJoinRoleIds`). `JoinRequestService.joinByDiscordRole` resolves the user's Discord id through the identity links (none → `DISCORD_LINK_REQUIRED`), asks `DiscordClient.getMemberRoleIds` (null = UNKNOWN): role held → member; fetched without one → `ROLE_REQUIRED` with role names; unknown → a pending `join_requests` row (never an auto-deny).
  - On an `approval` room with `AUTO_APPROVE_GUILD_MEMBERS='true'` a non-empty role list narrows `tryAutoApprove` to role holders.
  - `discordRoomFilter.ts` / `discordWriteTarget.ts` exclude `approval` only, so a role room stays Discord-reachable.
- **Writes need membership outside `open` rooms.** `RoomAccessService.checkMayWrite(roomId, userId, token?)` is the ONE gate (403 `JOIN_REQUIRED`), called before any write by the three web submit routes, web `/pick-game`, and Discord `/submit-score` + `/pick-game`. A new manual write path in a room needs the call too (comments/tips need a login but no membership; a NULL room is never gated).
- **The public room list's `activeTables` (G35b, v2.279.0; rounds G35d, v2.283.0):** `GET /api/rooms` gives each listed room up to 3 tables (`{gameId, name, imageUrl, leaderName, topScore}`) from `RoomActiveTablesService.forRooms`, ONE batch for the whole list: the room board's own live cards (`LeaderboardService.getLiveCards`, the board's card read, live event rounds included), newest score first (`getLastScoreTimes`: a rotation board's run window, a round's own round-board rows) then no-score boards in board order, the #1 from `getRunSummaries` (a round's from its round board via `getEventRoundOverlays`, so `witness_flag_mode = 'prevent'` ranks as the standings do, and only for the rounds picked; label `display_name ?? iscored_username` resolved at read, never an id), art from `GameArtService`; `[]` for an `approval` room, like its counts. Never a second card or ranking query.
- **`GET /api/rooms` is cached whole for 30 seconds** (G35d, `ROOM_LIST_CACHE_MS` in `global.ts`; one module-level answer, concurrent requests share one build, a failed build is not kept, no other invalidation, so a listing change shows within 30 s). It is safe only because the route is unauthenticated and its answer is the same for every caller: **never add a per-viewer field to it while it is cached.** Route tests clear it in `beforeEach` (`__clearRoomListCache`).

## Deleting a room
- **Two doors, one teardown: `GameRoomService.delete`.** Super admin: `DELETE /api/admin/rooms/:roomId`. Room OWNER (`game_room_admins.role = 'owner'`) or super admin: `DELETE /api/rooms/:roomId/admin/room` with `{confirm: <slug>}`, from Room Settings → Danger zone. A co-admin or password admin is 403 `OWNER_REQUIRED`; a suspended room is held by `roomVisibilityGate` (403 `ROOM_SUSPENDED`). The owner route reloads the `Scheduler`, writes `audit_log` `room.delete` and marks the activity store written (the room's activity log goes with it). iScored boards are never touched.

## Room timezone
- **Room default timezone** (v2.164.0). `game_room_settings.ROOM_TIMEZONE` (Room Settings → Game Room) is the zone every admin time control DEFAULTS to and is labelled with; a saved tournament's own `cadence.timezone` / cleanup `rule.timezone` stays the override.
- **`src/utils/roomTimezone.ts` is the ONE precedence chain** (`resolveTimezone`: object zone → `ROOM_TIMEZONE` → `BOT_TIMEZONE` → `America/Chicago`). Never hand-copy `process.env.BOT_TIMEZONE || 'America/Chicago'` at a site that interprets a tournament time; batch `roomTimezonesFor` inside loops (`s24-efficiency.test.ts` counts the queries).
- Housekeeping crons (backups, prunes, the per-minute tickers) deliberately stay on the server zone.
- FE mirror: `admin-ui/src/lib/timezone.ts` + `hooks/useRoomTimezone.ts` (`defaultFormStateFor(tz)` seeds the create form; `parseCadence`/`tournamentToFormState` take the room zone as their fallback; `formatInZone` renders Game States / Rotation Log stamps in the room zone with `zoneLabel`). No migration, no backfill: an unset room behaves exactly as before.

## Rotation Log
- **Rows store RAW player ids; names resolve at READ** (v2.157.1). `rotation_events.actor` (`player:<id>` / `admin:<id>`), `queue_owner` and the id-bearing `details` keys are snowflakes on purpose (identity-stable, same doctrine as `leaderboard_cache`). `RotationAuditService.list` resolves every id the page mentions into a `names` map (display_name → username → earliest alias, batched) and `RotationLogPanel` renders through `nameOf`/`actorLabel`, falling back to the raw id.
- **A new `details` key that holds a player id must be added to `IDENTITY_DETAIL_KEYS`** or it renders as a snowflake — don't fix it by baking a label into the row instead.

## Pick queue
- **Game queue:** explicit `queue_order` column, per player per tournament, **newest-first** (owner ruling 2026-08-27, v2.143.0): `queueGame` inserts at position 1 and shifts the player's other rows down. Every queue path routes through it, so web/Discord/admin-on-behalf agree.
- **Capped at `PICK_QUEUE_MAX`** (`src/services/PickQueueService.ts`, 30) — import it, never hardcode the number; the FE gets it as `queueMax` on `/pick-status` and the admin on-behalf queue responses.
- **Queue hold model** (v2.126.0): a queued pick inside its cooldown when the engine reaches it is **stamped `games.queue_held_at`, never deleted** (both walkers — `TournamentEngine.nextEligibleQueuedFor` and the extra-slot fill loop in `runMaintenanceWork`). A held pick activates the instant its cooldown clears.
- **`src/utils/queueOrder.ts`'s `queueOrderSql(alias?)` / `QUEUE_ORDER_SQL` is the ONE ordering fragment:** held rows first (oldest hold wins), then `queue_order ASC` (NULLs first, which is how `[Pending Pick]` placeholders keep their front position), then `rowid`. **Every reader must import it** (`/pick-status`, `getPlayerQueue`, `/view-queue`, the admin on-behalf queue, `PickAlertService`, both walkers). A hand-copied `ORDER BY queue_order ASC, rowid ASC` is a bug: the page would show one order and the engine consume another.
- **A row that leaves the queue is written with `QUEUE_LEAVE_SET_SQL`** (`queueOrder.ts`): `queue_order`, `queue_held_at`, `queue_wait_chosen` and `cooldown_override_granted_at` all go. `PUT /queue/reorder` renumbers UNHELD rows only.
- **Queueing a game in cooldown (A6, migration 268).** It works in every tournament with a player queue: `PickQueueService.queueAndWait` puts the row in already held, with `queue_wait_chosen = 1`, and never touches the player's open pick. Without the player's choice (`onCooldown` on `/pick-game`) the answer is still the refusal, code `COOLDOWN`. Such a row is not an answer to a pick prompt (`hasReadyPick`) and does not light the Picks badge. Every reader that shows queue rows gets its hold facts from `withHoldFacts`.
- **"Allow once" (A6): `CooldownOverrideService` is the only writer of `cooldown_override_requests` and of the exception, `games.cooldown_override_granted_at`.** Asking and allowing exist only while `tournaments.cooldown_overrides_enabled` is 1 (the host's switch, off by default, form field "Cooldown exceptions").
  - **Every path that starts a queued game asks `TournamentEngine.isQueuedRowEligible(row)`, never `isGameEligible` directly:** that is where an exception counts. It lifts the cooldown only; a live run of the same game still blocks. A new path that promotes a queued row uses it, `QUEUE_LEAVE_SET_SQL` and `usedExceptionDetail` (the rotation log says an exception was used).
  - An exception plays at the player's next turn; `startGrantedPick` starts it at once only when the player holds an open pick and a slot is free. It never changes a live round.
  - One pending request per pick (a partial unique index), two per player per tournament. A no holds for that cooldown. The first answer wins through `UPDATE ... WHERE status = 'pending'`; the second admin is told who decided.
  - `settle()` closes what is no longer needed (pick left the queue, cooldown over, 7 days, tournament ended, switch off), every minute from the Scheduler and at once after a tournament is saved. A paused tournament keeps its requests but takes no new ones. Turning the switch off does not take back an exception already given.
  - Admins: Room Admin → Pick exceptions (`/:slug/admin/pick-exceptions`), Game States, the on-behalf queue, and the Discord post (`discord.md`).
- **Cooldown is the exact game only (A8, owner 2026-12-26; A51.2).** Pro, Premium, LE, Deluxe and Remake are each their own game: never match on a name prefix. `runCountsForGame` (`GameCooldownService.ts`) is the ONE rule: a run linked to the same catalogue game counts under any name; one linked to another counts only while LIVE under the same name; with either side unlinked the names must be equal, so an old unlinked "Twilight Zone (VPW)" is not Twilight Zone's cooldown. Every site uses it (`isGameEligible`, `cooldownDaysRemaining`, the Picks list and its highs, both auto-picks through `withoutGamesInCooldown`, a denied exception). The queue duplicate guard keeps its own same-name check. The walkers and `PickAlertService` pass the queued row's link. The active-twin guard (`findActiveTwin`, `activateGame`) stays NAME-keyed on purpose: two live games of one name in one tournament would make name-routed score submission ambiguous. A queued row carries `global_game_id` + `picked_vps_table_id` on `/pick-status` and `getPlayerQueue`; each pending pick carries `pick_deadline` (`computePickDeadline` + `windowMinForPicker`, null without a timed picker type). A Tier 1 autopick links the game its contributing rows agree on (`AutoPickSignalService.contributorsCatalogueGame`).
- **Compaction and nudges:** every removal/promotion calls `PickQueueService.compactQueue(tournamentId, pickerId)` so stored positions stay a gapless 1..N. The three ENGINE consumption sites additionally fire `QueueLowNudgeService.maybeNudge` (the opt-in `queueLow` notification, deduped in `queue_low_nudges`); a player's own delete deliberately does not. It counts the picks that can start (`countPicks`), so a pick on hold does not keep the queue full; the message says how many wait (A53).
- **A linked Google login's picks are the linked account's (A53):** `PickAccountLinkService.movePicks`, in `createLink`'s transaction; migration 269 did it for older links. **A new pick table or column holding a player id goes in its lists** (`picks-follow-link.test.ts` fails until it does). The linked account's picks keep their order and the other login's follow, 1 to N. The same game queued under both is one pick, with the hold, the exception and the request of either. Nothing is dropped to fit `PICK_QUEUE_MAX`: a longer queue stays whole and takes no new pick until it is under the limit, so never assume a queue fits it. Two open picks are two wins and both stay. "If I win next": the linked account's own choice wins. An open poll counts one vote; a decided poll keeps its count.
  - Player pick routes use `requireLinkedUser`: a browser signed in with the Google login keeps that token for up to a day after the link, and would queue under the old id again.
  - Unlinking moves nothing back: the picks stay with the Discord account. A guest merge (`MergeService`) has no picks to move; only an account can hold one.
- **Auto-pick** (v2.219.0, ADR 0036): both auto-pick sites (`TournamentEngine.autoPickAndActivate`, `TimeoutManager.fallbackToAutoSelection`) keep their catalogue filters and hand the survivors to ONE ranker, `rankAutoPick` (`src/utils/autoPickRanking.ts`, pure), fed by `AutoPickSignalService.load`. Constants live in the util — never literals at a site.
  - **Tier 1, ranked choice:** each player's QUEUED rows walked in `queueOrderSql` order; rows not eligible (cooldown-held, ACTIVE, off-rules) are SKIPPED so the next row moves up; a repeat counts once; 1st/2nd/3rd score 3/2/1, summed across players. Top total wins deterministically (tie → Tier 2 weight → earliest `rowid`).
  - **Consumption + credit:** every contributing QUEUED row of the pick is deleted, each affected queue gets `compactQueue` + `maybeNudge`; the post says "from the queues of A, B and C" via `resolveUserLabels` ("a member" when unlabelled, no pings). Audit: `details.autoPick` (`contributors` resolved by `RotationAuditService.resolveNames`).
  - **Tier 2, weighted roam** (no queue scored): `(5×siteMean + sum)/(5 + count)` over per-user averages × `(1 + ln(1 + distinct room players))`. **Benched:** a room member's average ≤ 2 unless ≥ 3 raters average ≥ 3.0; or, from 10 rounds, the table's latest run drew < half the median turnout (run-window counted, never `score_history.game_id`). Tier 3 = the benched, only when Tier 2 is empty.
- **Per-slot picker dedup** (v2.9.0): placeholder dedup is keyed `(tournament_id, picker_discord_id, won_game_id)` (it was `(tournament_id, picker_discord_id)`, which collapsed multi-slot wins, e.g. WG-VPXS max=2). DM and channel embed both name the won game. `won_game_id` is not an FK with cascade — admin removing a completed game leaves the placeholder dangling, but `GET /:roomId/pick-status` LEFT JOINs so `won_game_name` falls null gracefully and the FE clause is conditional.

## Rotation engine
- **Rotation guards:** `processSlotMaintenance()` checks `max_active_games` and existing `[Pending Pick]` rows before creating picker slots. `TimeoutManager.fallbackToAutoSelection()` includes orphan cleanup.
- **Cleanup-race fix** (v2.9.0): Wed `0 22 * * *` daily maintenance + `0 22 * * 3` scheduled cleanup fire at the same instant; the cleanup query used to run before maintenance had completed today's active game and missed it. `runMaintenanceWork` now runs cleanup inline at the end of the slot loop when `cleanupRule.mode === 'scheduled'` AND the cleanup cron's `min/hour/dom/mon/dow` would all match right now in its timezone (`cleanupCronMatchesNow` helper). The separate cleanup cron stays registered and fires idempotently.

## Rankings
- **Ranking-group cache watermark** (v2.10.1, ADR 0013): `ranking_groups_cache` self-invalidates via a fingerprint over indexed columns — `(eligible_games_count, score_count, score_sum, MAX(end_date), MAX(start_date))` for the group's tournaments. `RankingService.getRankings` recomputes the watermark on every read; a mismatch with the stored snapshot triggers silent recompute.
- **No mutation code path needs to call `RankingService.invalidate*()`** for score / game-status changes — the data tells us when it's stale. The manual "Recompute" admin button is a diagnostic escape hatch, not load-bearing. `RankingService.update()` (config changes, not data changes) is the one path that still calls `invalidate()` directly.
- **Overall places are competition ranks (B30, v2.254.0):** equal totals share the place and the next total skips (1, 2, 3, 3, 5), like the per-game placement since migration 181. `assignCompetitionRanks` runs in `computeRankings` AND on the cached read in `getRankings` (a pre-2.254.0 cache, and a finished season's that is never rewritten, hold row-position ranks). Anything that hands out places reads `rank`, never the array index: the season final post takes `rank <= 3` and `medals[rank - 1]`.

## Room stats (B7)
- **`GET /:roomId/stats/room`** (`RoomStatsService`, the Stats page's Room tab) counts `games` rows: a run = one ACTIVE / COMPLETED / ARCHIVED row (pins and event rounds included), a table = its catalogue id, else its name. Players and scores come from `score_history` alone. Cached per room for 60 s by the clock (scores, ratings, polls and settings all feed it), player ids only; names resolve after the cache read.
- **A pick is a run with `games.picker_discord_id`, or one a poll queued** (`season_polls.result_queued_game_id`); auto-pick and an admin's choice are neither. So every path that starts a player's pick keeps the picker on the row: `activateGame` stores `audit.queueOwner`, `activateQueuedIntoSlot` the queue's owner. Migration 267 filled older rows from `rotation_events` (cleared after 180 days).
- **"This room's" rating** is its members' average in the one ratings store (ADR 0035), one opinion per player, from `MIN_ROOM_RATERS` (2) raters up; a table outside the catalogue uses the room's own store and has no Global rating.

## Live room messages (B2.2)
- **"Message the room"** (Room Admin -> Leaderboard): `POST /:roomId/admin/room-message` (200 characters, 4 lines, 5 a minute per room) -> `emitRoomMessage`, plain text, 20 s on every open public page (`RoomMessageToast` in `PublicLayout` and the score page, `RoomMessageBanner` on the kiosk). Kept only as an activity row: never stored for, or re-sent to, a page opened later. A public room page outside `PublicLayout` mounts `RoomMessageToast` itself.
- **Its socket channel is `messages:<roomId>`, never `room:<roomId>`** (every board page leaves that one when it unmounts, on a socket the whole app shares), and `emitRoomMessage` checks each socket with `canJoinRoomChannel` again at SEND time, so a removed member or a page from before the room went private gets nothing.

## Room-admin observability and ops
- **`GET /:roomId/admin/health` aggregates four things:**
  1. Discord gateway readiness + guild membership via `getDiscordClient()?.isReady()` / `.isInGuild(guildId)`. **The live `DiscordClient` is reachable via the module-level `getDiscordClient()` accessor** (set in its constructor); "bot online" checks (`DashboardService`, `/api/status`) must use it, not env-var presence.
  2. `ScoreSyncPoller.getStatus()` — global + per-account (`accountHealth` map) last-success / last-error timestamps + consecutive-failure counts.
  3. Per-tournament last run from **`maintenance_runs` (migration 106)** — `runMaintenance()` records one row (`success` / `skipped` / `error` + summary + duration) for every cron *and* forced run via `MaintenanceRunService`; append-only, **no FK** (an audit log that outlives its tournament, like `games.tournament_id`).
  4. `getVersionInfo()`.
- **Force Maintenance** (`POST .../game-states/force-maintenance`) **awaits** the run and returns the real outcome.
- **`OpsAlertService.sendOperatorAlert`** DMs a super-admin after `OPS_ALERT_FAIL_THRESHOLD` (5) consecutive poller failures for one account, debounced once-per-outage and re-armed on recovery. **Ships inert** behind global settings `OPS_ALERT_ENABLED` + `OPS_ALERT_DISCORD_USER_ID` (both unseeded → off; not encrypted — a user ID isn't a secret).
- **App version:** `GET /api/version` → `{version, commit, builtAt}` (version from root `package.json` via `npm_package_version`; `commit`/`builtAt` from `APP_GIT_SHA`/`APP_BUILT_AT` env baked by `deploy.yml` `GIT_SHA`/`BUILT_AT` build-args in the `Dockerfile` prod stage) — **NOT** the SW `CACHE_NAME`.
- **OG link-preview meta** (v2.24.0): the SPA catch-all in `server.ts` serves `index.html` with `og:*`/`twitter:*` tags injected (via `src/api/ogMeta.ts`) ONLY when the UA matches the curated preview-bot list AND the path is `/:slug/games/:name` or `/:slug/players/:id`. Humans always get the unmodified shell; every failure falls through to it; `OG_META_ENABLED=false` global setting is the kill-switch (default on); bot requests pass through `ogPreviewLimiter` (60/min/IP — the catch-all is outside the `/api` generalLimiter). FE sharing via `components/ShareButton.tsx` (`navigator.share` → clipboard → execCommand fallback chain).
- **Legacy alias URL rewriting:** Express strips the mount path, so `/api/leaderboard`-style aliases must explicitly reconstruct the full `/api/rooms/:roomId/...` path including segment.
- **Background-sync routes** (`/admin/catalogue/sync-opdb`, `/sync-igdb`) validate credentials upfront and return `400` with an actionable message (they used to return `202 started` and throw silently).
- **Archive-time photo purge is scoped to the archived game** (A9, `runCleanup`): `score_history` by `game_id`, or no `game_id` + same tournament + `gameRunWindowSql`; `community_scores` by tournament + run window, or as the second row of a purged web submit (same photo; that row never carries the tournament). Any other row with neither id is kept. A file is unlinked only when no `score_history`/`community_scores` row still holds it.
