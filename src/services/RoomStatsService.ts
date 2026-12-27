import { getDatabase } from '../database/database.js';
import { playerKeySql } from '../utils/playerKeySql.js';
import { countPlaysSql } from '../utils/samePlay.js';
import { disambiguationsFor } from './CatalogueDisambiguation.js';
import { GameArtService } from './GameArtService.js';
import { roundRating } from './GlobalRatingService.js';
import { presentableName, resolveProfiles, resolveUserLabels } from './PlayerProfileResolver.js';
import { RankingService } from './RankingService.js';
import { RatingService } from './RatingService.js';
import { onlyRowOfItsNameSql } from '../utils/catalogueNameSql.js';

/**
 * The Stats page's "Room" tab (B7): what a room has played, picked and liked.
 *
 * A run is one `games` row that has been on the board (ACTIVE, COMPLETED or
 * ARCHIVED; pinned boards and event rounds included), so a table that came back
 * round is two runs. A table is its catalogue game, else its name.
 */

/** A table one of the room's lists names. */
interface RoomTable {
    /** Catalogue id, else the lowercased name: for list keys, never shown. */
    key: string;
    name: string;
    /** Maker, year and author, only when two of the room's tables share the name. */
    disambiguation: string | null;
    image_url: string | null;
}

export interface RoomStats {
    totals: { tables: number; runs: number; live: number; players: number; scores: number };
    most_selected: Array<RoomTable & {
        picks: number;
        /** How many of the picks a poll made. */
        poll_picks: number;
        /** Who picked it, most often first, at most `PICKERS_SHOWN`. */
        pickers: Array<{ name: string; picks: number }>;
        more_pickers: number;
    }>;
    top_rated: Array<RoomTable & {
        room_rating: { avg: number; count: number };
        /** null = not a catalogue game, so nobody outside the room can rate it. */
        global_rating: { id: string; avg: number; count: number } | null;
    }>;
    tables: Array<RoomTable & {
        runs: number;
        live: boolean;
        /** When its last run ended, or started when it has no end. */
        last_run_at: string | null;
    }>;
    tournaments: Array<{
        id: string;
        name: string;
        format: 'rotation' | 'event';
        status: 'running' | 'paused' | 'finished';
        tables: number;
        runs: number;
        players: number;
        scores: number;
        first_run_at: string | null;
        last_run_at: string | null;
        /** Seasons only: how many tables it runs for, and who won once it is over. */
        season: { table_count: number; winners: string[] } | null;
    }>;
}

const TOP_LIST = 10;
const PICKERS_SHOWN = 3;
/** One player's five stars should not top a room's list. */
export const MIN_ROOM_RATERS = 2;
const CACHE_MS = 60_000;

type Winner = { discord_user_id: string; iscored_username: string };
/** What the cache holds: players by id, named only when the answer is sent. */
interface RoomStatsCore extends Omit<RoomStats, 'most_selected' | 'tournaments'> {
    most_selected: Array<Omit<RoomStats['most_selected'][number], 'pickers'> & { pickers: Array<{ id: string; picks: number }> }>;
    tournaments: Array<Omit<RoomStats['tournaments'][number], 'season'> & { season: { table_count: number; winners: Winner[] } | null }>;
}

/**
 * By the clock, not a watermark: runs, scores, ratings, polls and tournament
 * settings all feed this, and an input a watermark forgot would stay stale.
 */
const cache = new Map<string, { at: number; core: Promise<RoomStatsCore> }>();
export function clearRoomStatsCache(): void { cache.clear(); }

interface RunRow {
    name: string;
    status: string;
    started: string | null;
    ended: string | null;
    tournament_id: string | null;
    game_id: string | null;
    picker: string | null;
    by_poll: number;
}

interface TableGroup { key: string; globalGameId: string | null; rows: RunRow[] }

const keyOf = (r: RunRow): string => r.game_id ?? GameArtService.key(r.name);
const latest = (a: string | null, b: string | null): string | null => (!a || (b && b > a) ? b : a);

export class RoomStatsService {
    static async roomStats(roomId: string): Promise<RoomStats> {
        let entry = cache.get(roomId);
        if (!entry || Date.now() - entry.at >= CACHE_MS) {
            const fresh = { at: Date.now(), core: build(roomId) };
            fresh.core.catch(() => { if (cache.get(roomId) === fresh) cache.delete(roomId); });
            cache.set(roomId, fresh);
            entry = fresh;
        }
        return withNames(await entry.core);
    }
}

