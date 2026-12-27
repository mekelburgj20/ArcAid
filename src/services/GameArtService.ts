import { getDatabase } from '../database/database.js';
import { normalizeImageUrl } from './LeaderboardService.js';
import { normalizeGameName } from '../utils/catalogueUtils.js';

/** The catalogue row a room game NAME resolves to, and its art. */
export interface CatalogueNameMatch {
    globalGameId: string;
    /** Public art URL (`normalizeImageUrl`), or null when the row has none. */
    art: string | null;
}

/**
 * Table art for lists that name games (v2.240.0, B25): History, the tournament
 * page, the player page, the Stats page — and the score cards' fallback
 * (`LeaderboardService.loadBoardCards`).
 *
 * The rule is the one the score card uses when a game has no style
 * background: the approved `global_games` row whose name matches
 * case-insensitively, its `local_image_path`, else `wheel_image_path`, else
 * `image_url`, as a public URL (`normalizeImageUrl`). Keyed by NAME, not by a
 * `games` row, because most of these lists are built from score rows whose
 * `game_id` has decayed to NULL (ADR 0005), and a past run's row may be gone.
 *
 * A name with NO exact catalogue row falls back to the ONE row that used to
 * have exactly that name (C23.5.1), then (v2.292.4) to the ONE row its
 * `normalizeGameName` key names, then to the ONE row carrying it in
 * `dedup_aliases`. Room games are keyed by name, so a catalogue merge or
 * rename strands them on a name the catalogue no longer holds: the Old Wizard
 * Rows merge folded "Star Wars Trilogy" into "Star Wars Trilogy Special
 * Edition" and RTX's queued and live cards lost their art and game info.
 * Never a guess: two candidates on ANY tier resolve nothing (v2.339.0). Two
 * approved rows named exactly "Batman" used to give the first one, so a card
 * nobody had linked wore the wrong machine's art and game info. A list that
 * knows its `games` rows asks `artForGames`, which reads the link first.
 */
export class GameArtService {
    /** The map key for a game name: trimmed (catalogue names are stored trimmed, C23.7) and lowercased. */
    static key(name: string): string {
        return name.trim().toLowerCase();
    }

