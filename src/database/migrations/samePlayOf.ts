import { logInfo } from '../../utils/logger.js';
import { normalizeIntegrityMode } from '../../utils/sanctionedRules.js';

/**
 * Migration 273 (B1, ADR 0054) - one play may count in several tournaments,
 * stored as one `score_history` row per tournament and LINKED: every row of a
 * "family" but the first holds `same_play_of` = the first row's id (the first
 * row keeps NULL). Readers that count a player's plays count a family once;
 * a delete or a correction acts on the whole family.
 *
 * ## The rows linked here
 *
 * Migration 176 (`backfillHistoryForDedupVictims.ts`) cloned a row for a score
 * submitted to a SECOND tournament running the same table, which a pre-v2.155.3
 * dedup had swallowed. A clone copied its sibling's room, table name, player,
 * score, source, platform, photo and submitter, carried a DIFFERENT tournament
 * stamp, and was dated within 24 hours of the sibling. Those are exactly the
 * pairs this links: same room, same table name (case-insensitive), same player
 * name (case-insensitive), same score, same source, same platform, same photo,
 * same submitter, both stamped with a tournament, different tournaments, at
 * most 24 hours apart. Nothing that differs in any of those is touched.
 *
 * And only what the runtime itself would link: rows of a source a play may be
 * copied from (`tournament`, `community`, `vpx`; never `sync` or `atgames`),
 * in tournaments that are Open play (`normalizeIntegrityMode` = 'open' and no
 * attempt limit, `max_attempts` NULL or below 1). A tournament that no longer
 * exists is not known to be Open play, so its rows are left alone.
 *
 * ## How a family is formed
 *
 * Within one such group, rows are taken in id order. A row joins the nearest
 * family (by time) whose FIRST row is within 24 hours of it and which holds no
 * row of its tournament yet; otherwise it starts a family. So two scores of one
 * tournament are never one play. A family of one row is left alone. The first
 * row is the family's lowest id (the original; a clone was inserted later).
 *
 * Idempotent: rows already linked, and rows that already head a family, are
 * not candidates, so a second run links nothing.
 */

type Db = {
    run(sql: string, ...params: unknown[]): Promise<{ changes?: number }>;
    get(sql: string, ...params: unknown[]): Promise<any>;
    all(sql: string, ...params: unknown[]): Promise<any[]>;
    exec(sql: string): Promise<void>;
};

const MAX_DRIFT_MS = 24 * 60 * 60 * 1000;

/** The sources a play may be copied from (`AlsoCountService`'s COPYABLE_SOURCES). */
const COPYABLE_SOURCES = ['tournament', 'community', 'vpx'];

interface Row {
    id: number;
    game_room_id: string;
    game_name: string;
    iscored_username: string;
    score: number;
    source: string;
    platform: string | null;
    photo_url: string | null;
    submitted_by_user_id: string | null;
    submitted_during_tournament_id: string;
    created_at: string | null;
}

/** SQLite UTC `'YYYY-MM-DD HH:MM:SS'` or ISO -> epoch ms (NaN when unreadable). */
function toMs(value: string | null): number {
    if (!value) return NaN;
    return new Date(/[TZ]/.test(value) ? value : `${value.replace(' ', 'T')}Z`).getTime();
}

