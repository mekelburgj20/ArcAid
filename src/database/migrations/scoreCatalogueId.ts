import type { Database } from 'sqlite';

/**
 * Migration 246 (C23.4.4, ADR 0053 decision 5): every score records the
 * catalogue game it was played on, `score_history.global_game_id`.
 *
 * Stats that span rooms (B40's "My rooms") must match a game by its catalogue
 * id, never its name (owner 2026-12-04). A score's room game is not enough:
 * deleting a room game unlinks its scores (`game_id` -> NULL, ADR 0005), and
 * a score outside any tournament has no room game at all.
 *
 * Backfill, through the ONE chain (`catalogueLinkFor`) that new writes use,
 * so a backfilled row names the row its Global copy went to:
 *  1. the score's room game's link (`games.global_game_id`, approved rows);
 *  2. every other row, grouped by (room, name, tournament): the tournament's
 *     rules, the room's game list, the one approved row of that name. A tie
 *     or a name the catalogue lacks stays NULL and is counted.
 *
 * No FK (an `ALTER TABLE` column cannot carry one usefully here): a pseudo-FK
 * that `GlobalGameService.merge` moves and `delete` clears.
 */
export interface ScoreCatalogueIdResult {
    byGame: number;
    byChain: number;
    byVia: Record<string, number>;
    tiedRows: number;
    noRowRows: number;
}

export async function addScoreCatalogueId(db: Database): Promise<ScoreCatalogueIdResult> {
    const cols = (await db.all(`PRAGMA table_info(score_history)`)) as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'global_game_id')) {
        await db.exec(`ALTER TABLE score_history ADD COLUMN global_game_id TEXT`);
    }
    await db.exec(`CREATE INDEX IF NOT EXISTS idx_score_history_global_game ON score_history(global_game_id)`);
    return backfillScoreCatalogueIds(db);
}

export async function backfillScoreCatalogueIds(db: Database): Promise<ScoreCatalogueIdResult> {
    const result: ScoreCatalogueIdResult = { byGame: 0, byChain: 0, byVia: {}, tiedRows: 0, noRowRows: 0 };

    const byGame = await db.run(
        `UPDATE score_history SET global_game_id = (
            SELECT g.global_game_id FROM games g
              JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
             WHERE g.id = score_history.game_id)
          WHERE global_game_id IS NULL AND game_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM games g
                          JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
                         WHERE g.id = score_history.game_id)`,
    );
    result.byGame = byGame.changes ?? 0;

    const { catalogueLinkFor, NO_GAME_YET } = await import('../../services/CatalogueEntryResolver.js');
    const rows = await db.all<Array<{ id: number; game_name: string | null; game_room_id: string | null; tid: string | null; game_id: string | null }>>(
        `SELECT id, game_name, game_room_id, submitted_during_tournament_id AS tid, game_id
           FROM score_history WHERE global_game_id IS NULL`,
    );
    const groups = new Map<string, { name: string; room: string | null; tid: string | null; gameId: string | null; ids: number[] }>();
    for (const r of rows) {
        const name = (r.game_name ?? '').trim();
        if (!name || name === NO_GAME_YET) { result.noRowRows++; continue; }
        const key = `${name.toLowerCase()}\u0000${r.game_room_id ?? ''}\u0000${r.tid ?? ''}\u0000${r.game_id ?? ''}`;
        const g = groups.get(key) ?? { name, room: r.game_room_id, tid: r.tid, gameId: r.game_id, ids: [] };
        g.ids.push(r.id);
        groups.set(key, g);
    }
    for (const g of groups.values()) {
        // `past`: these are old scores, so whatever the tournament runs under
        // that name TODAY says nothing about them (a shared name stays a tie).
        const link = await catalogueLinkFor({ name: g.name, gameId: g.gameId, tournamentId: g.tid, roomId: g.room, past: true }, db);
        if (link === null) { result.noRowRows += g.ids.length; continue; }
        if (link === 'tie') { result.tiedRows += g.ids.length; continue; }
        for (let i = 0; i < g.ids.length; i += 500) {
            const chunk = g.ids.slice(i, i + 500);
            const r = await db.run(
                `UPDATE score_history SET global_game_id = ?
                  WHERE global_game_id IS NULL AND id IN (${chunk.map(() => '?').join(', ')})`,
                link.id, ...chunk,
            );
            const n = r.changes ?? 0;
            result.byChain += n;
            result.byVia[link.via] = (result.byVia[link.via] ?? 0) + n;
        }
    }
    return result;
}
