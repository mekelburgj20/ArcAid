import type { Database } from 'sqlite';
import { getDatabase } from '../database/database.js';
import { MANUAL_SOURCE } from '../utils/catalogueSource.js';
import { logError, logInfo } from '../utils/logger.js';
import { AuditService } from './AuditService.js';
import { GameArtService } from './GameArtService.js';
import { GlobalGameService } from './GlobalGameService.js';
import { WitnessPrivatePlayService } from './WitnessPrivatePlayService.js';

/**
 * C23.6 (owner 2026-12-26: "the owner reviews, then deletes") - the catalogue
 * rows no source vouches for and nothing uses.
 *
 * ONE definition of both halves, read by the health report's "No source id"
 * lists and by the delete, so a row the list calls unused is a row the delete
 * takes. A new table that points at a catalogue game goes into `ID_USES`
 * (`GlobalGameService.merge` has the same duty), a new table keyed on a game's
 * NAME into `NAME_USES`. Logs (`activity_log`, `rotation_events`,
 * `lobby_feed_events`) are history and hold nothing.
 *
 * A game kept on "Nowhere" holds the rows it could be posted to. Only its own
 * service reads those (ADR 0052), so it is asked for the catalogue ids, and the
 * label says no more than "a saved play".
 */

/** `[SQL naming the table and its live rows, id expression, what a person calls it]`. */
const ID_USES: ReadonlyArray<readonly [from: string, id: string, label: string]> = [
    ['games', 'global_game_id', 'a room game'],
    ['score_history', 'global_game_id', 'a score'],
    ['global_scores', 'global_game_id', 'a Global Scoreboard score'],
    ['global_game_ratings', 'global_game_id', 'a rating'],
    ['game_ratings', 'moved_to', 'a rating'],
    ['global_game_comments', 'global_game_id', 'a comment or tip'],
    ['player_tables', 'global_game_id', 'a My Tables entry'],
    ['global_game_pins', 'global_game_id', 'a pin'],
    ['game_room_game_library', 'global_game_id', 'a room style'],
    ['room_game_tags', 'global_game_id', 'a room tag'],
    ['season_poll_candidates', 'global_game_id', 'a poll'],
    ['global_game_tables', 'global_game_id', 'a table file'],
    ['global_game_roms', 'global_game_id', 'a ROM link'],
    ['game_feedback', 'global_game_id', 'a problem report'],
    // Undo reads it, to give the room its ratings back.
    ['(SELECT to_global_game_id FROM game_name_reconciles WHERE undone_at IS NULL)', 'to_global_game_id', 'a Game Names merge'],
    // A score waiting on a player's sign-in.
    [`(SELECT CASE WHEN json_valid(target_json) THEN json_extract(target_json, '$.globalGameId') END AS game
         FROM submission_drafts WHERE datetime(expires_at) > datetime('now'))`, 'game', 'a score being posted'],
];

/** Tables that hold a game by its name. */
const NAME_USES: ReadonlyArray<readonly [table: string, column: string, label: string]> = [
    ['games', 'name', 'a room game'],
    ['score_history', 'game_name', 'a score'],
    ['community_scores', 'game_name', 'a score'],
    ['game_ratings', 'game_name', 'a rating'],
    ['game_comments', 'game_name', 'a comment or tip'],
    ['game_room_game_library', 'game_name', 'a room style'],
    ['season_poll_candidates', 'game_name', 'a poll'],
    ['player_achievements', 'game_name', 'an achievement'],
];

const SOURCE_COLUMNS = ['vps_id', 'opdb_id', 'igdb_id', 'atgames_id', 'ra_id', 'ipdb_url'] as const;

type SourceFields = { id: string; type: string; imported_from: string | null }
    & Record<typeof SOURCE_COLUMNS[number], string | number | null>;

/**
 * True when no source vouches for the row: no source id, no source record
 * (`recorded`), and not a video or arcade game a person typed in, which has
 * no source by nature (C20.2.1; the review queue covers those).
 */
export function noSourceVouches(r: SourceFields, recorded: ReadonlySet<string>): boolean {
    return SOURCE_COLUMNS.every(c => r[c] === null || r[c] === undefined || String(r[c]).trim() === '')
        && !recorded.has(r.id)
        && !(r.imported_from === MANUAL_SOURCE && r.type !== 'pinball');
}

/**
 * What holds a catalogue row, as a lookup over every row: a table keyed on its
 * id, or one keyed on a name that is the row's own, or that the app resolves
 * to this row (`GameArtService.catalogueForNames`: another spelling, or a name
 * the row carried before a merge or rename). Empty = nothing.
 */
