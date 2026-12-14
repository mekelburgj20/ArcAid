import { getDatabase } from '../database/database.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { iscoredNameKey } from '../utils/iscoredGameNames.js';
import { getIScoredCredsForRoom } from '../utils/iscoredCreds.js';
import { IScoredApiClient } from './IScoredApiClient.js';
import type { IScoredClient } from './IScoredClient.js';

/**
 * How long after Arcaid made an entry another game may not take it: the game it
 * was made for is linked only after the session ends, so a same-name game of a
 * second tournament could otherwise grab it in between.
 */
const LINK_WINDOW_MS = 10 * 60_000;

export interface IScoredGameRequest {
    roomId: string | null | undefined;
    name: string;
    styleId?: string | undefined;
    /** The tag the caller will set; an entry tagged for something else is left alone. */
    tag?: string | null | undefined;
    /** The `games` row the entry is for, when it exists already. */
    gameId?: string | undefined;
    /** The admin asked for a new entry: never reuse one. */
    alwaysNew?: boolean;
}

/**
 * The one way Arcaid puts a game on an iScored board (F1). Reuses an open entry
 * of the same name instead of adding a second, but only one Arcaid made itself
 * (`iscored_created_games`) that no other game holds: the board may be shared,
 * and whatever Arcaid links it later tags, locks and deletes. An entry made for
 * another game must also have no scores, or an old round's would enter this one.
 * Any doubt means a new entry.
 */
export async function createIScoredGame(client: IScoredClient, req: IScoredGameRequest): Promise<string> {
    const reused = req.alwaysNew ? null : await findReusable(client, req).catch(err => {
        logWarn(`iScored create: could not check the board for an existing "${req.name}"; adding a new entry:`, err);
        return null;
    });
    const id = reused ?? await client.createGame(req.name, req.styleId);
    try {
        const db = await getDatabase();
        // Only an id from `createGame` may enter this table: it is the proof of ownership.
        await db.run(
            reused
                ? 'UPDATE iscored_created_games SET game_id = ?, created_at = ? WHERE iscored_id = ?'
                : 'INSERT OR REPLACE INTO iscored_created_games (game_id, created_at, iscored_id) VALUES (?, ?, ?)',
            req.gameId ?? null, new Date().toISOString(), id,
        );
    } catch (err) {
        logWarn(`iScored create: could not note that Arcaid made entry ${id} ("${req.name}"):`, err);
    }
    return id;
}

async function findReusable(client: IScoredClient, req: IScoredGameRequest): Promise<string | null> {
    const wanted = iscoredNameKey(req.name);
    const open = (await client.getGamesOnIScored()).filter(g => !g.locked && iscoredNameKey(g.name) === wanted);
    for (const entry of open) {
        const reason = await reasonNotToReuse(entry, req);
        if (!reason) {
            logInfo(`iScored create: "${entry.name}" (${entry.id}) is already on the board and Arcaid made it; using it instead of adding a second entry.`);
            return entry.id;
        }
        logWarn(`iScored create: an open "${entry.name}" (${entry.id}) is already on the board but is not reused (${reason}); adding a separate entry.`);
    }
    return null;
}

async function reasonNotToReuse(entry: { id: string; tags: string[] }, req: IScoredGameRequest): Promise<string | null> {
    const db = await getDatabase();
    const holders = await db.all<Array<{ id: string }>>('SELECT id FROM games WHERE iscored_id = ?', entry.id);
    if (holders.some(h => h.id !== req.gameId)) return 'another Arcaid game uses it';
    if (holders.length > 0) return null;

    const made = await db.get<{ game_id: string | null; created_at: string }>(
        'SELECT game_id, created_at FROM iscored_created_games WHERE iscored_id = ?', entry.id,
    );
    if (!made) return 'Arcaid did not make it';
    if (req.gameId && made.game_id === req.gameId) return null;

    if (Date.now() - Date.parse(made.created_at) < LINK_WINDOW_MS) return 'it was just made for another game';
    const ours = (req.tag ?? '').toLowerCase().split(',').map(t => t.trim());
    if (entry.tags.some(t => !ours.includes(t.toLowerCase()))) return 'it is tagged for something else';
    if (!(await hasNoScores(entry.id, req.roomId))) return 'it has scores, or they could not be read';
    return null;
}

/** True only when iScored answered with an empty score list. */
async function hasNoScores(iscoredId: string, roomId: string | null | undefined): Promise<boolean> {
    const creds = await getIScoredCredsForRoom(roomId);
    if (!creds) return false;
    try {
        const { scores } = await new IScoredApiClient({ gameroomName: creds.gameroomName }).getGameScores(iscoredId, 1);
        return Array.isArray(scores) && scores.length === 0;
    } catch {
        return false;
    }
}