async function withNames(core: RoomStatsCore): Promise<RoomStats> {
    const labels = await resolveUserLabels(core.most_selected.flatMap(t => t.pickers.map(p => p.id)));
    const winners = core.tournaments.flatMap(t => t.season?.winners ?? []);
    const profiles = await resolveProfiles(winners.map(w => ({
        submitted_by_user_id: w.discord_user_id, discord_user_id: w.discord_user_id, iscored_username: w.iscored_username,
    })));
    const winnerName = new Map(winners.map((w, i) => [w, presentableName(profiles[i]!.display_name, w.iscored_username)]));
    return {
        ...core,
        most_selected: core.most_selected.map(t => ({
            ...t, pickers: t.pickers.map(p => ({ name: presentableName(labels[p.id]), picks: p.picks })),
        })),
        tournaments: core.tournaments.map(t => ({
            ...t, season: t.season && { ...t.season, winners: t.season.winners.map(w => winnerName.get(w)!) },
        })),
    };
}

async function build(roomId: string): Promise<RoomStatsCore> {
    const db = await getDatabase();
    // `game_id` follows the rating rule (`ratingGameFor`): the link, else the one
    // approved row of the name. ISO starts, so two stored shapes compare.
    const runs = await db.all<RunRow[]>(
        `SELECT g.name, g.status, g.tournament_id,
                strftime('%Y-%m-%dT%H:%M:%SZ', g.start_date) AS started,
                strftime('%Y-%m-%dT%H:%M:%SZ', g.end_date) AS ended,
                COALESCE(g.global_game_id, (SELECT gg.id FROM global_games gg
                    WHERE LOWER(gg.name) = LOWER(TRIM(g.name)) AND gg.status = 'approved' AND ${onlyRowOfItsNameSql('gg')})) AS game_id,
                COALESCE(l.canonical_user_id, g.picker_discord_id) AS picker,
                EXISTS (SELECT 1 FROM season_polls sp WHERE sp.result_queued_game_id = g.id) AS by_poll
           FROM games g
           LEFT JOIN tournaments t ON t.id = g.tournament_id
           LEFT JOIN user_identity_links l ON l.provider_user_id = g.picker_discord_id
          WHERE COALESCE(t.game_room_id, g.game_room_id) = ?
            AND g.status IN ('ACTIVE', 'COMPLETED', 'ARCHIVED') AND g.name != '[Pending Pick]'
          ORDER BY started, g.rowid`, roomId);

    const groups = new Map<string, TableGroup>();
    for (const r of runs) {
        const key = keyOf(r);
        const group = groups.get(key) ?? { key, globalGameId: r.game_id, rows: [] };
        group.rows.push(r);
        groups.set(key, group);
    }
    const all = [...groups.values()];
    const nameOf = (g: TableGroup) => g.rows[g.rows.length - 1]!.name; // the newest run's
    const [art, labels] = await Promise.all([
        GameArtService.artForGames(all.map(g => ({ name: nameOf(g), globalGameId: g.globalGameId }))),
        disambiguationsFor(all.flatMap(g => (g.globalGameId ? [{ id: g.globalGameId, name: nameOf(g) }] : []))),
    ]);
    const artOf = new Map(all.map((g, i) => [g.key, art[i] ?? null]));
    const describe = (g: TableGroup): RoomTable => ({
        key: g.key,
        name: nameOf(g),
        disambiguation: labels.get(g.key) || null,
        image_url: artOf.get(g.key) ?? null,
    });
    const lastRun = (g: TableGroup) => g.rows.reduce<string | null>((at, r) => latest(at, r.ended ?? r.started), null);
    const byName = (a: RoomTable, b: RoomTable) => a.name.localeCompare(b.name);

    const tables = all
        .map(g => ({ ...describe(g), runs: g.rows.length, live: g.rows.some(r => r.status === 'ACTIVE'), last_run_at: lastRun(g) }))
        .sort((a, b) => b.runs - a.runs || (b.last_run_at ?? '').localeCompare(a.last_run_at ?? '') || byName(a, b));

    const { totals, tournaments } = await scoreStats(roomId, runs);
    return {
        totals: { ...totals, tables: all.length, runs: runs.length, live: tables.filter(t => t.live).length },
        most_selected: mostSelected(all, describe),
        top_rated: await topRated(roomId, all, describe),
        tables,
        tournaments,
    };
}

/** Runs a player or a poll chose. Auto-pick and an admin's own choices have neither. */
function mostSelected(all: TableGroup[], describe: (g: TableGroup) => RoomTable): RoomStatsCore['most_selected'] {
    return all
        .map(g => {
            const chosen = g.rows.filter(r => r.picker || r.by_poll);
            const byPicker = new Map<string, number>();
            for (const r of chosen) if (r.picker) byPicker.set(r.picker, (byPicker.get(r.picker) ?? 0) + 1);
            const pickers = [...byPicker].map(([id, picks]) => ({ id, picks })).sort((a, b) => b.picks - a.picks);
            return {
                ...describe(g),
                picks: chosen.length,
                poll_picks: chosen.filter(r => !r.picker).length,
                pickers: pickers.slice(0, PICKERS_SHOWN),
                more_pickers: Math.max(0, pickers.length - PICKERS_SHOWN),
            };
        })
        .filter(t => t.picks > 0)
        .sort((a, b) => b.picks - a.picks || a.name.localeCompare(b.name))
        .slice(0, TOP_LIST);
}