export async function catalogueUses(db: Database): Promise<(r: { id: string; name: string }) => string[]> {
    const byId = new Map<string, Set<string>>();
    const byName = new Map<string, Set<string>>();
    const add = (map: Map<string, Set<string>>, key: string, label: string) => {
        const labels = map.get(key);
        if (labels) labels.add(label); else map.set(key, new Set([label]));
    };
    for (const [from, id, label] of ID_USES) {
        const rows = await db.all<Array<{ id: string }>>(`SELECT DISTINCT ${id} AS id FROM ${from} WHERE ${id} IS NOT NULL`);
        for (const r of rows) add(byId, r.id, label);
    }
    for (const id of await WitnessPrivatePlayService.heldCatalogueIds()) add(byId, id, 'a saved play');
    for (const [table, column, label] of NAME_USES) {
        const rows = await db.all<Array<{ n: string }>>(`SELECT DISTINCT ${column} AS n FROM ${table} WHERE ${column} IS NOT NULL`);
        for (const r of rows) if (r.n.trim()) add(byName, GameArtService.key(r.n), label);
    }
    for (const [key, match] of await GameArtService.catalogueForNames([...byName.keys()])) {
        for (const label of byName.get(key) ?? []) add(byId, match.globalGameId, label);
    }
    return r => [...new Set([...(byId.get(r.id) ?? []), ...(byName.get(GameArtService.key(r.name)) ?? [])])];
}

/**
 * The same test as one SQL condition on `global_games`, for the DELETE itself:
 * the check and the delete are one statement, so nothing can start using the
 * row in between. Two things are checked just before it instead: other spellings
 * of the name, and saved plays, where the DELETE asks that none was saved since.
 */
const STILL_UNUSED_SQL = [
    `status = 'approved'`,
    ...SOURCE_COLUMNS.map(c => `TRIM(COALESCE(${c}, '')) = ''`),
    `NOT (COALESCE(imported_from, '') = '${MANUAL_SOURCE}' AND type <> 'pinball')`,
    'NOT EXISTS (SELECT 1 FROM catalogue_records u WHERE u.global_game_id = global_games.id)',
    ...ID_USES.map(([from, id]) => `NOT EXISTS (SELECT 1 FROM ${from} u WHERE u.${id} = global_games.id)`),
    ...NAME_USES.map(([table, column]) => `NOT EXISTS (SELECT 1 FROM ${table} u WHERE LOWER(TRIM(u.${column})) = LOWER(TRIM(global_games.name)))`),
].join('\n AND ');

/** The most rows one request deletes. */
export const DELETE_UNUSED_MAX = 50;

export class CatalogueUnusedError extends Error {}

export interface DeleteUnusedResult {
    deleted: Array<{ id: string; name: string }>;
    /** No longer qualifies (or already gone): left alone, with why. */
    skipped: Array<{ id: string; name: string | null; reason: string }>;
    /** Something went wrong; the row is still there. */
    failed: Array<{ id: string; name: string | null; reason: string }>;
}

const listOf = (words: string[]) => words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;

export class CatalogueUnusedService {
    /**
     * Deletes the rows a super admin ticked. Each row is tested again, on its
     * own, at the moment it goes; one that is used or vouched for by now is
     * skipped with the reason. Each deleted row leaves an audit entry holding
     * the WHOLE row, written in the same transaction, so it can be put back by
     * hand.
     */
    static async deleteUnused(ids: unknown, by: { actor: string; ip: string; correlationId: string }): Promise<DeleteUnusedResult> {
        if (!Array.isArray(ids) || ids.length === 0) throw new CatalogueUnusedError('Tick at least one row to delete');
        if (ids.some(id => typeof id !== 'string' || !id)) throw new CatalogueUnusedError('Each row needs an id');
        const unique = [...new Set(ids as string[])];
        if (unique.length > DELETE_UNUSED_MAX) throw new CatalogueUnusedError(`At most ${DELETE_UNUSED_MAX} rows at once`);

        const db = await getDatabase();
        const out: DeleteUnusedResult = { deleted: [], skipped: [], failed: [] };
        for (const id of unique) {
            let name: string | null = null;
            try {
                const row = await db.get<SourceFields & { name: string; status: string }>('SELECT * FROM global_games WHERE id = ?', id);
                if (!row) { out.skipped.push({ id, name, reason: 'It is already gone' }); continue; }
                name = row.name;
                const record = await db.get('SELECT 1 FROM catalogue_records WHERE global_game_id = ?', id);
                if (row.status !== 'approved' || !noSourceVouches(row, new Set(record ? [id] : []))) {
                    out.skipped.push({ id, name, reason: row.status !== 'approved' ? 'It is no longer an approved row' : 'A source vouches for it now' });
                    continue;
                }
                const checkedAt = Date.now() / 1000;
                const uses = (await catalogueUses(db))(row);
                if (uses.length > 0) { out.skipped.push({ id, name, reason: `In use: ${listOf(uses)}` }); continue; }

                const deleted = await GlobalGameService.delete(id, {
                    onlyIf: `${STILL_UNUSED_SQL} AND ${WitnessPrivatePlayService.noneHeldSinceSql(checkedAt)}`,
                    beforeCommit: () => AuditService.log({
                        actor: by.actor,
                        action: 'catalogue.delete_unused',
                        target_type: 'global_game',
                        target_id: id,
                        details: JSON.stringify({ row }),
                        ip_address: by.ip,
                        correlation_id: by.correlationId,
                    }),
                });
                if (deleted) out.deleted.push({ id, name });
                else out.skipped.push({ id, name, reason: 'Something started using it just now' });
            } catch (error) {
                logError(`Deleting unused catalogue row ${id} failed:`, error);
                out.failed.push({ id, name, reason: 'It could not be deleted. Try again' });
            }
        }
        logInfo(`Catalogue: ${out.deleted.length} unused row(s) deleted, ${out.skipped.length} skipped, ${out.failed.length} failed.`);
        return out;
    }
}
