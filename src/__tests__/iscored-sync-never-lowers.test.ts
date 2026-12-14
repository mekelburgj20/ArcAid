import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { getDatabase } from '../database/database.js';

/**
 * F13 (v2.299.2) — an iScored sync can raise a player's `submissions` score,
 * never lower it.
 *
 * Both readers load the stored scores once and then walk the payload, so two
 * entries for one player (the name listed twice, or two iScored names aliased
 * to one player) were both compared with the score from BEFORE the walk, and
 * the later, lower one was written over the higher. `submissions` is what the
 * rotation close crowns its winner from, and the close runs the final sync
 * right before it reads it: nothing corrects the row in between.
 */

const iscored: {
    allScores: { scores: Array<{ name: string; game: string; gameName: string; score: string }> };
    gameScores: { scores: Array<{ name: string; score: string }> };
} = { allScores: { scores: [] }, gameScores: { scores: [] } };

vi.mock('../engine/IScoredApiClient.js', () => ({
    IScoredApiClient: class {
        constructor(_opts: unknown) { /* no network in tests */ }
        static parseGameroomName(url: string) { return url.split('/').pop() || null; }
        async getAllScores() { return iscored.allScores; }
        async getGameScores(_gameId: string, _limit: number) { return iscored.gameScores; }
    },
}));

const feed = vi.hoisted(() => ({ scores: [] as Array<{ username: string; score: number }> }));
vi.mock('../services/LobbyFeedGenerator.js', () => ({
    LobbyFeedGenerator: {
        onScoreSubmitted: async (p: { username: string; score: number }) => {
            feed.scores.push({ username: p.username, score: p.score });
        },
    },
}));

const { ScoreSyncPoller } = await import('../engine/ScoreSyncPoller.js');
const { TournamentEngine } = await import('../engine/TournamentEngine.js');
const { ScoreHistoryService } = await import('../services/ScoreHistoryService.js');

const CREDS = {
    username: 'acct', password: 'pw', publicUrl: 'https://example.invalid/acct',
    gameroomName: 'acct', source: 'room' as const,
};

async function seed(slug: string) {
    const db = await getDatabase();
    const roomId = await createTestRoom(slug, slug);
    for (const [key, value] of [
        ['ISCORED_USERNAME', 'acct'], ['ISCORED_PASSWORD', 'pw'],
        ['ISCORED_PUBLIC_URL', 'https://example.invalid/acct'],
    ]) {
        await db.run(`INSERT INTO game_room_settings (game_room_id, key, value) VALUES (?, ?, ?)`, roomId, key, value);
    }
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id)
         VALUES (?, 'Daily Grind', 'DG', 'pinball', '{}', 1, ?)`,
        tournamentId, roomId,
    );
    const gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, iscored_id, status, game_room_id, created_at)
         VALUES (?, ?, 'JP''s IT', '95570', 'ACTIVE', ?, datetime('now'))`,
        gameId, tournamentId, roomId,
    );

    const store = (name: string, score: number) => db.run(
        `INSERT INTO submissions (id, game_id, iscored_username, score, timestamp, discord_user_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET score = excluded.score`,
        `${gameId}-${name.toLowerCase()}`, gameId, name, score, new Date().toISOString(), `iscored:${name}`,
    );
    const stored = async () => Object.fromEntries(
        (await db.all(`SELECT iscored_username AS n, score FROM submissions WHERE game_id = ?`, gameId))
            .map((r: { n: string; score: number }) => [r.n, r.score]),
    ) as Record<string, number>;
    /** The rotation close's own winner read (TournamentEngine, "Top scorer (local DB)"). */
    const winner = async () => (await db.get(
        `SELECT iscored_username AS n FROM submissions WHERE game_id = ? ORDER BY score DESC LIMIT 1`, gameId))?.n;
    const history = async () => (await db.all(
        `SELECT score FROM score_history WHERE game_id = ? ORDER BY id`, gameId)).map((r: { score: number }) => r.score);

    const poll = async (entries: Array<[string, number]>, aliases: Record<string, string> = {}) => {
        iscored.allScores = {
            scores: entries.map(([name, score]) => ({ name, game: '95570', gameName: "JP's IT", score: String(score) })),
        };
        const changed = new Set<string>();
        await (ScoreSyncPoller.getInstance() as unknown as {
            pollOneAccount: (...a: unknown[]) => Promise<void>;
        }).pollOneAccount(db, CREDS, [roomId], new Map(), new Map(Object.entries(aliases)), changed);
        return changed;
    };
    const finalSync = async (entries: Array<[string, number]>) => {
        iscored.gameScores = { scores: entries.map(([name, score]) => ({ name, score: String(score) })) };
        return (TournamentEngine.getInstance() as unknown as {
            finalSyncScoresForGame: (row: unknown) => Promise<number>;
        }).finalSyncScoresForGame({
            id: gameId, name: "JP's IT", iscored_id: '95570',
            tournament_id: tournamentId, game_room_id: roomId, iscored_default_platform: null,
        });
    };
    return { db, gameId, store, stored, winner, history, poll, finalSync };
}

