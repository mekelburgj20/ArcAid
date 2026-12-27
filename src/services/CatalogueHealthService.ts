import { getDatabase } from '../database/database.js';
import { normalizeGameName } from '../utils/catalogueUtils.js';
import { frontFormOf } from '../utils/sortFormName.js';
import { isReadmeEraWizardRow, isUnstampedWizardRow } from '../utils/wizardLegacy.js';
import { OpsAlertService } from './OpsAlertService.js';
import { CatalogueRecordService } from './CatalogueRecordService.js';
import { catalogueUses, noSourceVouches } from './CatalogueUnusedService.js';
import { REVIEW_STALE_DAYS } from './CatalogueReviewService.js';
import { disambiguationsFor } from './CatalogueDisambiguation.js';
import type { RoomGameRef } from './RoomGameLinkService.js';
import { parsePlatformsList } from '../utils/platformRules.js';
import { logError, logInfo } from '../utils/logger.js';

/**
 * C23.1 (ADR 0053 decision 7): the catalogue health report.
 *
 * READ-ONLY. It measures how far the catalogue is from "one row per real
 * game, anchored on a source id": the baseline for C23 and the yardstick for
 * each later step. Every check reads the APPROVED rows (the catalogue players
 * see); pending proposals are their own queue.
 *
 * Nightly (after the catalogue syncs) `recordNightly` stores the counts in
 * `catalogue_health_snapshots` and alerts the operator when a count that
 * should only go down went up. `GET /api/admin/catalogue/health` computes it
 * live and shows the last stored night beside it.
 */

export type HealthCheckKey =
    | 'shared_ids'
    | 'likely_duplicates'
    | 'no_source'
    | 'old_wizard_rows'
    | 'old_wizard_rows_hidden'
    | 'no_id_unused'
    | 'no_id_used'
    | 'review_waiting'
    | 'room_games_tied'
    | 'shared_names';

export interface HealthRow {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    type: string;
    imported_from: string | null;
    vps_id: string | null;
    opdb_id: string | null;
    igdb_id: number | null;
    atgames_id: number | null;
    ra_id: number | null;
    ipdb_url: string | null;
    /** Room games only (C23.4.3): what else tells two games of one name apart. */
    image_url?: string | null;
    platforms?: string[];
    /** "Original 2022, Balutito and team" (`disambiguationsFor`). */
    told_apart_by?: string | null;
}

/** C23.4.3: the room game an item is about, so a person can say which of its rows it is. */
export interface HealthRoomGame extends RoomGameRef {
    /** The row it is linked to; null = nothing says. */
    linkedTo: string | null;
    live: number;
    finished: number;
}

export interface HealthItem {
    /** What the rows share, for a grouped check ("vps_id ImqfuWt4"); absent for one-row items. */
    label?: string;
    rows: HealthRow[];
    game?: HealthRoomGame;
}

export interface HealthCheck {
    key: HealthCheckKey;
    /** Groups for a grouped check, rows otherwise. Always the true total. */
    count: number;
    /** A rise in this count is news (alerts). `shared_names` is not: distinct machines share names. */
    alerts: boolean;
    /** At most `ITEM_CAP` of them. */
    items: HealthItem[];
    /**
     * `room_games_tied` only: the room games of a shared name that ARE linked
     * (by a pick, a rule or a person), where a wrong link is changed. Not
     * counted: nothing says they are wrong.
     */
    linked?: HealthItem[];
}

export interface HealthSnapshot {
    takenAt: string;
    counts: Partial<Record<HealthCheckKey, number>>;
}

export interface HealthReport {
    checkedAt: string;
    approvedRows: number;
    checks: HealthCheck[];
    /** The last nightly snapshot, null before the first night. */
    previous: HealthSnapshot | null;
}

/** Items returned per check; the count is never capped. */
export const ITEM_CAP = 200;
/** Nightly snapshots kept. */
const SNAPSHOT_KEEP = 120;

