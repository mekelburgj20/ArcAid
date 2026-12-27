import { getDatabase } from '../database/database.js';
import { catalogueLinkFor } from './CatalogueEntryResolver.js';

/**
 * A8 (owner 2026-12-26): only the exact game waits. Pro, Premium, LE, Deluxe
 * and Remake each count as their own game, so a name that merely starts with
 * another ("Godzilla (Premium)" and "Godzilla") is another game.
 *
 * This file is the ONE cooldown rule. Every site that asks "was this game
 * played lately in this tournament" goes through it: the engine, the pick
 * list, the days-left copy, "allow once", and both auto-picks.
 */

export interface CooldownRun {
    name: string;
    status: string;
    global_game_id: string | null;
}

/** A game being asked about. `globalGameId` null: nothing says which catalogue game it is. */
export interface CooldownGame {
    name: string;
    globalGameId: string | null;
}

const nameKey = (name: string) => String(name ?? '').trim().toLowerCase();

/**
 * Does this run (any status but QUEUED) count towards the game's cooldown?
 *
 *  - Linked to the same catalogue game: yes, whatever name it was saved under
 *    ("Twilight Zone (VPW)").
 *  - Linked to another catalogue game (A51.2): no, except a LIVE run of the
 *    same name, which the name-keyed active-twin guard blocks anyway.
 *  - One side unlinked: only when the names are the same.
 */
export function runCountsForGame(run: CooldownRun, game: CooldownGame): boolean {
    const sameName = nameKey(run.name) === nameKey(game.name);
    if (run.global_game_id && game.globalGameId) {
        return run.global_game_id === game.globalGameId || (sameName && run.status === 'ACTIVE');
    }
    return sameName;
}

/** The start of a cooldown window of `days`, as stored in `games.start_date`. */
export function cooldownSince(days: number): string {
    const since = new Date();
    since.setDate(since.getDate() - days);
    return since.toISOString();
}

type RunRow = CooldownRun & { start_date: string };

/** Every started run of a tournament (since a date), newest first. */
async function runsOf(tournamentId: string, since = ''): Promise<RunRow[]> {
    const db = await getDatabase();
    return db.all<RunRow[]>(
        `SELECT name, status, global_game_id, start_date FROM games
          WHERE tournament_id = ? AND status != 'QUEUED' AND start_date IS NOT NULL AND start_date >= ?
          ORDER BY start_date DESC`,
        tournamentId, since,
    );
}

/** The catalogue game a name stands for in this tournament; null when unknown or shared by several. */
async function gameOf(tournamentId: string, name: string): Promise<CooldownGame> {
    const link = await catalogueLinkFor({ name, tournamentId });
    return { name, globalGameId: link && link !== 'tie' ? link.id : null };
}

/**
 * The newest run of this game in the tournament, or undefined. Without a
 * catalogue id the name's own game is looked up first, as it is when the pick
 * is stored, so a pick by name and a pick by id get the same answer.
 */
export async function lastRunOfGame(
    tournamentId: string, name: string, globalGameId: string | null | undefined, since?: string,
): Promise<RunRow | undefined> {
    const runs = await runsOf(tournamentId, since);
    if (runs.length === 0) return undefined;
    const game = globalGameId ? { name, globalGameId } : await gameOf(tournamentId, name);
    return runs.find(r => runCountsForGame(r, game));
}

/**
 * The auto-pick form: the games of a catalogue list (one entry per name) that
 * are not in cooldown. A name several catalogue games share waits while any of
 * them does, because auto-pick goes by name and may start any of them.
 */
export async function withoutGamesInCooldown<T extends { name: string }>(
    tournamentId: string, days: number, games: T[],
): Promise<T[]> {
    const runs = await runsOf(tournamentId, cooldownSince(days));
    if (runs.length === 0) return games;
    const db = await getDatabase();

    // Only names a run could hold are looked up: the runs' own names and the
    // names of the catalogue games they are linked to.
    const linked = await db.all<Array<{ name: string }>>(
        'SELECT name FROM global_games WHERE id IN (SELECT value FROM json_each(?))',
        JSON.stringify(runs.map(r => r.global_game_id).filter(Boolean)),
    );
    const suspects = new Set([...runs, ...linked].map(r => nameKey(r.name)));

    const out: T[] = [];
    for (const g of games) {
        if (suspects.has(nameKey(g.name))) {
            const holders = await db.all<Array<{ id: string }>>(
                `SELECT id FROM global_games WHERE LOWER(name) = LOWER(?) AND status = 'approved'`, g.name,
            );
            const mayBe = holders.length > 1
                ? [{ name: g.name, globalGameId: null }, ...holders.map(h => ({ name: g.name, globalGameId: h.id }))]
                : [await gameOf(tournamentId, g.name)];
            if (runs.some(r => mayBe.some(game => runCountsForGame(r, game)))) continue;
        }
        out.push(g);
    }
    return out;
}