export async function samePlayOf(db: Db): Promise<{ families: number; linked: number }> {
    const cols = new Set((await db.all(`PRAGMA table_info(score_history)`)).map((c: { name: string }) => c.name));
    if (!cols.has('same_play_of')) {
        await db.exec(`ALTER TABLE score_history ADD COLUMN same_play_of INTEGER`);
    }
    await db.exec(`CREATE INDEX IF NOT EXISTS idx_score_history_same_play_of ON score_history(same_play_of)`);

    // Open-play tournaments only, read through the runtime's normalizer.
    const tCols = new Set((await db.all(`PRAGMA table_info(tournaments)`)).map((c: { name: string }) => c.name));
    const tournaments = await db.all(`SELECT id, ${tCols.has('integrity_mode') ? 'integrity_mode' : 'NULL AS integrity_mode'},
        ${tCols.has('max_attempts') ? 'max_attempts' : 'NULL AS max_attempts'} FROM tournaments`) as Array<{
        id: string; integrity_mode: string | null; max_attempts: number | null;
    }>;
    const openPlay = new Set(tournaments
        .filter(t => normalizeIntegrityMode(t.integrity_mode) === 'open' && !(t.max_attempts != null && t.max_attempts >= 1))
        .map(t => t.id));
    const sources = COPYABLE_SOURCES.map(s => `'${s}'`).join(', ');

    const candidates = (await db.all(`
        WITH keys AS (
            SELECT game_room_id AS r, LOWER(game_name) AS n, LOWER(iscored_username) AS u, score AS s, source AS src
            FROM score_history
            WHERE game_room_id IS NOT NULL AND submitted_during_tournament_id IS NOT NULL
              AND same_play_of IS NULL AND source IN (${sources})
            GROUP BY 1, 2, 3, 4, 5
            HAVING COUNT(DISTINCT submitted_during_tournament_id) > 1
        )
        SELECT sh.id, sh.game_room_id, sh.game_name, sh.iscored_username, sh.score, sh.source,
               sh.platform, sh.photo_url, sh.submitted_by_user_id, sh.submitted_during_tournament_id,
               sh.created_at
        FROM score_history sh
        JOIN keys k ON k.r = sh.game_room_id AND k.n = LOWER(sh.game_name)
                   AND k.u = LOWER(sh.iscored_username) AND k.s = sh.score AND k.src = sh.source
        WHERE sh.submitted_during_tournament_id IS NOT NULL
          AND sh.same_play_of IS NULL
          AND NOT EXISTS (SELECT 1 FROM score_history c WHERE c.same_play_of = sh.id)
        ORDER BY sh.id
    `)) as Row[];
    const rows = candidates.filter(r => openPlay.has(r.submitted_during_tournament_id));

    const groups = new Map<string, Row[]>();
    for (const row of rows) {
        const key = JSON.stringify([
            row.game_room_id, row.game_name.toLowerCase(), row.iscored_username.toLowerCase(), row.score,
            row.source, row.platform, row.photo_url, row.submitted_by_user_id,
        ]);
        groups.set(key, [...(groups.get(key) ?? []), row]);
    }

    let families = 0;
    let linked = 0;
    await db.exec('BEGIN');
    try {
        for (const group of groups.values()) {
            const built: Array<{ first: Row; firstMs: number; tournaments: Set<string>; members: Row[] }> = [];
            for (const row of group) {
                const ms = toMs(row.created_at);
                let best: (typeof built)[number] | null = null;
                let bestDrift = Infinity;
                if (Number.isFinite(ms)) {
                    for (const family of built) {
                        if (family.tournaments.has(row.submitted_during_tournament_id)) continue;
                        const drift = Math.abs(ms - family.firstMs);
                        if (Number.isFinite(drift) && drift <= MAX_DRIFT_MS && drift < bestDrift) {
                            best = family;
                            bestDrift = drift;
                        }
                    }
                }
                if (best) {
                    best.tournaments.add(row.submitted_during_tournament_id);
                    best.members.push(row);
                } else {
                    built.push({
                        first: row, firstMs: ms,
                        tournaments: new Set([row.submitted_during_tournament_id]), members: [],
                    });
                }
            }
            for (const family of built) {
                if (family.members.length === 0) continue;
                families++;
                for (const member of family.members) {
                    await db.run(`UPDATE score_history SET same_play_of = ? WHERE id = ?`, family.first.id, member.id);
                    linked++;
                }
            }
        }
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }

    logInfo(`[migration] 273_score_history_same_play_of: ${families} famil${families === 1 ? 'y' : 'ies'} linked, ${linked} row(s) given same_play_of (of ${rows.length} candidate row(s))`);
    return { families, linked };
}