const ID_COLUMNS = ['vps_id', 'opdb_id', 'igdb_id', 'atgames_id', 'ra_id'] as const;

interface CatalogueRow extends HealthRow {
    field_sources: string | null;
    external_url: string | null;
    provisional_since: string | null;
}

const ROW_COLUMNS = `id, name, manufacturer, year, type, imported_from, vps_id, opdb_id, igdb_id,
    atgames_id, ra_id, ipdb_url, field_sources, external_url, provisional_since`;

const toHealthRow = (r: CatalogueRow): HealthRow => ({
    id: r.id, name: r.name, manufacturer: r.manufacturer, year: r.year, type: r.type,
    imported_from: r.imported_from, vps_id: r.vps_id, opdb_id: r.opdb_id, igdb_id: r.igdb_id,
    atgames_id: r.atgames_id, ra_id: r.ra_id, ipdb_url: r.ipdb_url,
});

/**
 * The REPORT's duplicate key: the same game spelled two ways. Flagging only,
 * never stored and never used to match an import (ADR 0053: names do not
 * decide identity), so it may be looser than `normalizeGameName`: a sort-form
 * name is turned to the front ("X Files, The") and an in-word hyphen is a
 * space ("X-Files"). Maker and year must also agree.
 */
export function duplicateKey(r: { name: string; manufacturer: string | null; year: number | null; type: string }): string | null {
    const maker = (r.manufacturer ?? '').trim().toLowerCase();
    if (!maker || r.year === null || r.year === undefined) return null;
    const name = normalizeGameName(frontFormOf(r.name) ?? r.name).replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) return null;
    return `${r.type}\u0000${name}\u0000${maker}\u0000${r.year}`;
}

/**
 * True when every row holds a VPS id and no two share one: separate VPS games
 * that happen to agree on name, maker and year (C23.8; VPS lists 8 such
 * pairs), never a likely duplicate.
 */
export function distinctVpsGames(group: Array<{ vps_id?: string | null }>): boolean {
    const ids = group.map(r => (r.vps_id ?? '').trim());
    return ids.every(id => id !== '') && new Set(ids).size === ids.length;
}

function groupBy<T>(rows: T[], key: (r: T) => string | null): Map<string, T[]> {
    const out = new Map<string, T[]>();
    for (const r of rows) {
        const k = key(r);
        if (k === null) continue;
        const list = out.get(k);
        if (list) list.push(r); else out.set(k, [r]);
    }
    return out;
}

function check(key: HealthCheckKey, alerts: boolean, items: HealthItem[]): HealthCheck {
    return { key, count: items.length, alerts, items: items.slice(0, ITEM_CAP) };
}

const byName = (a: HealthRow, b: HealthRow) => a.name.localeCompare(b.name);
const single = (rows: CatalogueRow[]): HealthItem[] =>
    rows.map(toHealthRow).sort(byName).map(r => ({ rows: [r] }));

