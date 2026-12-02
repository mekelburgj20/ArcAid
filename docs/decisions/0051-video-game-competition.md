---
status: proposed
date: 2026-12-01
deciders: owner (open decisions listed below)
supersedes:
superseded-by:
---

# Video games compete like pinball: one catalogue row per version of the code, points or time per board, and evidence tiers

Not built. Evidence, numbers and phases: `docs/video-game-plan.md`.

## Context

Arcaid is mature for pinball and thin for video games. On 2026-11-28 the live
catalogue held two approved non-pinball games. The only working way to add one
with its art is the RetroAchievements import; IGDB is bulk-only and lands every
row as `pending`; a room admin can otherwise propose only a bare name, and
cannot propose an `arcade` game at all. Every score is a higher-is-better
integer, across about 85 sort sites.

Owner answers so far: time-based games are in scope; the player chooses the
platform, and original-hardware and emulator scores should probably be
separable ("I think yes"); arcaid.app is not commercial today and may one day
take donations.

A port is a different game (NES Donkey Kong has no cement-factory stage). The
same code on the original board, MAME or an emulated re-release is the same
game; what changes is fairness: settings, input lag, pause, save states.

Spikes on MAME 0.283 (2026-11-28 to 2026-12-01, no fork) and on the
RetroAchievements source showed:

- **A Lua script can identify the game, read its settings and score, and see
  pauses, state loads and speed changes.** All of it is reported by software on
  the player's PC.
- **Memory can be watched, but not by a per-frame check alone.** A real outside
  process changed play with 0 alarms from a frame-end comparison, by restoring
  the byte within the frame. Checking every CPU read against a shadow copy
  caught the same kinds of write, with 0 false alarms in six games.
- **Replay exposed every outside write that changed play, but a replay is only
  as honest as its starting state.** An `.inp` **carries the player's DIP
  switches**: a game recorded with 5 lives replayed with 5 lives on a verifier
  set to 3. It carries no NVRAM (where Robotron keeps its settings) and no
  resets. Comparing only score and inputs missed a changed NVRAM.
- **Hashes of the inputs sent during play match the recording**, and break when
  it is edited. They show when the inputs were committed, not who or what made
  them.
- **A random start delay is not a general defence.** A prepared input sequence
  gave the same Pac-Man game at all 13 delays tried.
- **Replay is fast on these games.** With input hashes and RAM checkpoints on,
  six games replayed at 14x (Donkey Kong) to 156x (Pac-Man) real time: one
  2.5-minute run each, up to three at once, on one fast desktop. Newer 3D and
  hard-drive games were not tried.
- **RetroAchievements leaderboards** are hardcore-only but keep only a player's
  best entry per board, with a score the client reports.

**No check on the player's PC closes the main gap:** a program that never runs
MAME can send "all checks passed" with a paired device's token. A signing key
stored on that PC can be extracted. Replay does close the made-up-score gap.

## Decision (proposed)

### Catalogue and boards

1. **A catalogue row is one version of a game's code.** The arcade original and
   each port are separate rows; the ways of running the same code are engines
   on that row.
2. **Arcade rows follow MAME parent sets** (recommended, not yet confirmed).
   Clones and revisions fold into the parent, except a curated list that plays
   differently. The exact set is recorded with the score, and a tournament may
   require one (as `games.required_rom` does for VPX).
3. **Sources:** MAME's list for arcade; RetroAchievements for consoles; a
   single-title IGDB lookup under its non-commercial terms, never the backbone,
   so it can be removed if arcaid.app becomes commercial; manual create with art
   as the backstop. One "Add a game" flow searches them.
4. **Video-game engines** join the provenance taxonomy (ADR 0016): original
   hardware, MAME, official re-release, console emulator. Player and tournament
   choose engine and device as for pinball.
5. **The measure belongs to the board, not the game:** `points` (higher wins) or
   `time` (lower wins, integer milliseconds), through one shared sort and format
   helper. A ruleset note sits on the card.

### Evidence

6. **Three Sanctioned levels for MAME**, the minimum chosen per tournament:

   | Level | Adds | For |
   |---|---|---|
   | **Sanctioned** | Castcade starts an approved MAME, checks it and always records; the verifier replays every score | Normal tournaments |
   | **Sanctioned + Input Proof** | Input hashes sent during play | Prizes, records, disputes |
   | **Sanctioned + Live** | A stream showing hands and screen | Major prizes |

   Each game profile records its measured replay speed. A game too slow to
   replay every score may use random replays at the Sanctioned level only, and
   the tournament page says so. Input Proof and Live always replay every score.

