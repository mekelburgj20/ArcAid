import { sharedNameChoices, type SharedNameChoice } from './CatalogueDisambiguation.js';
import { formerlyNamedSql } from '../utils/catalogueNameSql.js';
import { getDatabase } from '../database/database.js';
import { logWarn } from '../utils/logger.js';
import { parsePlatformsList, parseTournamentRules, variantQualifies } from '../utils/platformRules.js';
import { settleRoomRatings } from '../utils/ratingTarget.js';
import { RoomGameTagsService } from './RoomGameTagsService.js';

/**
 * WHICH catalogue row a room game is (v2.296.6).
 *
 * Different tables may share one name (ADR 0004): "Teenage Mutant Ninja
 * Turtles" is Data East's machine, Stern's, and AtGames' own table. Picking one
 * has always chosen the row that fits the tournament (`firstQualifyingVariant`),
 * but nothing remembered the choice: the score form, the score check and the
 * Global copy each took whichever same-named row SQLite returned first, so an
 * AtGames-only Daily Grind could offer Data East's platforms.
 *
 * This is the ONE answer those readers share. `games.global_game_id` is the
 * memory, written by `rememberCatalogueEntry`.
 */
export interface CatalogueEntry {
    id: string;
    name: string;
    platforms: string[];
    features: string[];
}

/**
 * How the row was chosen, strongest first:
 *  - `linked`  the game row says so (`games.global_game_id`)
 *  - `only`    it is the one approved row of that name
 *  - `rules`   of several, it is the only one the tournament's rules allow
 *  - `first`   several fit equally (or none does): a guess, good enough for a
 *              platform list, NEVER stored and never used to file a score
 */
export type CatalogueEntryVia = 'linked' | 'only' | 'rules' | 'first';

export interface CatalogueEntryMatch {
    entry: CatalogueEntry;
    via: CatalogueEntryVia;
}

interface Row {
    id: string;
    name: string;
    mode: string | null;
    platforms: string | null;
    features: string | null;
}

const ROW_COLUMNS = 'gg.id, gg.name, gg.type AS mode, gg.platforms, gg.features';

const toEntry = (row: Row): CatalogueEntry => ({
    id: row.id,
    name: row.name,
    platforms: parsePlatformsList(row.platforms || '[]'),
    features: parsePlatformsList(row.features || '[]'),
});

/**
 * Resolve a game name to its catalogue row. `gameId` must be a games row the
 * SERVER resolved (never a client's raw id); with only a `tournamentId`, the
 * tournament's open game of that name supplies the link. Null when the
 * catalogue holds no approved row for it.
 */
export async function resolveCatalogueEntry(opts: {
    gameName: string;
    gameId?: string | null;
    tournamentId?: string | null;
    /**
     * C20.2.1: the row the page itself offered, when the caller lets a person
     * name one (admin activation). Believed only as an approved row of that
     * very name; anything else falls through to the chain below.
     */
    globalGameId?: string | null;
}): Promise<CatalogueEntryMatch | null> {
    const db = await getDatabase();

    if (opts.globalGameId) {
        const named = await db.get<Row>(
            `SELECT ${ROW_COLUMNS} FROM global_games gg
              WHERE gg.id = ? AND gg.status = 'approved' AND (LOWER(gg.name) = LOWER(TRIM(?)) OR ${formerlyNamedSql('gg')})`,
            opts.globalGameId, opts.gameName, opts.gameName,
        );
        if (named) return { entry: toEntry(named), via: 'linked' };
    }

    // 1. The game row's own link. The name must still agree, so a link can
    //    never outlive the game it was made for.
    let linked: Row | undefined;
    if (opts.gameId) {
        linked = await db.get<Row>(
            `SELECT ${ROW_COLUMNS} FROM games g
             JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
             WHERE g.id = ? AND LOWER(g.name) = LOWER(?)`,
            opts.gameId, opts.gameName,
        );
    } else if (opts.tournamentId) {
        linked = await db.get<Row>(
            `SELECT ${ROW_COLUMNS} FROM games g
             JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
             WHERE g.tournament_id = ? AND g.status = 'ACTIVE' AND LOWER(g.name) = LOWER(?)
             ORDER BY g.start_date DESC LIMIT 1`,
            opts.tournamentId, opts.gameName,
        );
    }
    if (linked) return { entry: toEntry(linked), via: 'linked' };

    // 2. By name.
    const rows = await rowsNamed(db, opts.gameName);
    const first = rows[0];
    if (!first) return null;
    if (rows.length === 1) return { entry: toEntry(first), via: 'only' };

    // 3. Several share the name: the tournament's rules decide, per ROW, as
    //    they did when the game was picked.
    if (opts.tournamentId) {
        const tournament = await db.get<{ mode: string | null; game_room_id: string | null; platform_rules: string | null }>(
            'SELECT mode, game_room_id, platform_rules FROM tournaments WHERE id = ?', opts.tournamentId,
        );
        if (tournament) {
            const rules = parseTournamentRules(tournament.platform_rules, opts.tournamentId);
            const tags = tournament.game_room_id
                ? await RoomGameTagsService.getTagsForGameName(tournament.game_room_id, opts.gameName)
                : [];
            const fits = rows.filter(row => variantQualifies(
                { mode: row.mode, ...toEntry(row) }, tournament.mode, rules, tags,
            ));
            if (fits[0]) return { entry: toEntry(fits[0]), via: fits.length === 1 ? 'rules' : 'first' };
        }
    }
    return { entry: toEntry(first), via: 'first' };
}

