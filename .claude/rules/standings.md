---
paths:
  - "src/utils/globalBoardSlice.ts"
  - "src/utils/globalBans.ts"
  - "src/utils/arcaidPoints.ts"
  - "src/services/GlobalStandingsService.ts"
  - "src/database/standingsStamp.ts"
  - "src/services/StandingsAppealService.ts"
  - "src/utils/appealLimits.ts"
  - "src/api/routes/appeals.ts"
  - "src/services/GlobalLeaderboardService.ts"
  - "src/services/FriendsService.ts"
  - "src/services/FriendPassedService.ts"
  - "src/api/routes/global.ts"
  - "src/services/PlayerAttributesService.ts"
  - "src/api/routes/standingsProfile.ts"
  - "src/utils/boardGroups.ts"
  - "src/utils/places.ts"
  - "admin-ui/src/lib/boardGroups.ts"
  - "admin-ui/src/lib/places.ts"
  - "admin-ui/src/hooks/useStandingsProfile.ts"
  - "admin-ui/src/components/StandingsProfileSection.tsx"
  - "admin-ui/src/components/MoreBoardsDialog.tsx"
  - "admin-ui/src/components/BoardGroupNote.tsx"
  - "admin-ui/src/lib/boardView.ts"
  - "admin-ui/src/lib/standings.ts"
  - "admin-ui/src/lib/arcaidPointsText.ts"
  - "admin-ui/src/pages/Standings.tsx"
  - "admin-ui/src/components/StandingsBreakdown.tsx"
  - "admin-ui/src/components/StandingsAppeal*.tsx"
  - "admin-ui/src/pages/SuperAdminAppeals.tsx"
  - "admin-ui/src/components/ArcaidPointsExplainer.tsx"
  - "admin-ui/src/components/BoardChips.tsx"
  - "admin-ui/src/lib/followingStore.ts"
  - "admin-ui/src/lib/scoreboardDensity.ts"
  - "admin-ui/src/hooks/useBoardView.ts"
  - "admin-ui/src/hooks/useFollowing.ts"
  - "admin-ui/src/components/BoardView*.tsx"
  - "admin-ui/src/components/FollowButton.tsx"
  - "admin-ui/src/components/GlobalGameCard.tsx"
  - "admin-ui/src/pages/GlobalScoreboard.tsx"
  - "admin-ui/src/pages/GlobalGameDetail.tsx"
---
# Global boards by who and when, and the Global Standings (B32) — rules

The design is `docs/global-standings-plan.md` (ADR 0044). Names and the fan-out to Global are in `scores-identity.md`.

## The server (B32.1)
- **A filter narrows the list, it never re-scores it.** `window` = `all` | `year` | `month`, `slice` = `everyone` | `friends` | a country, state or decade group (below), on the card list, one table's board and the player drill-in. Unknown values read as the default; `friends` without a signed-in viewer reads as everyone.
- **Everything on screen answers for the same scores.** Pass the one `BoardNarrowing` (`readBoardNarrowing` in `routes/global.ts`) to every `GlobalLeaderboardService` call a response is built from: list, total, hero, categories, top rows, the viewer's rank, neighbours, drill-in. A new figure on these pages needs it too.
- **No narrowing = the old SQL, unchanged.** `boardSliceSql(alias, undefined)` adds nothing; keep it so.
- **Window bounds are bare UTC dates** (`boardWindowBounds`). `submitted_at` is stored both as `...T...Z` and as `... ...`; an ISO bound misplaces a midnight row of the second shape.
- **A narrowed board uses competition ranks; the default one uses positions.** Ties share a `rank`, so a narrowed payload also carries `position` (neighbours) and `my_position`: find a LINE by position, print the rank. `planRows` does both (`rank` = line, `place` = what is printed).
- **Never `global_leaderboard_cache`, read or written, for a narrowed board.** The anonymous response cache is keyed on the window's DATES (so a new month never serves the last one's board), and a friends read never goes near it.
- Ids go to SQL as one JSON parameter (`json_each(?)`), never a list of `?`.

