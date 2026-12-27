import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { getDatabase } from '../database/database.js';

/**
 * W147 (owner ruling 2026-12-26) - a Sanctioned tournament refuses scores typed
 * on a linked iScored board. The sync skips them, with no tombstone, and asks
 * again every time: they land if the tournament stops being Sanctioned while the
 * card is open, never on a card that already finished.
 */

let board: Array<{ name: string; score: string }> = [];
vi.mock('../engine/IScoredApiClient.js', () => ({
    IScoredApiClient: class {
        static parseGameroomName(url: string) { return url.split('/').pop() || null; }
        async getAllScores() { return { scores: board.map(s => ({ ...s, game: '95570', gameName: 'Taxi' })) }; }
        async getGameScores() { return { scores: board }; }
    },
}));
const feed = vi.hoisted(() => ({ n: 0 }));
vi.mock('../services/LobbyFeedGenerator.js', () => ({
    LobbyFeedGenerator: { onScoreSubmitted: async () => { feed.n++; } },
}));

const { ScoreSyncPoller } = await import('../engine/ScoreSyncPoller.js');
const { TournamentEngine } = await import('../engine/TournamentEngine.js');
const { TournamentService } = await import('../services/TournamentService.js');
const { IScoredSessionRegistry } = await import('../engine/IScoredSessionRegistry.js');

const CREDS = { username: 'acct', password: 'pw', publicUrl: 'https://example.invalid/acct', gameroomName: 'acct', source: 'room' as const };
const USER = '123456789012345678';
let roomId: string, tournamentId: string, gameId: string;

const poll = async () => {
    const changed = new Set<string>();
    await (ScoreSyncPoller.getInstance() as any).pollOneAccount(
        await getDatabase(), CREDS, [roomId], new Map([['wyo', USER]]), new Map(), changed);
    return changed;
};
const finalSync = () => (TournamentEngine.getInstance() as any).finalSyncScoresForGame({
    id: gameId, name: 'Taxi', iscored_id: '95570', tournament_id: tournamentId, game_room_id: roomId,
});
const bests = async () => (await (await getDatabase()).all(
    'SELECT iscored_username AS n, score FROM submissions WHERE game_id = ? ORDER BY score DESC', gameId))
    .map((r: any) => `${r.n} ${r.score}`);
const historyRows = async () => (await (await getDatabase()).all('SELECT source, score FROM score_history ORDER BY id'))
    .map((r: any) => `${r.source} ${r.score}`);
const tombstones = async () => (await (await getDatabase()).get('SELECT COUNT(*) AS n FROM deleted_score_suppressions'))!.n;
const setMode = async (integrity_mode: 'open' | 'sanctioned') => {
    const t: any = await (await getDatabase()).get('SELECT * FROM tournaments WHERE id = ?', tournamentId);
    await TournamentService.update(tournamentId, {
        name: t.name, type: t.type, mode: t.mode, cadence: {}, is_active: true, winner_picks: false, auto_pick: false,
        game_room_id: roomId, integrity_mode,
    } as any);
};
const witnessScore = async (score: number) => {
    const db = await getDatabase();
    await db.run(`INSERT INTO submissions (id, game_id, iscored_username, score, timestamp, discord_user_id, submitted_by_user_id)
                  VALUES (?, ?, 'Wyo', ?, ?, ?, ?)`, `${gameId}-wyo`, gameId, score, new Date().toISOString(), USER, USER);
    await db.run(`INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source,
                                             submitted_during_tournament_id, submitted_by_user_id)
                  VALUES ('Taxi', ?, ?, 'Wyo', ?, ?, 'vpx', ?, ?)`, roomId, gameId, USER, score, tournamentId, USER);
};

