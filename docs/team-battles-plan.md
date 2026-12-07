# Team battles and bonuses: plan

**Status:** design only, nothing built. The owner liked the mockup (2026-12-04) and starts design work after
round 1 of the Wizard Room's Limited Attempts tournament. Board item: **A19** (with A20, A21). Nothing here is an
owner ruling yet; section 4 lists what the owner still has to decide.

## 1. What it is

A tournament can be played by teams. The host pastes a roster before the start; Arcaid matches each line to a
player. Team standings are the members' placement points (Extinction points per table, summed by the team's
chosen rule) plus **bonuses**: small extra points for things like "first score posted" or "team in the lead at
halftime". Bonuses are shown as **badges drawn as lit pinball playfield inserts**. It started from the Wizard Room
Discord thread about the Limited Attempts team tournament (bonus ideas from the players there: First Blood,
Head Start, Third Time's the Charm, Better Late than Never, I'm Out, Don't Need 'Em, King of the Hill, leaders at
known or secret checkpoints, Fashionably Late, LeonSpeegle's player trades with golf-style handicaps).

## 2. Where everything is

- **Mockup canvas (private to the owner):** https://claude.ai/artifact/57D47Ba4AhaijDSMwHtehD. Boards:
  `#artboard-Main` (Teams page, desktop), `#artboard-Badges` (badge catalogue), `#artboard-PhoneTeams`,
  `#artboard-PhoneSheet` (a bonus opened in the phone sheet), `#artboard-Setup` (Room Admin: roster and bonuses),
  `#artboard-Badge` (the insert component). All data in it is sample data.
- **Local copy of the sources** (main checkout, git-ignored): `tmp/team-battles-mockup/`
  - `project/`: the canvas files. `Badge.dc.html` holds the finished insert drawing and the glyph library.
  - `badge-work/`: the badge designer's generator (`glyphs.js`, `insert.js`, `geom.js`), the contact sheet and
    `final-sheet.png` / `final-crop-28-40-4x.png`.
  - `board-renders/`: PNGs of every board; `render.js` redraws one without the canvas runtime:
    `node render.js project/Main.dc.html out.png 1440` (Playwright from the repo's `node_modules`).

## 3. Proposed design (what the mockup assumes)

### Bonus engine
- **Derive, don't award.** Bonuses are computed from `score_history`, attempts, `witness_evidence` and the team
  roster when standings are read, and frozen at the finish like `event_result`. A stored "award" goes stale on a
  void or reinstate (attempts.md), a score correction, a flag-mode re-verify, or the midnight rule. The ledger
  shows a bonus that moved after a void as a "Moved" row.
- **Host adjustments are separate rows** with a reason everyone can read, shown in the ledger. They are the only
  stored points.
- **Six bonus families**, each a badge shape and colour:

  | Family | Means | Shape | Colour |
  |---|---|---|---|
  | Race | first to do something; lights once | arrow | pink |
  | Checkpoint | who leads at a set time | circle | cyan |
  | Time held | time in front, added up | lozenge | gold |
  | Best at | a record, beatable until the finish | star | violet |
  | Condition | true or not at the finish | Arcaid triangle | ice |
  | Penalty | points off | plate | red |

- Each bonus also has a **scope** (player or team), **points**, a **tie rule** and an optional **exclusion
  group** ("one or the other": e.g. King of the Hill or Halftime Leader, not both; the second goes to the
  next team).
- **Race clock = the time Arcaid received the score** (server time), never the device's.
- **Raw scores are never added across tables**; only placement points are.
- **Bonus pool guidance:** the Setup page shows the pool as a share of all placement points (15 players, 5 tables
  = 600) against a 10 % line, so play still decides. Guidance, not a hard cap.

### Badge lamp states
lit = banked · glow (slow breathing, plus a bright ring so it reads without motion) = in play or held now ·
unlit = still open · "?" = sealed checkpoint · dim = out of reach for this team.

### Sealed checkpoints
A checkpoint at a secret time, provably not chosen afterwards:
1. At the start Arcaid picks the times ("Pick 2 sealed times for me"), adds a random secret, hashes
   (SHA-256) and publishes the result as the **seal**, shown on the page.
2. The times stay hidden, also from the host (who may play). A passed sealed time reveals nothing until the finish.
3. At the finish Arcaid reveals the times and the secret; a "Check the seal" page recomputes the hash.
4. The leader at a sealed time is derived from the score history at the finish, so voids and corrections count.

### Teams data
- `tournament_teams(id, tournament_id, name, color, sort_order)`
- `tournament_team_members(tournament_id, team_id, canonical_user_id, from_ts, to_ts, role)`. `from_ts` / `to_ts`
  allow LeonSpeegle's mid-tournament trades.
- Members are a subset of the tournament's roster (`tournament_roster`, invite-only rosters in witness.md), not of
  the check-in list.
- Roster import marks each line: **matched** (Discord / Arcaid name / iScored alias), **not in Arcaid yet**
  (invite link), or **two players match** (host picks).
- Team score rule: **sum** (default), **best K of N** (uneven teams, A20's "best 3 of 4"), or **average**.
- Teams **never** feed Global Standings (B32 ruling: teams dropped there).
- Format: the mockup assumes teams work on any tournament format, including a Limited Attempts tournament on
  several tables. **A19's current text says "build it ON the Event format"**: reconcile in the ADR.

### Look (G20 Arcaid look; style-guide-plan decisions 6 and 8)
- Gold = first place and scores only, so team colours are pink, cyan, violet, ice (never gold).
- Sheets and dialogs come in cyan, pink or red only; warnings are pink, never yellow.
- Score reels only inside toasts; page numbers are static Orbitron.
- Standings = a backglass with three score windows; teams as chrome balls on a lit rail; each team has an
  **insert bank**: every switched-on bonus in a fixed order, unearned ones unlit.
- Ledger opens with a pinball-style bonus count ("NEON NUDGERS · BONUS 3 × 2 = +6").
- "Bonus banked" toast bottom-right on desktop, in the approved toast look.

## 4. Open decisions for the owner

1. Teams on any format, or only on Event (A19's text)? The Wizard Room tournament is Limited Attempts.
2. "Game 3" in Third Time's the Charm: the player's 3rd attempt on a table, or the 3rd table? Attempt numbers are
   unreliable on Stern SAM tables (W67 split records): the mockup turns it off there until LU's fix.
3. "I'm Out": the mockup reads it as "first player with a score on every table". Confirm.
4. King of the Hill's badge family is gold while gold also means first place. Keep, or recolour the family?
5. Second badge pass to make the art more ownable: swap generic symbols (flame, shield, flag, hourglass,
   bullseye) for pinball parts (rollover-lane lights, pop bumper, plunger lane, ball in the trough, a "2X"
   insert); word inserts ("FIRST BLOOD") at large sizes. No art copied from a real machine.
6. The arrow insert still hints at a house at 28 px: try a chevron?
7. Setup is missing rows for Better Late than Never and Don't Need 'Em (the team rows show them).
8. Can the host see sealed times? (Proposed: no.)
9. Player trades with golf-style handicaps: in the first version or later?
10. Points per bonus: everything is +2 / −1 in the mockup.

## 5. Bonus catalogue (mockup)

| Bonus | Family | Rule | Data | Note |
|---|---|---|---|---|
| First Blood | Race | First score posted in the tournament | scores | |
| Head Start | Race | First team to a combined target on a named table | scores | host sets table + target |
| I'm Out | Race | First player with a score on every table | scores | decision 3 |
| Buzzer Beater | Race | Took the lead on a table in the final 24 h | scores | |
| Halftime Leader / Week 1 / sealed | Checkpoint | Team in the lead at a set time | scores | known or sealed |
| King of the Hill | Time held | Most total time in the lead | scores | |
| Third Time's the Charm | Best at | Highest score on a player's attempt 3 | attempts | off on SAM tables |
| Better Late than Never | Best at | Biggest gain from best of attempts 1–4 to attempt 5 | attempts | |
| Monster Ball | Best at | Most points on one ball | ball points | check Castcade sends per-ball points |
| Last Ball Hero | Best at | Most points on a game's final ball | ball points | |
| Cold Open | Best at | Best ball-1 score | ball points | |
| Midnight Madness | Best at | Best score from a game started in the midnight window | `midnight` | midnight.md |
| Giant Killer | Best at | Knocked the table leader off the top most often | scores | |
| Overachiever | Best at | Beat the placement your Arcaid Points predicted by most | points | needs B32 |
| Deep Bench | Best at | Best placement by a team's lowest-placed member | scores | team |
| Don't Need 'Em | Condition | Top 3 on a table with attempts left over | attempts | |
| Iron Will | Condition | Every attempt used, no quits, no hold-Start restarts | quit / restart | |
| Hot Streak | Condition | Three attempts in a row, each better | attempts | |
| One and Done | Condition | Top 3 on a table using its first attempt only | attempts | |
| Full Roster | Condition | Every member posts on every table by a checkpoint | scores | team |
| Rivalry | Condition | Beat your assigned rival team on most tables | scores | team |
| Fashionably Late | Penalty | Last team to have every member post a score | scores | −1 |
| Host adjustment | Penalty | Points added or taken off by the host, with a reason | host | ± |

Left out on purpose: **Last But Not Least** (lowest score pays throwing an attempt; the thread voted it down),
**Marathon** (longest game pays trapping the ball), **Never Tilted** (Witness stores tilt settings, not tilt
events), the "dump an attempt" bonus (rejected in the thread), and points per minute (pays quitting).

Witness data: per-ball points come from `witness_evidence.ball_points` (cabinet `balls=`; **Castcade support
unverified**), plus `quit` / `quit_ball`, restart reason, `midnight`, `utc_offset`.

## 6. Build order (proposed)

0. **ADR**: team storage, format scope (decision 1), the derive-don't-award engine, the seal.
1. Teams storage + roster paste/match on Room Admin (Setup board, steps 1–2). Teams page with placement-only
   standings (backglass, rail, breakdown).
2. Bonus engine for the score-only bonuses (Race, Checkpoint known times, Time held, Penalty) + ledger + host
   adjustments. Freeze at the finish.
3. The insert badge as an Arcaid part in `admin-ui` (SVG component, glyph library from `Badge.dc.html`), insert
   banks, phone sheet.
4. Attempt bonuses (attempts.md counting rules, SAM caveat), then sealed checkpoints + the check page.
5. Witness-only bonuses (ball points after confirming Castcade, quit/restart, midnight).
6. Discord: a "Bonus banked" embed through the existing announcement path (never a bare mention).
7. Later: player trades / handicaps, A20 team seasons, Overachiever after B32.

## 7. Traps

- A void, reinstate or correction must move bonuses (derive at read time, test it).
- SAM tables: attempt numbers can split (W67).
- Uneven team sizes: sum favours the big team, so offer best-K or average.
- Check each bonus for what it pays: longest game pays trapping the ball, points per minute pays quitting,
  lowest score pays throwing an attempt.
- Names resolve at read (never store labels in the frozen result).
