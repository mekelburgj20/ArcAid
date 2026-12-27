---
paths:
  - "src/services/WitnessNowhere*.ts"
  - "src/services/WitnessPrivatePlay*.ts"
  - "src/services/VpxScoreIngest*.ts"
  - "src/services/WitnessService.ts"
  - "src/utils/witnessRouting.ts"
  - "admin-ui/src/components/WitnessPrivatePlay.tsx"
  - "admin-ui/src/components/WitnessRecentPlays.tsx"
---
# "Send scores to: Nowhere" and private plays — rules

Routing and the ingest these plug into are in `witness.md`; attempts in `attempts.md`; shared devices in `shared-devices.md`.

## Nowhere (W136, v2.297.0, ADR 0048)
- **A play is not posted when its game STARTED while the player's Nowhere was on** (server clock, `playStartOnServer`, against `witness_nowhere_periods`, migration 231, `WitnessNowhereService`). Never judged on arrival: a cabinet re-sends up to seven days of games. Never delete a closed period. Throwdowns get nothing either.
- **It sits on top of the saved target and never overwrites it**, so a game already running still goes there.
- **A device path that handles a PLAY passes `atSec` to `getDeviceTarget` and stops on `nowhere` BEFORE the ingest and before any write or log line** (score, attempt; `/witness/report` tests its launch). The one write allowed is `WitnessPrivatePlayService.hold`, on the score path.
- Only the switch is logged (`device_scores_off` / `device_scores_on`). A Nowhere game uses no attempt (owner 2026-11-30).

## Private plays (W140, v2.301.2, ADR 0052)
- **`witness_private_plays` (migration 235) is read and written only by `WitnessPrivatePlayService`** (plus account deletion), and every read names the player, but for `heldCatalogueIds` (C23.6: the catalogue ids a held play could be posted to, nothing else, so the unused-row delete keeps them; shown as "a saved play"). Never copy a private play into `witness_evidence` or join the two: other people read the trail. The player's list is merged in the `/me/witness/plays` ROUTE, not in `WitnessEvidenceService`.
- **`payload` is the whole `VpxScoreInput`** minus the target, so a later post carries everything. A new field the score route passes to the ingest goes in `recordVpxScore`'s `play` object, which both paths use; a field added beside it is lost from private plays.
- **A post is `ingest({ ...input, post: { gameIds } })`.** `match` then takes only those boards, and only while `postable`: the table is open NOW (`inWindow` alone asks about when it was played), and the tournament is not Limited attempts or Sanctioned (`isSelfCorrectionLocked`). `postOptions` uses the same test. Never add a second copy or a host override.
- **`globalFallback` is on only when Global is the choice**, so a refused board never becomes a Global post.
- **`trail` writes nothing for a `post` that did not land** (`POST_LANDED`). Keep that check in `trail`, above the activity row. A refusal goes to the player (`REFUSED`, `notPosted`) and nowhere else.
- **A posted or deleted play is wiped (`status = 'done'`) but its `play_key` stays** until `PRIVATE_PLAY_DAYS` (30), which must stay longer than the seven-day re-send. The key leaves out the table name, because a re-send can resolve a better one.
- `hold` never throws and never logs what was played. `WitnessService.storeGameObservation` files the game observation for live and posted plays alike.
