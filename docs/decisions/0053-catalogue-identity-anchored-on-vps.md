---
status: accepted
date: 2026-12-02
deciders: owner (decisions 1 and 2 on 2026-12-02, accepted the same day; what to do with rows nothing vouches for is decided once the health report lists them)
supersedes: the "identity is (name, type, manufacturer, year)" half of ADR 0004, for pinball; its 4-step hierarchy stays as the fallback described below
superseded-by:
---

# Catalogue identity is anchored on source ids, VPS first for pinball; names are labels

## Context

A catalogue row has been doing three jobs at once:

1. **A game**: the real thing, Sega's 1997 X-Files machine.
2. **A source's record of it**: Legends Unchained's install folder `vpx-xfileshanibal`, a VPS table file,
   an OPDB machine, an AtGames title, a line of the old Wizard README.
3. **A name**: "The X Files", "X-Files (Sega 1997)", "X Files, The Hannibal Mod".

An import that could not place a record created a game row from it, and rooms reach games by name. Every
catalogue defect of the last months follows from those two habits. Measured on 2026-12-02 from the public
catalogue (approved rows only) and LU's manifest:

- **233 README-era Wizard rows** are source records stored as games. LU names table FILES, VPS names
  games, and no name rule closes that gap: 153 of them match no VPS row by name at all ("Medusa - JP",
  "Flintstones Cartoon Mod"). 37 also carry no `imported_from`, so the Old Wizard Rows tool cannot see
  them. "X-Files (Sega 1997)" is one: its picture file names the folder `vpx-xfileshanibal`, which
  today's manifest puts under VPS game `ImqfuWt4`, "The X Files (Sega, 1997)". The id knew; the name
  matcher never could.
- **244 approved rows have no `imported_from`.** The v2.301.3 link-blanking incident was one result.
- **201 names are held by more than one approved row.** Many are distinct machines (Domino: Gottlieb
  1968 and Williams 1952). A name cannot identify a game, yet `GlobalScoreService`'s fan-out still ends
  in two `LOWER(name) = LOWER(?) ... LIMIT 1` lookups that file a score on whichever row comes first.
- **ADR 0004's tuple depends on every source getting maker and year right.** The README did not ("Jake
  Mate" Petaco vs Recel, "Super Mario Bros. Mushroom World" Premier vs Gottlieb).
- **The id layer is clean.** No VPS, OPDB, IGDB, AtGames or RetroAchievements id is held by two rows.

## Decision

1. **A pinball catalogue row is anchored on its VPS game id** (owner, 2026-12-02), originals included.
   A pinball game VPS does not list is anchored on the id of the source that does (OPDB, AtGames, Steam).
   When VPS later lists it, the row is re-anchored (VPS id added, or merged into the VPS row) through the
   review queue below. When VPS splits or merges a game, the catalogue follows. Other types keep their own
   anchors (video games: ADR 0051). ADR 0004's name, maker and year rule is demoted to a safety check for
   rows that have no id; it never decides identity where an id exists.

2. **Every source record lives in one crosswalk**, keyed `(source, source_key)` UNIQUE, pointing at one
   game, and storing the name, maker and year as that source gave them plus how it was placed (`id`,
   `name`, `manual`). It generalises what exists per source today (`wizard_table_slugs`,
   `global_game_tables`, `global_game_roms`). Importers write records; a record is placed on a game, and
   a game row is created only by the rules in decision 3.