/**
 * C23.4 (ADR 0053 decision 5) — the ONE chain from a room game to the
 * catalogue row it is, shared by the Global fan-out, `rememberCatalogueEntry`
 * and migration 240's backfill, so a link stored today names the row a score
 * filed yesterday went to:
 *
 *  1. `linked`  the game row's own link (only when `gameId` is given)
 *  2. `rules`   several approved rows hold the name and exactly one fits the
 *               tournament's rules (with the room's tags), as at pick time
 *  3. `library` the room's game list links that name to an approved row
 *               (`game_room_game_library.global_game_id`; a merge moves it)
 *  4. `only`    exactly one approved row holds the name (or, when none does
 *               today, used to: C23.5.1)
 *
 * Several rows and none of the above: `'tie'`, never the first. No row at
 * all: null. Takes `db` so a migration can run it (`getDatabase` waits for
 * the migrations to finish).
 */
export type CatalogueLinkVia = 'linked' | 'rules' | 'library' | 'only';
export interface CatalogueLink { id: string; name: string; via: CatalogueLinkVia }
export const NO_GAME_YET = '[Pending Pick]';

type LinkDb = Pick<Awaited<ReturnType<typeof getDatabase>>, 'get' | 'all'>;

/**
 * The approved rows of a name; with none, the rows that used to have it
 * (C23.5.1: a rename or merge keeps the old name, and rooms still use it).
 */
async function rowsNamed(db: LinkDb, name: string): Promise<Row[]> {
    const now = await db.all<Row[]>(
        `SELECT ${ROW_COLUMNS} FROM global_games gg
          WHERE LOWER(gg.name) = LOWER(TRIM(?)) AND gg.status = 'approved' ORDER BY gg.id`,
        name,
    );
    if (now.length > 0) return now;
    return db.all<Row[]>(
        `SELECT ${ROW_COLUMNS} FROM global_games gg
          WHERE gg.status = 'approved' AND ${formerlyNamedSql('gg')} ORDER BY gg.id`,
        name,
    );
}

/** What to say when a game was named only by a name several games share. */
export interface SharedNameRefusal {
    code: 'GAME_NAME_SHARED';
    message: string;
    choices: SharedNameChoice[];
}

/**
 * C23.4.7 (ADR 0053 decision 5): the check before a game is started, queued or
 * pinned BY NAME. Null when the name stands for one game here (or for none:
 * the caller's own check answers that); otherwise the games to choose from,
 * because a game saved without its catalogue id shows no art and its scores
 * never reach the Global Scoreboard.
 */
export async function sharedNameRefusal(game: { name: string; tournamentId?: string | null; roomId?: string | null }): Promise<SharedNameRefusal | null> {
    if (await catalogueLinkFor(game) !== 'tie') return null;
    const name = game.name.trim();
    const choices = (await sharedNameChoices([name])).get(name.toLowerCase()) ?? [];
    return {
        code: 'GAME_NAME_SHARED',
        message: `${choices.length > 1 ? choices.length : 'Several'} games are called "${name}". Choose the exact one from the list`
            + `${choices.length ? `: ${choices.map(c => c.label).join('; ')}` : ''}.`,
        choices,
    };
}