export class CatalogueHealthService {
    /** Compute every check, live. */
    static async report(): Promise<HealthReport> {
        const db = await getDatabase();
        const rows = await db.all<CatalogueRow[]>(
            `SELECT ${ROW_COLUMNS} FROM global_games WHERE status = 'approved'`,
        );
        const uses = await catalogueUses(db);
        const used = (r: CatalogueRow) => uses(r).length > 0;
        // C23.3.2: a source record vouches for a row too (a Wizard folder, a Steam table).
        const recorded = await CatalogueRecordService.recordedGameIds(db);

        const checks: HealthCheck[] = [];

        // 1. A source id held by two rows: the one hard rule of ADR 0053.
        const sharedIds: HealthItem[] = [];
        for (const col of ID_COLUMNS) {
            for (const [value, group] of groupBy(rows, r => {
                const v = r[col];
                return v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim();
            })) {
                if (group.length > 1) sharedIds.push({ label: `${col} ${value}`, rows: group.map(toHealthRow).sort(byName) });
            }
        }
        checks.push(check('shared_ids', true, sharedIds));

        // 2. The same game spelled two ways (same maker and year).
        const dupes: HealthItem[] = [];
        for (const group of groupBy(rows, duplicateKey).values()) {
            // C23.8: rows that each hold their own VPS id are separate VPS games.
            if (group.length > 1 && !distinctVpsGames(group)) dupes.push({ label: group[0]!.name, rows: group.map(toHealthRow).sort(byName) });
        }
        dupes.sort((a, b) => a.label!.localeCompare(b.label!));
        checks.push(check('likely_duplicates', true, dupes));

        // 3. No recorded source.
        checks.push(check('no_source', true, single(rows.filter(r => !r.imported_from || !r.imported_from.trim()))));

        // 4. README-era Wizard rows (C14), and the ones Old Wizard Rows cannot see.
        checks.push(check('old_wizard_rows', true, single(rows.filter(r => isReadmeEraWizardRow(r)))));
        checks.push(check('old_wizard_rows_hidden', true, single(rows.filter(r => isUnstampedWizardRow(r)))));

        // 5. No id from any source: nothing vouches for the row. Split by
        //    whether anything uses it; the owner deletes from the first list
        //    (C23.6, `CatalogueUnusedService`, which owns both tests).
        //    C20.2.1: a video or arcade game a room added by hand has no source
        //    by nature (that is why it was typed in); the review queue covers it.
        const noId = rows.filter(r => noSourceVouches(r, recorded));
        checks.push(check('no_id_unused', true, single(noId.filter(r => !used(r)))));
        checks.push(check('no_id_used', true, single(noId.filter(r => used(r)))));

        // 5b. C23.3.3 (ADR 0053 decision 7): a provisional game nobody has
        //     reviewed for a week. The queue needs regular attention.
        const staleBefore = new Date(Date.now() - REVIEW_STALE_DAYS * 86_400_000).toISOString();
        checks.push(check('review_waiting', true, single(rows.filter(r => !!r.provisional_since && r.provisional_since < staleBefore))));

        // 6. Names held by more than one row: what a name-only lookup cannot
        //    resolve (C23.4). Not an alert: distinct machines share names.
        const sharedNames: HealthItem[] = [];
        for (const group of groupBy(rows, r => r.name.trim().toLowerCase()).values()) {
            if (group.length > 1) sharedNames.push({ label: group[0]!.name, rows: group.map(toHealthRow).sort(byName) });
        }
        sharedNames.sort((a, b) => a.label!.localeCompare(b.label!));

        // 6b. C23.4 (ADR 0053 decision 5): a live room game with no catalogue
        //     link whose name more than one row holds. Nothing can say which
        //     machine it is, so its scores stay off Global and its card takes
        //     no catalogue art; the tie is reported, never guessed.
        const byLowerName = new Map(sharedNames.map(i => [i.label!.trim().toLowerCase(), i.rows]));
        //     C23.4.3: each item carries its room game, so the page can ask
        //     which row it is, and the linked ones are listed to be corrected.
        const { tied, linked } = await CatalogueHealthService.roomGamesOf(db, byLowerName, null);
        checks.push({ ...check('room_games_tied', true, tied), linked: linked.slice(0, ITEM_CAP) });
        checks.push(check('shared_names', false, sharedNames));

        return {
            checkedAt: new Date().toISOString(),
            approvedRows: rows.length,
            checks,
            previous: await CatalogueHealthService.lastSnapshot(),
        };
    }