    /**
     * Catalogue row + art per game name (key: `GameArtService.key(name)`);
     * names the catalogue cannot place are absent.
     */
    static async catalogueForNames(names: ReadonlyArray<string | null | undefined>): Promise<Map<string, CatalogueNameMatch>> {
        const byKey = new Map<string, string>(); // key -> first spelling seen
        for (const n of names) {
            if (!n || !n.trim()) continue;
            const k = GameArtService.key(n);
            if (!byKey.has(k)) byKey.set(k, n);
        }
        const out = new Map<string, CatalogueNameMatch>();
        if (byKey.size === 0) return out;
        const db = await getDatabase();
        const CHUNK = 500;

        // 1. Exact name, held by ONE row. A name several rows hold is a tie: it
        //    resolves nothing, here or on the tiers below.
        const tied = new Set<string>();
        const keys = [...byKey.keys()];
        for (let i = 0; i < keys.length; i += CHUNK) {
            const chunk = keys.slice(i, i + CHUNK);
            const rows = await db.all<Array<{ k: string; id: string; img: string | null }>>(
                `SELECT LOWER(name) AS k, id, COALESCE(local_image_path, wheel_image_path, image_url) AS img
                 FROM global_games
                 WHERE status = 'approved'
                   AND LOWER(name) IN (${chunk.map(() => '?').join(',')})`,
                ...chunk,
            );
            for (const row of rows) {
                if (tied.has(row.k)) continue;
                if (out.delete(row.k)) { tied.add(row.k); continue; }
                out.set(row.k, { globalGameId: row.id, art: normalizeImageUrl(row.img) });
            }
        }

        // 1b. A name exactly ONE row used to have (C23.5.1): ahead of the
        //     normalized key, which "Star Trek (Bally, 1979)" shares with
        //     every other Star Trek.
        const unheld = keys.filter(k => !out.has(k) && !tied.has(k));
        for (let i = 0; i < unheld.length; i += CHUNK) {
            const former = await db.all<Array<{ k: string; id: string; img: string | null }>>(
                `SELECT DISTINCT LOWER(TRIM(a.value)) AS k, gg.id, COALESCE(gg.local_image_path, gg.wheel_image_path, gg.image_url) AS img
                 FROM global_games gg, json_each(CASE WHEN json_valid(gg.dedup_aliases) THEN gg.dedup_aliases ELSE '[]' END) a
                 WHERE gg.status = 'approved' AND gg.dedup_aliases IS NOT NULL AND gg.dedup_aliases NOT IN ('', '[]')
                   AND a.type = 'text' AND LOWER(TRIM(a.value)) IN (SELECT value FROM json_each(?))`,
                JSON.stringify(unheld.slice(i, i + CHUNK)),
            );
            for (const row of former) {
                if (tied.has(row.k)) continue;
                if (out.delete(row.k)) { tied.add(row.k); continue; }
                out.set(row.k, { globalGameId: row.id, art: normalizeImageUrl(row.img) });
            }
        }

        // 2. Normalized name, for names no row holds exactly.
        const missing = keys.filter(k => !out.has(k) && !tied.has(k));
        if (missing.length === 0) return out;
        const normOf = new Map<string, string>(); // key -> normalized
        for (const k of missing) {
            const norm = normalizeGameName(byKey.get(k)!);
            if (norm) normOf.set(k, norm);
        }
        const norms = [...new Set(normOf.values())];
        const byNorm = new Map<string, Array<{ id: string; img: string | null }>>();
        const add = (norm: string, row: { id: string; img: string | null }) => {
            const list = byNorm.get(norm) ?? [];
            if (!list.some(r => r.id === row.id)) list.push(row);
            byNorm.set(norm, list);
        };
        for (let i = 0; i < norms.length; i += CHUNK) {
            const chunk = norms.slice(i, i + CHUNK);
            const rows = await db.all<Array<{ norm: string; id: string; img: string | null }>>(
                `SELECT normalized_name AS norm, id, COALESCE(local_image_path, wheel_image_path, image_url) AS img
                 FROM global_games
                 WHERE status = 'approved' AND normalized_name IN (${chunk.map(() => '?').join(',')})`,
                ...chunk,
            );
            for (const row of rows) add(row.norm, row);
        }
        // Rows written around `upsert` (raw INSERTs) may carry no stored key;
        // normalize those here so the result never depends on the backfill
        // (the `findByNormalizedName` rule). Empty on production.
        const wanted = new Set(norms);
        const unkeyed = await db.all<Array<{ name: string; id: string; img: string | null }>>(
            `SELECT name, id, COALESCE(local_image_path, wheel_image_path, image_url) AS img
             FROM global_games WHERE status = 'approved' AND normalized_name IS NULL`,
        );
        for (const row of unkeyed) {
            const norm = normalizeGameName(row.name);
            if (wanted.has(norm)) add(norm, row);
        }

        // 3. `dedup_aliases`, only for names step 2 found NOTHING for (two
        //    rows there is ambiguity, not a miss). Written only by a merge or an
        //    admin rename, so every alias is a decision that the name is that
        //    game (never the `aliases` column: `findByAlias` says why).
        const aliasNeeded = new Set([...normOf.values()].filter(n => !byNorm.has(n)));
        const byAlias = new Map<string, Array<{ id: string; img: string | null }>>();
        if (aliasNeeded.size > 0) {
            const rows = await db.all<Array<{ id: string; dedup_aliases: string; img: string | null }>>(
                `SELECT id, dedup_aliases, COALESCE(local_image_path, wheel_image_path, image_url) AS img
                 FROM global_games
                 WHERE status = 'approved' AND dedup_aliases IS NOT NULL AND dedup_aliases NOT IN ('', '[]')`,
            );
            for (const row of rows) {
                let parsed: unknown;
                try { parsed = JSON.parse(row.dedup_aliases); } catch { continue; }
                if (!Array.isArray(parsed)) continue;
                for (const a of parsed) {
                    if (typeof a !== 'string') continue;
                    const norm = normalizeGameName(a);
                    if (!aliasNeeded.has(norm)) continue;
                    const list = byAlias.get(norm) ?? [];
                    if (!list.some(r => r.id === row.id)) list.push({ id: row.id, img: row.img });
                    byAlias.set(norm, list);
                }
            }
        }

        for (const [k, norm] of normOf) {
            const hits = byNorm.get(norm) ?? byAlias.get(norm) ?? [];
            const hit = hits.length === 1 ? hits[0] : undefined;
            if (!hit) continue;
            out.set(k, { globalGameId: hit.id, art: normalizeImageUrl(hit.img) });
        }
        return out;
    }

