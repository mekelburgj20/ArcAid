# The arcade list

`mame-parents.json.gz` is the list of arcade games a room admin searches in Add
Game (`src/services/ArcadeListService.ts` reads it). One entry per game.

It was generated from MAME 0.283's `-listxml` output by
`tools/build-arcade-list.mjs`. It holds names (the game's titles and MAME's short
set name), makers and years only: no game data, no pictures.

## Rebuild it

With the MAME version you want the list from:

```bash
mame -listxml > listxml.xml
node tools/build-arcade-list.mjs listxml.xml
```

The script writes this folder's file again. Add `--report` to see what it left
out; its comments say why. Do not edit the file by hand.

## Credit

The names, makers and years were collected by the MAME project:
https://www.mamedev.org