beforeEach(async () => {
    await setupTestDb();
    feed.scores = [];
    vi.restoreAllMocks();
});

describe('F13 — ScoreSyncPoller never lowers a submissions score', () => {
    it('keeps the higher score when a payload lists a new player twice, best first', async () => {
        const t = await seed('poll-twice');
        await t.poll([['Krobs', 1216462500], ['Krobs', 16138580]]);
        expect(await t.stored()).toEqual({ Krobs: 1216462500 });
        // The lower entry changed nothing, so it is not logged or announced.
        expect(await t.history()).toEqual([1216462500]);
        await drainBackgroundTasks();
        expect(feed.scores).toEqual([{ username: 'Krobs', score: 1216462500 }]);
    });

    it('keeps the higher score when both entries beat the stored one', async () => {
        const t = await seed('poll-raise');
        await t.store('Krobs', 1000);
        await t.poll([['Krobs', 9000], ['KROBS', 5000]]);
        expect(Object.values(await t.stored())).toEqual([9000]);
    });

    it('keeps the higher score when two iScored names are one player (alias)', async () => {
        const t = await seed('poll-alias');
        await t.poll([['Krobs', 9000], ['OldKrobs', 5000]], { oldkrobs: 'Krobs' });
        expect(await t.stored()).toEqual({ Krobs: 9000 });
    });

    it('still takes a higher second entry', async () => {
        const t = await seed('poll-ascending');
        await t.poll([['Krobs', 5000], ['Krobs', 9000]]);
        expect(await t.stored()).toEqual({ Krobs: 9000 });
        expect(await t.history()).toEqual([5000, 9000]);
    });

    it('keeps a higher score that another route wrote during the walk', async () => {
        const t = await seed('poll-race');
        await t.store('Wyo', 1000);
        // Wyo's own submit lands after the stored scores were read, while the
        // poller is still logging the player listed before them.
        const log = ScoreHistoryService.log.bind(ScoreHistoryService);
        vi.spyOn(ScoreHistoryService, 'log').mockImplementationOnce(async (p) => {
            await t.store('Wyo', 9000);
            return log(p);
        });
        await t.poll([['Krobs', 7000], ['Wyo', 5000]]);
        expect(await t.stored()).toEqual({ Krobs: 7000, Wyo: 9000 });
        expect(await t.history()).toEqual([7000]);
    });
});

describe('F13 — finalSyncScoresForGame never lowers a submissions score', () => {
    it('a player listed twice keeps their best, and with it the win', async () => {
        const t = await seed('final-twice');
        await t.store('Wyo', 500000000);
        const captured = await t.finalSync([['Krobs', 1216462500], ['Wyo', 500000000], ['Krobs', 16138580]]);
        expect(await t.stored()).toEqual({ Wyo: 500000000, Krobs: 1216462500 });
        expect(await t.winner()).toBe('Krobs');
        expect(captured).toBe(1);
        expect(await t.history()).toEqual([1216462500]);
    });

    it('still takes a higher second entry', async () => {
        const t = await seed('final-ascending');
        await t.store('Krobs', 1000);
        expect(await t.finalSync([['Krobs', 5000], ['Krobs', 9000]])).toBe(2);
        expect(await t.stored()).toEqual({ Krobs: 9000 });
    });

    it('keeps a higher score that another route wrote during the walk', async () => {
        const t = await seed('final-race');
        await t.store('Wyo', 1000);
        const log = ScoreHistoryService.log.bind(ScoreHistoryService);
        vi.spyOn(ScoreHistoryService, 'log').mockImplementationOnce(async (p) => {
            await t.store('Wyo', 9000);
            return log(p);
        });
        expect(await t.finalSync([['Krobs', 7000], ['Wyo', 5000]])).toBe(1);
        expect(await t.stored()).toEqual({ Krobs: 7000, Wyo: 9000 });
        expect(await t.winner()).toBe('Wyo');
    });
});
