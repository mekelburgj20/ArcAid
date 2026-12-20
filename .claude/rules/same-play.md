---
paths:
  - "src/services/AlsoCountService.ts"
  - "src/services/ScoreHistoryService.ts"
  - "src/services/VpxScoreIngestService.ts"
  - "src/services/CommunityScoreService.ts"
  - "src/services/StatsService.ts"
  - "src/utils/samePlay.ts"
  - "src/database/migrations/samePlayOf.ts"
  - "admin-ui/src/components/AlsoCountPanel.tsx"
  - "admin-ui/src/components/AlsoInNote.tsx"
  - "admin-ui/src/components/DeleteScoreModal.tsx"
  - "src/services/ScoreReportService.ts"
  - "src/services/WitnessPlayMoveService.ts"
---
# One play in many tournaments (B1, ADR 0054) — rules

Score tables and the write path are in `scores-identity.md`; the cabinet ingest in `witness.md`.

## The family
- `score_history.same_play_of` (migration 273, indexed): NULL on a play's first row; every other row of the play holds the FIRST row's id, never a chain. Resolve a row's play with `COALESCE(same_play_of, id)` (`samePlayKeySql`); `ScoreHistoryService.familyOf(id)` returns every row.
- Each row is a real board row in its own tournament: boards, rankings, `submissions`, the rotation close and iScored are per row and never read the link.
- Families are room-scoped. A typed copy and a cabinet link never cross rooms; a Throwdown row (NULL room) is never linked.

## Count a play once
- A reader that counts or averages a player's PLAYS (history, play counts, averages, trends, streaks, totals, roster counts, catalogue/identity counts, the run rollup's median) counts a family once: `countPlaysSql(alias)` for counts, `firstOfPlaySql(alias)` to keep one row of each play (the lowest live id, so a family whose first row was removed by a card wipe still counts once). Never test bare `same_play_of IS NULL`.
- A board read (one row per tournament) does NOT dedupe.
- `getPlayerGameHistory` returns one entry per play (the row in an active tournament, else the lowest id) with `also_in` (the other rows' tournament names) and `play_ids`.
- Left as it was: `MilestoneService` counts `submissions` per card; `GameNameReconcileService` counts rows to rename.

## Writing a copy
- Only Open play takes a copy (owner 2026-12-19): never Limited attempts, never Sanctioned. `AlsoCountService.gate` runs, per tournament and against the score's player: family already there, ambiguous card, event round (`checkEventSubmissionForGame`, that tournament's own round), `checkAttemptLimitSubmission`, `checkSanctionedTypedSubmission`, `checkRosterSubmission`, `entryRefusal`, `RoomAccessService.checkMayWrite`, `resolveSubmissionGame` once, `ScoreProvenanceService.validateForRoomGame` (the original's engine + device), played during the card's run (`gameRunWindowSql`; a round from its scheduled start), the Midnight Madness box (a `vpx` play only).
- Copyable sources: `tournament`, `community`, `vpx`; never `sync` or `atgames`, never a row with no `submitted_by_user_id`.
- A copy carries the original's player, score, photo, platform, engine, device, source, play time and `global_game_id`. A `vpx` copy goes through `VpxScoreIngestService.writeBoardRow`; a typed copy through `ScoreHistoryService.log` + the web route's higher-only `submissions` upsert + `syncScoreToIScored`. Both flush the card and broadcast.
- An "Also count" copy NEVER fans out to Global and NEVER posts to the Lobby. A row `log` auto-linked (`isLinkedCopy`) posts no Lobby line and skips the Global fan-out only when `ScoreHistoryService.playHasGlobalCopy(historyId)` (another row of the play has a live copy); otherwise it fans out. Same for a cabinet linked row.
- Refused `already_there` when the target card already holds the player's same score (`scoreOnCardSql`, whatever its `game_id`).
- Who may: the score's submitter while `ownerCorrectionWindow` is open, and room admins (`alsoCountRefusal` in `rooms.ts`).

## Linking by itself
- `ScoreHistoryService.log` links a typed row (`tournament` / `community`) with a tournament stamp to a row of the same room, table, score and submitter in ANOTHER tournament within `SAME_PLAY_AUTO_LINK_SEC` (600 s), unless that play already has a row in this tournament. Pass `samePlayOf: null` to never link.
- Cabinet: `VpxScoreIngestService.playFamily(targets)`. Two or more targets, all Open play: later rows join the first row's family in their room and skip the Global fan-out. Any Limited or Sanctioned target: nothing is linked and the `witness_ingested` activity row carries `familyNote`.

## Delete and correct
- The room DELETE route deletes ONLY the row clicked unless `?scope=play` (then `deleteFamily`: each row through `deleteEvent`, highest id first, each with its own tombstone; the owner tier needs every row to be theirs). The response's `deletedIds` lists every row removed; the page drops them all. A row delete leaves the rest linked; the shared Global copy and Lobby line stay while another row needs them. `GET .../score-history/:id/same-play` names the other tournaments for the confirm (`DeleteScoreModal`: "Delete from this tournament only" / "Delete from every tournament", focus on Cancel).
- Report resolution (`ScoreReportService.removeReportedScore`) uses `deleteFamily` and resolves the other rows' reports. A shared-device move (`WitnessPlayMoveService.movePlay`) also deletes the giver's family rows the trail does not list (owner-keyed tombstones never block the receiver).
- The correct route calls `correctFamily` (refuses the whole play when any row is machine-reported; the submitter's window must be open on every row, and the refusal names the other tournament).
