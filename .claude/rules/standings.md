---
paths:
  - "src/utils/globalBoardSlice.ts"
  - "src/services/GlobalLeaderboardService.ts"
  - "src/services/FriendsService.ts"
  - "src/api/routes/global.ts"
  - "admin-ui/src/lib/boardView.ts"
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
# Global boards by who and when (B32) — rules

The design is `docs/global-standings-plan.md` (ADR 0044). Names and the fan-out to Global are in `scores-identity.md`.

## The server (B32.1)
- **A filter narrows the list, it never re-scores it.** `window` = `all` | `year` | `month`, `slice` = `everyone` | `friends`, on the card list, one table's board and the player drill-in. Unknown values read as the default; `friends` without a signed-in viewer reads as everyone.
- **Everything on screen answers for the same scores.** Pass the one `BoardNarrowing` (`readBoardNarrowing` in `routes/global.ts`) to every `GlobalLeaderboardService` call a response is built from: list, total, hero, categories, top rows, the viewer's rank, neighbours, drill-in. A new figure on these pages needs it too.
- **No narrowing = the old SQL, unchanged.** `boardSliceSql(alias, undefined)` adds nothing; keep it so.
- **Window bounds are bare UTC dates** (`boardWindowBounds`). `submitted_at` is stored both as `...T...Z` and as `... ...`; an ISO bound misplaces a midnight row of the second shape.
- **A narrowed board uses competition ranks; the default one uses positions.** Ties share a `rank`, so a narrowed payload also carries `position` (neighbours) and `my_position`: find a LINE by position, print the rank. `planRows` does both (`rank` = line, `place` = what is printed).
- **Never `global_leaderboard_cache`, read or written, for a narrowed board.** The anonymous response cache is keyed on the window's DATES (so a new month never serves the last one's board), and a friends read never goes near it.
- Ids go to SQL as one JSON parameter (`json_each(?)`), never a list of `?`.

## Friends
- **`friendships` holds ids as they were when Follow was pressed** (a snowflake or `google:<sub>`), and linking accounts does not re-key it. Go through `FriendsService`, which resolves both sides; never read the table with a bare `user_id = ?`. `getFriendCircle` is the slice: the viewer and whoever they follow, as every id each may carry on a row.
- One way: a board shows who I follow, never who follows me.

## The pages
- **The choice lives in the URL** (`?slice=` / `?window=`, the API's own names), read and written only through `useBoardView`. Links between boards carry it: `cardDetailHref(id, category, view)`, `withBoardView(params, view)`. The pinned strip and the search palette are all-time, everyone, whatever the board shows, and their links carry nothing.
- Signed out + Friends: the URL keeps the choice, the board is everyone's with Everyone lit, and the log-in is offered under the chips.
- `score:new:global` does not say whose account scored, so a Friends board reads itself again (quietly) instead of adding the score up.
- **"You're not following anyone yet" is said only when the follow list has been READ and is empty** (`useFollowing().ready`), never when it failed.
- **`FollowButton` is the only Follow control**, over the one shared list (`lib/followingStore.ts`). It draws nothing for yourself, for an id with no account (`isFollowable`), signed out, or before the list is known.
- "Months and years run on UTC" stays beside the windows. Never the word "season" here (ADR 0025 owns it).
