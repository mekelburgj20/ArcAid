# Video games: catalogue, measures and evidence (ADR 0051, proposed)

Research and tests of 2026-11-28 to 2026-12-01. The decision record is
`docs/decisions/0051-video-game-competition.md`; this file holds the evidence and
the phases.

## What production has (2026-11-28, v2.287.0, public `GET /api/global/games`)

- Approved non-pinball rows: **2**. "Super Mario Bros." (`video_game`, `nes`, `ra`)
  and "Pac-Man" (`arcade`, `arcade`, `ra`).
- "Galaga" finds only Galaga Pinball; "Donkey Kong" and "Centipede" find only
  pinball tables. Ms. Pac-Man, Robotron, Tetris, Tony Hawk's Pro Skater, Point
  Blank and Ridge Racer find nothing.

## How a game got in before C20.2.1 (code audit)

- **RetroAchievements**: the one targeted path. Search a local copy of RA's game
  list, import one title with art, approved at once. Room admin, super admin and
  players (5 per hour) share `src/api/raCatalogueHandlers.ts`. Covers 20 consoles
  (`scoreProvenance.ts` RA console map) and only games with an achievement set.
  Needs `RA_USERNAME` + `RA_API_KEY`.
- **IGDB**: bulk only, multi-hour, every row `pending`
  (`IGDBImportService.ts:687`); approvals page loads 200 rows and approves one at
  a time. No single-title lookup.
- **Super admin**: no create route and no art upload; maker, year, platforms and
  art are not editable on a row.
- **Room admin proposal** (`submit_to_global`): name, type (pinball, video game or
  arcade) and platforms picked from the known ones (`GameProposalService`, since
  C20.1); no maker, year or art.

## How a game gets in since C20.2.1 (Add a game)

Room Admin -> Game Library -> Add Game is one flow (`AddGamePanel`,
`AddGameService`). The admin types a title once and four lists answer, each on its
own: the Arcaid library (waiting games included), the arcade list (MAME),
RetroAchievements and IGDB.

- **A pick** is usable at once, with no review. Its source's id is its identity
  (`mame`, `ra`, `igdb` records), so two rooms picking it get one game.
- **By hand** (video and arcade): type, maker, year, platforms, picture. Usable at
  once, then in the super admin's review queue (New games to review), 10 per room
  per day.
- **Pinball** is unchanged: checked, then sent for approval.

Steps for Galaga: before, about eight across two people, waiting for approval, a
bare name. Now: Add Game, type the title, Enter, Add. It has maker, year and (when
RetroAchievements has the title) a picture, and the same panel offers Activate and
Pin.

**The arcade list** is `arcade-list/mame-parents.json.gz` (88 KB), built by
`node tools/build-arcade-list.mjs <listxml.xml>` from MAME's `-listxml`. MAME
0.283: 49,383 machines -> 4,602 games, one per parent set, findable by 6,003
names. It leaves out devices, BIOS sets, mechanical and coinless machines, slot
and betting machines, machines with no screen, and home cartridges in a coin
cabinet; the script prints the counts (`--report`) and its comments say how each
is told. The parent set is the identity (ADR 0051 decision 2, still proposed);
the per-version identity of phase 3 is not built.

## What a super admin can do since C20.2.2

