import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

/** B7: `GET /rooms/:roomId/stats/room`, the Stats page's Room tab. */

const { setupTestDb, createTestRoom, createTestTournament, createTestGame, createTestSubmission } = await import('./helpers.js');
const { getDatabase } = await import('../database/database.js');
const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');
const { RankingService } = await import('../services/RankingService.js');
const { TournamentEngine } = await import('../engine/TournamentEngine.js');
const { RoomStatsService, clearRoomStatsCache } = await import('../services/RoomStatsService.js');
const { gamesPickerFromLog } = await import('../database/migrations/gamesPickerFromLog.js');

const ANN = '111111111111111111';
const BOB = '222222222222222222';
const CAT = '333333333333333333';
const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();

async function profile(id: string, name: string) {
    await (await getDatabase()).run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', id, name);
}
async function run(tId: string, name: string, n: number, opts: { status?: string; picker?: string; gameId?: string } = {}) {
    const id = await createTestGame(tId, { name, status: opts.status ?? 'COMPLETED', startDate: day(n), endDate: opts.status === 'ACTIVE' ? undefined : day(n + 1) });
    await (await getDatabase()).run('UPDATE games SET picker_discord_id = ?, global_game_id = ? WHERE id = ?', opts.picker ?? null, opts.gameId ?? null, id);
    return id;
}
async function catalogue(id: string, name: string, manufacturer = 'Stern', year = 1999) {
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, status, manufacturer, year) VALUES (?, ?, 'pinball', 'approved', ?, ?)`, id, name, manufacturer, year);
}
async function rate(gameId: string, user: string, rating: number, platform = '') {
    await (await getDatabase()).run(
        'INSERT INTO global_game_ratings (global_game_id, discord_user_id, platform, rating) VALUES (?, ?, ?, ?)', gameId, user, platform, rating);
}
async function join(roomId: string, ...users: string[]) {
    for (const u of users) await (await getDatabase()).run(`INSERT OR IGNORE INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, u, roomId);
}
async function app() {
    const a = express();
    a.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    a.use('/api/rooms', roomsRouter);
    return a;
}

let roomId: string;
let tId: string;
beforeEach(async () => {
    await setupTestDb();
    clearRoomStatsCache();
    roomId = await createTestRoom('stats-room');
    tId = await createTestTournament(roomId, { name: 'Weekly' });
});

describe('tables played', () => {
    it('counts two runs of one table as one table and two runs, and leaves out what never started', async () => {
        await run(tId, 'Alpha', 1);
        await run(tId, 'ALPHA', 5, { status: 'ACTIVE' });
        await run(tId, 'Beta', 3, { status: 'ARCHIVED' });
        await run(tId, 'Queued', 9, { status: 'QUEUED', picker: ANN });
        await run(tId, 'Secret round', 9, { status: 'SCHEDULED' });
        await run(await createTestTournament(await createTestRoom('other')), 'Elsewhere', 1);

        const s = await RoomStatsService.roomStats(roomId);
        expect(s.totals).toMatchObject({ tables: 2, runs: 3, live: 1 });
        expect(s.tables).toMatchObject([
            { name: 'ALPHA', runs: 2, live: true, last_run_at: '2026-01-05T00:00:00Z' },
            { name: 'Beta', runs: 1, live: false, last_run_at: '2026-01-04T00:00:00Z' },
        ]);
        expect(s.most_selected).toEqual([]);
    });

    it('goes by the catalogue game: a renamed table is one, two games of one name are two', async () => {
        await catalogue('g1', 'Nascar', 'Stern', 2005);
        await catalogue('g2', 'NASCAR', 'Original', 2021);
        await catalogue('g3', 'Trilogy Special Edition');
        await run(tId, 'Nascar', 1, { gameId: 'g1' });
        await run(tId, 'Nascar', 2, { gameId: 'g2' });
        await run(tId, 'Trilogy', 3, { gameId: 'g3' });
        await run(tId, 'trilogy special edition', 4); // no link: the one row of its name

        const { tables } = await RoomStatsService.roomStats(roomId);
        expect(tables.map(t => [t.key, t.runs, t.disambiguation])).toEqual([
            ['g3', 2, null], ['g2', 1, 'Original 2021'], ['g1', 1, 'Stern 2005'],
        ]);
    });
});

