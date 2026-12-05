# Style guide plan (G21 to G25)

Handoff for the style work that follows G20 (Account Settings, v2.256.0). Read this before starting
G21. Items live in `WORK.md` section G. Since 2026-11-22 this is also the UX plan: the 2026-10-19 UX
investigation is merged in (see "Merged with the UX plan" below), and the owner decisions are made
(see "Decisions").

## The brief (owner, 2026-11-17 to 2026-11-21)

- Pages are narrow on a full-screen desktop: "they look like they are mobile". G20 fixed Account
  Settings; the rest follow.
- The owner likes the Arcaid Witness look and the shipped Account Settings ("the page looks great").
- Asked (2026-11-18): does it now differ too much from the rest of the site, and should there be a
  style guide so every future change keeps one look? Yes to both (see below).
- Asked: the site shares an "AI vibe" with other generated sites, e.g. vpxtablemanager.com (Legends
  Unchained's Table Manager): same chips, cards and fonts. How do we look unique without losing the
  80s/90s neon (pinks, blues)?

## What is true today

- 4 of 65 pages wear the Witness kit (`/witness/install`, `/pair`, `/pair/:code`, Account
  Settings). Everything else uses `src/index.css` tokens: Inter body, JetBrains Mono for small data,
  Orbitron display, 11 themes (`lib/themeIds.ts`; 16 until G29, v2.263.0), 6 px corners.
- The kit (`admin-ui/public/aw-theme/aw-theme.css`, verbatim, never edit) is one fixed dark look:
  Audiowide brand, Orbitron display, Chakra Petch UI, tokens `--aw-ice/cyan/pink/chrome/gunmetal/red`.
  It cannot follow a light theme, so rolling it out everywhere would end room and personal themes.
- 33 files in `src/pages/` use `max-w-md` to `max-w-4xl` (Tailwind). Not every match is the page's
  outer cap (some are a paragraph or a modal), but the outer cap is the "looks mobile" cause on a wide
  screen; audit per page in G22.

## Why it reads like Table Manager (measured 2026-11-18)

`docs/design/style-probe.mjs <url>` tallies the computed styles of every visible element.

| | vpxtablemanager.com | Arcaid Account Settings (G20) |
|---|---|---|
| Display font | Orbitron, 96 of 171 text elements | Orbitron (headings, labels) |
| Labels | uppercase, 1.2 to 2.4 px tracking | uppercase, wide tracking (`.aw-label`) |
| Ground | `#080B14` navy-black + one cyan radial wash | navy-black + grid lines + washes |
| Cards | 1 px `rgba(77,227,255,.22-.34)` cyan outline, 8 to 14 px corners, cyan glow | same family |
| Chips | pill (999 px) with a glowing dot | jump-list chip with a dot |
| Lead accent | cyan `#4DE3FF` | cyan |

Some of that is the kit, some was added in G20 (dot chips, grid, capitals).

## What is Arcaid's alone

Present on the live site, absent from Table Manager:

1. **The slant.** The logo and the Global Scoreboard title lean about 10 degrees
   (`components/GlobalScoreboardTitle.tsx`, `skewX(-10deg)` plate, italic Orbitron 900).
2. **Chrome lettering on a purple plate.** Same component: the chrome gradient and the
   `#4A1D82 -> #1B0638` plate.
3. **Pink leads, cyan second** (`#FF2E63` neon on the trophy). Table Manager leads with cyan.

## The sketch (rejected by the owner 2026-11-22; kept for the record)

`docs/design/style-direction-sketch.html` (open in a browser; `?light` for the light version). It keeps
G20's layout (wide, five colour groups, jump list) and changes the skin:

- violet-black ground (`#0E0718`), no grid, no glows on panels;
- one chrome title on the purple plate per page, the only loud thing;
- the slant as a shape: buttons, colour ticks, status lamps (in place of pills and dots);
- sentence-case headings in Barlow / Barlow Condensed italic; Orbitron only in the title plate;
- scores in an orange dot-matrix display (Doto), as on a pinball machine;
- works in a light theme too.

Open risks seen in the sketch: Doto legibility at small sizes is untested; the 400 px logo PNG washes
out on a light ground. Fonts in the sketch load from Google Fonts; the app would self-host them like
the kit does.

## Decisions (owner, 2026-11-22)

1. **Where the fixed dark look applies:** personal and global pages only (Account Settings, My Rooms,
   My Tables, My Stats, Friends, Create Room). Room pages (scoreboards, lobby, results) keep their
   themes (16 then, 11 since G29) and get the width fix and the shared parts, not the dark skin. This is also the UX plan's
   "protected surfaces" question: the room Scoreboard cards, Global Scoreboard, kiosk and title styles
   are the product's signature; fix their contrast and text size, never quiet or flatten them.
2. **The sketch is rejected in full** ("I'm not a big fan"; "I'm more a fan of the G20 styles"): no
   purple title plate, no violet-black ground, and none of its smaller swaps (slanted buttons and
   lamps, sentence-case headings, Doto scores). The shipped G20 page is the look; G21 extracts it as
   it is.
3. **base-ui (pop-ups, menus, selects) and Sonner (toasts)** (owner, after the G23 mockup: "Let's go
   with both"): the libraries carry behaviour only (focus traps, Escape, stacking, timers, screen-reader
   announcements); every part wears Arcaid's own look (decision 6). Visitors download them with the site
   (about 9.5 KB gzip for Sonner, 38 KB for the dialog and sheet); the full installs live only in
   `node_modules` and the Docker build stage. First part shipped in v2.262.0 (G26, the room switcher's
   menu): measured, base-ui's Menu alone adds about 47 kB gzip to whatever chunk imports it, more than the
   estimate above, so a pop-up part is loaded on demand (`React.lazy`) and never from the main bundle.
4. **Impeccable** (an outside design checker for Claude: a rule list, a scored review command, and a
   check that runs after every UI edit): not decided. Revisit once G21's rules exist (G25). Do not
   install it while agents are mid-task: its hook changes every session's edits.
5. **The page background is an arcade carpet** (owner, from the G23 mockup): "Arcaid colours" on
   "Faint" strength, in place of the faint grid and the dim ARCAID logo. The kit's pink, cyan, violet
   and chrome only; the 90s yellow/orange/lime variant was not chosen. Shipped in v2.259.0 on
   `aw-screen--arcaid`, so every page G22 moves onto the shared page shell gets it; room pages keep
   their themes. Tiles: `admin-ui/scripts/arcadeCarpet.mjs`.
6. **Toasts wear the Arcaid look** (owner, from the G23 mockup: "Arcaid look toasts are amazing"; asked for
   because library-default toasts "look pretty similar to a lot of other current AI generated website
   artifacts"): the double-line neon triangle as the status mark (chaser lights while working), the score on
   spinning reels, a chrome pinball on a neon rail as the clock (stops on hover, the rail's end dismisses),
   a flicker-on double-line neon edge with the G20 top light bar, three at most in a plain column (no
   folding deck); errors pink, no clock, Dismiss. The same rule for every shared part: never ship a
   library's default look. Sonner carries the toasts' behaviour (decision 3). Shipped in v2.260.0 (#508); phones show them at the top, below the safe area, since v2.260.1 (#510, owner: at the bottom a stack covered dialog buttons). ADR 0042.

7. **The room name in the nav is one standard Arcaid button, and it switches rooms** (owner 2026-11-23, from the
   room-switcher mockup: "I like Arcaid Standard"; "Menu Arcaid look"; "the Arcaid 'Triangle' should be neon pink
   like the logo"): the room's logo and title in one fixed style on a desktop and on a phone, replacing the
   pixel font and the per-room Title Style there (the Title Style stays on the scoreboard, a protected surface).
   Clicking it lists the rooms you belong to in a menu that wears the toast look, with the current room marked by
   the logo's pink triangle. Shipped in v2.262.0 (G26); the offered alternatives (the room's own Title Style in
   the nav, a menu that follows the room theme) were not chosen.

8. **The rest of G23's parts, and the parts the personal pages need** (owner 2026-11-25, every recommended
   option of the G23 parts mockup, https://claude.ai/artifact/HJCfg6dePQkMy6ymUYARqN, source
   `tmp/g23-mockup/src.html` in the main checkout):
   - *Confirm pop-up:* the Arcaid slab, the toast and menu family, fixed dark on every theme: the double-line
     neon edge and top light bar in the tone, the logo's triangle beside a tracked-caps label, a plain title,
     Cancel + the action; pink for attention (Leave room), red for harm (Delete score); a corner ×; focus
     starts on Cancel. Not chosen: a pop-up that follows the room theme (it turned Leave teal on Paper).
   - *Form pop-up and phone sheet:* the same slab; on a phone it rises from the bottom, with a grab handle
     drawn as a short lit rail with the chrome pinball resting on it; dragging it down closes it.
   - *Fields:* the recessed well (a darker box set into the panel; its border and label light cyan while
     typing; an error in the problem tone with the triangle mark). Not chosen: a lit baseline with no box.
   - *Keyboard focus ring:* the lit ring, 2 px cyan, 2 px out, with a faint halo, for keyboard focus only.
   - *Loading:* placeholders in the shape of the content with an attract-mode glint crossing them (static
     with reduced motion), never a spinner in the middle. Not chosen: chaser bulbs.
   - *Empty states:* the sign switched off: the logo's triangle unlit, a title, one sentence, one button; the
     triangle flickers on while the button is pointed at or focused.
   - *Tabs:* rail tabs: tracked-caps labels over a lit rail, the chrome pinball rolls under the active tab,
     the active label in the lead colour; a row that does not fit scrolls sideways on a phone.
   - *Stat tiles:* lit tiles: the number big in the display face, a tracked-caps label, a short top light
     bar; tiles share one panel divided by faint rules, never a box per tile. Not chosen: score reels.
   - *List rows:* the menu row family (tile, wrapping name, caption, trailing action), offered as the one style.
   - *Content pop-ups* (owner 2026-11-26): the game quick view, the player quick view and the score-photo
     viewer are the same Arcaid slab, fixed dark on every theme, so there is one pop-up family (confirms, forms,
     toasts, the room menu). Inside it the content takes the default Arcaid theme's colours (first place and
     scores stay gold). Not chosen: content pop-ups in the room's theme (two pop-up looks).

9. **The Global Scoreboard takes the Arcaid look, around and on the cards** (owner 2026-11-26, variant 2 of the
   Global Scoreboard mockup, https://claude.ai/artifact/4mLgDwoPwpNc56QFmSg5mr, from
   https://claude.ai/artifact/MeniZDPbDxkTQY86PVuFRK): always dark on the arcade carpet whatever Light / Dark is
   set to; the header, search, room dropdown, category chips, Top 6 / My Score and the sort in the parts' look;
   each grid card's outer frame takes the kit panel's double neon edge and lit top rail. Everything inside a card,
   the HOTTEST BOARD hero with its shimmering border sweep, and the cards' own shimmer stay as they are ("I also
   like the 'Hero' card and the gleaming shimmering border animation"). An exception to decision 1's protected
   surfaces, limited to the cards' outer frame. Shipped in v2.278.0 (G36). Not chosen: variant 1 (around the
   cards only, frames untouched).

## The guide (G21, shipped v2.261.0)

Three parts, so it cannot drift the way a document alone does. As built:

- The parts are `admin-ui/src/components/parts/`: `ArcaidPage` (the fixed dark page shell), `PageShell`
  (a themed page; `lib/pageLayout.ts` `PAGE_WIDTH` holds the two widths, 1600 px and 52rem), `PageTitle`,
  `PanelGroup`, `Panel`, `JumpList`, `Button`. One component, two skins: under `ArcaidPage` a part emits the
  kit's `aw-*` classes exactly as G20 shipped them; elsewhere it emits `part-*` classes (`index.css`) that
  copy the kit's sizes and take their colours from the room's theme. `components/SettingsPanel.tsx` is gone.
- Account Settings is built from them. A pixel comparison with the page as shipped (mock data; desktop,
  laptop, phone) differs only at the buttons that were brought onto the one `Button`.
- `NeonButton` (52 files) and `NeonCard` (32) stay as they are until each page family moves in G22.
- The live page is Super Admin -> Style Guide (`/admin/style-guide`).
- Left for G22, on Account Settings itself: four labels under 12 px and four fields with no visible focus
  ring (the ring is a G23 part).

The plan it was built from:

1. **Shared parts in code**, taken from the shipped G20 page: page shell with the desktop widths,
   panel, group, button, page title, jump list. G20's `components/SettingsPanel.tsx`
   (`SettingsGroup`, `SettingsPanel`) and `public/aw-theme/aw-web.css` (`.aw-settings`, `.aw-group`,
   `.aw-jump`) are the start.
2. **A live page in the app** showing every part in every theme (super-admin only).
3. **A rule section** in `.claude/rules/admin-ui.md`: who the pages are for (players on a phone at a
   cabinet, often one-handed and in low light; room admins and mods, also on phones; unattended kiosk
   TVs), what to use, and what is banned. Write the banned list from G20 as shipped: its labels, chips
   and outlines are the standard on the dark pages, so the sketch-era bans on them do not apply. Add
   the UX plan's mechanics: no functional text under 12 px, no `transition-all`, no
   `focus:outline-none` without a visible ring, loading as skeletons not spinners, empty states that
   say what to do next, no new hex outside the tokens. `admin-ui.md` has room; check
   `npm run docs:check`.

## The rollout (G22)

One PR per page family, screenshots with mock data before each merge (owner preference):
personal/global pages first (the G20 look), then the narrow room pages (width, plus the scoreboard
contrast and text-size fixes only), then admin. Each page PR also takes that page's UX fixes from the
2026-10-19 analysis, recounted first: text sizes, boxes nested inside boxes, loading and empty states,
and (once G23 exists) its pop-ups and toasts on the shared parts. Player pages also get the phone
basics (tap highlight, `100dvh`, `theme-color`) and a worst-case-data check (32-character names,
13-digit scores).

## Merged with the UX plan (2026-11-22)

The 2026-10-19 UX investigation is `docs/design/ux-skills-analysis-2026-10-19.md` (findings, counts
from v2.163.0) and `docs/design/ux-skills-playbook.md` (its phased plan, now superseded by this file).
Its verdict: the colours and themes are strong; what reads as generic is the component layer
(bordered boxes everywhere, tiny tracked labels, 10 to 14 px type, hand-made pop-ups with no motion or
keyboard handling, copied spinners, bare empty states).

| UX plan phase | Where it went |
|---|---|
| 0. Broken animations, phantom colour classes, dev placeholders | Done: v2.258.1 (#432) |
| 1. `PRODUCT.md` / `DESIGN.md` from an interview; protected surfaces | One rulebook: G21's section in `admin-ui.md` (in `themes-style.md` since 2026-12-04). Protected surfaces = decision 1 |
| 2. Scored review of Scoreboard, Picks, Room Settings | G24, before G22 starts changing pages, and again at the end |
| 3. Primitives: dialog/sheet, toast, field, loading/empty, focus ring | G23, after G21's look parts; library choice is decision 3. Covers G5's dialog and toast half |
| 4-5. Admin and player page passes | G22: the same PR as the page's width and look change |
| 6. Scoreboard contrast and text size only | G22, room pages |
| 7. Edge cases, polish, re-review | End of G22; G24's second run |
| Docker sandbox on port 3002 | Dropped: the existing mock-data screenshot loop (local build + Playwright, live prod data for public pages) already covers pre-merge screenshots |
| Installing Impeccable and Emil Kowalski's skills | G25, decision 4 |
