import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { CommunityScoreService } from '../services/CommunityScoreService.js';
import { ScoreHistoryService } from '../services/ScoreHistoryService.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

/**
 * B1 (ADR 0054) - "Also count this score in...": one play may count in every
 * Open-play tournament running the table, as ONE play linked across them
 * (`score_history.same_play_of`), never duplicated. Owner rulings 2026-12-19:
 * only Open play takes a copy; a cabinet play on two or more Open-play boards
 * is linked, and with a Limited or Sanctioned board among them nothing changes.
 */

const PLAYER = '111111111111111111';
const OTHER = '222222222222222222';
const DEVICE = 'cab-device-b1';
const MINUTE = 60_000;
const TABLE = 'Bad Cats';

const playerToken = (discordId = PLAYER) => signToken({ role: 'player', discordId, username: 'Pat', gameRoomIds: [] });
const adminToken = (roomId: string) => signToken({ role: 'room_admin', discordId: 'admin-1', username: 'Admin', gameRoomIds: [roomId] });

async function createApp() {
    await setupTestDb();
    const app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api/rooms', roomsRouter);
    app.use('/api', globalRouter);
    return app;
}

async function seedCatalogue(name = TABLE) {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, status, platforms)
         VALUES (?, ?, 'pinball', 'Williams', 1989, 'approved', '["vpx"]')`,
        id, name,
    );
    return id;
}

async function addMember(roomId: string, userId = PLAYER) {
    const db = await getDatabase();
    await db.run(`INSERT OR IGNORE INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, userId, roomId);
}

async function tournament(roomId: string, name: string, opts: {
    format?: 'rotation' | 'event'; maxAttempts?: number | null; integrity?: 'open' | 'sanctioned';
    entryMode?: 'members' | 'invited'; checkin?: boolean; refuseMidnight?: boolean;
    status?: string; startMs?: number; roundEndMs?: number;
} = {}) {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, max_attempts,
                                  integrity_mode, entry_mode, checkin_required, refuse_midnight)
         VALUES (?, ?, 'WG', 'pinball', '{}', 1, ?, ?, ?, ?, ?, ?, ?)`,
        tournamentId, name, roomId, opts.format ?? 'rotation', opts.maxAttempts ?? null,
        opts.integrity ?? 'open', opts.entryMode ?? 'members', opts.checkin ? 1 : 0, opts.refuseMidnight ? 1 : 0,
    );
    const gameId = crypto.randomUUID();
    const start = new Date(opts.startMs ?? Date.now() - 60 * MINUTE).toISOString();
    if (opts.format === 'event') {
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id, round_no, start_date, scheduled_start_at, scheduled_end_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
            gameId, tournamentId, TABLE, opts.status ?? 'ACTIVE', roomId, start, start,
            new Date(opts.roundEndMs ?? Date.now() + 60 * MINUTE).toISOString(),
        );
    } else {
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, ?, ?, ?, ?)`,
            gameId, tournamentId, TABLE, opts.status ?? 'ACTIVE', roomId, start,
        );
    }
    return { tournamentId, gameId, name };
}

/** A typed score into one tournament, the web submit's own service path. */
async function typed(roomId: string, tournamentId: string, score = 5_000_000, userId = PLAYER) {
    const result = await CommunityScoreService.submitScore(roomId, TABLE, 'Pat', score, userId, '/api/score-photos/x/p.jpg', {
        tournamentId, platform: 'vpx', engine: 'vpx', device: 'pc',
    });
    await drainBackgroundTasks();
    return result.historyId as number;
}

async function rows(sql: string, ...params: unknown[]) {
    return (await getDatabase()).all<any[]>(sql, ...params);
}
async function globalCount() {
    return ((await (await getDatabase()).get<{ n: number }>(`SELECT COUNT(*) AS n FROM global_scores WHERE deleted_at IS NULL`))!).n;
}