describe('most selected', () => {
    it('counts only runs a player or a poll chose, and names who picked them', async () => {
        const db = await getDatabase();
        await profile(ANN, 'Annie');
        await run(tId, 'Alpha', 1, { picker: ANN });
        await run(tId, 'Alpha', 2, { picker: ANN });
        await run(tId, 'Alpha', 3, { picker: CAT }); // nothing names this id
        await run(tId, 'Alpha', 4); // auto-pick
        const polled = await run(tId, 'Beta', 5);
        await db.run(`INSERT INTO season_polls (id, tournament_id, slot_no, status, result_queued_game_id) VALUES ('p', ?, 1, 'resolved', ?)`, tId, polled);

        const s = await RoomStatsService.roomStats(roomId);
        expect(s.most_selected).toMatchObject([
            { name: 'Alpha', picks: 3, poll_picks: 0, pickers: [{ name: 'Annie', picks: 2 }, { name: 'A player', picks: 1 }], more_pickers: 0 },
            { name: 'Beta', picks: 1, poll_picks: 1, pickers: [] },
        ]);
        expect(JSON.stringify(s)).not.toMatch(/\d{17,}/);
    });

    it('a linked Google login and its account are one picker', async () => {
        await profile(ANN, 'Annie');
        await (await getDatabase()).run(`INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES ('google:1', ?)`, ANN);
        await run(tId, 'Alpha', 1, { picker: ANN });
        await run(tId, 'Alpha', 2, { picker: 'google:1' });
        expect((await RoomStatsService.roomStats(roomId)).most_selected[0]!.pickers).toEqual([{ name: 'Annie', picks: 2 }]);
    });

    it('a pick that starts at once keeps its picker', async () => {
        const game = await TournamentEngine.getInstance().activateGame(tId, 'Alpha', undefined, undefined, false,
            { actor: `player:${ANN}`, source: 'web_pick', queueOwner: ANN });
        await TournamentEngine.getInstance().activateGame(tId, 'Beta', undefined, undefined, false, { actor: `admin:${BOB}`, source: 'admin_manual' });
        const rows = await (await getDatabase()).all('SELECT id, picker_discord_id AS p FROM games ORDER BY name');
        expect(rows).toMatchObject([{ id: game.id, p: ANN }, { p: null }]);
    });

    it('migration 267 takes the picker of older ones from the rotation log', async () => {
        const db = await getDatabase();
        const log = (gameId: string, actor: string, source: string, owner: string | null) => db.run(
            `INSERT INTO rotation_events (game_room_id, event_type, actor, source, queue_owner, game_id) VALUES (?, 'game_activated', ?, ?, ?, ?)`,
            roomId, actor, source, owner, gameId);
        const web = await run(tId, 'A web', 1);
        const late = await run(tId, 'B timeout', 2);
        const poll = await run(tId, 'C poll', 3);
        const gone = await run(tId, 'D deleted', 4);
        await log(web, `player:${ANN}`, 'web_pick', ANN);
        await log(late, 'system:timeout', 'runner_up_queue', BOB);
        // A row with no picker is logged under the winner: not their choice.
        await log(poll, 'system:cron', 'winner_queue', CAT);
        await log(gone, 'player:DELETED', 'web_pick', 'DELETED');
        await gamesPickerFromLog(db);
        const rows = await db.all<Array<{ p: string | null }>>('SELECT picker_discord_id AS p FROM games ORDER BY name');
        expect(rows.map(r => r.p)).toEqual([ANN, BOB, null, null]);
    });
});

describe('highest rated', () => {
    it('puts the members average beside everyone\'s, one opinion per player', async () => {
        await catalogue('g1', 'Alpha');
        await catalogue('g2', 'Beta');
        await catalogue('g3', 'Never here');
        await run(tId, 'Alpha', 1, { gameId: 'g1' });
        await run(tId, 'Beta', 2, { gameId: 'g2' });
        await join(roomId, ANN, BOB);
        await rate('g1', ANN, 5);
        await rate('g1', ANN, 4, 'vpx'); // Ann's opinion is 4.5
        await rate('g1', BOB, 4);
        await rate('g1', CAT, 1); // not a member
        await rate('g2', ANN, 5); // one member only
        await rate('g2', CAT, 5);
        await rate('g3', ANN, 5);
        await rate('g3', BOB, 5);

        const { top_rated } = await RoomStatsService.roomStats(roomId);
        expect(top_rated).toMatchObject([
            { name: 'Alpha', room_rating: { avg: 4.3, count: 2 }, global_rating: { id: 'g1', avg: 3.2, count: 3 } },
        ]);
        expect(top_rated).toHaveLength(1);
    });

    it('a table outside the catalogue has the room rating only', async () => {
        await run(tId, 'Homebrew', 1);
        for (const [u, r] of [[ANN, 5], [BOB, 4]] as const) {
            await (await getDatabase()).run('INSERT INTO game_ratings (game_room_id, game_name, user_id, rating) VALUES (?, ?, ?, ?)', roomId, 'Homebrew', u, r);
        }
        expect((await RoomStatsService.roomStats(roomId)).top_rated).toMatchObject([
            { name: 'Homebrew', room_rating: { avg: 4.5, count: 2 }, global_rating: null },
        ]);
    });
});

