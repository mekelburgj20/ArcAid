# Architecture Decisions

This folder records load-bearing technical and product decisions for ArcAid in chronological order.

## Why this exists

Some choices in this codebase aren't obvious from the code:
- Why iScored username (not Discord ID) is the player primary key
- Why VPS image resolution walks `tableFiles[]` then `b2sFiles[]`
- Why we picked Pattern 3 (site-level handles, decoupled from provider identity) for global scoreboard auth

These docs answer "why is this so?" questions long after the original conversation has been forgotten. Code says **what**; ADRs say **why**.

## When to write one

Write a new decision doc when:
- A choice locks in a data shape, auth pattern, or external integration that future code will assume
- There were viable alternatives and we picked one for stated reasons
- The choice will need to be re-explained more than once to future contributors

You do **not** need an ADR for routine bug fixes, code style preferences, or anything already covered by `CLAUDE.md`.

## How to write one

1. Copy `0000-template.md` to `NNNN-short-title.md` where `NNNN` is the next number (zero-padded, e.g. `0001-identity-site-handles.md`)
2. Fill in the front matter and sections — keep prose tight
3. Set status to `accepted` once the decision is locked in
4. If a later decision overrides this one, update the `superseded-by` field rather than deleting the file
5. Add the new entry to the index below

## Index

