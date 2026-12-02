---
status: accepted
date: 2026-12-01
deciders: owner (asked for it 2026-12-01, after the first game on Nowhere); decision 4 (no Limited attempts or Sanctioned tournament) confirmed by the owner 2026-12-02, after trying it
supersedes: decision 3 of ADR 0048 (nothing about the play is kept), for finished games only
superseded-by:
---

# A game played on Nowhere is kept for its player alone, who can post it later

Amends ADR 0048 ("Send scores to: Nowhere"). Built as W140.

## Context

ADR 0048 kept nothing about a game played on Nowhere. After playing a first game on it, the owner asked for
"Where your plays went" to show that it was witnessed and sent nowhere, and to let the player post it
later, to the Global Scoreboard or a tournament. If the tournament is over, Global is the only choice.

Choosing after the game is what ADR 0048 was built to prevent, so what makes it safe has to be explicit:

- **In a tournament where the best score counts and attempts are unlimited**, posting only good games
  gives the same board as posting all of them. A player can already hold a typed score back.
- **In a Limited-attempts tournament** it would break the limit. A Nowhere game uses no attempt (ADR
  0048 decision 8), so a player could play fifty and post the best.

## Decision

1. **A finished game that started on Nowhere is held for its player alone**, in `witness_private_plays`
   (migration 235), for 30 days. Nothing else changes from ADR 0048: still no attempt, trail row, table
   session, activity row or log line. Games played before this shipped were not kept.
2. **It is not in the trail (`witness_evidence`).** Other people read the trail: everyone on a shared
   device, and a tournament's runner. One missing filter there would show a private game.
   `WitnessPrivatePlayService` is the only reader and writer, apart from account deletion. Every read
   names the player, and somebody else's id gets the same 404 as one that does not exist.
3. **Posting goes through the ingest, not a copy of it.** The device's whole report is kept (evidence,
   signed record, balls, quit, the device's own times). A post is therefore matched, gated, badged,
   fanned out and announced like a live play, including by rules added after it was held. Posting files
   the same game observation, so the Witness check works as usual.
4. **A tournament can take it only while its table is still open, and never if it is Limited attempts or
   Sanctioned.** The game must also match as a live one would: played while the table was up, with the
   player allowed in. "Still open" is a separate test, because an event's earlier round matches a game
   played in it until the whole event ends. The rule for restricted tournaments is
   `isSelfCorrectionLocked`, which already closes both kinds to a player's other after-the-fact choices
   (corrections, owner 2026-10-25; moved plays, owner 2026-11-27). `VpxScoreIngestService.postable` is the
   one test: it builds the list the player sees, and the ingest applies it again on a post.
5. **Nothing is chosen for the player.** They pick the Global Scoreboard alone, or one or more
   tournaments. A tournament score reaches Global through its normal fan-out, so their sharing setting
   still applies. A tournament that refuses the game never turns into a Global post. Posting is final.
   Bans and room access are checked as they are for a typed score.
6. **A post that lands nowhere leaves no trace.** `VpxScoreIngestService.trail`, which every outcome
   passes through, writes nothing for it (and so no activity row). The game stays private and the player
   is told why.
7. **The player can delete it.** After a post or a delete its content is wiped, but the row's hashed key
   stays until the 30 days are up. A device re-sends up to seven days of games, and without the key the
   game would come back. Deleting the account deletes the rows.

## Consequences

- **Nowhere now means "not posted", not "not kept".** The option reads "Nowhere (keep my games private)",
  and the note under it says what is kept, who can see it and for how long. A player who was already on
  Nowhere has their finished games kept from this release on.
- **A player can hold a good score back until just before a table closes.** Typed scores already allow
  that. It is not possible in the tournaments where it would matter most (decision 4).
- **A posted game keeps the time it was played,** like a score from a cabinet that was offline. It is
  announced when it is posted.
- **Private games stay with their player if the device is unpaired,** and can still be posted or deleted.
  They can't be moved to another player (W131.4), because a move names a trail row.
- **A game is held for the player it is credited to.** On a shared device, if somebody plays without
  switching, that player cannot see or claim it.
- **Still not kept:** games that never finished with a score, and table sessions.
- **Existing gap, not changed here:** account deletion does not remove a player's other Witness rows (the
  trail, sessions, attempts, paired devices). Tracked as X32.