beforeEach(async () => {
    await setupTestDb();
    feed.n = 0; board = [];
    const db = await getDatabase();
    roomId = await createTestRoom('w147', 'W147');
    for (const [k, v] of [['ISCORED_USERNAME', 'acct'], ['ISCORED_PASSWORD', 'pw'], ['ISCORED_PUBLIC_URL', 'https://example.invalid/acct']]) {
        await db.run('INSERT INTO game_room_settings (game_room_id, key, value) VALUES (?, ?, ?)', roomId, k, v);
    }
    tournamentId = crypto.randomUUID(); gameId = crypto.randomUUID();
    await db.run(`INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, integrity_mode, winner_picks, auto_pick)
                  VALUES (?, 'Weekly', 'WG', 'pinball', '{}', 1, ?, 'sanctioned', 0, 0)`, tournamentId, roomId);
    await db.run(`INSERT INTO games (id, tournament_id, name, iscored_id, status, game_room_id, start_date, created_at)
                  VALUES (?, ?, 'Taxi', '95570', 'ACTIVE', ?, ?, datetime('now'))`, gameId, tournamentId, roomId, new Date(Date.now() - 3600e3).toISOString());
});

describe('W147 - iScored scores and a Sanctioned tournament', () => {
    it('neither sync takes a typed score, and neither leaves a tombstone', async () => {
        board = [{ name: 'Krobs', score: '9000' }];
        expect((await poll()).size).toBe(0);
        expect(await finalSync()).toBe(0);
        await drainBackgroundTasks();
        expect([await bests(), await historyRows(), await tombstones(), feed.n]).toEqual([[], [], 0, 0]);
    });

    it('a Witness score that comes back from iScored makes no second row and is not touched', async () => {
        await witnessScore(5000);
        board = [{ name: 'Wyo', score: '5000' }, { name: 'Wyo', score: '7000' }, { name: 'Krobs', score: '9000' }];
        await poll(); await finalSync();
        expect(await bests()).toEqual(['Wyo 5000']);
        expect(await historyRows()).toEqual(['vpx 5000']);
    });

    it('scores already on the board stay', async () => {
        await setMode('open');
        board = [{ name: 'Krobs', score: '9000' }];
        await poll();
        await setMode('sanctioned');
        board = [{ name: 'Krobs', score: '9900' }];
        await poll();
        expect(await bests()).toEqual(['Krobs 9000']);
    });

    it('they land on the next sync once the open tournament is not Sanctioned', async () => {
        await witnessScore(5000);
        board = [{ name: 'Wyo', score: '5000' }, { name: 'Krobs', score: '9000' }];
        await poll();
        await setMode('open');
        await poll();
        expect(await bests()).toEqual(['Krobs 9000', 'Wyo 5000']);
        expect(await historyRows()).toEqual(['vpx 5000', 'sync 9000']);
    });

    it('a card that finished while Sanctioned keeps its result after the tournament is opened', async () => {
        await witnessScore(5000);
        board = [{ name: 'Krobs', score: '9000' }];
        await (await getDatabase()).run(`UPDATE games SET status = 'COMPLETED' WHERE id = ?`, gameId);
        await setMode('open');
        await poll();
        expect(await bests()).toEqual(['Wyo 5000']);
    });

    it.each([[true, 'Wyo'], [false, null]] as const)('a refused score never wins the close (Witness score on the board: %s)', async (has, winner) => {
        if (has) await witnessScore(5000);
        board = [{ name: 'Krobs', score: '9000' }];
        IScoredSessionRegistry.getInstance().setClientFactoryForTests(() => ({
            connect: async () => {}, disconnect: async () => {}, setGameStatus: async () => {}, deleteGame: async () => true,
            getGamesOnIScored: async () => [], repositionLineup: async () => {},
            scrapePublicScores: async () => board,
        }) as any);
        try {
            await TournamentEngine.getInstance().runMaintenance(tournamentId);
            await drainBackgroundTasks();
        } finally {
            IScoredSessionRegistry.getInstance().setClientFactoryForTests(null);
            await IScoredSessionRegistry.getInstance().shutdown();
        }
        const db = await getDatabase();
        expect((await db.get('SELECT status FROM games WHERE id = ?', gameId))!.status).not.toBe('ACTIVE');
        const wins = await db.all(`SELECT iscored_username AS n FROM player_achievements WHERE type = 'tournament_win'`);
        expect(wins.map((w: any) => w.n)).toEqual(winner ? [winner] : []);
    });
});
