import type { Database } from 'sqlite';
import { getDatabase } from '../database/database.js';
import { logWarn } from '../utils/logger.js';

/**
 * C23.3.2 (ADR 0053 decision 2) - the crosswalk: every source's record of a
 * game, keyed `(source, source_key)`, pointing at ONE catalogue row
 * (`catalogue_records`, migration 238).
 *
 * A catalogue row is a game; a source's id for it (a VPS game id, an OPDB
 * machine, an AtGames title, a Wizard install folder, a table in a Steam
 * product) is a record of that game. Until now each source's key lived in its
 * own column or table, and a source with no column (Steam) had no key at all,
 * so nothing could say which Steam table a row was. Every upsert files the
 * records its input carries, and since C23.3.3 the dedup walk's step 0 places
 * an input by a record it already holds (`gameForKeys`).
 *
 * - **One record, one game.** The key is the primary key. A record is never
 *   moved by an import: an input that lands on another game than the one the
 *   record names leaves it where it is and WARNs (the review queue's case).
 *   Only `GlobalGameService.merge` moves records (onto the survivor), and
 *   `delete` drops them with the row.
 * - **Labels are the source's own.** `name`, `manufacturer`, `year` are what
 *   that source called the game, written only by that source (an input's
 *   `imported_from`); an id another importer carries files the record with no
 *   labels, and its owner fills them.
 * - **`placed_by`**: how the record reached its game. `id` (its key or id
 *   matched, or it created the game), `ipdb` (an IPDB cross-reference with
 *   maker and year agreeing), `name` (the name walk: what C23.3.3 reviews),
 *   `backfill` (migration 238, from columns that already held the key).
 */

export type RecordPlacement = 'id' | 'ipdb' | 'name' | 'backfill';

/** The id columns on `global_games` and the source each one is a record of. */
export const RECORD_ID_COLUMNS = [
    ['vps_id', 'vps'],
    ['opdb_id', 'opdb'],
    ['igdb_id', 'igdb'],
    ['atgames_id', 'atgames'],
    ['ra_id', 'ra'],
] as const;

export interface SourceRecordKey {
    source: string;
    key: string;
}

export interface RecordLabels {
    name?: string | null;
    manufacturer?: string | null;
    year?: number | null;
}

/** A Steam product's table: the app id plus the table's cleaned name, lowercased. */
export function steamRecordKey(appId: number, tableName: string): string {
    return `${appId}:${tableName.trim().toLowerCase()}`;
}

function clean(k: SourceRecordKey): SourceRecordKey | null {
    const source = String(k.source ?? '').trim().toLowerCase();
    let key = k.key === null || k.key === undefined ? '' : String(k.key).trim();
    // Wizard folders compare case-insensitively everywhere (`wizard_table_slugs` is NOCASE).
    if (source === 'wizard') key = key.toLowerCase();
    return source && key ? { source, key } : null;
}

/** The records an upsert input carries: its id columns, then its own `source_record`. */
export function recordKeysOf(input: {
    vps_id?: string | null; opdb_id?: string | null; igdb_id?: number | null;
    atgames_id?: number | null; ra_id?: number | null;
    source_record?: SourceRecordKey | null;
}): SourceRecordKey[] {
    const keys: SourceRecordKey[] = [];
    for (const [col, source] of RECORD_ID_COLUMNS) {
        const v = (input as Record<string, unknown>)[col];
        if (v !== null && v !== undefined && String(v).trim() !== '') keys.push({ source, key: String(v) });
    }
    if (input.source_record) keys.push(input.source_record);
    return keys.map(clean).filter((k): k is SourceRecordKey => !!k);
}

export type PlaceOutcome = 'new' | 'seen' | 'elsewhere';

