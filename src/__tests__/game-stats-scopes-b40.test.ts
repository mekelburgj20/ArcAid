import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { RoomMembershipService } from '../services/RoomMembershipService.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { EventService } from '../services/EventService.js';
import { SCOPE_TOP_LIMIT, type ScopeBoard } from '../services/GameStatsScopeService.js';
import { REPO_ROOT } from './workDir.js';

/**
 * B40.2 + B40.3 — the Stats tab's Global and My rooms scopes:
 * `/stats/game/:name/scope/global` and `/stats/game/:name/scope/my-rooms`.
 */

const ME = '100000000000000001';
const ANA = '100000000000000002';
const BOB = '100000000000000003';
const GAME = 'Spider-Man';

let app: express.Express;

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api/rooms', roomsRouter);
    app.use('/api', globalRouter);
});

// A different year for every catalogue game: two games of one name and one year are the same game to the
// catalogue's identity index, so a random year failed now and then (X38).
let nextYear = 1900;

async function catalogueGame(name = GAME): Promise<string> {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, platforms, status, year) VALUES (?, ?, 'pinball', '["vpx"]', 'approved', ?)`,
        id, name, nextYear++,
    );
    return id;
}

/** The room's own game row (a pinned one), linked to a catalogue game or not. */
async function roomGame(roomId: string, link: string | null, name = GAME): Promise<string> {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO games (id, tournament_id, game_room_id, name, status, start_date, global_game_id)
         VALUES (?, NULL, ?, ?, 'ACTIVE', ?, ?)`,
        id, roomId, name, new Date().toISOString(), link,
    );
    return id;
}

