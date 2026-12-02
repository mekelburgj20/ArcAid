# ADR 0050 — Midnight Madness: one rule, a mark by default, and a tournament box that keeps the game off the board

**Status:** accepted (the mark: W123.1, v2.299.5; the box: W123.2, v2.300.0). Owner rulings 2026-11-22, 2026-11-24, 2026-11-25 and 2026-12-01.

Related: castcade `docs/arcaid-side-changes.md` §25 (the wire format), ADR 0027 (integrity mode), ADR 0029 (limited attempts), ADR 0031 (witness flag mode), ADR 0045 (shared devices).

## Context

Congo, Dirty Harry, Johnny Mnemonic, Junk Yard, NBA Fastbreak and WHO dunnit can start a one-minute multiball when the machine's clock passes midnight during a game. PinMAME takes that clock from the device, so it happens at each device's own local midnight, and a player can bring it on by setting the clock. The owner called it a really unfair advantage.

Castcade 0.2.49 and later send two facts with a score: `utc_offset` (the device's minutes east of UTC) and `midnight` (what the device knows about the mode: the machine's own counter, the operator setting). The server ignored both. On 2026-12-01 the owner's Congo game, in which the machine had counted the mode, landed in a live tournament as a plain pass.

## Decision

### 1. One rule for every Witness score

`evaluateMidnight` (`src/utils/midnightRule.ts`) is pure. The mark and the refusal both use it, for desktop and cabinet scores alike.

| In order | Result |
|---|---|
| Not one of the six titles | the rule does not apply; nothing is shown |
| `midnight.ran` is true | a midnight game (`counted`), whatever the clock says |
| A local 00:00:00 lies in [started, ended], both ends included, and `ran` is false | not a midnight game (`cleared`), **except on Junk Yard**, where the clock alone decides |
| A local 00:00:00 lies in [started, ended] | a midnight game (`clock`) |
| `ran` is false, except on Junk Yard | not a midnight game (`not_counted`), even when the clock cannot be read |
| The clock was readable and midnight was outside the game | not a midnight game (`outside`) |
| Anything else | `not_checked`: never marked as a midnight game, never refused |

- **`ran` false clears a game the clock caught** (owner 2026-11-25). §25 says it does not; that is out of date.
- `ran_span`, or no `ran`, decides nothing: the clock rule applies. That includes Castcade's basic mode, whose reported start is not the game's own (§25).
- `midnight.setting` is stored and shown only. Permitting a game because the mode was off is later work.
- The title comes from the catalogue game the score resolved to. The ROM family is the fallback, because a cabinet's `rom` can be free text.

### 2. The device's own clock, as sent

The rule reads the start and end the device sent, before any `clock_offset` or server-clock correction. A clock the player changed is exactly what it must catch. The start is stored on the trail (`device_started_ts`), because a moved play's start is otherwise rebuilt from an observation, or is its end time when there is none.

### 3. A mark by default, and not a verdict

A midnight game lands, ranks and shows a chip of its own. It is not the `flagged` verdict: a cabinet has no verdict, `evaluateSanctioned` never reads these facts, and `witness_flag_mode` does not act on them. Evidence that holds only these two facts is not integrity evidence (`integrityEvidenceOf`), so sending them changes no Open play or Sanctioned result. The words state a fact and accuse nobody.

### 4. The tournament's box

`tournaments.refuse_midnight` (migration 234), off by default and for every existing tournament. It is a switch of its own: not a Sanctioned rule, not tied to `witness_flag_mode`, and usable in Open play and Sanctioned play. An update that leaves it out keeps it.

On, a midnight game is kept off **that tournament's** board, down the path a Sanctioned refusal takes:

- A desktop is answered `not_sanctioned` with the reason in `reasons`. A cabinet is answered `no_match`, as its contract requires.
- It falls to the player's Global record when no other board takes it and the device sends leftovers there. A board that does take it makes the play's one Global row, as before.
- **Its attempt stays used.** Otherwise setting the clock to 23:58 would void a bad game.
- The rules' verdict is stored as it is for a score that landed, unless Sanctioned play refused the score too; then both sets of reasons are given. The activity row and the Integrity panel say midnight, not Sanctioned, when the box alone refused it.
- The box is not a filter in `match`, so it changes no routing and needs no step in `missReason`.
- A move's preview asks the same question, so it cannot promise a board the landing would refuse.

## Consequences

- A score that landed before v2.299.5 never stored the data, so it cannot be marked or refused afterwards. Nothing is re-judged: ticking the box later leaves the scores already on the board, except that moving a play lands it again, under the box as it is then.
- The clock rule can be wrong for a basic-mode game: the sitting crossed midnight, but its last game may not have. `ran` false clears it when the machine has a counter.
- It can be got round. The device reports its own clock and time zone, and a score typed by hand is never checked, as in Sanctioned play. Limited attempts closes hand-typed scores.
- A host's Reinstate reads neither the box nor the Sanctioned rules. It takes only an over-the-limit play, so a midnight game the box refused cannot be reinstated; one that the attempt limit refused first can be, and lands marked. Left as it is.
- Titles are matched by name. In the VPS data (2026-12-01) each of the six names is one machine. A fan-made table with exactly one of those names would be treated as the real one.

## Alternatives considered

- **A Sanctioned rule.** Rejected by the owner (2026-11-24): Sanctioned play refuses every score without evidence, a cabinet's included, so the box would be no use to a room with cabinets.
- **The `flagged` verdict.** Rejected: a cabinet has none, and `witness_flag_mode` would have moved ranks.
- **Server-clock or `clock_offset`-corrected times.** Rejected: they would hide a changed device clock.
- **Giving the attempt back.** Rejected by the owner (2026-11-22), for the reason in §4.