export class CatalogueRecordService {
    /**
     * File one record on a game. New: inserted with `placedBy`. Already on
     * this game: `last_seen_at` moves, and the labels when `owner` (the
     * writer is the record's own source). On another game: left there,
     * WARN, `elsewhere`.
     */
    static async place(
        db: Database,
        rec: SourceRecordKey,
        gameId: string,
        placedBy: RecordPlacement,
        opts: { labels?: RecordLabels; owner?: boolean; quiet?: boolean } = {},
    ): Promise<PlaceOutcome> {
        const labels = opts.labels ?? {};
        const owner = opts.owner ?? true;
        const k = clean(rec);
        if (!k) return 'seen';
        const name = owner ? (labels.name ?? null) : null;
        const manufacturer = owner ? (labels.manufacturer ?? null) : null;
        const year = owner ? (labels.year ?? null) : null;
        const ins = await db.run(
            `INSERT OR IGNORE INTO catalogue_records
                 (source, source_key, global_game_id, name, manufacturer, year, placed_by)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            k.source, k.key, gameId, name, manufacturer, year, placedBy,
        );
        if ((ins.changes ?? 0) > 0) return 'new';
        const held = await db.get<{ global_game_id: string }>(
            `SELECT global_game_id FROM catalogue_records WHERE source = ? AND source_key = ?`, k.source, k.key,
        );
        if (held && held.global_game_id !== gameId) {
            if (!opts.quiet) logWarn(`CatalogueRecords: ${k.source} record "${k.key}" names game ${held.global_game_id}; ` +
                `an import landed it on ${gameId}. Left in place (ADR 0053: review merges the two).`);
            return 'elsewhere';
        }
        if (owner) {
            await db.run(
                `UPDATE catalogue_records
                    SET last_seen_at = datetime('now'),
                        name = COALESCE(?, name), manufacturer = COALESCE(?, manufacturer), year = COALESCE(?, year)
                  WHERE source = ? AND source_key = ?`,
                name, manufacturer, year, k.source, k.key,
            );
        } else {
            await db.run(
                `UPDATE catalogue_records SET last_seen_at = datetime('now') WHERE source = ? AND source_key = ?`,
                k.source, k.key,
            );
        }
        return 'seen';
    }

    /**
     * Every record an upsert input carries, filed on the row it reached.
     * `ownSource` is the input's `imported_from`: only that source's records
     * take its labels.
     */
    static async recordUpsert(
        input: Parameters<typeof recordKeysOf>[0] & RecordLabels & { imported_from?: string | null },
        gameId: string,
        placedBy: RecordPlacement,
    ): Promise<void> {
        const keys = recordKeysOf(input);
        if (keys.length === 0) return;
        const db = await getDatabase();
        const own = (input.imported_from ?? '').trim().toLowerCase();
        // `source_record` is always the importer's own key (Steam stamps rows
        // `steam-pinball` and files its tables under `steam`).
        const ownRecord = input.source_record ? clean(input.source_record)?.source : undefined;
        for (const k of keys) {
            await CatalogueRecordService.place(db, k, gameId, placedBy, { labels: input, owner: k.source === own || k.source === ownRecord });
        }
    }

    /**
     * The Wizard's install folders (`wizard_table_slugs`) as records on the
     * ONE approved row holding each folder's VPS game. A folder whose VPS
     * game is on no approved row, or on two, is left unplaced. Run after every
     * Wizard sync and by migration 238.
     */
    static async placeWizardFolders(db: Database): Promise<{ placed: number; unplaced: number }> {
        const rows = await db.all<Array<{ slug: string; name: string | null; game_ids: string | null; n: number }>>(
            `SELECT s.slug, s.name, GROUP_CONCAT(g.id) AS game_ids, COUNT(g.id) AS n
               FROM wizard_table_slugs s
               LEFT JOIN global_games g ON g.vps_id = s.vps_id AND g.status = 'approved'
              GROUP BY s.slug`,
        );
        let placed = 0;
        let unplaced = 0;
        for (const r of rows) {
            if (r.n !== 1 || !r.game_ids) { unplaced++; continue; }
            const out = await CatalogueRecordService.place(db, { source: 'wizard', key: r.slug }, r.game_ids, 'id', { labels: { name: r.name } });
            if (out === 'new') placed++;
        }
        return { placed, unplaced };
    }

    /**
     * C23.3.3 (ADR 0053 decision 3, first row): the game the crosswalk already
     * places one of these keys on, in the order given (ids before the source's
     * own key). Keys naming two different games: the first wins and a WARN
     * says so (a review case, never a silent pick).
     */
    static async gameForKeys(keys: SourceRecordKey[]): Promise<string | null> {
        if (keys.length === 0) return null;
        const db = await getDatabase();
        let found: { gameId: string; key: SourceRecordKey } | null = null;
        for (const k of keys) {
            const row = await db.get<{ global_game_id: string }>(
                `SELECT r.global_game_id FROM catalogue_records r
                   JOIN global_games g ON g.id = r.global_game_id
                  WHERE r.source = ? AND r.source_key = ?`,
                k.source, k.key,
            );
            if (!row) continue;
            if (!found) { found = { gameId: row.global_game_id, key: k }; continue; }
            if (row.global_game_id !== found.gameId) {
                logWarn(`CatalogueRecords: ${found.key.source} "${found.key.key}" names game ${found.gameId} but ` +
                    `${k.source} "${k.key}" names ${row.global_game_id}; placed on the first.`);
            }
        }
        return found?.gameId ?? null;
    }

    /** A game's records, sources in a stable order. */
    static async forGame(gameId: string): Promise<Array<{
        source: string; source_key: string; name: string | null; manufacturer: string | null;
        year: number | null; placed_by: RecordPlacement; first_seen_at: string; last_seen_at: string;
    }>> {
        const db = await getDatabase();
        return db.all(
            `SELECT source, source_key, name, manufacturer, year, placed_by, first_seen_at, last_seen_at
               FROM catalogue_records WHERE global_game_id = ? ORDER BY source, source_key`,
            gameId,
        );
    }

    /** The ids of every game at least one record names. */
    static async recordedGameIds(db: Database): Promise<Set<string>> {
        const rows = await db.all<Array<{ global_game_id: string }>>(
            `SELECT DISTINCT global_game_id FROM catalogue_records`,
        );
        return new Set(rows.map(r => r.global_game_id));
    }
}
