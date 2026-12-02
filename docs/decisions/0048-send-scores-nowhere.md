---
status: accepted
date: 2026-11-30
deciders: owner (asked for the option and ruled on Limited attempts, 2026-11-30)
supersedes:
superseded-by: decision 3, for finished games, by ADR 0052 (2026-12-01: they are kept for their player alone, who can post one later)
---

# "Send scores to: Nowhere" is judged by when the game started

Adds a fifth choice to the Witness device target (ADR 0032, 0033). Same shape of rule as Practice mode
(ADR 0043). Built as W136.

## Context

A player who wants to just play had no way to do it on a paired Witness device. Even "Global Scoreboard
only" records every game there. Unpairing works, but it is a chore, and on a shared device it removes
everybody.

The obvious build is one more value on the target, read when a score arrives. It is wrong twice:

- **It leaks.** A cabinet that was offline re-sends up to seven days of games. Games played on Nowhere
  would be posted as soon as the player switched back.
- **It can be gamed.** Switch it on to drop a game going badly, or off to keep one going well. ADR 0043
  named this hole in "Global Scoreboard only" and closed it for Practice mode.

## Decision

1. **A play is not recorded when its game STARTED while the player's Nowhere was on.** When the report
   arrives does not matter. `witness_nowhere_periods` (migration 231) keeps one row per stretch, per
   device and player, with the server's clock at both ends. Closed rows are kept: they are what keeps
   late reports out. `WitnessNowhereService` is the only reader and writer, apart from the two SQL reads
   of "is it on now" (the devices list and the lobby roster).
2. **Nowhere sits on top of the saved target and never overwrites it.** A game that was already running
   goes where it was going. Clearing the target would have turned a room or tournament pin into a
   Global-only play. Choosing anything else switches Nowhere off and saves that choice.
3. **Nothing about the play is kept on the server:** no score, Global row, attempt, trail row, table
   session, activity row or server log line. The report is stopped before the ingest, whose every
   outcome writes a trail row. A joined Throwdown gets nothing either, unlike "Global Scoreboard only".
   Pairing, check-ins and heartbeats are facts about the device and carry on, but a check-in does not
   check the player in to an event.
4. **The switch itself is recorded:** the existing `witness_target_change` audit row, and an activity row
   (`device_scores_off` / `device_scores_on`) in the rooms the device was sending to, or sends to again.
5. **The start time is put on the server's clock** with the device's `clock_offset` when it sends one.
   This decides whether we hear about a play at all, like whose play it is (ADR 0045). It is not a
   verdict or a window; those keep the device's raw time.
6. **No new wire status.** The score and attempt calls answer `no_match` with the reason, and no device
   retries a 200. Cabinets and Castcade need no release; "Sending to" reads "Nowhere (scores are off)".
7. **A play cannot be moved to a player who is on Nowhere** (W131.4). A move lands the play for the
   receiver and then removes it from the giver, whatever the landing answered, so the score would be
   gone for both.
8. **A game started on Nowhere uses no Limited-attempts attempt, whatever the host's Practice mode
   setting** (owner ruling 2026-11-30). Counting those starts would limit cabinet players only (a desktop
   player can already close Castcade), and Nowhere would no longer mean nothing is recorded.

## Consequences

- **Limited attempts: private practice on a cabinet is now easy** (accepted with decision 8). Closing the
  Witness, FORCE CLOSE included, does not give a cabinet player this: it re-sends up to seven days of
  games when the tile is next opened, and they use attempts. "Global Scoreboard only" already used none,
  but its scores are public. With Nowhere the host sees only the switch on the Activity page. Nowhere
  cannot be used to choose which games count (decision 1).
- **Forgetting it is on loses games for good.** Nothing is kept, so nothing can be added later. The
  setting is amber in Account Settings, on room pages and on the home page, and the cabinet's "Sending
  to" line says it. The room line can be dismissed for 7 days, like the other device lines.
- **On a shared device it covers the games played as that player.** If somebody else plays without
  switching, their games are not recorded, and there is no trail row to claim.
- **A dropped session is also missing evidence.** An AtGames score played on Nowhere is unwitnessed,
  which is neutral, as it would be with the Witness closed.
- **A device that sends no `clock_offset`** is judged on its own clock. If that clock is wrong, a game can
  fall on the wrong side of a switch, as with Start attempts and Practice mode.
- **Not covered:** scores a player types in, and scores that reach Arcaid through an AtGames private
  tournament. Neither comes from the Witness device. The launcher's own score files stay on the cabinet
  and would be in a log bundle the player chooses to send.