    /** Art URL per game name (key: `GameArtService.key(name)`); names with no art are absent. */
    static async artForNames(names: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
        const out = new Map<string, string>();
        for (const [k, m] of await GameArtService.catalogueForNames(names)) {
            if (m.art) out.set(k, m.art);
        }
        return out;
    }

    /**
     * Art for games the caller can point at (C23.4.6), one answer per game in
     * the order given: the game's catalogue link (`globalGameId`, else the
     * `gameId` row's), and its name only when it has none. Two machines may
     * share a name, so by name a card could wear the other one's picture. A
     * linked game whose row has no art answers null, as its score card does.
     */
    static async artForGames(
        games: ReadonlyArray<{ name: string | null | undefined; gameId?: string | null; globalGameId?: string | null }>,
    ): Promise<Array<string | null>> {
        const db = await getDatabase();
        const CHUNK = 500;
        const linkOf = new Map<string, string>(); // games.id -> global_games.id
        const gameIds = [...new Set(games.flatMap(g => (!g.globalGameId && g.gameId ? [g.gameId] : [])))];
        for (let i = 0; i < gameIds.length; i += CHUNK) {
            const chunk = gameIds.slice(i, i + CHUNK);
            const rows = await db.all<Array<{ id: string; link: string }>>(
                `SELECT id, global_game_id AS link FROM games
                  WHERE global_game_id IS NOT NULL AND id IN (${chunk.map(() => '?').join(',')})`,
                ...chunk,
            );
            for (const r of rows) linkOf.set(r.id, r.link);
        }
        const links = games.map(g => g.globalGameId || (g.gameId ? linkOf.get(g.gameId) : undefined));
        const byLink = new Map<string, string | null>(); // approved rows only
        const wanted = [...new Set(links.filter((l): l is string => !!l))];
        for (let i = 0; i < wanted.length; i += CHUNK) {
            const chunk = wanted.slice(i, i + CHUNK);
            const rows = await db.all<Array<{ id: string; img: string | null }>>(
                `SELECT id, COALESCE(local_image_path, wheel_image_path, image_url) AS img
                   FROM global_games WHERE status = 'approved' AND id IN (${chunk.map(() => '?').join(',')})`,
                ...chunk,
            );
            for (const r of rows) byLink.set(r.id, normalizeImageUrl(r.img));
        }
        const isLinked = (i: number) => !!links[i] && byLink.has(links[i]!);
        const byName = await GameArtService.artForNames(games.filter((_, i) => !isLinked(i)).map(g => g.name));
        return games.map((g, i) => (isLinked(i)
            ? byLink.get(links[i]!) ?? null
            : byName.get(GameArtService.key(g.name ?? '')) ?? null));
    }

    /** Same as `artForNames`, as a plain object for a JSON response. */
    static async artRecord(names: ReadonlyArray<string | null | undefined>): Promise<Record<string, string>> {
        return Object.fromEntries(await GameArtService.artForNames(names));
    }
}