/**
 * Ratings live in one store for every room (ADR 0035), so "this room" is the
 * average of its members' ratings, one opinion per player. A table outside the
 * catalogue has the room's own store and no Global rating.
 */
async function topRated(roomId: string, all: TableGroup[], describe: (g: TableGroup) => RoomTable): Promise<RoomStats['top_rated']> {
    const db = await getDatabase();
    const { games: globalRatings, ratings: roomOnly } = await RatingService.getAllRatings(roomId);
    const members = new Map((await db.all<Array<{ id: string; avg: number; n: number }>>(
        `SELECT id, AVG(r) AS avg, COUNT(*) AS n
           FROM (SELECT r.global_game_id AS id, AVG(r.rating) AS r
                   FROM global_game_ratings r
                   JOIN room_members rm ON rm.user_id = r.discord_user_id AND rm.room_id = ?
                  GROUP BY r.global_game_id, r.discord_user_id)
          GROUP BY id`, roomId)).map(r => [r.id, r]));
    const own = new Map(Object.entries(roomOnly).map(([name, r]) => [GameArtService.key(name), r]));
    return all
        .flatMap(g => {
            const id = g.globalGameId;
            const global = id ? globalRatings[id] : undefined;
            const local = own.get(g.key);
            const room = id ? members.get(id) : local && { avg: local.avg_rating, n: local.rating_count };
            if (!room || room.n < MIN_ROOM_RATERS) return [];
            return [{
                ...describe(g),
                room_rating: { avg: roundRating(room.avg), count: room.n },
                global_rating: id && global ? { id, avg: global.avg_rating, count: global.rating_count } : null,
            }];
        })
        .sort((a, b) => b.room_rating.avg - a.room_rating.avg || b.room_rating.count - a.room_rating.count || a.name.localeCompare(b.name))
        .slice(0, TOP_LIST);
}

const PLAYER_KEY = playerKeySql('');

async function scoreStats(roomId: string, runs: RunRow[]): Promise<{
    totals: Pick<RoomStats['totals'], 'players' | 'scores'>; tournaments: RoomStatsCore['tournaments'];
}> {
    const db = await getDatabase();
    const counts = `COUNT(*) AS scores, COUNT(DISTINCT ${PLAYER_KEY}) AS players FROM score_history
                     WHERE game_room_id = ? AND orphaned_at IS NULL`;
    // B1 (ADR 0054): room-wide, one play in several tournaments is one score
    // (each tournament's own count keeps its row).
    const totals = (await db.get<{ scores: number; players: number }>(
        `SELECT ${countPlaysSql('score_history')} AS scores, COUNT(DISTINCT ${PLAYER_KEY}) AS players FROM score_history
         WHERE game_room_id = ? AND orphaned_at IS NULL`, roomId))!;
    const perTournament = new Map((await db.all<Array<{ id: string; scores: number; players: number }>>(
        `SELECT submitted_during_tournament_id AS id, ${counts} GROUP BY submitted_during_tournament_id`, roomId)).map(r => [r.id, r]));
    const rows = await db.all<Array<{
        id: string; name: string; format: string | null; is_active: number; event_finished_at: string | null;
        season_table_count: number | null; season_paused_at: string | null; season_finished_at: string | null; season_ranking_group_id: string | null;
    }>>(
        `SELECT id, name, format, is_active, event_finished_at, season_table_count, season_paused_at, season_finished_at, season_ranking_group_id
           FROM tournaments WHERE game_room_id = ?`, roomId);

    const tournaments: RoomStatsCore['tournaments'] = [];
    for (const t of rows) {
        const own = runs.filter(r => r.tournament_id === t.id);
        if (own.length === 0) continue;
        const finished = !!(t.format === 'event' ? t.event_finished_at : t.season_finished_at);
        const winners = t.season_finished_at && t.season_ranking_group_id
            ? (await RankingService.getRankings(t.season_ranking_group_id)).filter(r => r.rank === 1)
                .map(r => ({ discord_user_id: r.discord_user_id, iscored_username: r.iscored_username }))
            : [];
        tournaments.push({
            id: t.id,
            name: t.name,
            format: t.format === 'event' ? 'event' : 'rotation',
            status: finished ? 'finished' : !t.is_active || t.season_paused_at ? 'paused' : 'running',
            tables: new Set(own.map(keyOf)).size,
            runs: own.length,
            players: perTournament.get(t.id)?.players ?? 0,
            scores: perTournament.get(t.id)?.scores ?? 0,
            first_run_at: own.find(r => r.started)?.started ?? null,
            last_run_at: own.reduce<string | null>((at, r) => latest(at, r.ended ?? r.started), null),
            season: t.season_table_count == null ? null : { table_count: t.season_table_count, winners },
        });
    }
    tournaments.sort((a, b) => Number(a.status === 'finished') - Number(b.status === 'finished')
        || (b.last_run_at ?? '').localeCompare(a.last_run_at ?? ''));
    return { totals, tournaments };
}
