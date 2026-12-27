import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { ScoreReportService } from '../services/ScoreReportService.js';
import { ScoreRankService } from '../services/ScoreRankService.js';
import { GlobalLeaderboardService } from '../services/GlobalLeaderboardService.js';
import { GlobalStandingsService } from '../services/GlobalStandingsService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { FriendsService } from '../services/FriendsService.js';
import { globalBanStamp } from '../utils/globalBans.js';

/**
 * B51 (owner 2026-12-26) - a site-wide ban takes the player's scores off the
 * Global Scoreboard while it is in force; lifted or run out, they are back.
 * A room ban does not touch Global.
 */

vi.mock('../services/BanNotificationService.js', () => ({ BanNotificationService: { sendBanDM: async () => {} } }));

const CHEAT = '100000000000000001';
const ANN = '100000000000000002';
const BOB = '100000000000000003';
const GOOGLE = 'google:555';

let app: express.Express;
let gameId: string;

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter, __clearGlobalScoreboardCache } = await import('../api/routes/global.js') as any;
    __clearGlobalScoreboardCache();
    app.use('/api', globalRouter);
    gameId = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, status, global_leaderboard, platforms) VALUES (?, 'Taxi', 'pinball', 'approved', 1, '["vpx"]')`, gameId);
    await score(CHEAT, 900); await score(ANN, 500); await score(BOB, 300);
});
afterEach(() => { vi.restoreAllMocks(); });

async function score(player: string, value: number, by: string | null = player, name = `name-${player.slice(-2)}`) {
    await (await getDatabase()).run(
        `INSERT INTO global_scores (id, global_game_id, player_id, submitted_by_user_id, iscored_username, score, submitted_at,
                                    origin_type, exclude_from_global, engine, device, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'global', 0, 'vpx', 'pc', 'community')`,
        crypto.randomUUID(), gameId, player, by, name, value, new Date().toISOString());
}
const get = async (path: string, viewer?: string) => {
    const r = request(app).get(`/api/global/${path}`);
    const res = await (viewer ? r.set('Authorization', `Bearer ${signToken({ role: 'player', discordId: viewer, username: 'T', gameRoomIds: [] })}`) : r);
    expect(res.status).toBe(200);
    return res.body;
};
const ids = (rows: any[]) => rows.map(r => r.discord_user_id ?? r.user_id);

/** What every public reader says: who is on it, and the numbers it counts. */
async function everywhere() {
    const list = (await get('scoreboard?hasScores=1')) as any;
    const card = list.data[0];
    const page = await get(`scoreboard/${gameId}`);
    const month = await get(`scoreboard/${gameId}?window=month`);
    const standings = await get('standings');
    const mine = (await get('scoreboard?hasScores=1', ANN)).data[0];
    return {
        list: [card.score_count, card.top_score, ids(card.top_scores)],
        hero: [list.hero.score_count, list.hero.top_score],
        page: [page.total, page.categories[0].score_count, ids(page.data)],
        month: ids(month.data),
        cached: ids(await GlobalLeaderboardService.getForGame(gameId)),
        drill: (await get(`scoreboard/${gameId}/players/${CHEAT}/scores`)).scores.length,
        recent: ids(await get('recent-scores')).sort(),
        standings: standings.data.map((r: any) => [r.user_id, r.place, r.points]),
        annsRank: [mine.my_rank, ids(mine.neighbors)],
        engines: (await GlobalLeaderboardService.getEngineBests(gameId)).length,
        breakdown: (await GlobalStandingsService.getBreakdown({ window: null, view: 'all', category: null }, ANN, null))!.tables.map(t => [t.rank, t.field]),
        cheat: (await GlobalStandingsService.getBreakdown({ window: null, view: 'all', category: null }, CHEAT, null))!.standing,
        bests: (await GlobalLeaderboardService.getDirectBestsForIdentities({ playerKeys: [ANN], canonicalKey: ANN } as any)).map(b => [b.rank, b.total_players]),
        direct: await GlobalLeaderboardService.countDirectScoresForIdentities([CHEAT]),
        submitRank: await ScoreRankService.computeGlobalRank({ globalGameId: gameId, partitionKey: BOB, submittedScore: 300 }).then(r => [r.rank, r.totalPlayers]),
    };
}

const HIDDEN = {
    list: [2, 500, [ANN, BOB]], hero: [2, 500], page: [2, 2, [ANN, BOB]], month: [ANN, BOB], cached: [ANN, BOB],
    drill: 0, recent: [ANN, BOB], annsRank: [1, [ANN, BOB]], engines: 2, breakdown: [[1, 2]], cheat: null,
    bests: [[1, 2]], direct: 0, submitRank: [2, 2],
};

describe('B51 - a site-wide ban and the Global Scoreboard', () => {
    it('hides the player from every public reader at once, and a lift brings back exactly what was there', async () => {
        const before = await everywhere();
        expect(before.page).toEqual([3, 3, [CHEAT, ANN, BOB]]);
        expect(before.standings.map((r: any) => r[0])).toEqual([CHEAT, ANN, BOB]);

        const ban = await ScoreReportService.ban(CHEAT, 'admin', null, undefined, null);
        const during = await everywhere();
        expect(during).toMatchObject(HIDDEN);
        expect(during.standings.map((r: any) => r.slice(0, 2))).toEqual([[ANN, 1], [BOB, 2]]);

        await ScoreReportService.lift(ban.id, 'admin');
        expect(await everywhere()).toEqual(before);
        expect((await (await getDatabase()).get('SELECT COUNT(*) AS n FROM global_scores WHERE deleted_at IS NULL'))!.n).toBe(3);
    });

    it('a ban that runs out brings them back with no write at all', async () => {
        await everywhere();
        const db = await getDatabase();
        await ScoreReportService.ban(CHEAT, 'admin', 1);
        expect(await everywhere()).toMatchObject(HIDDEN);
        // Only the clock passes: no lift, no Scheduler sweep, no cache call.
        await db.run(`UPDATE user_bans SET expires_at = ?`, new Date(Date.now() - 1000).toISOString());
        expect((await everywhere()).page).toEqual([3, 3, [CHEAT, ANN, BOB]]);
        expect((await everywhere()).cached).toEqual([CHEAT, ANN, BOB]);
        expect((await everywhere()).standings).toHaveLength(3);
        expect(await globalBanStamp()).toBe('');
    });

    it('a room ban leaves Global alone', async () => {
        const roomId = await createTestRoom('b51', 'B51');
        const before = await everywhere();
        await ScoreReportService.ban(CHEAT, 'admin', null, undefined, roomId);
        expect(await everywhere()).toEqual(before);
    });

    it.each([['the Google side', GOOGLE], ['the Discord side', CHEAT]])('a ban on %s of a linked player reaches rows under both', async (_what, banned) => {
        await score(GOOGLE, 950);
        await IdentityLinkService.createLink(GOOGLE, CHEAT);
        // One row left under the other login, whatever the link moved.
        await score(GOOGLE, 960, GOOGLE, 'other');
        await ScoreReportService.ban(banned, 'admin', null);
        expect(ids((await get(`scoreboard/${gameId}`)).data)).toEqual([ANN, BOB]);
        expect((await get('standings')).data.map((r: any) => r.user_id)).toEqual([ANN, BOB]);
    });

    it('a score under an iScored name linked to the player goes too', async () => {
        await (await getDatabase()).run(`INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES (?, 'OldName')`, CHEAT);
        await score('iscored:OldName', 990, null, 'oldname');
        await ScoreReportService.ban(CHEAT, 'admin', null);
        expect(ids((await get(`scoreboard/${gameId}`)).data)).toEqual([ANN, BOB]);
    });

    it('the friends board leaves them out as well', async () => {
        const db = await getDatabase();
        await db.run(`INSERT INTO user_profiles (discord_user_id, username) VALUES (?, 'cheat')`, CHEAT);
        await FriendsService.addFriend(ANN, CHEAT);
        const path = `scoreboard/${gameId}?slice=friends`;
        expect(ids((await get(path, ANN)).data)).toEqual([CHEAT, ANN]);
        await ScoreReportService.ban(CHEAT, 'admin', null);
        expect(ids((await get(path, ANN)).data)).toEqual([ANN]);
    });

    it('a game only they played has no board while the ban lasts', async () => {
        await (await getDatabase()).run('DELETE FROM global_scores WHERE player_id <> ?', CHEAT);
        await ScoreReportService.ban(CHEAT, 'admin', null);
        expect((await get('scoreboard?hasScores=1')).total).toBe(0);
        expect((await get(`scoreboard/${gameId}`))).toMatchObject({ categories: [], category: null, data: [], total: 0 });
        expect((await get('scoreboard')).data[0]).toMatchObject({ score_count: 0, category: null, top_scores: [] });
    });
});