- **A site-wide ban hides the player's Global scores while it is in force (B51, owner 2026-12-26; a room ban never does).** Every public reader of `global_scores` adds `notBannedSql(alias)` (`utils/globalBans.ts`; part of `ON_GLOBAL_SQL`), so counts, ranks and Arcaid Points leave them out. Nothing is deleted. A cache of a board keeps `globalBanStamp()` and compares it on every read: a ban that runs out writes nothing.

## Friends
- **`friendships` holds ids as they were when Follow was pressed** (a snowflake or `google:<sub>`), and linking accounts does not re-key it. Go through `FriendsService`, which resolves both sides; never read the table with a bare `user_id = ?`. `getFriendCircle` is the slice: the viewer and whoever they follow, as every id each may carry on a row.
- One way: a board shows who I follow, never who follows me.

## "You've been passed" (B32.4)
- **`friendPassed` has no hook at score time.** `FriendPassedService.sweep` (every 15 min, with the engagement reminders) replays each board from `global_scores` once a day, at noon on the server clock, from the follower's last digest to now (`passOn`). So every writer counts, and a pass that stopped being true is never found. Not news: a lead from before, a better score while above, my own score being deleted, a correction, a pass from before the follow.
- **`global_scores.on_global_since`** is when a private score was FIRST posted to Global (NULL = `submitted_at`); `setShareToGlobal` is its one writer. A new way to make an existing row public stamps it.
- `friend_passed_digests`: one row per player with the alert on. `last_day` is claimed before sending, `since` moves after it went out (an undelivered day joins the next one, 7 days back at most). `told_scores` = scores `rankDethroned` already told them about; the digest leaves those out.