/**
 * C23.4.7: the exact game an AUTO-pick of a name starts. The name's one game;
 * for a shared name, one of the games the tournament allows, drawn at random,
 * so an auto-pick never starts a game nobody can identify. Null: no such game.
 */
export async function exactGameForAutoPick(
    game: { name: string; tournamentId: string; roomId?: string | null }, rng: () => number = Math.random,
): Promise<{ globalGameId: string; vpsTableId: null } | undefined> {
    const link = await catalogueLinkFor(game);
    if (!link) return undefined;
    if (link !== 'tie') return { globalGameId: link.id, vpsTableId: null };
    const db = await getDatabase();
    const t = await db.get<{ mode: string | null; game_room_id: string | null; platform_rules: string | null }>(
        'SELECT mode, game_room_id, platform_rules FROM tournaments WHERE id = ?', game.tournamentId,
    );
    if (!t) return undefined;
    const rules = parseTournamentRules(t.platform_rules, game.tournamentId);
    const tags = t.game_room_id ? await RoomGameTagsService.getTagsForGameName(t.game_room_id, game.name) : [];
    const fits = (await rowsNamed(db, game.name)).filter(r => variantQualifies({ mode: r.mode, ...toEntry(r) }, t.mode, rules, tags));
    const drawn = fits[Math.min(fits.length - 1, Math.floor(rng() * fits.length))];
    return drawn ? { globalGameId: drawn.id, vpsTableId: null } : undefined;
}

export async function catalogueLinkFor(game: {
    name: string;
    gameId?: string | null;
    tournamentId?: string | null;
    roomId?: string | null;
    /**
     * C23.4.4: the game is a PAST one (a backfilled score), so the
     * tournament's live game of that name says nothing about it; skip that step.
     */
    past?: boolean;
}, dbIn?: LinkDb): Promise<CatalogueLink | 'tie' | null> {
    const db = dbIn ?? await getDatabase();
    const name = (game.name ?? '').trim();
    if (!name || name === NO_GAME_YET) return null;

    if (game.gameId) {
        const linked = await db.get<{ id: string; name: string }>(
            `SELECT gg.id, gg.name FROM games g
               JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
              WHERE g.id = ?`,
            game.gameId,
        );
        if (linked) return { ...linked, via: 'linked' };
    } else if (game.tournamentId && !game.past) {
        // No game row given: the tournament's live game of that name.
        const linked = await db.get<{ id: string; name: string }>(
            `SELECT gg.id, gg.name FROM games g
               JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
              WHERE g.tournament_id = ? AND g.status = 'ACTIVE' AND LOWER(g.name) = LOWER(?)
              ORDER BY g.start_date DESC LIMIT 1`,
            game.tournamentId, name,
        );
        if (linked) return { ...linked, via: 'linked' };
    }

    const rows = await rowsNamed(db, name);

    const t = game.tournamentId
        ? await db.get<{ mode: string | null; game_room_id: string | null; platform_rules: string | null }>(
            'SELECT mode, game_room_id, platform_rules FROM tournaments WHERE id = ?', game.tournamentId,
        )
        : undefined;
    const roomId = game.roomId ?? t?.game_room_id ?? null;
    if (rows.length > 1 && t && game.tournamentId) {
        const rules = parseTournamentRules(t.platform_rules, game.tournamentId);
        const tags = t.game_room_id
            ? (await db.all<Array<{ tag: string }>>(
                `SELECT DISTINCT rgt.tag FROM room_game_tags rgt
                   JOIN global_games gg ON gg.id = rgt.global_game_id
                  WHERE rgt.game_room_id = ? AND LOWER(gg.name) = LOWER(?)`,
                t.game_room_id, name,
            )).map(r => r.tag)
            : [];
        const fits = rows.filter(row => variantQualifies({ mode: row.mode, ...toEntry(row) }, t.mode, rules, tags));
        if (fits.length === 1) return { id: fits[0]!.id, name: fits[0]!.name, via: 'rules' };
    }

    if (roomId) {
        const lib = await db.get<{ id: string; name: string }>(
            `SELECT gg.id, gg.name FROM game_room_game_library grl
               JOIN global_games gg ON gg.id = grl.global_game_id AND gg.status = 'approved'
              WHERE grl.game_room_id = ? AND LOWER(grl.game_name) = LOWER(?)
              LIMIT 1`,
            roomId, name,
        );
        if (lib) return { ...lib, via: 'library' };
    }

    if (rows.length === 1) return { id: rows[0]!.id, name: rows[0]!.name, via: 'only' };
    return rows.length > 1 ? 'tie' : null;
}