describe('per tournament', () => {
    it('counts tables, runs, players and scores of each, from score_history alone', async () => {
        const db = await getDatabase();
        const a1 = await run(tId, 'Alpha', 1);
        await run(tId, 'Alpha', 3);
        const b = await run(tId, 'Beta', 5, { status: 'ACTIVE' });
        await createTestSubmission(a1, { username: 'Ann', discordUserId: ANN, score: 10 });
        await createTestSubmission(a1, { username: 'Ann', discordUserId: ANN, score: 20 });
        await createTestSubmission(b, { username: 'Guest', discordUserId: 'iscored:guest', score: 30 });
        await db.run('UPDATE score_history SET submitted_by_user_id = ? WHERE discord_user_id = ?', ANN, ANN);
        // The web twin of a tournament score, and a hidden one, add nothing.
        await db.run(`INSERT INTO community_scores (game_name, game_room_id, iscored_username, score) VALUES ('Alpha', ?, 'Ann', 20)`, roomId);
        await createTestSubmission(b, { username: 'Banned', discordUserId: CAT, score: 99 });
        await db.run(`UPDATE score_history SET orphaned_at = datetime('now') WHERE discord_user_id = ?`, CAT);
        await createTestTournament(roomId, { name: 'Nothing yet' });

        const s = await RoomStatsService.roomStats(roomId);
        expect(s.tournaments).toEqual([{
            id: tId, name: 'Weekly', format: 'rotation', status: 'running', tables: 2, runs: 3, players: 2, scores: 3,
            first_run_at: '2026-01-01T00:00:00Z', last_run_at: '2026-01-05T00:00:00Z', season: null,
        }]);
        expect(s.totals).toMatchObject({ players: 2, scores: 3 });
    });

    it('is_active = 0 is a pause; a finished season names its winners, at read', async () => {
        const db = await getDatabase();
        await run(tId, 'Alpha', 1);
        await db.run('UPDATE tournaments SET is_active = 0 WHERE id = ?', tId);
        const season = await createTestTournament(roomId, { name: 'Season 1' });
        await run(season, 'Beta', 2);
        await db.run(`UPDATE tournaments SET season_table_count = 1, season_finished_at = ?, season_ranking_group_id = 'rg' WHERE id = ?`, day(9), season);
        const ranked = (rank: number, id: string, name: string) => ({ rank, discord_user_id: id, iscored_username: name }) as never;
        const spy = vi.spyOn(RankingService, 'getRankings').mockResolvedValue([ranked(1, ANN, 'ann'), ranked(1, 'iscored:bob', 'Bob'), ranked(3, CAT, 'cat')]);

        const before = await RoomStatsService.roomStats(roomId);
        expect(before.tournaments.map(t => [t.name, t.status])).toEqual([['Weekly', 'paused'], ['Season 1', 'finished']]);
        expect(before.tournaments[1]!.season).toEqual({ table_count: 1, winners: ['ann', 'Bob'] });

        await profile(ANN, 'Annie');
        const after = await RoomStatsService.roomStats(roomId);
        expect(after.tournaments[1]!.season!.winners).toEqual(['Annie', 'Bob']);
        expect(spy).toHaveBeenCalledTimes(1); // the numbers came from the cache
        spy.mockRestore();
    });
});

describe('GET /api/rooms/:roomId/stats/room', () => {
    it('answers anyone in an open room, and refuses a non-member of an approval room', async () => {
        await run(tId, 'Alpha', 1);
        const open = await request(await app()).get(`/api/rooms/${roomId}/stats/room`);
        expect(open.status).toBe(200);
        expect(open.body.totals.runs).toBe(1);

        await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'approval');
        const closed = await request(await app()).get(`/api/rooms/${roomId}/stats/room`);
        expect(closed.status).toBe(403);
        expect(closed.body.totals).toBeUndefined();
    });

    it('a failed build is not remembered', async () => {
        const spy = vi.spyOn(RankingService, 'getRankings').mockRejectedValueOnce(new Error('no'));
        await run(tId, 'Alpha', 1);
        await (await getDatabase()).run(`UPDATE tournaments SET season_table_count = 1, season_finished_at = ?, season_ranking_group_id = 'rg' WHERE id = ?`, day(9), tId);
        await expect(RoomStatsService.roomStats(roomId)).rejects.toThrow('no');
        spy.mockResolvedValue([]);
        expect((await RoomStatsService.roomStats(roomId)).totals.runs).toBe(1);
        spy.mockRestore();
    });
});
