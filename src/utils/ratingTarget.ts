import { formerlyNamedSql } from './catalogueNameSql.js';
import { isCanonicalEngine, normalizeProvenanceToken } from './scoreProvenance.js';

/**
 * C3 (ratings half), C23.4.2 - which store a room game's rating lives in.
 *
 * A room game that IS a catalogue game (`ratingGameFor`: its link, else the one
 * approved row of its name) is rated in `global_game_ratings` (the one store -
 * "a star is a star"); every other name (no catalogue row, or a tie nothing
 * settles) keeps the room-scoped `game_ratings` store. When a name of that
 * second kind becomes one of the first, `settleRoomRatings` moves what the room
 * collected, so no rating is ever left where nobody reads it.
 */

type Db = {
    all<T>(sql: string, ...params: unknown[]): Promise<T>;
};
type WriteDb = Db & {
    get<T>(sql: string, ...params: unknown[]): Promise<T | undefined>;
    run(sql: string, ...params: unknown[]): Promise<{ changes?: number }>;
};

/** The catalogue row a room game's NAME denotes for ratings: exactly one approved row, case-insensitive. */
export async function catalogueIdForName(db: Db, gameName: string): Promise<string | null> {
    // Trimmed: catalogue names are stored trimmed (C23.7), room names may not be.
    const name = (gameName ?? '').trim();
    if (!name) return null;
    let rows = await db.all<Array<{ id: string }>>(
        `SELECT id FROM global_games WHERE LOWER(name) = LOWER(?) AND status = 'approved' LIMIT 2`,
        name,
    );
    if (rows.length === 0) {
        // C23.5.1: a name the catalogue has since renamed or merged.
        rows = await db.all<Array<{ id: string }>>(
            `SELECT gg.id FROM global_games gg WHERE gg.status = 'approved' AND ${formerlyNamedSql('gg')} LIMIT 2`, name,
        );
    }
    // Zero rows, or an ambiguous name (ADR 0004 lets same-name tables from
    // different manufacturers coexist) - never guess between them.
    return rows.length === 1 ? (rows[0]?.id ?? null) : null;
}

/**
 * C23.4.2 - the catalogue game a room's game is rated as, or null (the room's
 * own store). `gameId` names one of the room's games when two of them share the
 * name (a score card, a Discord submission); it is believed only as a linked
 * game of this room under this name. Otherwise the game page's own rule
 * (`linkedCatalogueGame`: links only), and for a game with no link the one
 * approved row of the name. Takes `db` so a migration can run it.
 */
export async function ratingGameFor(
    db: WriteDb, roomId: string, gameName: string, gameId?: string | null,
): Promise<string | null> {
    if (gameId) {
        const own = await db.get<{ id: string }>(
            `SELECT gg.id FROM games g
               LEFT JOIN tournaments t ON t.id = g.tournament_id
               JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
              WHERE g.id = ? AND COALESCE(g.game_room_id, t.game_room_id) = ? AND LOWER(g.name) = LOWER(?)`,
            gameId, roomId, gameName,
        );
        if (own) return own.id;
    }
    const { GameStatsScopeService } = await import('../services/GameStatsScopeService.js');
    return await GameStatsScopeService.linkedCatalogueGame(roomId, gameName, db)
        ?? await catalogueIdForName(db, gameName);
}

/**
 * Move a room's own ratings of a name onto a catalogue game. Per player: the
 * NEWER opinion stands, never the older one. The room's row is kept and marked
 * (`moved_to`, which every reader of `game_ratings` leaves out, so nothing
 * counts twice) with the older opinion it replaced, if any: that is what
 * `returnRoomRatings` needs to put everything back when a link was wrong.
 * Safe to run again: a marked row is not moved twice.
 */
export async function moveRoomRatings(db: WriteDb, roomId: string, gameName: string, globalGameId: string): Promise<number> {
    const rows = await db.all<Array<{ id: number; user_id: string; rating: number; created_at: string; updated_at: string }>>(
        `SELECT id, user_id, rating, created_at, updated_at FROM game_ratings
          WHERE game_room_id = ? AND LOWER(TRIM(game_name)) = LOWER(TRIM(?)) AND moved_to IS NULL
          ORDER BY updated_at, id`,
        roomId, gameName,
    );
    for (const r of rows) {
        const held = await db.get<{ rating: number; updated_at: string }>(
            `SELECT rating, updated_at FROM global_game_ratings WHERE global_game_id = ? AND discord_user_id = ? AND platform = ''`,
            globalGameId, r.user_id,
        );
        const res = await db.run(
            `INSERT INTO global_game_ratings (global_game_id, discord_user_id, platform, rating, created_at, updated_at)
             VALUES (?, ?, '', ?, ?, ?)
             ON CONFLICT(global_game_id, discord_user_id, platform) DO UPDATE SET
               rating = excluded.rating, updated_at = excluded.updated_at
               WHERE excluded.updated_at > global_game_ratings.updated_at`,
            globalGameId, r.user_id, r.rating, r.created_at, r.updated_at,
        );
        const replaced = held && (res.changes ?? 0) > 0 ? held : null;
        await db.run(
            'UPDATE game_ratings SET moved_to = ?, replaced_rating = ?, replaced_at = ? WHERE id = ?',
            globalGameId, replaced?.rating ?? null, replaced?.updated_at ?? null, r.id,
        );
    }
    return rows.length;
}