async function score(o: {
    roomId: string | null; link: string | null; name: string; score: number; userId?: string | null;
    engine?: string | null; source?: string; orphaned?: boolean; at?: string; game?: string;
}): Promise<number> {
    const res = await (await getDatabase()).run(
        `INSERT INTO score_history (
            game_name, game_room_id, iscored_username, discord_user_id, score, source,
            submitted_by_user_id, orphaned_at, created_at, engine, global_game_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        o.game ?? GAME, o.roomId, o.name, o.userId ?? `iscored:${o.name}`, o.score, o.source ?? 'community',
        o.userId ?? null, o.orphaned ? '2026-12-01T00:00:00.000Z' : null,
        o.at ?? '2026-12-01T00:00:00.000Z', o.engine === undefined ? 'vpx' : o.engine, o.link,
    );
    return res.lastID!;
}

async function globalScore(o: {
    link: string; name: string; score: number; userId: string | null; engine?: string;
    hidden?: boolean; deleted?: boolean; orphaned?: boolean; at?: string; roomId?: string | null;
}) {
    await (await getDatabase()).run(
        `INSERT INTO global_scores (
            id, global_game_id, player_id, iscored_username, score, origin_type, origin_game_room_id,
            submitted_by_user_id, submitted_at, engine, exclude_from_global, deleted_at, orphaned_at
         ) VALUES (?, ?, ?, ?, ?, 'room', ?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(), o.link, o.userId ?? `iscored:${o.name}`, o.name, o.score, o.roomId ?? null,
        o.userId, o.at ?? '2026-12-01T00:00:00.000Z', o.engine ?? 'vpx', o.hidden ? 1 : 0,
        o.deleted ? '2026-12-02T00:00:00.000Z' : null, o.orphaned ? '2026-12-02T00:00:00.000Z' : null,
    );
}

const token = (id: string) => signToken({ role: 'player', gameRoomIds: [], discordId: id, username: 'login-name' });
const read = (roomId: string, scope: 'global' | 'my-rooms', as: string | null = ME, game = GAME) => {
    const r = request(app).get(`/api/rooms/${roomId}/stats/game/${encodeURIComponent(game)}/scope/${scope}`);
    return as ? r.set('Authorization', `Bearer ${token(as)}`) : r;
};
const join = (userId: string, roomId: string) => RoomMembershipService.addMember(userId, roomId, 'self_join');
const board = (body: { boards: ScopeBoard[] }, category = 'simulation') => body.boards.find(b => b.category === category)!;
const lines = (b: ScopeBoard) => b.top.map(p => [p.rank, p.name, p.best]);

describe('which catalogue game a room game is', () => {
    it('follows the link, not the name: a same-named catalogue game is never used', async () => {
        const right = await catalogueGame('Space Shuttle');
        const wrong = await catalogueGame('Space Shuttle');
        const roomId = await createTestRoom();
        await roomGame(roomId, right, 'Space Shuttle');
        await globalScore({ link: right, name: 'Ana', userId: ANA, score: 10 });
        await globalScore({ link: wrong, name: 'Bob', userId: BOB, score: 99 });

        const res = await read(roomId, 'global', ME, 'Space Shuttle');
        expect(res.body.globalGameId).toBe(right);
        expect(lines(board(res.body))).toEqual([[1, 'Ana', 10]]);
    });

    it('says so when the room game has no link, even when one catalogue game has its name', async () => {
        await catalogueGame();
        const roomId = await createTestRoom();
        await roomGame(roomId, null);
        await score({ roomId, link: null, name: 'Ana', userId: ANA, score: 10 });
        await join(ME, roomId);

        expect((await read(roomId, 'global')).body).toEqual({ linked: false });
        expect((await read(roomId, 'my-rooms')).body).toEqual({ linked: false });
    });

    it("uses the room's game list, then what the room's scores were filed under, only when they agree", async () => {
        const a = await catalogueGame('A');
        const b = await catalogueGame('B');
        const listed = await createTestRoom('listed', 'Listed');
        await (await getDatabase()).run(
            `INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, 'Freeplay', ?)`,
            listed, a,
        );
        expect((await read(listed, 'global', ME, 'freeplay')).body.globalGameId).toBe(a);

        const filed = await createTestRoom('filed', 'Filed');
        await score({ roomId: filed, link: b, name: 'Ana', score: 1, game: 'Freeplay' });
        expect((await read(filed, 'global', ME, 'Freeplay')).body.globalGameId).toBe(b);
        await score({ roomId: filed, link: a, name: 'Ana', score: 2, game: 'Freeplay' });
        expect((await read(filed, 'global', ME, 'Freeplay')).body).toEqual({ linked: false });
    });

    it('reads a name with a percent sign', async () => {
        const id = await catalogueGame('100% Pinball');
        const roomId = await createTestRoom();
        await roomGame(roomId, id, '100% Pinball');
        expect((await read(roomId, 'global', ME, '100% Pinball')).body.globalGameId).toBe(id);
    });
});

describe('scope/global', () => {
    it("is the table's Global board: same rows and places, hidden, deleted and orphaned scores left out", async () => {
        const link = await catalogueGame();
        const roomId = await createTestRoom();
        await roomGame(roomId, link);
        await globalScore({ link, name: 'Ana', userId: ANA, score: 900 });
        await globalScore({ link, name: 'Me', userId: ME, score: 300, at: '2026-12-01T00:00:00.000Z' });
        await globalScore({ link, name: 'Mekel', userId: ME, score: 500, at: '2026-12-02T00:00:00.000Z' });
        await globalScore({ link, name: 'Me', userId: ME, score: 800, hidden: true });
        await globalScore({ link, name: 'Bob', userId: BOB, score: 9000, deleted: true });
        await globalScore({ link, name: 'Bob', userId: BOB, score: 8000, orphaned: true });
        await globalScore({ link, name: 'Loose', userId: null, score: 100 });
        // Synced, and only in the room: it never reached Global.
        await score({ roomId, link, name: 'Synced', score: 7000, source: 'sync', engine: null });

        const res = await read(roomId, 'global');
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body.boards).toHaveLength(1);
        const b = board(res.body);
        const page = (await request(app).get(`/api/global/scoreboard/${link}`)).body;
        expect(lines(b)).toEqual(page.data.map((r: any) => [r.rank, r.display_name ?? r.iscored_username, r.score]));
        expect(b.players).toBe(page.total);
        expect(b.ladder).toEqual([{ engine: 'vpx', players: 3, median: 500, top25: 900, top10: 900, record: 900 }]);
        expect(b.me).toEqual({
            rank: 2, players: 3, best: 500, plays: 2, lastPlayed: '2026-12-02T00:00:00.000Z',
            trend: [{ score: 300, at: '2026-12-01T00:00:00.000Z' }, { score: 500, at: '2026-12-02T00:00:00.000Z' }],
        });
        expect(b.top.map(p => p.mine)).toEqual([false, true, false]);
    });

    it('keeps kinds of table apart, and answers a signed-out reader without a You', async () => {
        const link = await catalogueGame();
        const roomId = await createTestRoom();
        await roomGame(roomId, link);
        await globalScore({ link, name: 'Ana', userId: ANA, score: 900, engine: 'vpx' });
        await globalScore({ link, name: 'Bob', userId: BOB, score: 10, engine: 'vpx' });
        await globalScore({ link, name: 'Ana', userId: ANA, score: 5_000_000, engine: 'fx' });

        const { body } = await read(roomId, 'global', null);
        expect(body.boards.map((b: ScopeBoard) => b.category)).toEqual(['simulation', 'arcade_style']);
        expect(lines(board(body))).toEqual([[1, 'Ana', 900], [2, 'Bob', 10]]);
        expect(lines(board(body, 'arcade_style'))).toEqual([[1, 'Ana', 5_000_000]]);
        expect(board(body).ladder.map(r => r.engine)).toEqual(['vpx']);
        expect(body.boards.every((b: ScopeBoard) => b.me === null)).toBe(true);
    });

    it('answers no boards for a linked game nobody has shared a score on', async () => {
        const link = await catalogueGame();
        const roomId = await createTestRoom();
        await roomGame(roomId, link);
        expect((await read(roomId, 'global')).body).toEqual({ linked: true, globalGameId: link, boards: [] });
    });
});