- **Edit** (Global Catalogue, Approvals): name, maker, year, type, platforms,
  picture. Imports leave an edited field alone until it is given back ("Let the
  next import set it again"). A game a pinball-only source names stays Pinball, and
  one IGDB, RetroAchievements or the arcade list names cannot become it; Arcade and
  Video game swap freely. A change that takes a game out of a tournament it is in,
  or removes a platform with scores on it, is asked about first. Scores never move.
- **Approve many** (Approvals): tick games, or all that are shown, up to 200 at
  once; a game that could not be approved is named with the reason. The list pages
  through IGDB's bulk rows and can be searched.
- **Same name, other type**: 'Arcade "Galaga" also exists as a pinball table' where
  a game is approved, edited or kept. It never stops anything.

## End-to-end test (local demo instance, fresh DB, 2026-11-28)

Room "Video Game Demo": Galaga (arcade), Super Mario Bros. (NES), Tony Hawk's Pro
Skater 2 (PS1), Donkey Kong (arcade). Each went in through Add Game -> propose ->
super-admin Approve (about eight steps, a bare name). Tournament creation (Rotation,
mode Video Game), activation (two clicks per card) and the player submit sheet all
worked; nine scores landed and every board and game page rendered.

Bugs found (1-4, 6 and the lost click in 9 are fixed by C20.1; each text below is
the state the test found):

1. **Fixed (C20.1).** Arcade rows show as Pinball in the room Game Library and are hidden by the
   Video Game filter: `src/api/routes/rooms.ts:4174` (also the fallback insert in
   `src/engine/gameCreation.ts:82`). Affects Pac-Man on production.
2. **Fixed (C20.1).** A room admin cannot propose an `arcade` game (`src/api/schemas.ts:715`).
3. **Fixed (C20.1).** A new game's room-default card art cannot be saved ("Game not found in room
   library"): `GameLibraryService.setRoomGameStyle` only UPDATEs a
   `game_room_game_library` row nothing creates
   (`src/services/GameLibraryService.ts:41`).
4. **Fixed (C20.1)** for new proposals and CSV rows (`MAME` is filed as Arcade, an
   unknown platform is refused); a row stored before that keeps its raw platform
   until a super admin edits it. A free-text platform the taxonomy does not know (`MAME`) is stored raw; the game
   then reads "Unspecified" everywhere and the CSV import refuses it. Workaround:
   room tag `arcade`.
5. **Fixed (C20.2.1)** where a game is added, pinned or activated: every type is
   shown, and the pin and the activation carry the row picked. The CSV import and
   the game page still go by name. Same-name rows of different types are not flagged at proposal ("Galaga" as
   Pinball vs arcade). Two approved "Galaga" rows then break the CSV import
   ("Multiple catalogue games share this name") and the game page's per-platform
   ratings.
6. **Fixed (C20.1).** A room admin cannot see their own pending proposals; re-checking one says it is
   "already in the catalogue".
7. Pinball wording on video-game pages: "tables", "table authors", "HOT TABLES",
   "e.g. Medieval Madness", "(VPX, FX, a real machine)", an iScored lineup button
   in a Standalone room, a 120-day default cooldown.
8. Portrait box art is centre-cropped to the card's landscape header.
9. Lesser: the first "Submit to global catalogue" click is lost while the
   "Similar game found" note shows (**fixed, C20.1**); Help (**fixed, C20.2.1**) and the Onboard text still describe local
   room-admin creation; catalogue delete uses a native browser confirm.

## Spike: MAME emulator Witness (MAME 0.283, owner's PC)

No fork: a Lua script via `-autoboot_script`.

| Capability | Result |
|---|---|
| Set, parent, version, source file | works (`emu.app_version()`, `system.name`, ...) |
| ROM check | `-verifyroms` works; in-memory CRC needs per-driver exceptions (Galaga patches one gfx ROM at load) |
| DIP switches vs factory default | works (`type_class == "dipswitch"`, `defvalue`), but not for games that keep settings in NVRAM (Robotron has no DIP fields) |
| Live score | works by memory address. Galaga: video RAM `0x83F8-0x83FD`, one digit per byte, ones first, `0x24` blank. Donkey Kong: packed BCD `0x60B2-0x60B4`, low digits first |
| Game over | works. Galaga `0x9201` (3 playing, 1 attract); Donkey Kong `0x6005` |
| Pause, save-state save/load, slow motion | detected (notifiers; `video.throttled` / throttle rate) |
| `-cheat`, `-rewind`, `-speed`, debugger options | readable |
| Memory poke | Corrected 2026-11-30: the first run's "write tap missed it" was a spike bug (the tap handle was garbage-collected, so the tap stopped). A kept tap sees a poke made through MAME's address space. A shadow copy of work RAM, fed by write taps on EVERY CPU and compared each frame, sees a direct write to the backing RAM (a stand-in for an outside tool; no real external process tried) one frame later. Galaga, one run each, 3000 frames: 0 false alarms with all three CPUs tapped, 57,281 with only the main CPU; about 1 ms per frame (round 2 measured about 0.18 ms with a faster compare). "One frame later" holds only if the change lasts until the compare: see round 2. Not covered: bytes never written, a poke overwritten within the frame, ROM/code, MAME's own variables. `shadow.lua` |
| `.inp` replay | reproduces the score (Galaga 3840 = 3840; DK 400 = 400); a poked run (claimed 93840) replays to 3840; a state load stops playback at that frame |
| Replay speed headless | Galaga about 32x real time; Donkey Kong about 11x |
| Version | the `.inp` header names the MAME build, playback does not enforce it; a different build desyncs, so replay with the recording's build |

Limits: a bot or tool-assisted `.inp` replays perfectly; slow-motion play replays
perfectly unless the per-frame speed stored in the `.inp` is read; everything the
script says is self-reported. A replay also needs the same starting NVRAM and no
unrecorded resets, and it takes its DIP switches from the `.inp` (below).

## Spike, round 2: attacking the checks (MAME 0.283, 2026-12-01)

Not elevated; the outside writer touched only the MAME it launched. Repeated
"clean" runs replay the same deterministic game, so they are weaker evidence
than their number suggests.

- **Outside process writes.** The frame-end shadow caught lasting changes (Galaga
  score 2/2, DK lives). It missed changes restored within the frame: 0/100
  quick lives changes (no effect on play) and 0/3,600 timed input-byte writes
  over 4 runs (all 4 changed play). It caught 34/60 timed Mario position
  writes. Replays diverged in every case where play changed.
- **Per-read checks** (every CPU read against the shadow): 30/30 Mario writes
  plus the control; 303 mismatches on the input-byte attack against 0 from the
  frame compare (one run each). 0 false alarms in 3 runs each of Galaga, DK,
  Robotron, Pac-Man, Ms. Pac-Man and Centipede (20.7-67.3 million reads per
  run; Robotron reads below `0x9000` left out for ROM banking).
- **Cost** (ms per frame: off / frame shadow / + reads): Galaga 0.34/0.52/0.75,
  DK 1.03/1.38/2.02, Robotron 0.22/1.12/1.34, Pac-Man 0.09/0.18/0.42, Centipede
  0.39/0.87/1.08. At normal speed, headless, 2,400 frames, one run each, frame
  gaps over 18 ms were Galaga 224/257/255 (overlapped other tests), DK
  275/317/364, Robotron 195/383/415. Rendered play with sound: not measured.
- **Profile and script traps.** Pac-Man writes through mirrored addresses (44
  false mismatches until the mirrors were tapped). `read_u64` fails on values
  with the top bit set; use `read_i64`. A callback error leaves MAME running with
  the detector dead. A soft reset re-runs the script; after a hard reset the old
  frame callback survives with dead taps. Keeping handles in globals is not
  enough.
- **Code.** Region baselines were identical over 3 launches of six games
  (1.2-3.3 ms per check). A periodic check caught a lasting DK patch, and 0 that
  were removed between checks, although the patch saved a life. A read tap on
  every ROM read, opcode fetches included, caught both; 0 false alarms in 43.0M
  reads (DK only, 1.17 -> 1.72 ms per frame). Not covered: separate opcode
  spaces and recompiled code.
- **Robotron NVRAM.** Settings live in battery-backed RAM. Play changed bytes
  only in `0x102-0x131` and none in `0x000-0x08f`, so check fields, not a
  whole-file hash (a new high-score entry was not confirmed). Set to 5 turns and
  with its checksum fixed, replaying the same recording gave the same score and
  input chain, but game over moved from f4312 to f5594. With no NVRAM the game
  never started and the input chain still matched. RAM checkpoints matched 30/30
  live vs replay in six games, and differed at the first one for 5 turns.
- **Input hash chain** (SHA-256 over emulated time and every port): live vs
  replay 30/30 in five games; live vs `.inp` parse 30/30 in four and 16/16 in a
  separate Centipede run (with the recorded previous analog position). An edit
  broke the chain from that interval on in 4 games. Skip the extra first record
  at time 0 and callbacks while paused. Resets and Lua analog overrides are not
  recorded. No server, network, server nonce or real analog device was tested.
- **Random start delay.** Pac-Man: no defence (same game at all 13 delays, to
  game over). Galaga: weak (results repeat at multiples of 32 frames). Ms.
  Pac-Man: all 26 tries differed. Robotron: 21/26 differed. Donkey Kong: 16/26
  (weak bot). A bot that reacts to the game is unaffected.
- **Scanning for outside programs.** Handle targets are hidden from a
  non-administrator (duplicating handles was not tried); 257-259 processes held
  write-capable handles, Castcade included. The module list takes 2-4 ms, but
  Defender and NVIDIA files fail a strict list. No injected-DLL control was run.

**An `.inp` carries the player's DIP switches (separate check, 2026-12-01).**
MAME 0.283 `ioport.cpp` records each port's `defvalue` every frame and playback
restores it. Galaga recorded with Lives = 5 and replayed with fresh cfg and NVRAM
folders: the game's port read 5 at callbacks 10, 300 and 590 while the verifier's
own `user_value` was still the factory 3. The control with no `.inp` read 3. One
run each, attract only. The verifier must read the port during the replay.

**Published builds.** The owner's `mame0283b_x64.exe` matches the SHA-256 GitHub
lists for the official 0.283 release, and the `mame.exe` inside it is identical to
the installed one (`b66d8af7...cdc0db`).

**Replay speed (from round 2, 2026-12-01).** MAME's own "Average speed" for one
headless replay of about 2.5 minutes per game, up to three at once on an
i9-12900KF, with input hashes and RAM checkpoints on and per-read checks off. The
last two columns are scaled from that run, not measured:

| Game | Speed | 10-minute session | 1-hour session |
|---|---|---|---|
| Pac-Man | 156x | 4 s | 23 s |
| Ms. Pac-Man | 152x | 4 s | 24 s |
| Robotron | 72x | 8 s | 50 s |
| Centipede | 38x | 16 s | 1 min 35 s |
| Galaga | 38x | 16 s | 1 min 36 s |
| Donkey Kong | 14x | 44 s | 4 min 22 s |

MAME startup, upload, queueing and the unbuilt verifier's other checks are extra.
A replay starts at power-on, so earlier games and idle time in the recording
count. Donkey Kong with per-read checks on ran at about 6.5x, but a trusted
verifier does not need them. The recordings were 47-75 KB each (scripted inputs;
real play may be larger). Newer 3D and hard-drive games were not tried.

**Where replays can run.** The Arcaid server had 1.9 GB of RAM, 1.2 GB available,
on 2026-09-07 (`docs/infrastructure-improvement-plan.md` section 1.2, which rules
out staging there); it was not re-measured, and neither was MAME's memory use. It
runs Linux, and no Linux replay of a Windows recording was tried. At the speeds
above, 100 ten-minute Donkey Kong sessions are about 73 minutes one at a time, or
about 25 minutes three at once, so one PC is enough to start. ADR 0051 decisions
14-16 hold the design.

**Volunteer computing precedent.** [BOINC](https://github.com/BOINC/boinc/wiki/Job-replication)
accepts a job when results from two different hosts agree.
[Adaptive replication](https://github.com/BOINC/boinc/wiki/adaptive-replication)
does not trust a host before 10 consecutive valid results (CV); after that it
still replicates with probability 1/CV, and an invalid result resets the count.
BOINC warns of malicious volunteers; the pages read do not cover collusion.
Unlike BOINC's jobs, ours open files made by players.

Scripts and summaries (git-ignored, main checkout): `tmp/emu-witness-spike/`,
`tmp/emu-witness-spike2/`, `tmp/emu-witness-spike3/`.

## Spike: RetroArch 1.21.0 network commands (Mesen, NES Donkey Kong)

`GET_STATUS` (content, CRC, PLAYING/PAUSED), `READ_CORE_MEMORY` and `VERSION`
answer. Save state, fast-forward, rewind and hardcore cannot be read over the
network (`GET_CONFIG_PARAM` answers `unsupported`); `--verbose` logs state
save/load. `WRITE_CORE_MEMORY` is open to any local program. Usable for identity,
live score and pause; not enough alone for Sanctioned play.

## Spike: RetroAchievements leaderboards (docs + RAWeb source, no live calls)

- `API_GetLeaderboardEntries` and `API_GetUserGameLeaderboards` return score,
  format, `RankAsc` (lower is better) and submit/update date.
- One row per (leaderboard, user), overwritten only by a better score: a run inside
  a tournament window is invisible unless it beats the player's all-time best.
- Hardcore-only submissions; the client reports the score and its check value has
  no secret; offline entries can be dated up to 14 days back.
- Verdict: pinned and long boards yes; windowed rotation cards partial; event
  rounds no.

## Sources and terms

- IGDB: free for non-commercial use under the Twitch developer terms; commercial
  use needs a partnership. arcaid.app is not commercial today (owner); check the
  terms before adding donations.
- MAME `-listxml`: set names, parent/clone, maker, year; no art, no search API.
- Arcade Museum (KLOV) forbids reuse; link out only.

## Phases

1. **Fixes** (done, C20.1): bugs 1-4 and 6.
2. **Add a game**: (a) done, C20.2.1: the room admin's one flow above, with the MAME
   list, the single IGDB title (non-commercial terms), adding by hand with a picture
   and same-name warnings across types; (b) done, C20.2.2: the super admin's edit
   of name, maker, year, type, platforms and picture, approving many at once, and
   same-name notes there (below).
3. **Identity**: one row per version of the code; settle same-name room data
   (naming or `global_games.id` keys).
4. **Measures**: `points` / `time` per board, the shared sort and format helper,
   time entry on web and Discord, ruleset note.
5. **Evidence**: (a) video/stream link + host review queue (Arcaid only); (b) the
   Castcade MAME adapter and first game profiles, always recording, measured with
   video and sound on; (c) one isolated verifier PC, with its own starting
   state, reading the settings the game sees and replaying every score
   (random replays only for games too slow for that, at the Sanctioned level),
   plus Pending verification, Provisional results and the offline rules;
   (d) input hashes sent during play; (e) a second verifier PC, then two or
   three invited verifiers; (f) an open volunteer pool, only if needed. No
   tournament offers Sanctioned before (c); Input Proof and Live also need (d),
   and results are not relied on for prizes before (e)'s second PC.
6. **Polish**: video-game wording through `getTerminology(mode)`; portrait art on
   cards.