| # | Title | Status | Date |
|---|---|---|---|
| 0001 | [Device-specific scoreboard preferences](0001-device-specific-preferences.md) | accepted | 2026-04-12 |
| 0002 | [Decoupled logo consumption paths](0002-decoupled-logo-paths.md) | accepted | 2026-04-14 |
| 0003 | [At-rest encryption for sensitive settings](0003-at-rest-secret-encryption.md) | accepted | 2026-04-19 |
| 0004 | [Catalogue identity is `(name, type, manufacturer, year)`](0004-catalogue-identity-index.md) | accepted | 2026-04-21 |
| 0005 | [Pin to Scoreboard uses `games.tournament_id IS NULL`](0005-pin-via-tournament-id-null.md) | accepted | 2026-04-21 |
| 0006 | [Score-platform stratification](0006-score-platform-stratification.md) | accepted | 2026-04-26 |
| 0007 | [Library = global catalogue](0007-library-equals-global-catalogue.md) | accepted | 2026-04-26 |
| 0008 | [Per-room game tags via `room_game_tags`](0008-room-game-tags.md) | accepted | 2026-04-26 |
| 0009 | [Tournament platform rules are orthogonal (game-level vs submission-level)](0009-tournament-platform-rules-orthogonal.md) | accepted | 2026-04-26 |
| 0010 | [User identity layer: many-to-one `user_mappings` + `user_profiles` display names](0010-user-identity-and-display-names.md) | accepted | 2026-04-28 |
| 0011 | [Deleted-score suppression tombstone for sync-resistant moderation](0011-deleted-score-suppression-tombstone.md) | accepted | 2026-04-30 |
| 0012 | [Per-account iScored Playwright session serialization via `IScoredSessionRegistry`](0012-iscored-session-registry.md) | accepted | 2026-05-02 |
| 0013 | [Cache validation via data watermark (no manual `invalidate()` in mutation paths)](0013-cache-watermark-validation.md) | accepted | 2026-05-02 |
| 0014 | [Manufacturer is the catalogue dedup discriminator; virtual IPDB links are references](0014-catalogue-manufacturer-dedup-guard.md) | accepted | 2026-07-12 |
| 0015 | [Multi-IdP identity linking: bidirectional Google<->Discord, snowflake-is-canonical, no un-merge](0015-multi-idp-identity-linking.md) | accepted | 2026-07-27 |
| 0016 | [Engine + device score provenance (supersedes 0006, partially 0009)](0016-engine-device-score-provenance.md) | accepted | 2026-07-30 |
| 0017 | [Live Event tournament format: rounds are `games` rows, `SCHEDULED` status, read-time aggregation](0017-live-event-tournament-format.md) | accepted | 2026-08-24 |
| 0018 | [Throwdowns are room-less: one nullable column, not a personal room](0018-throwdowns-are-room-less.md) | accepted | 2026-08-24 |
| 0019 | [Engine-scoped VR availability](0019-engine-scoped-vr-availability.md) | accepted | 2026-08-27 |
| 0020 | [Arcaid Witness: verify-join on exit ≈ created](0020-arcaid-witness-verify-join.md) | accepted | 2026-08-28 |
| 0021 | [Arcaid Witness: three tiers of verification](0021-witness-three-tier-verification.md) | accepted | 2026-08-29 |
| 0022 | [VPXS scores come from the launcher, and the game files its own observation](0022-vpxs-scores-from-the-launcher.md) | accepted | 2026-08-31 |
| 0023 | [Every score reaches the Global Scoreboard, unless the player opts out](0023-every-score-reaches-the-global-scoreboard.md) | accepted | 2026-09-01 |
| 0024 | [Auto-posted scores are deletable, and the delete survives the replay](0024-auto-posted-scores-are-deletable.md) | accepted | 2026-09-28 |
| 0025 | [A Season is a rotation option with a poll queue, and Arcaid owns the poll](0025-season-is-a-rotation-option-with-a-poll-queue.md) | accepted | 2026-10-17 |
| 0026 | [Pick by poll is a rotation method, and "admin decides" holds](0026-pick-by-poll-is-a-rotation-method.md) | accepted (amended 2026-11-29, v2.293.0: no-tables alerts DM the room's admins, no placeholder draft; amended 2026-11-27, v2.284.0: a tie chosen after its rotation starts the table) | 2026-10-18 |
| 0027 | [Integrity mode: Open play and Sanctioned play, and the one place evidence gates](0027-integrity-mode-open-and-sanctioned-play.md) | accepted | 2026-10-20 |
| 0028 | [One live work tracker: `WORK.md`, lanes, claims, a board](0028-one-live-work-tracker.md) | accepted | 2026-10-21 |
| 0029 | [Limited attempts: N game starts per player per table, witnessed by Castcade](0029-limited-attempts.md) | accepted | 2026-10-22 |
| 0031 | [In an event, a game the Witness saw start before the round opened does not count (by default)](0031-witness-flag-prevents-in-events.md) | accepted | 2026-10-23 |
| 0032 | [A device set to "Global Scoreboard only" sends to the Global Scoreboard only](0032-global-only-means-global-only.md) | accepted (built W26, v2.174.0) | 2026-10-24 |
| 0033 | [Room membership is tournament entry; misses go to Global with a reason](0033-room-membership-is-tournament-entry.md) | accepted (built W37–W39, v2.175.0–v2.179.0) | 2026-10-25 |
| 0034 | [The room owner decides whether a room is listed](0034-room-owner-decides-listing.md) | accepted | 2026-10-30 |
| 0035 | [A star is a star: one rating store per catalogue table, with a platform axis](0035-a-star-is-a-star.md) | accepted (built v2.207.0) | 2026-10-31 |
| 0036 | [Auto-pick is ranked choice over the room's queues, then a weighted roam](0036-auto-pick-ranked-choice.md) | accepted (built v2.219.0) | 2026-11-03 |
| 0037 | [One room activity log: a filterable timeline for room admins and the super-admin](0037-room-activity-log.md) | accepted | 2026-11-07 |
| 0038 | [Public boards show evidence, not its absence and not round timing](0038-public-boards-show-evidence-not-absence-or-timing.md) | accepted (built v2.239.0) | 2026-11-10 |
| 0039 | [ArcAid relays Castcade match control messages: in memory, keyed by invite code, paired device required](0039-castcade-match-relay.md) | accepted (built v2.242.0) | 2026-11-12 |
| 0040 | [A cabinet sends its logs when its player asks, and updates itself from a signed release](0040-witness-log-pull-and-signed-self-update.md) | accepted (built v2.246.0; amended by 0049) | 2026-11-13 |
| 0041 | [Map fixes go upstream; Arcaid does not hand players a cabinet workaround](0041-no-map-workarounds-on-player-cabinets.md) | accepted | 2026-11-19 |
| 0042 | [Shared UI parts wear Arcaid's own look; libraries carry behaviour only](0042-arcaid-look-over-library-defaults.md) | accepted (built v2.260.0) | 2026-11-22 |
| 0043 | [Practice mode: a player pauses their own attempts, and a pause only looks forward](0043-practice-mode.md) | accepted (built v2.266.0; amended 2026-11-29: the cabinet tile presses too) | 2026-11-24 |
| 0044 | [Global Standings: Arcaid Points, two views, and what a player's profile may hold](0044-global-standings-arcaid-points.md) | accepted (points, views and standard built, B32.2; appeals, B32.3; profile fields, B32.5) | 2026-11-27 |
| 0045 | [Shared Witness devices: a play belongs to who was playing when it started, and moves only by agreement](0045-shared-witness-devices.md) | accepted (not built; W131) | 2026-11-27 |
| 0046 | [The cabinet's backglass and DMD show pictures drawn by arcaid.app](0046-cabinet-frames-drawn-by-arcaid.md) | accepted (built v2.289.0-v2.290.0, cabinet 1.2.0) | 2026-11-28 |
| 0047 | [Cabinet Witness versions: unreleased work rides one next version, builds tell iterations apart](0047-cabinet-versions-one-minor-per-release.md) | accepted (cabinet 1.2.0) | 2026-11-28 |
| 0048 | ["Send scores to: Nowhere" is judged by when the game started](0048-send-scores-nowhere.md) | accepted (built v2.297.0) | 2026-11-30 |
| 0049 | [Cabinet test builds go through the update channel: a release is a version and a build](0049-cabinet-test-builds-by-version-and-build.md) | accepted (server v2.298.0, cabinet 1.4.0); amends 0040 and 0047 | 2026-11-30 |
| 0050 | [Midnight Madness: one rule, a mark by default, and a tournament box that keeps the game off the board](0050-midnight-madness-flag-or-refuse.md) | accepted (v2.299.5, v2.300.0) | 2026-12-01 |
| 0051 | [Video games compete like pinball: one catalogue row per version of the code, points or time per board, and evidence tiers](0051-video-game-competition.md) | proposed | 2026-12-01 |
| 0052 | [A game played on Nowhere is kept for its player alone, who can post it later](0052-post-a-nowhere-play-later.md) | accepted (built v2.301.2; amends 0048) | 2026-12-01 |
| 0053 | [Catalogue identity is anchored on source ids, VPS first for pinball; names are labels](0053-catalogue-identity-anchored-on-vps.md) | accepted (amends 0004; work C23) | 2026-12-02 |
| 0054 | [One play may count in many tournaments, linked, never duplicated](0054-one-play-many-tournaments-linked.md) | accepted (work B1, migration 273) | 2026-12-19 |