3. **How an incoming record is placed** (owner, 2026-12-02: unplaced imports go to a review queue). The
   queue holds back the catalogue's confidence, never the player:

   | Record | Result | Delay |
   |---|---|---|
   | Its key, or the VPS id it carries, is already known | Placed on that game | none |
   | Carries a VPS id Arcaid has not synced yet (LU manifest, a desktop's `vps_game`) | A game anchored on that VPS id is created; the next VPS sync fills it in by step-1 match | none |
   | No VPS id, but exactly one VPS game agrees on name (aliases included), maker and year | Placed, marked `name` for audit | none |
   | Anything else with a stable source key | A **provisional** game, usable at once (play, scores, Global), listed in the review queue | none for players |
   | No stable key at all (a name typed by a room admin) | Today's pending-approval flow: the room uses its game, Global waits for approval | unchanged |

   Review either confirms a provisional game (VPS really lacks it) or merges it into the right VPS game.
   A merge is lossless (`GlobalGameService.merge` moves scores, ratings and room links; the old name
   becomes an alias), so placing provisionally and correcting later beats making players wait a day. The
   cost: until review, a duplicate's Global board is split in two.

4. **Every row records its source.** `imported_from` is backfilled and then required; `field_sources` is
   always written.

5. **Rooms point at games by id.** `games.global_game_id` is filled wherever the name resolves to exactly
   one row, set on every new room game (`rememberCatalogueEntry` already does this for tournament games),
   and every reader (art, ratings, Global fan-out, `CatalogueEntryResolver`) uses it first. A read that
   still has only a name and finds two rows reports the tie; it never takes the first. Names stay on room
   rows (iScored and history need them) as labels.

6. **Names have separate jobs.** A display name from the anchoring source ("The X Files"), a sort name
   ("X Files, The"), and an alias list filled from every crosswalk record and today's `dedup_aliases`.
   One resolver turns a name into a game. `normalizeGameName` is not changed for this: its output is
   stored (`normalized_name`, `auto_score_suppressions.game_key`), and a change needs a migration.

7. **A nightly catalogue health report** (read-only) counts: an id held by two rows; a row with no
   source; a queued record older than N days; an exact name held twice with the same maker and year; a
   row no source vouches for and nothing references. The counts show on `/admin/catalogue` and an
   increase alerts the operator. **What happens to rows that nothing vouches for is decided once this
   report lists them** (owner, 2026-12-02); until then the 2026-11-21 ruling stands: README-era rows are
   merged, never deleted.
   **Amended 2026-12-26 (owner, C23.6): the owner reviews, then deletes.** The report's list of rows
   nothing vouches for and nothing uses has a tick box per row; a super admin deletes the ticked ones, each
   tested again as it goes, README-era rows included. Nothing is deleted without a tick, and a row in use
   is still merged.

### Order of work

1. The health report (read-only; the baseline and the measure of each later step).
2. Source on every row: backfill, then required.
3. The crosswalk, Wizard first (the folder map exists): README-era rows become crosswalk records and their
   game rows merge through Old Wizard Rows, which also reads the install folder from the picture's file
   name and sees unstamped rows. Then VPS tables, OPDB, AtGames, Steam.
4. Rooms by id, readers id-first; the name-only fan-out guesses go.
5. Display, sort and alias names.

## Consequences

- **Easier:** a merge or rename never strands a room game; duplicates from a new source show up in the
  queue instead of in the catalogue; every row can say where it came from; the health report shows
  whether the catalogue is getting better or worse.
- **Harder:** importers change from "upsert a game" to "place a record"; step 4 of the order touches
  every score path that looks a game up by name; a provisional duplicate splits a Global board until
  someone reviews it, so the queue needs regular attention.
- **Locked out:** creating a pinball game from a name alone when a VPS id route exists; storing a source's
  sort-form or file name as a game's name; resolving a name by taking the first match.

## Alternatives Considered

- **Fold in-word hyphens in `normalizeGameName`** (the first idea, from the X-Files report) - one of the
  233 leftovers would pair by it; the stored keys would need a migration, and the next variant (" - JP",
  "Sound Mod", a version number) needs another rule. Names cannot carry identity.
- **Delete every README-era row** - drops their scores, ratings and room links and strands name-keyed
  room games; contradicts the 2026-11-21 ruling. Revisited only for rows the health report shows nothing
  uses (decision 7).
- **Keep ADR 0004's tuple as the identity** - it holds only when every source spells maker and year the
  same, which the README never did, and it cannot tell a VPS original from its source machine.
- **Hold new records until reviewed, with no game created** - correct but makes a new table wait for a
  human; the provisional row gives the same review with no wait, because a merge loses nothing.

## Amendment, 2026-12-26 (v2.339.0): a tied name is asked about, never guessed

An event card "Batman" was saved with no link (Data East 1991 and Stern 2008 share the name). The board then drew the Stern art, because `GameArtService` still took the first row of a tied name, and the scores could not reach the Global Scoreboard. Three changes:

1. Saving an event table whose name several games share, with nothing to settle it, is refused (`GAME_NAME_SHARED`) until the host chooses.
2. `GameArtService` resolves nothing for a tied name. A list that knows its `games` rows reads the link (`artForGames`).
3. A play whose identity is certain does not match a card linked to another VPS game of the same name. This narrows W137 ("a name match is never refused for a different link"). Rows of one maker and year (a Pro and an LE), unlinked cards, rows with no VPS id and plays that name no machine keep matching by name.

## Amendment, 2026-12-27 (v2.339.0): VPS names win, and the exact game is saved everywhere

Owner: "VPSpreadsheet does not have a problem of duplicates. Can we not match the source and have game room owners pick the exact game and table they want?" Three changes:

1. **Names.** The VPS sync renames a game it anchors to VPS's name (194 differed, nearly all by a "(Maker, Year)" suffix, which kept that game out of every same-name choice). Maker, year and author are shown beside a shared name instead. The old name is kept as an exact alias and every lookup of a room's name falls back to it. A name a person chose stays. A rename waits while it would settle an unidentified room game by leaving one holder of the old name.
2. **Choice.** Every path that starts a game (activation, pin, pick, poll, Throwdown, event round, Discord) saves the catalogue id, and refuses a shared name with no choice. An auto-pick draws one of the games the tournament allows.
3. **Who answers.** A room's own admins are asked "Which game is this?" on their Dashboard and Game States pages.

The Global Scoreboard stays one board per game: a chosen VPS table version is a suggestion on the card, never a separate board.