/** A51.2 (v2.307.0): what a pick named beyond its name. */
export interface PickedCatalogueGame {
    /** The catalogue row the pick named; checked against the tournament by the pick path. */
    globalGameId?: string | null;
    /** One of its VPS tables (`games.picked_vps_table_id`), a suggestion; null = any. */
    vpsTableId?: string | null;
}

/**
 * Store a tournament game's catalogue row on the game, once, when it is
 * certain. A guess (`first`) is never stored, an existing link is never
 * changed, and a `[Pending Pick]` placeholder has no game yet.
 *
 * Call it when a game is PICKED or GOES LIVE, never on a game already being
 * played: a delete or correction finds a score's Global copy through this
 * link (`ScoreHistoryService.findFannedOutGlobalScoreId`), so it must be in
 * place before the first score, not after.
 *
 * Never throws: an unlinked game still resolves by name and rules.
 *
 * Ratings the room collected under the name before it had a link go with it
 * (`settleRoomRatings`, C23.4.2), also when the row came with its link.
 *
 * `chosen.globalGameId` (A51.2, v2.307.0): the exact row a pick named (the
 * Picks page, a Discord choice for a shared name). The pick path has already
 * checked it against the tournament; it is stored when it is an approved row
 * whose name is the game's, else the chain below decides as before.
 */
export async function rememberCatalogueEntry(
    gameRowId: string,
    chosen?: PickedCatalogueGame,
): Promise<void> {
    try {
        const db = await getDatabase();
        const game = await db.get<{ name: string; tournament_id: string | null; game_room_id: string | null; global_game_id: string | null; room: string | null }>(
            `SELECT g.name, g.tournament_id, g.game_room_id, g.global_game_id, COALESCE(g.game_room_id, t.game_room_id) AS room
               FROM games g LEFT JOIN tournaments t ON t.id = g.tournament_id WHERE g.id = ?`, gameRowId,
        );
        if (!game || game.name === NO_GAME_YET) return;
        const linked = () => settleRoomRatings(db, { roomId: game.room, gameName: game.name });
        if (game.global_game_id) {
            await linked();
            return;
        }
        if (chosen?.globalGameId) {
            const res = await db.run(
                `UPDATE games SET global_game_id = ?
                  WHERE id = ? AND global_game_id IS NULL
                    AND EXISTS (SELECT 1 FROM global_games gg
                                 WHERE gg.id = ? AND gg.status = 'approved'
                                   AND (LOWER(TRIM(gg.name)) = LOWER(TRIM(games.name)) OR ${formerlyNamedSql('gg')}))`,
                chosen.globalGameId, gameRowId, chosen.globalGameId, game.name,
            );
            if ((res?.changes ?? 0) === 1) {
                await linked();
                return;
            }
        }
        // C23.4: the chain the Global fan-out uses, so the link names the row
        // a score of this game would have gone to anyway.
        const link = await catalogueLinkFor({
            name: game.name, tournamentId: game.tournament_id, roomId: game.game_room_id,
        }, db);
        if (!link || link === 'tie') {
            if (link === 'tie') logWarn(`Room game ${gameRowId} "${game.name}" is not linked: more than one catalogue row has that name (C23.4, ADR 0053).`);
            return;
        }
        await db.run(
            'UPDATE games SET global_game_id = ? WHERE id = ? AND global_game_id IS NULL',
            link.id, gameRowId,
        );
        await linked();
    } catch (error) {
        logWarn(`rememberCatalogueEntry failed for game ${gameRowId} (it still resolves by name):`, error);
    }
}

