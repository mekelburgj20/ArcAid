import type { Database } from 'sqlite';

/**
 * Migration 240 (C23.4, ADR 0053 decision 5): link every room game to its
 * catalogue row by id.
 *
 * `games.global_game_id` was filled in 2026-04 (migration 069) and since
 * v2.296.6 on each picked tournament game; every other game (pins made
 * before, event rounds of a tied name, games whose name the catalogue gained
 * later) is read by name. Each unlinked game gets the row the ONE chain
 * (`catalogueLinkFor`: the tournament's rules, the room's game list, the one
 * row of that name) names: the same row its scores' Global copies went to,
 * so `findFannedOutGlobalScoreId` still finds them. A name two rows hold and
 * none of those settles is a tie, left unlinked and counted; the health report
 * lists the live ones.
 */
export interface RoomGameLinkResult {
    examined: number;
    linked: number;
    byVia: Record<string, number>;
    tiedGames: number;
    tiedNames: Array<{ name: string; games: number }>;
    noRow: number;
}

export async function backfillRoomGameLinks(db: Database): Promise<RoomGameLinkResult> {
    const { catalogueLinkFor, NO_GAME_YET } = await import('../../services/CatalogueEntryResolver.js');
    const games = await db.all<Array<{ id: string; name: string; tournament_id: string | null; room: string | null }>>(
        `SELECT g.id, g.name, g.tournament_id, COALESCE(g.game_room_id, t.game_room_id) AS room
           FROM games g
           LEFT JOIN tournaments t ON t.id = g.tournament_id
          WHERE g.global_game_id IS NULL AND g.name IS NOT NULL AND TRIM(g.name) <> '' AND g.name <> ?`,
        NO_GAME_YET,
    );
    const result: RoomGameLinkResult = { examined: games.length, linked: 0, byVia: {}, tiedGames: 0, tiedNames: [], noRow: 0 };
    const ties = new Map<string, { name: string; games: number }>();
    const memo = new Map<string, Awaited<ReturnType<typeof catalogueLinkFor>>>();
    for (const g of games) {
        const key = `${g.name.trim().toLowerCase()}\u0000${g.tournament_id ?? ''}\u0000${g.room ?? ''}`;
        let link = memo.get(key);
        if (link === undefined) {
            link = await catalogueLinkFor({ name: g.name, tournamentId: g.tournament_id, roomId: g.room }, db);
            memo.set(key, link);
        }
        if (link === null) { result.noRow++; continue; }
        if (link === 'tie') {
            result.tiedGames++;
            const t = ties.get(g.name.toLowerCase()) ?? { name: g.name, games: 0 };
            t.games++;
            ties.set(g.name.toLowerCase(), t);
            continue;
        }
        const r = await db.run('UPDATE games SET global_game_id = ? WHERE id = ? AND global_game_id IS NULL', link.id, g.id);
        if ((r.changes ?? 0) > 0) {
            result.linked++;
            result.byVia[link.via] = (result.byVia[link.via] ?? 0) + 1;
        }
    }
    result.tiedNames = [...ties.values()].sort((a, b) => b.games - a.games || a.name.localeCompare(b.name));
    return result;
}