/**
 * The way back, for a link that was wrong: the room's ratings of the name that
 * went to this catalogue game are the room's own again, and what they replaced
 * there stands again. A rating its player has changed since is theirs: it stays.
 */
export async function returnRoomRatings(db: WriteDb, roomId: string, gameName: string, globalGameId: string): Promise<number> {
    const rows = await db.all<Array<{
        id: number; user_id: string; rating: number; updated_at: string; replaced_rating: number | null; replaced_at: string | null;
    }>>(
        `SELECT id, user_id, rating, updated_at, replaced_rating, replaced_at FROM game_ratings
          WHERE game_room_id = ? AND LOWER(TRIM(game_name)) = LOWER(TRIM(?)) AND moved_to = ?
          ORDER BY updated_at DESC, id DESC`,
        roomId, gameName, globalGameId,
    );
    for (const r of rows) {
        const ours = `global_game_id = ? AND discord_user_id = ? AND platform = '' AND rating = ? AND updated_at = ?`;
        const key = [globalGameId, r.user_id, r.rating, r.updated_at];
        if (r.replaced_rating !== null) {
            await db.run(`UPDATE global_game_ratings SET rating = ?, updated_at = ? WHERE ${ours}`, r.replaced_rating, r.replaced_at, ...key);
        } else {
            await db.run(`DELETE FROM global_game_ratings WHERE ${ours}`, ...key);
        }
        await db.run('UPDATE game_ratings SET moved_to = NULL, replaced_rating = NULL, replaced_at = NULL WHERE id = ?', r.id);
    }
    return rows.length;
}

/**
 * C23.4.2 - every rating still in the room store under a name that now IS a
 * catalogue game moves there. Every writer of a room game's link calls it, the
 * room rating reads and writes call it first (a catalogue change can settle a
 * name with no link written), and migration 254 runs it once over everything.
 * With nothing to move it is one read of a near-empty table.
 */
export async function settleRoomRatings(
    db: WriteDb, where: { roomId?: string | null; gameName?: string } = {},
): Promise<{ moved: number; kept: number }> {
    const result = { moved: 0, kept: 0 };
    if (where.roomId === null) return result; // a room-less Throwdown has no ratings of its own
    const names = await db.all<Array<{ room: string; name: string; n: number }>>(
        `SELECT game_room_id AS room, MIN(game_name) AS name, COUNT(*) AS n FROM game_ratings
          WHERE moved_to IS NULL
            AND (? IS NULL OR game_room_id = ?) AND (? IS NULL OR LOWER(TRIM(game_name)) = LOWER(TRIM(?)))
          GROUP BY game_room_id, LOWER(TRIM(game_name))`,
        where.roomId ?? null, where.roomId ?? null, where.gameName ?? null, where.gameName ?? null,
    );
    for (const { room, name, n } of names) {
        const globalGameId = await ratingGameFor(db, room, name);
        if (globalGameId) result.moved += await moveRoomRatings(db, room, name, globalGameId);
        else result.kept += n;
    }
    return result;
}

/** '' / undefined / null -> ''. A canonical engine id (trimmed, lowercased) -> itself. Anything else -> null. */
export function normalizeRatingPlatform(input: unknown): string | null {
    if (input === undefined || input === null) return '';
    if (typeof input !== 'string') return null;
    const key = normalizeProvenanceToken(input);
    if (key === '') return '';
    return isCanonicalEngine(key) ? key : null;
}

export class PlatformInvalidError extends Error {
    code = 'PLATFORM_INVALID';
    constructor(message = 'Platform must be a canonical engine id') {
        super(message);
        this.name = 'PlatformInvalidError';
    }
}

/** A platform rating on a room-only game (one with no single catalogue row). */
export class PlatformUnsupportedError extends Error {
    code = 'PLATFORM_UNSUPPORTED';
    constructor(message = 'Platform ratings need a catalogue game') {
        super(message);
        this.name = 'PlatformUnsupportedError';
    }
}