## Country, state and birth decade (B32.5, ADR 0044 decision 6)
- **Personal data, all of it.** `player_attributes` (migration 252) is one row per canonical id. No API sends one player's country, state or decade to another, as a field or beside a name. No log line and **no activity row** for a change: the one deliberate exception to "every new event source writes an activity row". Route errors are fixed words that never repeat what was sent.
- **The server takes a decade and refuses a year**, with a strict body. The year typed in Account Settings becomes a decade in the browser (`decadeOfYear`) and is dropped.
- **A board shows only players whose switch for THAT field is on**, the viewer included: somebody with the switch off is told so, with a link. A state's switch says it tells people the country too.
- **`PlayerAttributesService.playersIn(group)` is read on every request and cached nowhere.** The anonymous scoreboard cache skips a group slice (`scoreboardCacheKey`), and those answers go out `no-store`. That is what takes a player off the next read; a new route that takes `slice` needs both.
- **`readBoardGroup` is the one reader of a group slice** (`country-US`, `state-US-AL`, `born-1970`). Unknown reads as everyone. A young decade comes back as the youngest group, so no URL can tell who is in which; answers echo the group, never what was asked.
- **The youngest group starts at the newest decade whose first five birth years are all 18 or over** (`youngestGroupDecade`, UTC year): "Born 2000 or later" until the end of 2032, "Born 2010 or later" from 2033. A group with a board of its own is all adults, and the open group always has five adult years in it. Cutting at the first decade with a possible minor would make 2028's "Born 2010 or later" a minors' board.
- **The 30-day limit is the server's** (409 `CHANGE_TOO_SOON` with `change_at`). Every value saved starts it, the first one included. Country and state share one clock, except that the first state for a country may be added at any time. Switches and clearing are always allowed; clearing keeps the DATE, not the value, so clear-and-set-again waits. A cleared value turns its switch off.
- **Linking** (`mergeOnLink`, in `createLink`'s transaction): a value only one account had is kept, the canonical one wins when both did, a state stays only with its own country, a switch stays on only if BOTH accounts had it on, the later clock wins. Account deletion erases the row.
- **The place lists are data, mirrored** (`src/utils/places.ts` is byte for byte `admin-ui/src/lib/places.ts`; `boardGroups.ts` below its marker; parity test). ISO 3166-1 whole; ISO 3166-2 for 23 countries, one level each. A country with no list has no state field: add a country only with ALL of one level, checked against a source named in the header.
- One group at a time: a country and a decade are not combined.

## The pages
- Who has three chips: Everyone, Friends, and one (`MoreChip`) that opens `MoreBoardsDialog` and carries the name of the board picked there. Never a chip per board: the row has to fit a phone. The dialog lists the viewer's own boards first, then every board with somebody on it (`GET /api/global/board-groups`).
- Under 5 players a group board says how many it has (`SmallBoardLabel`: "1 of 1").
- **The choice lives in the URL** (`?slice=` / `?window=`, the API's own names), read and written only through `useBoardView`. Links between boards carry it: `cardDetailHref(id, category, view)`, `withBoardView(params, view)`. The pinned strip and the search palette are all-time, everyone, whatever the board shows, and their links carry nothing.
- Signed out + Friends: the URL keeps the choice, the board is everyone's with Everyone lit, and the log-in is offered under the chips.
- `score:new:global` does not say whose account scored, so any board but Everyone reads itself again (quietly) instead of adding the score up.
- **"You're not following anyone yet" is said only when the follow list has been READ and is empty** (`useFollowing().ready`), never when it failed.
- **`FollowButton` is the only Follow control**, over the one shared list (`lib/followingStore.ts`). It draws nothing for yourself, for an id with no account (`isFollowable`), signed out, or before the list is known.
- "Months and years run on UTC" stays beside the windows. Never the word "season" here (ADR 0025 owns it).

## Arcaid Points (B32.2, ADR 0044)
- **The formula, the floor (10) and the cap (20) are `src/utils/arcaidPoints.ts`, nowhere else.** The page is sent the worked numbers (`level_or_behind`, `divisor`, `points`) and prints them; it never computes. The words are `lib/arcaidPointsText.ts` (the page and Help both print it through `ArcaidPointsExplainer`): a change to the rule changes them in the same PR.
- **A table is a card:** `(global game, category)`, with the board's own collapse key (`playerPartitionExpr`) and category (`CARD_CATEGORY_EXPR`), both exported by `GlobalLeaderboardService`. Import them; a copy would rank a different board.
- **Everyone on the table is in the field, accounts or not.** A name with no account counts in N and keeps its place, so "3rd of 40" is the 40 the table's board shows; it earns nothing and is in no list (plan 4.1). An erased account (`AccountDeletionService`) becomes such a name.
- **The place is a competition rank.** The default board (everyone, all time) numbers equal scores by position, so a tied player can read 3rd there and 2nd here. Every other board agrees.
- **One person, one line:** logins joined by `user_identity_links` are one player. If both still hold a line on one table, the better one earns the points and the field stays as the board has it.
- **A slice filters the finished list and numbers it again** (`getStandings`'s `playerIds`). Never a second compute, never the cache.

## All scores and Witness only
- All scores = what the Global Scoreboard ranks, flagged Witness scores included. Witness only = `isMachineReportedScore`, and for a DESKTOP row a pass of the Arcaid standard: `evaluateSanctioned` with `normalizeSanctionedRules(null)` and no table requirements.
- **Judged at compute time, from `witness_evidence`.** Never a stored verdict, never a tournament's. The boot drops the cache, so a release that changes a rule judges old scores again.
- **Desktop is `device` `pc` or `vr_headset` on a `vpx` row** (`VpxScoreIngestService.provenanceFor` is the one writer). A cabinet or AtGames row passes with no evidence; a desktop row without any does not count (R9), and evidence is `integrityEvidenceOf`, so a row holding only the midnight clock is none. Desktop scores posted before v2.163.0 were stored as cabinet scores and pass: nothing on the row tells them apart.
- **Judge before taking the best.** A higher score that does not count must not hide a lower one that does (`rankTables`).
- `not_verified` (which of your scores are left out, and why) goes to the player themself only. Words: "not verified", never "cheating".

## Alerts and appeals (B32.3, ADR 0044 decision 5)
- **One question, one answer: `GlobalStandingsService.failedScores(ids)`** says which scores fail the standard now, and why. The alert, "Where your plays went", the breakdown and the appeal all ask it. Never a second check, never a tournament's stored verdict: a `not_counted` line names its tournament, the standard's lines say Arcaid Points.
- The standard has no runner: `standardWords` takes the runner out of a check's words. A new reason in `evaluateSanctioned` that names the tournament needs the same.
- **`standingsFlag` fires from the ingest, never from a recompute** (the standings are computed when somebody looks, which would judge every old score again after a restart or a rule change). `VpxScoreIngestService.trail` calls `onScoreArrived` after it wrote the evidence of a score it just landed; a repeat is no arrival, nor is a score more than 10 minutes on the board. `standings_flag_alerts` is one row per player and PLAY, written before sending, for good: two rooms' Global rows of one game are one alert. A private play posted later and a host's reinstate send none.
- **Who may appeal:** the score's own player, for a score that fails, up to 7 days after the play (its end, or when the server first heard of it if the device's clock runs ahead), once per play. Everyone else gets the same 404 as for no such score. A decision is final.
- **The logs:** a bundle of the player's OWN, from the device that recorded the score, that arrived after the play did. It is asked for through `WitnessLogService.request` and sent through `sendToSupport` (`alert: false`: the appeal tells the operator itself, once). Sent first, appeal written second. A player on a shared device who is not an owner cannot pull logs (ADR 0045): the dialog names the owners. The dialog says what is sent, above the button that sends it; keep it there.
- **`standings_appeals` is the decision, beside the score** (`global_score_id`, one per score, cascade): no player id in it, because the score says whose it is. `witnessJudge` lets an upheld score through; `standardJudge` is the standard alone. Triggers on it clear the cache only when an upheld row is involved.
- An appeal waits only while its score is on the Global Scoreboard; a restored score brings it back. Deleting the account ends a waiting appeal and takes the note and the reason out of a decided one, before the scores are anonymised.
- The reasons, the note and the bundle reach the player and the super admin only. `recentPlaysForUser` attaches `standings`; `playsOnDevice`, which other players read, never may.

## The standings cache
- `global_standings_cache`: one row per window DATES x view x category, as `[id, points, tables]`. No name, no avatar, no slice.
- **No service invalidates it. The database does:** triggers (`src/database/standingsStamp.ts`) on `global_scores`, `witness_evidence`, `user_identity_links` and a game's listing drop the rows and change the stamp inside the writer's own transaction, so a new writer, a merge that builds its SQL from a table name, or a fix typed by hand all count. **A new column the points read goes in that file's `UPDATE OF` list.** The triggers are put back on every boot (a table rebuild drops them).
- The stamp is random, not a counter (a rolled-back transaction would hand out the same number twice). It is read before the scores, and a result is stored only while it still holds.
- Cold compute on 50,000 made-up scores over 1,500 tables with 5,800 evidence rows: 0.23 s All scores, 0.34 s Witness only, all time, every category at once; a cached read is about 1 ms, a breakdown about 50 ms.

## The Standings page
- The view lives in the URL through `useStandingsView`, which is `useBoardView` plus `?view=` and `?category=`.
- An empty Witness only list for a type no machine records says that (`noMachineFor`), not "no scores yet". A type that gets a machine path leaves that map.
- A breakdown is always placed among everyone, whatever slice it was opened from.
- `/standings` is a reserved room slug (`schemas.ts`) and a global path (`lib/routeClass.ts`).