    /**
     * The room games whose name several approved rows hold: `tied` = live and
     * linked to none, `linked` = already linked to one of them. One room's with
     * `roomId` (C23.4.8), else every room's and Throwdown's.
     */
    private static async roomGamesOf(
        db: Awaited<ReturnType<typeof getDatabase>>, byLowerName: Map<string, HealthRow[]>, roomId: string | null,
    ): Promise<{ tied: HealthItem[]; linked: HealthItem[] }> {
        const roomGames = (await db.all<Array<{
            name: string; room_id: string | null; room: string; tournament_id: string | null; linked_to: string | null; live: number; finished: number;
        }>>(
            `SELECT TRIM(g.name) AS name, r.id AS room_id, COALESCE(r.name, t.name, '(no room)') AS room,
                    CASE WHEN r.id IS NULL THEN g.tournament_id END AS tournament_id, gg.id AS linked_to,
                    SUM(g.status IN ('ACTIVE', 'QUEUED', 'SCHEDULED')) AS live,
                    SUM(g.status NOT IN ('ACTIVE', 'QUEUED', 'SCHEDULED')) AS finished
               FROM games g
               LEFT JOIN tournaments t ON t.id = g.tournament_id
               LEFT JOIN game_rooms r ON r.id = COALESCE(g.game_room_id, t.game_room_id)
               LEFT JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
              WHERE g.name <> '[Pending Pick]' AND (? IS NULL OR r.id = ?)
              GROUP BY LOWER(TRIM(g.name)), COALESCE(r.id, g.tournament_id), gg.id`,
            roomId, roomId,
        )).filter(g => byLowerName.has(g.name.toLowerCase()));
        const choices = await CatalogueHealthService.choiceRows(roomGames.flatMap(g => byLowerName.get(g.name.toLowerCase())!));
        const toItem = (g: typeof roomGames[number]): HealthItem => ({
            label: `${g.name}${roomId ? '' : ` in ${g.room}`}${g.live > 1 ? ` (${g.live} games)` : ''}`,
            rows: byLowerName.get(g.name.toLowerCase())!.map(r => choices.get(r.id)!),
            game: {
                roomId: g.room_id, tournamentId: g.tournament_id, name: g.name,
                linkedTo: g.linked_to, live: g.live, finished: g.finished,
            },
        });
        const byLabel = (a: HealthItem, b: HealthItem) => a.label!.localeCompare(b.label!);
        return {
            tied: roomGames.filter(g => !g.linked_to && g.live > 0).map(toItem).sort(byLabel),
            linked: roomGames.filter(g => g.linked_to
                // Linked by a name since changed: its rows are not the choice.
                && byLowerName.get(g.name.toLowerCase())!.some(r => r.id === g.linked_to))
                .map(toItem).sort((a, b) => Number(b.game!.live > 0) - Number(a.game!.live > 0) || byLabel(a, b)),
        };
    }

    /** C23.4.8: "Which game is this?" for one room's admins, the same lists as the super admin's check. */
    static async roomGamesToIdentify(roomId: string): Promise<{ tied: HealthItem[]; linked: HealthItem[] }> {
        const db = await getDatabase();
        const rows = await db.all<CatalogueRow[]>(
            `SELECT ${ROW_COLUMNS} FROM global_games
              WHERE status = 'approved' AND LOWER(TRIM(name)) IN (
                SELECT LOWER(TRIM(g.name)) FROM games g LEFT JOIN tournaments t ON t.id = g.tournament_id
                 WHERE COALESCE(g.game_room_id, t.game_room_id) = ?)`,
            roomId,
        );
        const shared = new Map<string, HealthRow[]>();
        for (const [name, group] of groupBy(rows, r => r.name.trim().toLowerCase())) {
            if (group.length > 1) shared.set(name, group.map(toHealthRow).sort(byName));
        }
        return CatalogueHealthService.roomGamesOf(db, shared, roomId);
    }

