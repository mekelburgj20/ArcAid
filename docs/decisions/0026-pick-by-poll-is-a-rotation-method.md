# ADR 0026 — Pick by poll is a rotation method, and "admin decides" holds

**Status:** Accepted (2026-10-18)
**Amends:** ADR 0025 (§1's forcing, §3's gate, §4's fallback). Everything else in 0025 stands.

## Context

v2.161.0 (ADR 0025) shipped the community poll as part of a Season: `season_table_count IS NOT
NULL` gated the whole poll queue, a Season forced winner picks / auto-pick off, one active slot and
a 0-day cooldown, and a tie under the `admin` rule applied `season_tie_fallback` straight away so a
table was always queued.

Looking at the shipped form on 2026-10-18 the owner ruled that this conflated two different
things. A **Season** is a bound — N tables, standings, a pause, an end. **Picking by poll** is how
each next table is chosen — the same kind of decision as "winner picks next game" or "auto-pick".
A host should be able to run an endless weekly rotation that the community votes on, or a
twelve-week season whose tables an admin or the winner chooses. And "admin decides" should mean
what it says: when the vote ties, an admin decides — nothing is chosen for them.

## Decision

1. **Pick by poll is a Game Rotation method, independent of Seasons.** The poll queue is gated on a
   new `tournaments.poll_picks` (migration 182), not on `season_table_count`. In the form it is a
   third checkbox in Game Rotation beside "Winner picks next game" and "Auto-pick if no selection";
   its open/close hours, the plain-language echo and the tie-breaker sit under it.
2. **The forcing moves to the poll.** `poll_picks = 1` forces `winner_picks = 0`, `auto_pick = 0`,
   `max_active_games = 1`, `eligibility_days = 0` (same reasons as ADR 0025 §1). A Season alone
   forces nothing; it keeps its ranking group, pause, bound and season-end announcement. The
   season's poll bound ("polls stop once resolved polls reach the table count") applies only when
   both are on.
3. **The poll columns lose their `season_` prefix** — `poll_opens_before_h`,
   `poll_closes_before_h`, `poll_tie_rule` (renamed in place; every existing season backfilled to
   `poll_picks = 1`, since every season was poll-picked). The API field names follow the columns.
   Module, table, socket-event and route names (`SeasonPollService`, `SeasonScheduler`,
   `season_polls*`, `season:poll`, `/season`) are kept: renaming them is churn with no behaviour.
4. **"Admin decides" holds; there is no fallback.** The tie-breaker ("Poll Tie-breaker") has three
   options: `admin` (no table is queued until an admin chooses), `random`, `first_nominated`. A tie
   under `admin` resolves the poll with `tied = 1` and no result, queues nothing, and tells the
   channel an admin must choose and no table starts until then. The rotation's existing empty-queue
   behaviour (the "No Table Queued" embed, wait for admin) IS the admin alert — nothing new was
   built. `POST …/polls/:id/choose` queues the chosen tied candidate (or swaps a still-QUEUED
   choice); `can_choose` = tied AND (nothing queued yet OR the queued row is still QUEUED). A held
   tie keeps the next poll from being derived until the rotation it fed has passed.
   `season_tie_fallback` is gone from the API, UI and payloads; the column stays, unread.
5. **Pause stays a Season control.** `season_paused_at` is only settable on a Season (409
   otherwise); a poll-picked Season still honours it in the poll clock and in maintenance.

## Consequences

- A poll-only rotation polls forever; nothing bounds it and nothing "finishes".
- A tie under `admin` can now hold a rotation with an empty queue — deliberately. The host sees the
  channel notice hours before the rotation and the "No Table Queued" alert at it.
- The tournaments-list `season` sub-object and `GET /season` serve both shapes: `poll_picks` is in
  both; `table_count`/`tables_done`/`progress` are null for a poll-only tournament.
- `hasRealQueuedGame` (the "No Table Queued" suppression when a real QUEUED row exists) was never
  season-gated and still is not — so it already covers poll-picked tournaments.

## Alternatives rejected

- **Keep the poll inside the Season.** It forced every poll-picked rotation to invent a table count,
  and every season to run a poll whether the host wanted one or not.
- **Keep a fallback for `admin`.** A fallback that picks a table means the admin did not decide; the
  "never stuck" property it bought is already provided by the rotation's existing empty-queue hold,
  and `random` / `first_nominated` remain for hosts who want an automatic answer.

## Amendment 2026-11-27: a tie chosen after its rotation starts the table (v2.284.0, A46/A47)

Field case (Mox's Game Room, week 4): the tie held at the Thursday 21:05 ET close, nobody chose before
the 00:05 rotation, so the rotation closed week 3's table and started nothing. The admin chose the next
morning; `choose` queued the table for the NEXT rotation, a week away, so the admin pressed Activate,
which inserted a second row beside the queued one. That queued copy would have run a second week and,
being the poll's `result_queued_game_id` and still QUEUED, kept the next poll from opening.

1. **`choose` after the fed rotation starts the table now.** When the rotation the tied poll fed (the
   next rotation after its close, the same rule the scheduler's hold uses) has passed, the tournament
   has nothing ACTIVE, and it is running (active, not paused, not finished), `choose` queues the
   choice (keeping the poll's link) and promotes it at once through the admin Activate path, posts
   "Now Active", and the table runs until the next normal rotation. Otherwise `choose` queues as
   before. `SeasonPollService.chooseStartsNow` is the one test; the admin list carries it as
   `choose_starts_now`, and SeasonPanel words the buttons "Start <table> now". The hold itself and the
   no-fallback decision above stand: nothing starts until an admin chooses.
2. **Admin Activate promotes a same-name QUEUED row instead of inserting a copy.**
   `TournamentEngine.activateGame(..., { promoteQueued: true })` flips the tournament's queued row of
   that name to ACTIVE in place (same id, positions and hold cleared, owner's queue compacted). The
   admin page's Activate and Discord `/activate-game` pass it; player picks do not (a player's pick
   must not consume somebody else's queue row).

## Amendment 2026-11-29: "no tables" alerts go to the room's admins, privately (v2.293.0, A49)

Owner, 2026-11-29: the "no candidates prepared" reminder is an alert for whoever runs the tournament,
not something every player should see. In a forum poll channel (Mox's lu-polls) each reminder became
its own public post that looked like a poll, stayed up after it was out of date, and could not show its
time in the post title.

1. **The alert is a Discord DM to every Discord admin and owner of the room** (`game_room_admins`), never
   a channel post. The tournament records no creator, so the room's admins are who runs it.
2. **Two alerts, each once per poll open time:** a day before the open time when there is no draft or the
   next draft has no tables, and again at the open time if it still has none (the poll did not go out;
   adding tables then posts it within a minute, closing at the usual time). Both write an Activity row
   (`poll_reminder` info, `poll_not_opened` problem).
3. **No placeholder draft.** The empty draft that used to be the "already sent" guard is replaced by two
   stamps on the tournament (`poll_reminded_opens_at`, `poll_missed_opens_at`, migration 230), claimed with
   a guarded `UPDATE` so restarts and concurrent ticks never double-send. Supersedes plan §5.2's last bullet
   and §11's "the reminder posts to the channel, not as a DM".