describe('scope/my-rooms', () => {
    let link: string;
    let one: string;
    let two: string;
    beforeEach(async () => {
        link = await catalogueGame();
        one = await createTestRoom('one', 'Room One');
        two = await createTestRoom('two', 'Room Two');
        await roomGame(one, link);
        await join(ME, one);
        await join(ME, two);
    });

    it('needs a signed-in viewer', async () => {
        expect((await read(one, 'my-rooms', null)).status).toBe(401);
    });

    it('counts an account once over its rooms, under any name, and matches by catalogue id', async () => {
        await score({ roomId: one, link, name: 'Me', userId: ME, score: 300, at: '2026-12-01T00:00:00.000Z' });
        // The other room calls the table something else.
        await score({ roomId: two, link, name: 'Mekel', userId: ME, score: 700, at: '2026-12-02T00:00:00.000Z', game: 'Spider-Man (Vault)' });
        await score({ roomId: two, link, name: 'Ana', userId: ANA, score: 900 });
        // Same name, another catalogue game, and a score with no link: neither is this table.
        await score({ roomId: two, link: await catalogueGame(), name: 'Bob', userId: BOB, score: 5000 });
        await score({ roomId: two, link: null, name: 'Bob', userId: BOB, score: 6000 });

        const res = await read(one, 'my-rooms');
        expect(res.headers['cache-control']).toBe('no-store');
        const b = board(res.body);
        expect(b.top).toEqual([
            { rank: 1, name: 'Ana', best: 900, mine: false, room: 'Room Two' },
            { rank: 2, name: 'Mekel', best: 700, mine: true, room: 'Room Two' },
        ]);
        expect(b).toMatchObject({ players: 2, score_count: 3, me: { rank: 2, players: 2, best: 700, plays: 2, lastPlayed: '2026-12-02T00:00:00.000Z' } });
        expect(b.me!.trend.map(t => t.score)).toEqual([300, 700]);
    });

    it("keeps two rooms' unlinked JOE apart, and one room's JOE together whatever the casing", async () => {
        await score({ roomId: one, link, name: 'JOE', score: 100, source: 'sync', engine: null });
        await score({ roomId: one, link, name: 'joe', score: 50, source: 'sync', engine: null });
        await score({ roomId: two, link, name: 'Joe', score: 200, source: 'sync', engine: null });

        const b = board((await read(one, 'my-rooms')).body, 'unspecified');
        expect(b.top).toEqual([
            { rank: 1, name: 'Joe', best: 200, mine: false, room: 'Room Two' },
            { rank: 2, name: 'JOE', best: 100, mine: false, room: 'Room One' },
        ]);
        expect(b.ladder[0]!.players).toBe(2);
    });

    it('leaves out orphaned scores and room-less ones, and keeps kinds of table apart', async () => {
        await score({ roomId: one, link, name: 'Ana', userId: ANA, score: 10 });
        await score({ roomId: one, link, name: 'Ana', userId: ANA, score: 9999, engine: 'fx' });
        await score({ roomId: one, link, name: 'Bob', userId: BOB, score: 8888, orphaned: true });
        await score({ roomId: null, link, name: 'Bob', userId: BOB, score: 7777 });

        const { body } = await read(one, 'my-rooms');
        expect(body.boards.map((b: ScopeBoard) => [b.category, b.players, b.top[0]!.best])).toEqual([
            ['simulation', 1, 10], ['arcade_style', 1, 9999],
        ]);
        expect(JSON.stringify(body)).not.toMatch(/8888|7777|Bob/);
    });

    it("leaves out an event round's score that does not count in its room, under another name of the table", async () => {
        const db = await getDatabase();
        const start = Date.parse('2026-09-01T20:00:00.000Z');
        const tournamentId = crypto.randomUUID();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, witness_flag_mode)
             VALUES (?, 'Night', 'DG', 'pinball', '{"timezone":"UTC"}', 1, ?, 'event', 'prevent')`,
            tournamentId, two,
        );
        const [round] = await EventService.createOrUpdateEvent(tournamentId, {
            rounds: [{
                roundNo: 1, gameName: 'Spidey',
                scheduledStartAt: new Date(start).toISOString(), scheduledEndAt: new Date(start + 1_800_000).toISOString(),
            }],
            checkinRequired: false,
        });
        await db.run(`UPDATE games SET status = 'ACTIVE', start_date = ?, global_game_id = NULL WHERE id = ?`, new Date(start).toISOString(), round!.id);
        const play = async (userId: string, name: string, value: number, launchMin: number, exitMin: number) => {
            const id = await score({
                roomId: two, link, name, userId, score: value, source: 'vpx', game: 'Spidey',
                at: new Date(start + exitMin * 60_000).toISOString(),
            });
            await db.run('UPDATE score_history SET submitted_during_tournament_id = ?, game_id = ? WHERE id = ?', tournamentId, round!.id, id);
            await db.run(
                `INSERT INTO witness_observations (atgames_unique_id, canonical_user_id, table_name, launch_ts, exit_ts, duration_sec, via, kind)
                 VALUES (?, ?, 'sm', ?, ?, ?, 'live', 'game')`,
                `dev-${userId}`, userId, start / 1000 + launchMin * 60, start / 1000 + exitMin * 60, (exitMin - launchMin) * 60,
            );
        };
        await play(ANA, 'Ana', 900, -5, 10); // started before the round opened
        await play(ANA, 'Ana', 500, 12, 18);
        await play(BOB, 'Bob', 700, 2, 8);

        const b = board((await read(one, 'my-rooms')).body);
        expect(lines(b)).toEqual([[1, 'Bob', 700], [2, 'Ana', 500]]);
        expect(b.score_count).toBe(2);
        // The same rule as that room's own page.
        const there = (await request(app).get(`/api/rooms/${two}/stats/game/Spidey/players`)).body;
        expect(there.map((p: any) => [p.rank, p.iscored_username, p.best_score])).toEqual(lines(b));
    });

    it("shows names as they are now, and never an id", async () => {
        const db = await getDatabase();
        await score({ roomId: one, link, name: 'old-name', userId: ANA, score: 900 });
        await score({ roomId: one, link, name: BOB, userId: BOB, score: 800 });
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, 'Ana Now')`, ANA);
        const before = (await read(one, 'my-rooms')).body;
        expect(lines(board(before))).toEqual([[1, 'Ana Now', 900], [2, 'A player', 800]]);
        expect(JSON.stringify(before)).not.toMatch(new RegExp(`${ANA}|${BOB}|${ME}`));
        await db.run(`UPDATE user_profiles SET display_name = 'Ana Later' WHERE discord_user_id = ?`, ANA);
        expect(board((await read(one, 'my-rooms')).body).top[0]!.name).toBe('Ana Later');
    });

    it('sends a capped Top Players and the whole count', async () => {
        for (let i = 0; i < SCOPE_TOP_LIMIT + 5; i++) await score({ roomId: one, link, name: `P${i}`, score: i + 1 });
        const b = board((await read(one, 'my-rooms')).body);
        expect(b.top).toHaveLength(SCOPE_TOP_LIMIT);
        expect(b.players).toBe(SCOPE_TOP_LIMIT + 5);
        expect(b.ladder[0]!.players).toBe(SCOPE_TOP_LIMIT + 5);
    });

    describe('whose rooms count', () => {
        let secret: string;
        beforeEach(async () => {
            secret = await createTestRoom('secret', 'Secret Room');
            await GameRoomSettingsService.set(secret, 'JOIN_POLICY', 'approval');
            await score({ roomId: one, link, name: 'Ana', userId: ANA, score: 100 });
            await score({ roomId: secret, link, name: 'Bob', userId: BOB, score: 4242 });
            // Ana is known here too: her better score there must not show either.
            await score({ roomId: secret, link, name: 'Ana', userId: ANA, score: 4141 });
            // And the viewer's own, from when they were a member.
            await score({ roomId: secret, link, name: 'Me', userId: ME, score: 4040 });
        });

        it('gives exactly the same answer whether or not a room the viewer is not in has scores', async () => {
            const withSecret = (await read(one, 'my-rooms')).body;
            expect(withSecret.rooms.map((r: any) => r.name).sort()).toEqual(['Room One', 'Room Two']);
            expect(board(withSecret)).toMatchObject({ players: 1, score_count: 1, me: null });
            expect(JSON.stringify(withSecret)).not.toMatch(/Secret|Bob|4242|4141|4040/);

            await (await getDatabase()).run('DELETE FROM score_history WHERE game_room_id = ?', secret);
            expect((await read(one, 'my-rooms')).body).toEqual(withSecret);
        });

        it("counts an approval room for its member, never for another viewer, and drops it the moment they leave", async () => {
            await join(ME, secret);
            await join(ANA, one);

            const mine = (await read(one, 'my-rooms')).body;
            expect(lines(board(mine))).toEqual([[1, 'Bob', 4242], [2, 'Ana', 4141], [3, 'Me', 4040]]);

            // Another viewer, same page, straight after: their own rooms only.
            const anas = (await read(one, 'my-rooms', ANA)).body;
            expect(anas.rooms.map((r: any) => r.name)).toEqual(['Room One']);
            expect(lines(board(anas))).toEqual([[1, 'Ana', 100]]);
            expect(board(anas).top[0]!.mine).toBe(true);

            const left = await request(app).delete(`/api/me/rooms/${secret}`).set('Authorization', `Bearer ${token(ME)}`);
            expect(left.status).toBe(200);
            const after = (await read(one, 'my-rooms')).body;
            expect(after.rooms.map((r: any) => r.name)).not.toContain('Secret Room');
            expect(lines(board(after))).toEqual([[1, 'Ana', 100]]);
        });

        it('is the same room list the Global game page offers as "Your rooms"', async () => {
            await join(ME, secret);
            await (await getDatabase()).run(`UPDATE game_rooms SET suspended_at = '2026-12-01' WHERE id = ?`, two);
            const listed = await request(app).get('/api/me/rooms').set('Authorization', `Bearer ${token(ME)}`);
            const { rooms } = (await read(one, 'my-rooms')).body;
            expect(rooms.map((r: any) => r.id).sort()).toEqual(listed.body.map((r: any) => r.roomId).sort());
            expect(rooms.map((r: any) => r.name).sort()).toEqual(['Room One', 'Secret Room']);
        });

        it('answers no rooms and no boards for a viewer who is in none', async () => {
            const { body } = await read(one, 'my-rooms', BOB);
            expect(body).toEqual({ linked: true, globalGameId: link, rooms: [], boards: [] });
        });
    });
});

