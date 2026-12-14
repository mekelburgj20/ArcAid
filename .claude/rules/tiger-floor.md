---
paths:
  - "admin-ui/src/components/TigerFloor.tsx"
  - "admin-ui/src/components/ThemeFloor.tsx"
  - "admin-ui/src/components/__tests__/TigerFloor.test.tsx"
  - "admin-ui/src/lib/tiger*.ts"
---

# Tiger floor (the Speegle theme's stripes): rules

v2.299.0, G38. LeonSpeegle asked for navy tiger stripes; the owner picked "option D, Long" from mockups (2026-12-01).

- **Speegle only.** `ThemeFloor` mounts `TigerFloor` (its own lazy chunk) in the carpet's place when the theme is `speegle`, under the same Carpet floor switch. Every CSS rule ("Tiger floor" in `index.css`) needs a `.tiger-floor` on the page, and the two stripe colours are set only on `.theme-speegle .tiger-floor` (never in the theme's own block: `themeScopeParity.test.ts`), so no other theme can be touched. `TigerFloor.test.tsx` holds both.
- **Both colours are solid.** See-through navy over the yellow turns olive, and its text fails 4.5:1 from 15 %.
- **No Speegle ink can be read on navy (main text 1.16:1), so nothing may meet it bare.** `lib/tigerBacking.ts` backs whatever sits on the page, and the navy is not drawn until it has run (no canvas, or a privacy mode that scrambles canvas reads: amber only). It reads computed paint, never class names, so a new page needs nothing. Text over a surface painted by a SIBLING layer (card art) can't be seen by that check: add its root to `OWN_SURFACE`. The reverse also happens: a `.scoreboard-card-slot` that paints nothing (the compact ranking list and its wrapper in `ScoreboardSurface`) needs `data-on-page`, or its text stays bare (G44). A classic card made see-through by Card Transparency carries `data-see-through`, which puts the page colour under it.
- **It sets `data-tiger-*` attributes, `--tiger-fill` and, while it measures, `style.transition`. It never adds, wraps or moves a node** (React owns them). It marks in the MutationObserver callback, before the next paint, and stops at anything solid or hidden: a full walk took 1.3 s a change on Picks (4x slowed CPU), this takes about 50 ms.
- **The text band is a one-line-tall underline**, drawn behind the letters in Chromium, WebKit and Firefox (all checked). A `text-shadow` outline is bitten or olive at the edge. Only text that stands alone gets the two extra px at its ends (`ends`): a shadow paints over the letter before it, and React splits text into pieces.
- **The seeds in `lib/tigerStripes.ts` are the approved art.** Changing a seed, or the number or order of random draws, redraws it. `tigerColumn.ts` is separate so the art stays out of the main bundle: a room page with roomy margins is listed there.
- **Retuning Speegle's palette:** re-run `contrastAudit.cjs` (`tigerAudit`: every ink at 4.5:1 on the amber; worst today 5.40).
- **To check a change**, flood the floor with navy, hide the letters (`-webkit-text-fill-color`) and look for navy behind each line. Ordinary screenshots miss text no stripe happens to cross.
