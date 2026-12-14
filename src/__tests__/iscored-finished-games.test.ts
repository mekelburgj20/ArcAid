import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { CreateTournamentSchema } from '../api/schemas.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { IScoredSessionRegistry } from '../engine/IScoredSessionRegistry.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { ScoreSyncPoller } from '../engine/ScoreSyncPoller.js';
import { Scheduler } from '../engine/Scheduler.js';
import { buildReconcilePlan } from '../services/IScoredReconcileService.js';
import { runcleanup } from '../discord/commands/runcleanup.js';
import type { IScoredClient } from '../engine/IScoredClient.js';

/**
 * F1 (a) cleanup rule `never` and (b) `ISCORED_LOCK_ON_COMPLETE`: what Arcaid
 * does on iScored with a game whose round is over, on a board it may share.
 */

let deleteGame: ReturnType<typeof vi.fn>;
let setGameStatus: ReturnType<typeof vi.fn>;
let iscoredScores: Array<{ name: string; score: string }>;
let roomId: string;
let tournamentId: string;

async function setRule(rule: object) {
    await (await getDatabase()).run('UPDATE tournaments SET cleanup_rule = ? WHERE id = ?', JSON.stringify(rule), tournamentId);
}

async function addGame(name: string, iscoredId: string | null, status = 'COMPLETED') {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await (await getDatabase()).run(
        `INSERT INTO games (id, tournament_id, name, status, iscored_id, start_date, end_date, game_room_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, tournamentId, name, status, iscoredId, now, status === 'ACTIVE' ? null : now, roomId,
    );
    return id;
}

const statusOf = async (id: string) => (await (await getDatabase()).get('SELECT status FROM games WHERE id = ?', id))?.status;
const bests = async (id: string) =>
    (await (await getDatabase()).all('SELECT score FROM submissions WHERE game_id = ?', id)).map((r: { score: number }) => r.score);

async function app() {
    const a = express();
    a.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    a.use('/api/rooms', roomsRouter);
    return a;
}
const auth = () => `Bearer ${signToken({ role: 'room_admin', gameRoomIds: [roomId] })}`;

beforeEach(async () => {
    await setupTestDb();
    deleteGame = vi.fn(async () => true);
    setGameStatus = vi.fn(async () => {});
    iscoredScores = [];
    const client = {
        connect: async () => {}, disconnect: async () => {}, deleteGame, setGameStatus,
        getGamesOnIScored: async () => [], repositionLineup: async () => {},
    } as unknown as IScoredClient;
    IScoredSessionRegistry.getInstance().setClientFactoryForTests(() => client);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ scores: iscoredScores }) })));
    roomId = await createTestRoom('f1-done', 'F1');
    for (const [k, v] of [['ISCORED_USERNAME', 'f1acct'], ['ISCORED_PASSWORD', 'pw'], ['ISCORED_PUBLIC_URL', 'https://iscored.info/f1acct']] as const) {
        await GameRoomSettingsService.set(roomId, k, v);
    }
    tournamentId = await createTestTournament(roomId, { name: 'Shared Grind' });
    await (await getDatabase()).run('UPDATE tournaments SET winner_picks = 0, auto_pick = 0 WHERE id = ?', tournamentId);
});

afterEach(async () => {
    const reg = IScoredSessionRegistry.getInstance();
    reg.setClientFactoryForTests(null);
    await reg.shutdown();
    vi.unstubAllGlobals();
});

describe("cleanup rule 'never'", () => {
    it('is a valid rule in the API', () => {
        const parse = (mode: string) => CreateTournamentSchema.safeParse({
            id: crypto.randomUUID(), name: 'T', type: 'DG', mode: 'pinball', cadence: { cron: '0 22 * * *' }, cleanup_rule: { mode },
        });
        expect(parse('never').data?.cleanup_rule).toEqual({ mode: 'never' });
        expect(parse('sometimes').success).toBe(false);
    });

    it('at rotation the finished game leaves the Arcaid board and stays on iScored', async () => {
        await setRule({ mode: 'never' });
        const finished = await addGame('Bad Cats', 'ISC_1', 'ACTIVE');
        await TournamentEngine.getInstance().runMaintenance(tournamentId);
        expect(await statusOf(finished)).toBe('ARCHIVED');
        expect(deleteGame).not.toHaveBeenCalled();
    });

    it('control: the same rotation under "immediate" deletes it', async () => {
        await setRule({ mode: 'immediate' });
        await addGame('Bad Cats', 'ISC_1', 'ACTIVE');
        await TournamentEngine.getInstance().runMaintenance(tournamentId);
        expect(deleteGame).toHaveBeenCalledWith('ISC_1', 'Bad Cats');
    });

    it('a cleanup cron still registered from an older rule, or a caller passing one, deletes nothing', async () => {
        await setRule({ mode: 'never' });
        const a = await addGame('Bad Cats', 'ISC_1');
        await TournamentEngine.getInstance().runScheduledCleanup(tournamentId);
        const b = await addGame('Taxi', 'ISC_2');
        await TournamentEngine.getInstance().runCleanup(tournamentId, { mode: 'retain', count: 0 });
        expect([await statusOf(a), await statusOf(b)]).toEqual(['ARCHIVED', 'ARCHIVED']);
        expect(deleteGame).not.toHaveBeenCalled();
    });

    it('/run-cleanup, forced too, archives and says the games were kept', async () => {
        await setRule({ mode: 'never' });
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'f1-guild');
        await addGame('Bad Cats', 'ISC_1');
        const replies: unknown[] = [];
        await runcleanup.execute({
            user: { id: 'admin-1', tag: 'a#1' }, guildId: 'f1-guild', options: { getBoolean: () => true },
            deferReply: async () => {}, editReply: async (p: unknown) => { replies.push(p); }, reply: async (p: unknown) => { replies.push(p); },
        } as never);
        expect(String(replies.at(-1))).toContain('1 game(s) archived, kept on iScored');
        expect(deleteGame).not.toHaveBeenCalled();
    });

    it('no cleanup cron is registered, and the rotation cron still is', async () => {
        await setRule({ mode: 'never' });
        await (await getDatabase()).run(`UPDATE tournaments SET cadence = '{"cron":"0 12 * * *"}' WHERE id = ?`, tournamentId);
        const scheduler = Scheduler.getInstance();
        await scheduler.start();
        const tasks = (scheduler as unknown as { tasks: Map<string, unknown> }).tasks;
        expect([tasks.has(tournamentId), tasks.has(`__cleanup_${tournamentId}__`)]).toEqual([true, false]);
        scheduler.stop();
    });

    it('Reconcile keeps its finished games instead of offering them for deletion', async () => {
        await setRule({ mode: 'never' });
        await addGame('Bad Cats', 'ISC_1', 'ARCHIVED');
        const onBoard = [{ id: 'ISC_1', name: 'Bad Cats', hidden: false, locked: true, tags: [] }];
        expect((await buildReconcilePlan(onBoard)).keep).toHaveLength(1);
        await setRule({ mode: 'immediate' });
        expect((await buildReconcilePlan(onBoard)).orphans).toHaveLength(1);
    });

    it('a finished game is not listed as still shown on the board', async () => {
        await setRule({ mode: 'never' });
        await addGame('Bad Cats', 'ISC_1');
        const res = await request(await app()).get(`/api/rooms/${roomId}/games/retained-completed`).set('Authorization', auth());
        expect(res.body).toEqual([]);
    });
});

describe('ISCORED_LOCK_ON_COMPLETE', () => {
    const leaveOpen = () => GameRoomSettingsService.set(roomId, 'ISCORED_LOCK_ON_COMPLETE', 'false');
    const locks = () => setGameStatus.mock.calls.filter(c => (c[1] as { locked?: boolean }).locked === true);
    const force = async (gameId: string) => request(await app())
        .patch(`/api/rooms/${roomId}/admin/game-states/${gameId}/status`).set('Authorization', auth())
        .send({ status: 'COMPLETED', syncIScored: true, confirm: true });

    it('unset or on: a finished game is locked by deactivate, by rotation and by a forced status', async () => {
        const a = await addGame('Bad Cats', 'ISC_1', 'ACTIVE');
        expect((await TournamentEngine.getInstance().deactivateGame(a)).iscoredStatus).toBe('locked');
        await GameRoomSettingsService.set(roomId, 'ISCORED_LOCK_ON_COMPLETE', 'true');
        await addGame('Taxi', 'ISC_2', 'ACTIVE');
        await setRule({ mode: 'retain', count: 5 });
        await TournamentEngine.getInstance().runMaintenance(tournamentId);
        expect((await force(await addGame('Comet', 'ISC_3', 'ACTIVE'))).status).toBe(200);
        expect(locks().map(c => c[0])).toEqual(['ISC_1', 'ISC_2', 'ISC_3']);
    });

    it('off: none of them locks, the last scores still come in and the round still ends', async () => {
        await leaveOpen();
        iscoredScores = [{ name: 'Late Player', score: '500' }];
        const a = await addGame('Bad Cats', 'ISC_1', 'ACTIVE');
        expect(await TournamentEngine.getInstance().deactivateGame(a)).toMatchObject({ iscoredStatus: 'open', finalSyncedScores: 1 });
        const b = await addGame('Taxi', 'ISC_2', 'ACTIVE');
        await setRule({ mode: 'retain', count: 5 });
        await TournamentEngine.getInstance().runMaintenance(tournamentId);
        const c = await addGame('Comet', 'ISC_3', 'ACTIVE');
        await force(c);
        expect([await statusOf(a), await statusOf(b), await statusOf(c)]).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
        expect(locks()).toEqual([]);
    });

    it('off: scores played after the finish never reach the finished round', async () => {
        const done = await addGame('Bad Cats', 'ISC_1');
        const live = await addGame('Taxi', 'ISC_2', 'ACTIVE');
        const flat = [['ISC_1', 'Bad Cats', '900'], ['ISC_2', 'Taxi', '700']]
            .map(([game, gameName, score]) => ({ name: 'Casual', game, gameName, score }));
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ scores: flat }) })));
        const poll = async () => (ScoreSyncPoller.getInstance() as unknown as { pollOneAccount: (...a: unknown[]) => Promise<void> })
            .pollOneAccount(await getDatabase(), { username: 'f1acct', password: 'pw', publicUrl: '', gameroomName: 'f1acct', source: 'room' },
                [roomId], new Map(), new Map(), new Set());

        await leaveOpen();
        await poll();
        expect([await bests(done), await bests(live)]).toEqual([[], [700]]);

        // On again: a locked board's late scores sync as they always did.
        await GameRoomSettingsService.set(roomId, 'ISCORED_LOCK_ON_COMPLETE', 'true');
        await poll();
        expect(await bests(done)).toEqual([900]);
    });

    it('off: deleting a finished game does not pull in what was played since', async () => {
        await leaveOpen();
        iscoredScores = [{ name: 'Casual', score: '900' }];
        const done = await addGame('Bad Cats', 'ISC_1');
        expect((await TournamentEngine.getInstance().deleteGameCompletely(done)).finalSyncedScores).toBeUndefined();
        const live = await addGame('Taxi', 'ISC_2', 'ACTIVE');
        expect((await TournamentEngine.getInstance().deleteGameCompletely(live)).finalSyncedScores).toBe(1);
    });
});
