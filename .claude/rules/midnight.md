---
paths:
  - "src/utils/midnightRule.ts"
  - "src/utils/sanctionedRules.ts"
  - "src/services/MidnightService.ts"
  - "src/services/VpxScoreIngest*.ts"
  - "src/services/WitnessEvidence*.ts"
  - "src/services/WitnessPlayMove*.ts"
  - "admin-ui/src/lib/midnight.ts"
  - "admin-ui/src/components/Integrity*.tsx"
---
# Midnight Madness — rules (W123)

Some 1995 to 1997 Williams / Bally machines start a one-minute multiball when the machine's clock, which PinMAME takes from the device, passes midnight during a game. The wire format is castcade `docs/arcaid-side-changes.md` §25; ADR 0050 wins where they differ. The ingest this plugs into is in `witness.md`.

## The rule (v2.299.5, W123.1)
- **ONE pure function, `evaluateMidnight` in `src/utils/midnightRule.ts`,** for desktop and cabinet alike; `MidnightService.resultFor` feeds it the game the score resolved to. Never copy a part of it.
- **Titles:** Congo, Dirty Harry, Johnny Mnemonic, Junk Yard, NBA Fastbreak, WHO dunnit. `midnightTitleOf` reads the catalogue game's names (the board game's linked row and own name, the Global row, what the device identified), then the ROM family (`congo_*`, `dh_*`, `jm_*`, `jy_*`, `nbaf_*`, `wd_*`). On any other title the result is NULL and nothing is shown, "not checked" included.
- **`midnight.ran` true = a midnight game, whatever the clock says** (`counted`). Otherwise the clock: a local 00:00:00 in [started, ended], both ends included, by `utc_offset` (minutes EAST) (`clock`, else `outside`). **`ran` false clears a game the clock caught, except on Junk Yard** (`cleared` / `not_counted`; owner 2026-11-25, §25's "does NOT clear" is out of date). `ran_span` and a missing `ran` decide nothing. `setting` is stored and shown only: `off` permits nothing yet.
- **`not_checked`** (no `utc_offset`, or missing or impossible times, and `ran` does not decide) is never flagged and never refused.
- **Only the DEVICE'S OWN times, as it sent them:** never `clock_offset`-corrected, never the server's clock. A changed PC clock is what this must catch. The end is `played_at`; the start is `witness_evidence.device_started_ts`, stored because a moved play's `startedTs` is rebuilt from an observation, or is its END when there is none (`VpxScoreInput.deviceStartedTs`).

## Evidence
- **`utc_offset` and `midnight` are parsed in `parseWitnessEvidence`** (each malformed part dropped on its own, never a 400) and kept even when nothing else came: a cabinet sends them. Such an object is marked `midnightOnly` and **is NOT integrity evidence. Test `integrityEvidenceOf(evidence)`, never the object's presence,** or a cabinet or an older Castcade gets a verdict it never had.
- Stored on every trail row (migration 233: `utc_offset`, `midnight`, `device_started_ts`, `midnight_result`) by `VpxScoreIngestService.trail`, every outcome. The result is judged once, at ingest; no backfill, and nothing re-evaluates it. A move takes the integrity evidence and the midnight facts each from the row that has them (`inputFor`), so it can lose neither; a reinstate keeps the row's.

## Showing it
- **By default a mark only: it is not the `flagged` verdict, no rank reads it, and `witness_flag_mode` = prevent does not act on it.** The public integrity read ships its own `midnights` map (`midnightMap`, midnight games only; any row of a score counts, and `counted` outranks `clock`).
- `MidnightChip` sits wherever the quit chip does: the game page's rows and history rows, "Where your plays went", the Integrity panel. The panel also shows the result, the stored evidence and "Midnight: not checked", and a midnight game that passed the rules never reads there as a plain Pass.
- **All words are in `admin-ui/src/lib/midnight.ts`: facts, never an accusation.** Castcade's basic mode reports a start that is not the game's own (the table's opening, or the last capture): the clock rule still applies to it (§25), and the chip's title says so.

## The tournament's box (v2.300.0, W123.2, ADR 0050)
- **`tournaments.refuse_midnight` (migration 234, default 0):** a midnight game is kept off THAT board. A switch of its own, in Open play and Sanctioned play: never a Sanctioned rule, never tied to `witness_flag_mode`. An update that omits it keeps it. On the form it sits outside the Integrity section (`MidnightField`), labelled "Deny Midnight Madness" (v2.301.4; the Activity diff uses the same words).
- **`VpxScoreIngestService.midnightRefusal` is the one question,** asked in `landOn` AFTER the attempt is bound (**the attempt stays used**) and by a move's preview. It is not a filter in `match`: no routing change, no `missReason` step, and another tournament that accepts the play still gets it.
- **It shares the Sanctioned refusal path** (outcome and wire `not_sanctioned`, cabinet `no_match`, W106's held Global fall-through), so **`not_sanctioned` does not mean Sanctioned play:** read `reasons`. When the box alone refused, the stored verdict is the badge a landed score would get, the activity row is `witness_midnight_refused`, and the Integrity panel says "held out (midnight)" (`outcomeLabel`). When Sanctioned play refused it too, both sets of reasons are given.
- Nothing is re-judged when the box changes, except a moved play, which lands again. Hand-typed scores are never checked (as in Sanctioned play). Reinstate reads neither the box nor the Sanctioned rules: a game the box refused is not over the limit, so it cannot be reinstated; a midnight game the limit refused first can be, and lands marked.
