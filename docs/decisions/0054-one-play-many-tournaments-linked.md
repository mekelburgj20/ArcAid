---
status: accepted
date: 2026-12-19
deciders: owner (rulings 2026-12-19: Open play only; a cabinet play on two or more Open-play boards is linked)
supersedes:
superseded-by:
---

# One play may count in many tournaments, linked, never duplicated

Built as B1 ("Also count this score in…"), migration 273.

## Context

A room often runs the same table in two tournaments at once (a weekly and a monthly, a league night and an
open board). A player who typed a score into one had two choices, both wrong: type it again into the other,
which made two plays out of one (two Global copies, two rows in their history, doubled play counts, a
second Lobby post), or leave the other board without it. Migration 176 had already cloned typed scores into
a second tournament in bulk, with the same effect on every count.

## Decision

1. **A play is a family of `score_history` rows** linked by `same_play_of`: the family's first row keeps
   NULL; every other row holds the first row's id (never a chain). Each row is a real board row in its own
   tournament (its own `submissions` upsert, cache, broadcast and iScored mirror), so every board, ranking
   and rotation close works unchanged.
2. **Only Open play takes a copy** (owner 2026-12-19): never a Limited attempts tournament, never a
   Sanctioned one. "Also count" runs every manual write-path gate per tournament in the CLAUDE.md order,
   against the score's player, plus three of its own: the card is open now, the play happened during that
   card's run, and that tournament's Midnight Madness box (a Witness play only). Who may: the score's
   submitter while their own-correction window is open, and room admins.
3. **Global keeps one copy per play** (ADR 0023 unchanged). A linked row never posts to the Lobby a second
   time, and skips the Global fan-out when the play already has its Global copy; when the first row made
   none (its game had no catalogue link yet, or the fan-out was refused), a typed or cabinet linked row
   fans out as usual. An "Also count" copy never fans out (the player's choice at submit stands).
4. **A typed score repeated into another tournament within ten minutes** (same player, table and score)
   joins the first row's family by itself.
5. **A cabinet play that matches two or more tournaments, all Open play, lands on each, linked** (owner
   2026-12-19). When any matched tournament is Limited attempts or Sanctioned, nothing is linked: each
   board lands it under its own rules exactly as before, and the activity row says why. Which board "is"
   the play is never guessed.
6. **Families are room-scoped.** A cabinet play landing in two rooms is two families with one Global copy
   per room, as before.
7. **Readers count a family once**: player history (one entry, "Also in: …"), play counts, averages,
   streaks, totals, trends and the run rollup's median read through `src/utils/samePlay.ts`
   (`countPlaysSql`, `firstOfPlaySql`, `samePlayKeySql`). Board reads (one row per tournament) are untouched.
8. **A delete names its scope.** By default it removes only the row clicked, with only its own tombstone;
   the rest of the play stays linked (its first row may be gone; readers handle that) and keeps its Global
   copy until its last row goes. "Delete from every tournament" removes every row, each with its own
   tombstone (ADR 0011 / 0024). The confirm names the other tournaments; a delete that did not choose never
   takes more than the row clicked (review 2026-12-19: a score typed on the wrong card first, then on the
   right one, is auto-linked, and deleting the wrong one must not take the right one).
9. **Moderation and moves take the whole play.** Resolving a report deletes every row of the play and its
   Global copy, and resolves the other rows' reports. A shared-device play move also removes the giver's
   rows of the play the trail does not list (an "Also count" copy); their tombstones are the giver's, so
   the play still lands for the receiver.
10. **A correction edits the whole family**, and the play's one Global copy follows. A family with a
   machine-reported row is not editable by anyone (owner 2026-10-25). The submitter's correction needs
   their window open on every row; the refusal names the other tournament that closed it.
11. **Migration 273** links migration 176's clones: same room, player, table, score, source, platform,
   photo and submitter, in different tournaments, within 24 hours of the family's first row, and only what
   the runtime would link: copyable sources (`tournament`, `community`, `vpx`) in Open-play tournaments.

## Consequences

- A copy is cheap to undo: "Delete from this tournament only" removes just that board's row.
- `MilestoneService` still counts `submissions` rows per card, so a copy can advance a "scores posted"
  milestone; left as it was (it already counted one row per card).
- The cabinet rule depends on the ingest landing on every matching tournament (W37, ADR 0033); the owner's
  2026-12-19 premise that such a play "goes to Global only" described the pre-v2.175.0 behaviour.
