import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { NO_TITLE_MATCH, rankTitle, titleTokens } from '../utils/titleMatch.js';

/**
 * The arcade list (C20.2.1): every coin-operated video game MAME knows, one
 * entry per PARENT set, with the names all its sets go by. A room admin
 * searches it in Add a game.
 *
 * The file is `arcade-list/mame-parents.json.gz` at the repo root, built by
 * `tools/build-arcade-list.mjs` from MAME's `-listxml` (the filters and the
 * format are there) and copied into the image by the Dockerfile. It is found
 * from this file's own place, so `src/` (vitest) and `dist/` (Docker) read the
 * same one. Read once, on the first search, and kept (about 300 KB).
 *
 * The parent set name is the game's identity (ADR 0051 decision 2): the key of
 * its `mame` record in `catalogue_records`.
 */

/** The record source and `imported_from` label of a game added from this list. */
export const ARCADE_LIST_SOURCE = 'mame';

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'arcade-list', 'mame-parents.json.gz');

export interface ArcadeGame {
    /** MAME's parent set name, e.g. `puckman`. */
    set: string;
    maker: string | null;
    year: number | null;
    /** The parent's own title first, then its clones'. */
    titles: string[];
    /** Licensees and other makers of its sets ("Midway" for `puckman`). */
    otherMakers: string[];
}

export interface ArcadeHit extends ArcadeGame {
    /** The name that matched: what the game is added as. */
    title: string;
}

interface Loaded {
    version: string;
    games: ArcadeGame[];
    tokens: string[][][];
    bySet: Map<string, ArcadeGame>;
}

export class ArcadeListService {
    private static file = DEFAULT_FILE;
    private static loaded: Loaded | null = null;

    /** Tests only: read another file; null puts the shipped one back. */
    static setFileForTests(file: string | null): void {
        this.file = file ?? DEFAULT_FILE;
        this.loaded = null;
    }

    private static load(): Loaded {
        if (this.loaded) return this.loaded;
        const data = JSON.parse(zlib.gunzipSync(fs.readFileSync(this.file)).toString('utf8')) as {
            mame: string;
            games: Array<[string, string | null, number | null, string[], string[]?]>;
        };
        const games = data.games.map(([set, maker, year, titles, otherMakers]) => ({
            set, maker, year, titles, otherMakers: otherMakers ?? [],
        }));
        this.loaded = {
            version: data.mame,
            games,
            tokens: games.map(g => g.titles.map(titleTokens)),
            bySet: new Map(games.map(g => [g.set, g])),
        };
        return this.loaded;
    }

    /** The MAME version the list was made from, and how many games it holds. */
    static info(): { version: string; games: number } {
        const { version, games } = this.load();
        return { version, games: games.length };
    }

    static get(set: string): ArcadeGame | null {
        return this.load().bySet.get(set) ?? null;
    }

    /** The game's own spelling of a name it goes by, or its first name when it has no such name. */
    static titleOf(game: ArcadeGame, wanted: string | null | undefined): string {
        const w = (wanted ?? '').trim().toLowerCase();
        return game.titles.find(t => t.toLowerCase() === w) ?? game.titles[0]!;
    }

    /**
     * The games whose name, or a name one of their sets goes by, matches:
     * closest match first, then a game's own name before a clone's, then the
     * older game.
     */
    static search(query: string, limit = 20): ArcadeHit[] {
        const q = titleTokens(query);
        if (q.length === 0) return [];
        const { games, tokens } = this.load();
        const hits: Array<{ hit: ArcadeHit; rank: number; clone: number }> = [];
        for (let i = 0; i < games.length; i++) {
            let best = NO_TITLE_MATCH;
            let at = -1;
            for (let t = 0; t < tokens[i]!.length; t++) {
                const rank = rankTitle(tokens[i]![t]!, q);
                if (rank < best) { best = rank; at = t; }
            }
            if (at < 0) continue;
            hits.push({ hit: { ...games[i]!, title: games[i]!.titles[at]! }, rank: best, clone: at === 0 ? 0 : 1 });
        }
        return hits
            .sort((a, b) => a.rank - b.rank || a.clone - b.clone
                || (a.hit.year ?? 9999) - (b.hit.year ?? 9999) || a.hit.title.localeCompare(b.hit.title))
            .slice(0, limit)
            .map(h => h.hit);
    }
}