/** B43 — the game page's own links, and names Express has already decoded. */
describe('the room game page', () => {
    const PCT = '100% Pinball';
    const linkOf = (roomId: string, game = GAME) =>
        request(app).get(`/api/rooms/${roomId}/games/${encodeURIComponent(game)}/catalogue-game`);

    it('names the game it is linked to, the one the Global scope reads', async () => {
        const room = await createTestRoom('link', 'Link');
        await catalogueGame();
        const link = await catalogueGame();
        await roomGame(room, link);
        const { body } = await linkOf(room);
        expect(body).toEqual({ globalGameId: link });
        expect((await read(room, 'global')).body.globalGameId).toBe(link);
    });

    it('names none when there is no link, however well a catalogue name fits', async () => {
        const room = await createTestRoom('nolink', 'No Link');
        await catalogueGame();
        await roomGame(room, null);
        expect((await linkOf(room)).body).toEqual({ globalGameId: null });
        expect((await read(room, 'global')).body.linked).toBe(false);
    });

    it('opens a game whose name holds a percent sign on every public read', async () => {
        const room = await createTestRoom('pct', 'Percent');
        const link = await catalogueGame(PCT);
        await roomGame(room, link, PCT);
        await score({ roomId: room, link, name: 'ana', score: 900, userId: ANA, game: PCT });
        const base = `/api/rooms/${room}`;
        const name = encodeURIComponent(PCT);
        const get = (url: string) => request(app).get(base + url).set('Authorization', `Bearer ${token(ANA)}`);

        for (const url of [
            `/stats/game/${name}/players`, `/stats/game/${name}/ladder`, `/stats/game/${name}/me`,
            `/stats/game/${name}/scope/global`,
            `/score-history/${name}`, `/score-history/${name}/player/${encodeURIComponent('50% off')}`,
            `/community-scores/${name}`, `/community-scores/${name}/leaders`,
            `/games/${name}/comments`, `/ratings/${name}`, `/games/${name}/catalogue-game`,
        ]) expect([url, (await get(url)).status]).toEqual([url, 200]);
        // 404 = no tournament stats, and no such player: the routes' own answers. Both were a 500.
        expect((await get(`/stats/game/${name}`)).status).toBe(404);
        expect((await get(`/stats/game/${name}/player/${encodeURIComponent('50% off')}`)).status).toBe(404);

        expect((await get(`/stats/game/${name}/players`)).body).toHaveLength(1);
        expect((await linkOf(room, PCT)).body).toEqual({ globalGameId: link });
    });

    it('no route decodes a param a second time', () => {
        const dir = path.join(REPO_ROOT, 'src/api/routes');
        const twice = fs.readdirSync(dir).filter(f => f.endsWith('.ts'))
            .filter(f => /decodeURIComponent\(\s*\(?\s*req\.params/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
        expect(twice).toEqual([]);
    });
});