7. **Other evidence is labelled for what it is.** Original hardware, and
   re-releases and emulators with no Witness, use a video or stream link plus
   host review. RetroAchievements hardcore entries suit always-open boards only,
   never a timed window. A typed score is self-reported. None of these counts as
   a Sanctioned level above. Open play refuses none of them; the evidence is a
   badge (ADR 0027).

8. **Castcade starts MAME; it never joins a running one, and there is no fork.**
   - Approved `mame.exe` by SHA-256, from a list built from MAME's published
     installer hashes. Custom builds, WolfMAME included, are approved one by one.
     Every approved build stays available to the verifier.
   - `-noreadconfig`, Castcade's own folders and script, no other plugins, no
     cheats, no debugger. Castcade locks its script while MAME runs. Scripts are
     allowed by an approved list, never scanned for known hacks.
   - The player's button mappings are carried over without DIP switches or
     autofire.
   - A fresh approved NVRAM per recording. Settings kept in NVRAM are checked by
     field: play changes the high-score and bookkeeping bytes, so a hash of the
     whole file fails after one game.
   - One recording is one MAME run from power-on. A reset or state load ends
     that run's eligibility.

9. **Memory and code are checked on every CPU read** (RAM and ROM, opcode
   fetches included) against a shadow copy and an approved baseline, per game
   profile. Frame-end and periodic checks are extra signals, never the only
   check. A profile names every writer, mirrored address and memory bank. The
   script reports a heartbeat, because a callback error or a reset can stop the
   checks while MAME keeps running.

10. **The verifier trusts none of the player's starting state, and its result is
    the score that counts.** It replays with its own approved build, ROMs and
    NVRAM, and **reads the settings the game actually sees (`port:read()`) during
    the replay**, never its own configured values, which the `.inp` overrides.
    It compares score, lives, end frame and RAM checkpoints with the live
    report. It runs on the separate machine in decision 14. RAM checkpoints show
    that the two runs agree, not that the live run was honest: a faker can
    compute them from a clean replay of their own.

11. **Input hashes are committed during play.** Castcade sends a running hash
    every few seconds and the server timestamps it. Both the recording and its
    replay must reproduce the chain. This stops a recording being edited
    afterwards. A server nonce in the chain (not tested) would only stop old
    hashes being reused. Neither proves that a person made the inputs.

12. **A score waits as Pending verification, then counts once it passes.** On a
    game using random replays, a score that is not picked counts without one and
    is labelled "not replayed". A score that does not pass has one of two
    outcomes, and neither says "cheater":
    - **Not eligible:** wrong build, ROM set or script; settings or NVRAM not
      approved, as seen live or in the replay; a reset or state load; a stopped
      heartbeat; a missing recording; at Input Proof level and above, missing or
      late input hashes. The score does not count on that board, with the reason
      given. Where it goes next is open decision 1.
    - **Held for review:** any other replay mismatch; input hashes that do not
      match the recording; a RAM, ROM-read or code mismatch. The score does not
      count until a person decides, because a wrong profile or build can cause
      the same result.

    Pauses, speed changes, unknown loaded modules and score jumps are shown to
    the host as flags. They can prompt a closer look (or a replay, on a game
    using random replays) but never hold or refuse a score on their own. ADR
    0027's flag-only ruling on `score_plausibility` stands.

13. **Left out:** a fork; a kernel-level anti-cheat driver; scanning which
    programs can write to MAME (without administrator rights, Windows hid which
    process each handle targets, and ordinary apps hold thousands of
    write-capable handles); a strict list of allowed modules (Defender and the
    NVIDIA driver fail it); a start delay as proof against prepared inputs.

### Verification

14. **Replays run on a separate Windows PC the owner controls, never the Arcaid
    server.** The server had 1.9 GB of RAM when measured (2026-09-07), replays
    would compete with the live site, and player files and ROMs would sit beside
    the database and secrets. It runs Linux, where replaying these Windows
    recordings is untested.
    - The PC fetches jobs over outgoing HTTPS, so it needs no open ports. The
      protocol does not depend on which machine runs it. A second PC is ready
      before results are relied on for prizes.
    - A recording is an untrusted file. Each replay runs in a disposable VM with
      no network, personal files or Arcaid login, and with limits on time,
      memory, and compressed and unpacked size. A small program outside the VM
      does the uploads and treats everything from the VM as untrusted.
    - The verifier's login can only fetch its assigned jobs and submit their
      results, and can be revoked. Each result names the verifier and the MAME,
      ROM and profile versions.
    - Recordings stay private and are kept long enough to replay elsewhere: a
      leaked one can be a ready-made cheat (see the Pac-Man result above).
      Arcaid flags reused inputs; edited copies may still get through.
    - A score by the person running the verifier needs an independent replay.