describe('B1 also count: eligibility', () => {
    let app: express.Express;
    let roomId: string;

    beforeEach(async () => {
        app = await createApp();
        roomId = await createTestRoom('b1-room');
        await seedCatalogue();
        await addMember(roomId);
    });

    it('offers only open Open-play cards, and says why each other one is refused', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        await tournament(roomId, 'Five Shots', { maxAttempts: 3 });
        await tournament(roomId, 'Sanctioned Cup', { integrity: 'sanctioned' });
        await tournament(roomId, 'Last Week', { status: 'COMPLETED' });
        await tournament(roomId, 'Invited Only', { entryMode: 'invited' });
        await tournament(roomId, 'Stream Night', { format: 'event', checkin: true });
        const id = await typed(roomId, a.tournamentId);

        const res = await request(app).get(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(res.status).toBe(200);
        expect(res.body.eligible.map((t: any) => t.tournamentName)).toEqual(['Weekly B']);
        expect(res.body.eligible[0]).toMatchObject({ tournamentId: b.tournamentId, gameId: b.gameId });
        const refused = Object.fromEntries(res.body.refused.map((r: any) => [r.tournamentName, r.code]));
        expect(refused).toEqual({
            'Five Shots': 'limited',
            'Sanctioned Cup': 'sanctioned',
            'Invited Only': 'roster',
            'Stream Night': 'event',
        });
        // A closed card is not a candidate at all; asked for by id it is refused.
        const closed = (await rows(`SELECT id FROM tournaments WHERE name = 'Last Week'`))[0].id;
        const post = await request(app).post(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ tournamentIds: [closed] });
        expect(post.body.results[0]).toMatchObject({ status: 'refused', code: 'not_open' });
    });

    it('refuses a card that opened after the score was played', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const id = await typed(roomId, a.tournamentId);
        await (await getDatabase()).run(`UPDATE score_history SET created_at = datetime('now', '-30 minutes') WHERE id = ?`, id);
        await tournament(roomId, 'Fresh', { startMs: Date.now() - 5 * MINUTE });
        const res = await request(app).get(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(res.body.eligible).toEqual([]);
        expect(res.body.refused[0]).toMatchObject({ tournamentName: 'Fresh', code: 'played_before' });
    });

    it('a non-member of an approval room is refused by the write gate', async () => {
        const a = await tournament(roomId, 'Weekly A');
        await tournament(roomId, 'Weekly B');
        const id = await typed(roomId, a.tournamentId);
        const db = await getDatabase();
        await db.run(`INSERT OR REPLACE INTO game_room_settings (game_room_id, key, value) VALUES (?, 'JOIN_POLICY', 'approval')`, roomId);
        await db.run(`DELETE FROM room_members WHERE user_id = ?`, PLAYER);
        const res = await request(app).get(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${adminToken(roomId)}`);
        expect(res.body.refused[0].code).toMatch(/not_entered|membership/);
    });

    it('only the submitter or a room admin may ask', async () => {
        const a = await tournament(roomId, 'Weekly A');
        await tournament(roomId, 'Weekly B');
        const id = await typed(roomId, a.tournamentId);
        const stranger = await request(app).get(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken(OTHER)}`);
        expect(stranger.status).toBe(403);
        const admin = await request(app).get(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${adminToken(roomId)}`);
        expect(admin.status).toBe(200);
        expect(admin.body.eligible).toHaveLength(1);
    });
});

describe('B1 also count: the copy', () => {
    let app: express.Express;
    let roomId: string;

    beforeEach(async () => {
        app = await createApp();
        roomId = await createTestRoom('b1-copy');
        await seedCatalogue();
        await addMember(roomId);
    });

    it('lands on the other board as one linked play, with one Global copy in all', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        const id = await typed(roomId, a.tournamentId);
        expect(await globalCount()).toBe(1);

        const res = await request(app).post(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ tournamentIds: [b.tournamentId] });
        await drainBackgroundTasks();
        expect(res.status).toBe(200);
        expect(res.body.results[0]).toMatchObject({ tournamentName: 'Weekly B', status: 'counted' });

        const copy = (await rows(`SELECT * FROM score_history WHERE submitted_during_tournament_id = ?`, b.tournamentId))[0];
        expect(copy).toMatchObject({
            same_play_of: id, game_id: b.gameId, score: 5_000_000, source: 'community',
            photo_url: '/api/score-photos/x/p.jpg', platform: 'vpx', engine: 'vpx', device: 'pc',
            submitted_by_user_id: PLAYER,
        });
        const sub = (await rows(`SELECT score FROM submissions WHERE id = ?`, `${b.gameId}-pat`))[0];
        expect(sub.score).toBe(5_000_000);
        expect(await globalCount()).toBe(1);

        // Asked again: it already counts there.
        const again = await request(app).post(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ tournamentIds: [b.tournamentId] });
        expect(again.body.results[0]).toMatchObject({ status: 'refused', code: 'already_counted' });

        // The history lists the play once, with where else it counts.
        const history = await ScoreHistoryService.getPlayerGameHistory(roomId, TABLE, 'Pat');
        expect(history).toHaveLength(1);
        expect(history[0]!.also_in).toHaveLength(1);
        expect(history[0]!.play_ids).toHaveLength(2);
    });

    it('refuses a copy onto a card that already holds the same player\'s same score, typed there on its own', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        const own = await typed(roomId, b.tournamentId);
        await (await getDatabase()).run(`UPDATE score_history SET created_at = datetime('now', '-20 minutes') WHERE id = ?`, own);
        const id = await typed(roomId, a.tournamentId);
        expect((await rows(`SELECT same_play_of FROM score_history WHERE id = ?`, id))[0].same_play_of).toBeNull();
        const res = await request(app).post(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ tournamentIds: [b.tournamentId] });
        expect(res.body.results[0]).toMatchObject({ status: 'refused', code: 'already_there' });
        expect(await rows(`SELECT id FROM score_history WHERE submitted_during_tournament_id = ?`, b.tournamentId)).toHaveLength(1);
    });

    it('a refused tournament in the same request is answered on its own', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        const c = await tournament(roomId, 'Five Shots', { maxAttempts: 3 });
        const id = await typed(roomId, a.tournamentId);
        const res = await request(app).post(`/api/rooms/${roomId}/score-history/${id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ tournamentIds: [b.tournamentId, c.tournamentId] });
        expect(res.body.results.map((r: any) => [r.tournamentName, r.status, r.code ?? null])).toEqual([
            ['Weekly B', 'counted', null],
            ['Five Shots', 'refused', 'limited'],
        ]);
        expect(await rows(`SELECT id FROM score_history WHERE submitted_during_tournament_id = ?`, c.tournamentId)).toHaveLength(0);
    });
});