    /** The rows a person chooses between, with the picture, platforms and authors that tell them apart. */
    private static async choiceRows(rows: HealthRow[]): Promise<Map<string, HealthRow>> {
        const unique = [...new Map(rows.map(r => [r.id, r])).values()];
        if (unique.length === 0) return new Map();
        const db = await getDatabase();
        const facts = new Map((await db.all<Array<{ id: string; image: string | null; platforms: string | null }>>(
            `SELECT id, COALESCE(local_image_path, wheel_image_path, image_url) AS image, platforms
               FROM global_games WHERE id IN (SELECT value FROM json_each(?))`,
            JSON.stringify(unique.map(r => r.id)),
        )).map(f => [f.id, f]));
        const apart = await disambiguationsFor(unique);
        return new Map(unique.map(r => [r.id, {
            ...r,
            image_url: facts.get(r.id)?.image ?? null,
            platforms: parsePlatformsList(facts.get(r.id)?.platforms || '[]'),
            told_apart_by: apart.get(r.id) ?? null,
        }]));
    }

    static countsOf(report: HealthReport): Partial<Record<HealthCheckKey, number>> {
        const out: Partial<Record<HealthCheckKey, number>> = {};
        for (const c of report.checks) out[c.key] = c.count;
        return out;
    }

    static async lastSnapshot(): Promise<HealthSnapshot | null> {
        const db = await getDatabase();
        const row = await db.get<{ taken_at: string; counts: string }>(
            'SELECT taken_at, counts FROM catalogue_health_snapshots ORDER BY id DESC LIMIT 1',
        );
        if (!row) return null;
        try {
            return { takenAt: row.taken_at, counts: JSON.parse(row.counts) };
        } catch {
            return null;
        }
    }

    /**
     * The checks whose count rose since `previous`, alerting checks only.
     * Pure, so the nightly message is tested without Discord.
     */
    static rises(report: HealthReport, previous: HealthSnapshot | null): Array<{ key: HealthCheckKey; from: number; to: number }> {
        if (!previous) return [];
        const out: Array<{ key: HealthCheckKey; from: number; to: number }> = [];
        for (const c of report.checks) {
            const from = previous.counts[c.key];
            if (c.alerts && typeof from === 'number' && c.count > from) out.push({ key: c.key, from, to: c.count });
        }
        return out;
    }

    /**
     * The nightly pass: compute, alert on a rise against the last night,
     * store. Never throws (a report must not break the cron that runs it).
     */
    static async recordNightly(): Promise<void> {
        try {
            const report = await CatalogueHealthService.report();
            const rises = CatalogueHealthService.rises(report, report.previous);
            const db = await getDatabase();
            await db.run(
                'INSERT INTO catalogue_health_snapshots (counts) VALUES (?)',
                JSON.stringify(CatalogueHealthService.countsOf(report)),
            );
            await db.run(
                `DELETE FROM catalogue_health_snapshots WHERE id NOT IN (
                    SELECT id FROM catalogue_health_snapshots ORDER BY id DESC LIMIT ?)`,
                SNAPSHOT_KEEP,
            );
            logInfo(`Catalogue health: ${report.checks.map(c => `${c.key}=${c.count}`).join(', ')}.`);
            if (rises.length > 0) {
                await OpsAlertService.sendOperatorAlert(
                    'Catalogue health got worse overnight:\n' +
                    rises.map(r => `- ${HEALTH_LABELS[r.key]}: ${r.from} -> ${r.to}`).join('\n') +
                    '\nSuper Admin -> Global Catalogue -> Catalogue health.',
                );
            }
        } catch (error) {
            logError('Catalogue health nightly pass failed (non-fatal):', error);
        }
    }
}

/** Plain names for the alert; the page carries its own longer wording. */
export const HEALTH_LABELS: Record<HealthCheckKey, string> = {
    shared_ids: 'A source id on more than one row',
    likely_duplicates: 'Likely duplicates',
    no_source: 'Rows with no source',
    old_wizard_rows: 'Old Wizard rows',
    old_wizard_rows_hidden: 'Old Wizard rows Old Wizard Rows cannot see',
    no_id_unused: 'No source id, nothing uses it',
    no_id_used: 'No source id, in use',
    review_waiting: 'New games waiting for review over a week',
    room_games_tied: 'Which game is this? Room games whose name several games share',
    shared_names: 'Names held by more than one row',
};