15. **An offline verifier never passes or fails a score.** If a pending score
    could change the results, they are **Provisional**: no winner is announced
    and, in a rotation, the winner's pick waits. The round still closes on time;
    the next game may be delayed if it depends on that pick. A stuck queue
    alerts the owner and the host. The host may wait or finalize without the
    pending scores, which is recorded, but can never mark a score as verified.

16. **Invited verifiers before open volunteers, and no blockchain.**
    - Order: one trusted PC; then two or three invited verifiers who do not
      compete in what they check; an open pool only if capacity is needed, and
      only for everyday scores (two matching results plus random trusted
      rechecks). Volunteers are for uptime and independent checks; one PC is
      expected to handle the early load.
    - **Never a majority vote:** one person can hold several accounts. With five
      volunteers, two of them colluding, a random pair is both of them 10% of
      the time. Any disagreement goes to a trusted PC.
    - Once there are volunteers, prizes, records and top places always get a
      trusted replay. Arcaid assigns jobs at random, never from a verifier's own
      rooms or tournaments. It hides the claimed score, requires the score and
      RAM checkpoints back, and mixes in jobs with known answers. A false result
      suspends the verifier and rechecks every score it helped approve.
    - Volunteers need the same VM isolation and their own exact ROM sets. Arcaid
      never sends ROMs.
    - Arcaid already assigns the jobs and makes the decision, so a blockchain
      adds nothing. Results are signed and kept in a hash-chained log whose
      latest hash is published, with no player names or recordings in it.

## What this cannot stop

A bot, a macro controller, prepared inputs played live, someone else playing, or
attacks nobody tested: on CPU registers, chip-internal RAM, MAME's own variables
or the Lua detector itself. Sanctioned + Live is stronger evidence, not proof.
Replay proves only that the inputs produce the score: a fake client with a
recording that reproduces its score still passes. Below Input Proof, that
recording can be built or edited after the fact. On a game using random replays,
a made-up score is caught only if it is picked. Volunteer checks reduce
collusion but cannot rule it out.

## Consequences

- Room data keyed on the game name meets several approved rows with one name.
  That has to be settled before the catalogue grows.
- Once the shared helper exists, a new `score DESC` ranking is a bug.
- Every MAME game needs a tested profile (score, game over, settings, memory
  map, NVRAM fields), kept per approved build. No profile, no Sanctioned play on
  that game.
- Checking reads costs CPU time: at normal speed (headless, one run each),
  Robotron frame gaps over 18 ms rose from 195 to 415 in 2,400 frames. Normal
  play with video and sound must be measured before this is required.
- "Send scores to: Nowhere" (ADR 0048) covers all of this: for a game started on
  Nowhere, Castcade sends no input hashes and no recording, and the server keeps
  nothing.
- A verification queue, a hold queue, recording storage and a retention rule are
  new, and a verifier must be available for every Sanctioned tournament.
- Rotation close crowns a winner automatically from `submissions`. It must not
  crown a pending score, or ignore one that could win. Event standings and
  season points need the same rule.
- Pinball is not covered. A PinMAME ROM replay test (2026-12-01, two ROMs,
  scripted switches, no VPX) reproduced honest games and caught a memory edit,
  but recording stalled play and some solenoid settings gave false mismatches.
  Any pinball proposal gets its own ADR.

## Open decisions (owner)

1. **Pending, held and not-eligible scores against the Global rule** (ADR 0023:
   every score reaches Global unless the player opts out). Recommended: a
   pending score waits for its replay (so an offline verifier also delays
   Global), and a held score waits for its review. A not-eligible score falls
   through to Global as in ADR 0027, unless it is ineligible for a reset or
   state load, a stopped heartbeat, or a missing or late recording or hash;
   those are kept off Global too. All three need an exception to ADR 0023.
2. **Which PC runs the pilot, and who reviews holds?** Recommended: a spare
   Windows PC that can stay on, with the owner reviewing. Windows Home has
   neither Hyper-V nor Windows Sandbox, so the VM software must be chosen. A
   separate PC moves the ROMs off the server; it does not settle the copyright
   question.
3. **Game versions:** confirm decision 2 (MAME parent sets, curated exceptions).
4. **RetroAchievements account link:** a code in the profile motto
   (recommended), or their OAuth if it is live.
5. **Separate boards** for original hardware and emulators: always, or per
   tournament?
6. **Donations:** check IGDB's terms before adding any.
7. **A score that passes after the host finalized without it:** does it change
   the result? Recommended: no. It is shown as verified, but the finalized result
   stands.
8. **How long recordings are kept**, and whether players can download their own.