describe('B1 the ten-minute hand double-submit', () => {
    let roomId: string;

    beforeEach(async () => {
        await createApp();
        roomId = await createTestRoom('b1-auto');
        await seedCatalogue();
        await addMember(roomId);
    });

    it('links the same score typed into another tournament within ten minutes', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        const first = await typed(roomId, a.tournamentId);
        const second = await typed(roomId, b.tournamentId);
        expect(second).not.toBe(first);
        const row = (await rows(`SELECT same_play_of FROM score_history WHERE id = ?`, second))[0];
        expect(row.same_play_of).toBe(first);
        expect(await globalCount()).toBe(1);
        // Still its own board row there.
        expect(await rows(`SELECT id FROM submissions WHERE id = ?`, `${b.gameId}-pat`)).toHaveLength(0); // the route writes submissions; the service does not
    });

    it('the wrong card first, then the right one: deleting the wrong one keeps the right one and its Global copy', async () => {
        const daily = await tournament(roomId, 'Daily');
        const weekly = await tournament(roomId, 'Weekly');
        const wrong = await typed(roomId, daily.tournamentId, 50_000_000);
        const right = await typed(roomId, weekly.tournamentId, 50_000_000);
        expect((await rows(`SELECT same_play_of FROM score_history WHERE id = ?`, right))[0].same_play_of).toBe(wrong);

        const { default: request } = await import('supertest');
        const app = express();
        app.use(express.json());
        const { default: roomsRouter } = await import('../api/routes/rooms.js');
        app.use('/api/rooms', roomsRouter);
        const res = await request(app).delete(`/api/rooms/${roomId}/score-history/${wrong}`)
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(res.body.deletedIds).toEqual([wrong]);
        expect(await rows(`SELECT id FROM score_history WHERE id = ?`, right)).toHaveLength(1);
        expect(await globalCount()).toBe(1);
        // No tombstone on the right one's card: posting it again there is not blocked by the delete.
        expect(await rows(`SELECT 1 FROM deleted_score_suppressions WHERE game_id = ?`, weekly.gameId)).toHaveLength(0);
    });

    it('a linked row fans out when the play has no Global copy yet', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        await typed(roomId, a.tournamentId);
        // The first row made no Global copy (say its game had no catalogue link yet).
        await (await getDatabase()).run(`DELETE FROM global_scores`);
        expect(await globalCount()).toBe(0);
        const second = await typed(roomId, b.tournamentId);
        expect((await rows(`SELECT same_play_of FROM score_history WHERE id = ?`, second))[0].same_play_of).not.toBeNull();
        expect(await globalCount()).toBe(1);
    });

    it('does not link one typed after ten minutes', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        const first = await typed(roomId, a.tournamentId);
        await (await getDatabase()).run(`UPDATE score_history SET created_at = datetime('now', '-11 minutes') WHERE id = ?`, first);
        const second = await typed(roomId, b.tournamentId);
        const row = (await rows(`SELECT same_play_of FROM score_history WHERE id = ?`, second))[0];
        expect(row.same_play_of).toBeNull();
    });

    it('never links two scores in the same tournament, nor a different score', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        await typed(roomId, a.tournamentId, 5_000_000);
        const other = await typed(roomId, b.tournamentId, 6_000_000);
        expect((await rows(`SELECT same_play_of FROM score_history WHERE id = ?`, other))[0].same_play_of).toBeNull();
    });
});

describe('B1 family rules: delete, correction, readers', () => {
    let app: express.Express;
    let roomId: string;
    let a: Awaited<ReturnType<typeof tournament>>;
    let b: Awaited<ReturnType<typeof tournament>>;
    let first: number;

    beforeEach(async () => {
        app = await createApp();
        roomId = await createTestRoom('b1-family');
        await seedCatalogue();
        await addMember(roomId);
        a = await tournament(roomId, 'Weekly A');
        b = await tournament(roomId, 'Weekly B');
        first = await typed(roomId, a.tournamentId);
        await request(app).post(`/api/rooms/${roomId}/score-history/${first}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ tournamentIds: [b.tournamentId] });
        await drainBackgroundTasks();
    });

    it('a delete for every tournament takes every row of the play, each with its tombstone, and its one Global copy', async () => {
        const copy = (await rows(`SELECT id FROM score_history WHERE same_play_of = ?`, first))[0].id;
        const res = await request(app).delete(`/api/rooms/${roomId}/score-history/${copy}?scope=play`)
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(res.status).toBe(200);
        expect(res.body.scope).toBe('play');
        expect(res.body.deletedIds.sort()).toEqual([first, copy].sort());
        expect(await rows(`SELECT id FROM score_history WHERE id IN (?, ?)`, first, copy)).toHaveLength(0);
        const tombs = await rows(`SELECT game_id, suppressed_score FROM deleted_score_suppressions ORDER BY game_id`);
        expect(tombs.map(t => t.game_id).sort()).toEqual([a.gameId, b.gameId].sort());
        expect(await globalCount()).toBe(0);
        expect(await rows(`SELECT id FROM submissions WHERE id = ?`, `${b.gameId}-pat`)).toHaveLength(0);
    });

    it('a delete that does not choose takes only the row clicked: its own tombstone, the rest stays linked with the Global copy', async () => {
        const copy = (await rows(`SELECT id FROM score_history WHERE same_play_of = ?`, first))[0].id;
        const same = await request(app).get(`/api/rooms/${roomId}/score-history/${first}/same-play`)
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(same.body).toMatchObject({ historyId: first, tournamentName: 'Weekly A', others: [{ historyId: copy, tournamentName: 'Weekly B' }] });

        const res = await request(app).delete(`/api/rooms/${roomId}/score-history/${first}`)
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ scope: 'row', deletedIds: [first] });
        const left = await rows(`SELECT id, same_play_of FROM score_history WHERE id IN (?, ?)`, first, copy);
        expect(left).toEqual([{ id: copy, same_play_of: first }]);
        const tombs = await rows(`SELECT game_id FROM deleted_score_suppressions`);
        expect(tombs.every(t => t.game_id !== b.gameId)).toBe(true);
        expect(await globalCount()).toBe(1);
        expect((await rows(`SELECT score FROM submissions WHERE id = ?`, `${b.gameId}-pat`))[0].score).toBe(5_000_000);
        // Still counted once, with its first row gone.
        const { StatsService } = await import('../services/StatsService.js');
        expect(await StatsService.countScoresForIdentities([PLAYER], roomId)).toBe(1);

        // The last row of the play takes the Global copy with it.
        await request(app).delete(`/api/rooms/${roomId}/score-history/${copy}`).set('Authorization', `Bearer ${playerToken()}`);
        expect(await globalCount()).toBe(0);
    });

    it('resolving a report on one row removes the whole play and its Global copy, and resolves the other row\'s reports', async () => {
        const copy = (await rows(`SELECT id FROM score_history WHERE same_play_of = ?`, first))[0].id;
        const db = await getDatabase();
        await db.run(`INSERT INTO score_reports (id, score_id, reporter_discord_id, reason, score_source) VALUES ('rep-1', ?, 'reporter-1', 'fake', 'room_history')`, String(copy));
        await db.run(`INSERT INTO score_reports (id, score_id, reporter_discord_id, reason, score_source) VALUES ('rep-2', ?, 'reporter-2', 'fake', 'room_history')`, String(first));
        const { ScoreReportService } = await import('../services/ScoreReportService.js');
        expect(await ScoreReportService.softDeleteScore('rep-1', 'admin-1')).toBe(true);
        expect(await rows(`SELECT id FROM score_history WHERE id IN (?, ?)`, first, copy)).toHaveLength(0);
        expect(await globalCount()).toBe(0);
        const open = await rows(`SELECT id FROM score_reports WHERE resolved_at IS NULL`);
        expect(open).toHaveLength(0);
    });

    it('a correction edits every row of the play, the boards and the Global copy', async () => {
        const res = await request(app).patch(`/api/rooms/${roomId}/score-history/${first}/score`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ score: 4_500_000 });
        expect(res.status).toBe(200);
        expect(res.body.correctedIds).toHaveLength(2);
        const scores = await rows(`SELECT score FROM score_history WHERE id = ? OR same_play_of = ?`, first, first);
        expect(scores.map(s => s.score)).toEqual([4_500_000, 4_500_000]);
        expect((await rows(`SELECT score FROM submissions WHERE id = ?`, `${b.gameId}-pat`))[0].score).toBe(4_500_000);
        expect((await rows(`SELECT score FROM global_scores WHERE deleted_at IS NULL`)).map(g => g.score)).toEqual([4_500_000]);
    });

    it('the owner cannot correct a play one of whose cards has closed, and is told which', async () => {
        await (await getDatabase()).run(`UPDATE games SET status = 'COMPLETED' WHERE id = ?`, b.gameId);
        const res = await request(app).patch(`/api/rooms/${roomId}/score-history/${first}/score`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ score: 4_500_000 });
        expect(res.status).toBe(403);
        expect(res.body.error).toMatch(/also counts in "Weekly B", where that game is closed/);
        expect(res.body.blockedBy).toBe('same_play');
        const admin = await request(app).patch(`/api/rooms/${roomId}/score-history/${first}/score`)
            .set('Authorization', `Bearer ${adminToken(roomId)}`).send({ score: 4_500_000 });
        expect(admin.status).toBe(200);
    });

    it('readers that count a player\'s plays count the family once', async () => {
        const { StatsService } = await import('../services/StatsService.js');
        expect(await StatsService.countScoresForIdentities([PLAYER], roomId)).toBe(1);
        const rankings = await StatsService.getGamePlayerRankings(TABLE, roomId);
        expect(rankings[0]!.times_played).toBe(1);
        const overview = await StatsService.getRoomOverview(roomId);
        expect(overview.totalPlaysWeek).toBe(1);
        const { RoomScoresService } = await import('../services/RoomScoresService.js');
        const scores = await RoomScoresService.getRoomScores(roomId);
        expect(scores.data[0]!.totalScores).toBe(1);
        expect(await ScoreHistoryService.getGameHistory(roomId, TABLE)).toHaveLength(1);
        expect(await ScoreHistoryService.getPlayerScoreCounts(roomId, b.gameId)).toEqual({});
        // Each board still has its own row.
        expect(await rows(`SELECT id FROM score_history WHERE submitted_during_tournament_id = ?`, a.tournamentId)).toHaveLength(1);
        expect(await rows(`SELECT id FROM score_history WHERE submitted_during_tournament_id = ?`, b.tournamentId)).toHaveLength(1);
    });

    it('a family whose first row has gone still counts once', async () => {
        const { StatsService } = await import('../services/StatsService.js');
        await (await getDatabase()).run(`DELETE FROM score_history WHERE id = ?`, first);
        expect(await StatsService.countScoresForIdentities([PLAYER], roomId)).toBe(1);
        expect(await ScoreHistoryService.getGameHistory(roomId, TABLE)).toHaveLength(1);
    });
});

describe('B1 the cabinet: one play on several Open-play boards', () => {
    let app: express.Express;
    let roomId: string;
    let token: string;

    beforeEach(async () => {
        app = await createApp();
        roomId = await createTestRoom('b1-cab');
        await seedCatalogue();
        await addMember(roomId);
        const code = await request(app).post('/api/me/witness/pairing-code')
            .set('Authorization', `Bearer ${playerToken()}`).send({});
        token = (await request(app).get('/api/witness/pair')
            .query({ code: code.body.code, device: DEVICE, username: 'Cab' })).body.token;
    });

    // A replay re-sends the SAME play: pass its `ended` back (the tombstone matches the end time to the second).
    const send = (score = 8_366_650, ended = Date.now()) => {
        return request(app).get('/api/witness/score').query({
            device: DEVICE, token, table: 'Bad Cats (Williams 1989)', rom: 'bcats_l5', slug: 'vpx-badcats',
            score, started: Math.floor((ended - 5 * MINUTE) / 1000), ended: Math.floor(ended / 1000), dur: 300, reason: 'game_over',
        });
    };

    it('lands on each Open-play tournament, linked as one play, one Global copy', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        const ended = Date.now();
        const res = await send(8_366_650, ended);
        expect(res.body).toMatchObject({ ok: true, status: 'ingested' });
        const landed = await rows(`SELECT id, game_id, same_play_of FROM score_history WHERE source = 'vpx' ORDER BY id`);
        expect(landed.map(r => r.game_id).sort()).toEqual([a.gameId, b.gameId].sort());
        expect(landed[0].same_play_of).toBeNull();
        expect(landed[1].same_play_of).toBe(landed[0].id);
        expect(await globalCount()).toBe(1);

        // A delete takes both, and the replay of the play stays deleted.
        const del = await request(app).delete(`/api/rooms/${roomId}/score-history/${landed[1].id}?scope=play`)
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(del.status).toBe(200);
        expect(await rows(`SELECT id FROM score_history WHERE source = 'vpx'`)).toHaveLength(0);
        expect((await rows(`SELECT COUNT(*) AS n FROM auto_score_suppressions`))[0].n).toBeGreaterThanOrEqual(1);
        const replay = await send(8_366_650, ended);
        expect(replay.body.status).not.toBe('ingested');
        expect(await rows(`SELECT id FROM score_history WHERE source = 'vpx'`)).toHaveLength(0);
    });

    it('a cabinet play pinned to one tournament may also count in another, through the ingest\'s own board write', async () => {
        const a = await tournament(roomId, 'Weekly A');
        const b = await tournament(roomId, 'Weekly B');
        const c = await tournament(roomId, 'No Midnight', { refuseMidnight: true });
        const { WitnessService } = await import('../services/WitnessService.js');
        await WitnessService.setDeviceTarget(PLAYER, DEVICE, { roomId, tournamentId: a.tournamentId });
        expect((await send()).body).toMatchObject({ ok: true, status: 'ingested' });
        const [first] = await rows(`SELECT id FROM score_history WHERE source = 'vpx'`);
        expect(await globalCount()).toBe(1);
        // The trail judged it a Midnight Madness game.
        await (await getDatabase()).run(`UPDATE witness_evidence SET midnight_result = 'counted' WHERE score_history_id = ?`, first.id);

        const res = await request(app).post(`/api/rooms/${roomId}/score-history/${first.id}/also-count`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ tournamentIds: [b.tournamentId, c.tournamentId] });
        expect(res.body.results.map((r: any) => [r.tournamentName, r.status, r.code ?? null])).toEqual([
            ['Weekly B', 'counted', null],
            ['No Midnight', 'refused', 'midnight'],
        ]);
        const copy = (await rows(`SELECT * FROM score_history WHERE game_id = ?`, b.gameId))[0];
        expect(copy).toMatchObject({ source: 'vpx', same_play_of: first.id, score: 8_366_650 });
        expect(await rows(`SELECT id FROM submissions WHERE game_id = ?`, b.gameId)).toHaveLength(1);
        expect(await globalCount()).toBe(1);
    });

    it('with a Limited-attempts board among the matches, every board lands as before, unlinked, and the activity row says so', async () => {
        await tournament(roomId, 'Weekly A');
        await tournament(roomId, 'Five Shots', { maxAttempts: 3 });
        const res = await send();
        expect(res.body.landed.map((l: any) => l.status).sort()).toEqual(['ingested', 'ingested']);
        const landed = await rows(`SELECT same_play_of FROM score_history WHERE source = 'vpx'`);
        expect(landed).toHaveLength(2);
        expect(landed.every(r => r.same_play_of === null)).toBe(true);
        await new Promise(r => setTimeout(r, 20));
        const activity = await rows(`SELECT summary FROM activity_log WHERE event_type = 'witness_ingested'`);
        expect(activity.length).toBe(2);
        expect(activity.every(a => /not linked as one play: Five Shots \(Limited attempts\)/.test(a.summary))).toBe(true);
    });
});

describe('B1 migration 273', () => {
    beforeEach(async () => { await setupTestDb(); });

    async function insert(roomId: string, tournamentId: string, opts: { photo?: string | null; createdAt?: string; score?: number } = {}) {
        const db = await getDatabase();
        const r = await db.run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, photo_url, source,
                                        submitted_during_tournament_id, submitted_by_user_id, platform, created_at)
             VALUES ('Black Rose', ?, 'Owner', ?, ?, ?, 'community', ?, ?, 'vpx', ?)`,
            roomId, PLAYER, opts.score ?? 945436670, opts.photo === undefined ? '/p.jpg' : opts.photo,
            tournamentId, PLAYER, opts.createdAt ?? '2026-09-01 10:00:00',
        );
        return r.lastID as number;
    }

    async function bareTournament(roomId: string, opts: { maxAttempts?: number; integrity?: string } = {}) {
        const id = crypto.randomUUID();
        await (await getDatabase()).run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, max_attempts, integrity_mode)
             VALUES (?, 'T', 'WG', 'pinball', '{}', 1, ?, ?, ?)`,
            id, roomId, opts.maxAttempts ?? null, opts.integrity ?? 'open',
        );
        return id;
    }

    it('links migration 176\'s clones, leaves anything that differs, and is idempotent', async () => {
        const db = await getDatabase();
        const roomId = await createTestRoom('m273');
        const dg = await bareTournament(roomId);
        const wg = await bareTournament(roomId);
        const original = await insert(roomId, dg, { createdAt: '2026-09-01 10:00:00' });
        const clone = await insert(roomId, wg, { createdAt: '2026-09-01 10:00:26' });
        // A different photo is a different submission; a second score in the same tournament is never one play.
        const otherPhoto = await insert(roomId, wg, { photo: '/other.jpg', createdAt: '2026-09-01 10:00:30' });
        const sameTournament = await insert(roomId, dg, { createdAt: '2026-09-01 11:00:00' });
        // Over a day away: not linked.
        const farAway = await insert(roomId, await bareTournament(roomId), { createdAt: '2026-09-03 10:00:00' });

        const { samePlayOf } = await import('../database/migrations/samePlayOf.js');
        const first = await samePlayOf(db);
        expect(first).toEqual({ families: 1, linked: 1 });
        const linked = Object.fromEntries((await db.all<Array<{ id: number; same_play_of: number | null }>>(
            `SELECT id, same_play_of FROM score_history`)).map(r => [r.id, r.same_play_of]));
        expect(linked[clone]).toBe(original);
        expect(linked[original]).toBeNull();
        expect(linked[otherPhoto]).toBeNull();
        expect(linked[sameTournament]).toBeNull();
        expect(linked[farAway]).toBeNull();

        expect(await samePlayOf(db)).toEqual({ families: 0, linked: 0 });
    });

    it('links only what the runtime would: Open play tournaments and copyable sources', async () => {
        const db = await getDatabase();
        const roomId = await createTestRoom('m273b');
        const open = await bareTournament(roomId);
        const limited = await bareTournament(roomId, { maxAttempts: 3 });
        const sanctioned = await bareTournament(roomId, { integrity: 'sanctioned' });
        const open2 = await bareTournament(roomId);
        const gone = crypto.randomUUID(); // a tournament that no longer exists
        const a = await insert(roomId, open, { createdAt: '2026-09-01 10:00:00' });
        const l = await insert(roomId, limited, { createdAt: '2026-09-01 10:00:10' });
        const s = await insert(roomId, sanctioned, { createdAt: '2026-09-01 10:00:20' });
        const g = await insert(roomId, gone, { createdAt: '2026-09-01 10:00:25' });
        // An iScored-synced pair in two Open-play tournaments: never copied, never linked.
        const s1 = await insert(roomId, open, { score: 111, createdAt: '2026-09-01 10:00:00' });
        const s2 = await insert(roomId, open2, { score: 111, createdAt: '2026-09-01 10:00:30' });
        await db.run(`UPDATE score_history SET source = 'sync' WHERE id IN (?, ?)`, s1, s2);

        const { samePlayOf } = await import('../database/migrations/samePlayOf.js');
        expect(await samePlayOf(db)).toEqual({ families: 0, linked: 0 });
        const linked = await db.all<Array<{ id: number; same_play_of: number | null }>>(
            `SELECT id, same_play_of FROM score_history WHERE id IN (?, ?, ?, ?, ?, ?)`, a, l, s, g, s1, s2);
        expect(linked.every(r => r.same_play_of === null)).toBe(true);

        // An Open-play clone of `a` is still linked.
        const clone = await insert(roomId, open2, { createdAt: '2026-09-01 10:00:40' });
        expect(await samePlayOf(db)).toEqual({ families: 1, linked: 1 });
        expect((await db.get<{ same_play_of: number }>(`SELECT same_play_of FROM score_history WHERE id = ?`, clone))!.same_play_of).toBe(a);
    });

    it('the migration ran on a fresh database: the column and its index exist', async () => {
        const db = await getDatabase();
        const cols = (await db.all<Array<{ name: string }>>(`PRAGMA table_info(score_history)`)).map(c => c.name);
        expect(cols).toContain('same_play_of');
        const idx = await db.all<Array<{ name: string }>>(`PRAGMA index_list(score_history)`);
        expect(idx.map(i => i.name)).toContain('idx_score_history_same_play_of');
        expect(await db.get(`SELECT 1 FROM schema_migrations WHERE name = '273_score_history_same_play_of'`)).toBeTruthy();
    });
});
