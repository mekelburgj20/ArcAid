import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';

/**
 * E25 — the score hook judges the score that landed, not the player's best.
 *
 * Mox, 2026-12-01: Bosstull held #1 on Viper Night Drivin' with 140,007,090.
 * Their cabinet then sent seven lower games in 1.2 s, and each one DMed the #2
 * player "You've been dethroned ... (tying your top score)", put "new room #1!"
 * in the lobby and gave Bosstull a Room Record trophy.
 */

const sentDMs: Array<{ userId: string; content: string }> = [];

vi.mock('../utils/discord.js', () => ({
    sendDirectMessage: vi.fn(async (userId: string, content: string) => {
        sentDMs.push({ userId, content });
        return true;
    }),
    isDiscordEnabledForRoom: async () => true,
}));

import { NotificationService } from '../services/NotificationService.js';
import { LobbyFeedGenerator } from '../services/LobbyFeedGenerator.js';
import { DiscordScorePostService } from '../services/DiscordScorePostService.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { gamePageUrl } from '../utils/publicLinks.js';

const GAME = "Viper Night Drivin'";
const OWNER = { id: '300000000000000001', name: 'mekelburgj' };
const BOSS = { id: '300000000000000002', name: 'Bosstull' };
const RGK = { id: '300000000000000003', name: 'RGK69' };
type Player = typeof OWNER;

let roomId: string;

/** Write a score the way the submit paths do, without its hook. */
async function land(player: Player, score: number, opts: { alias?: string; linked?: boolean; playedAt?: string } = {}) {
    const db = await getDatabase();
    const alias = opts.alias ?? player.name;
    await db.run(
        `INSERT INTO community_scores (game_name, game_room_id, iscored_username, discord_user_id, score) VALUES (?, ?, ?, ?, ?)`,
        GAME, roomId, alias, player.id, score,
    );
    const row = await db.run(
        `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, source, submitted_by_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, 'vpx', ?, COALESCE(?, CURRENT_TIMESTAMP))`,
        GAME, roomId, alias, player.id, score, opts.linked === false ? null : player.id, opts.playedAt ?? null,
    );
    return row.lastID as number;
}

async function hook(player: Player, score: number, historyId: number | null, alias = player.name) {
    await LobbyFeedGenerator.onScoreSubmitted({
        gameRoomId: roomId, gameName: GAME, username: alias, score,
        discordUserId: player.id, source: 'vpx', historyId,
    });
    await drainBackgroundTasks();
}

async function submit(player: Player, score: number) {
    await hook(player, score, await land(player, score));
}

async function feed(type: string) {
    const db = await getDatabase();
    const rows = await db.all<Array<{ title: string }>>(
        'SELECT title FROM lobby_feed_events WHERE game_room_id = ? AND type = ? ORDER BY rowid', roomId, type,
    );
    return rows.map(r => r.title);
}

async function trophies() {
    const db = await getDatabase();
    const rows = await db.all<Array<{ metadata: string }>>(
        `SELECT metadata FROM player_achievements WHERE game_room_id = ? AND type = 'room_record' ORDER BY rowid`, roomId,
    );
    return rows.map(r => JSON.parse(r.metadata).score as number);
}

beforeEach(async () => {
    await setupTestDb();
    sentDMs.length = 0;
    NotificationService._resetForTesting();
    process.env.DISCORD_BOT_TOKEN = 'test-token';
    process.env.PUBLIC_URL = 'https://arcaid.test';
    roomId = await createTestRoom('mox', 'Mox');
    const db = await getDatabase();
    for (const p of [OWNER, BOSS, RGK]) {
        await db.run('INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES (?, ?)', p.id, p.name);
        await db.run(
            'INSERT INTO user_preferences (discord_user_id, notification_prefs) VALUES (?, ?)',
            p.id, JSON.stringify({ rankDethroned: true }),
        );
    }
    await land(RGK, 136_962_070);
    await land(OWNER, 137_890_590);
});

afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.DISCORD_BOT_TOKEN;
    delete process.env.PUBLIC_URL;
    NotificationService._resetForTesting();
});

describe('E25 — only the score that takes #1 is a dethrone', () => {
    it('taking #1 sends the old #1 one DM with the margin, one feed line and one trophy', async () => {
        await submit(BOSS, 140_007_090);

        expect(sentDMs).toHaveLength(1);
        expect(sentDMs[0]!.userId).toBe(OWNER.id);
        expect(sentDMs[0]!.content).toContain(`beating you by ${(2_116_500).toLocaleString()}`);
        expect(await feed('new_high_score')).toHaveLength(1);
        expect(await trophies()).toEqual([140_007_090]);
    });

    it("the #1 player's lower games say nothing (the seven games of 2026-12-01)", async () => {
        await land(BOSS, 140_007_090);
        for (const score of [73_425_000, 8_474_940, 5_184_770, 4_582_860, 73_966_670, 21_134_950, 95_387_950]) {
            await submit(BOSS, score);
        }

        expect(sentDMs).toEqual([]);
        expect(await feed('new_high_score')).toEqual([]);
        expect(await feed('rank_change')).toEqual([]);
        expect(await trophies()).toEqual([]);
    });

    it('raising your own #1 is a new record but dethrones nobody', async () => {
        const post = vi.spyOn(DiscordScorePostService, 'onScoreRanked').mockResolvedValue(undefined);
        await land(BOSS, 140_007_090);
        await submit(BOSS, 150_000_000);

        expect(sentDMs).toEqual([]);
        expect(await feed('new_high_score')).toHaveLength(1);
        expect(await trophies()).toEqual([150_000_000]);
        expect(post.mock.calls[0]![0]).toMatchObject({ rank: 1, isNewRoomTop: true });
        expect(post.mock.calls[0]![0].resolvePreviousTopName).toBeUndefined();
    });

    it('a tie takes nothing', async () => {
        await submit(BOSS, 137_890_590);

        expect(sentDMs).toEqual([]);
        expect(await feed('new_high_score')).toEqual([]);
        expect(await trophies()).toEqual([]);
    });

    it('beating yourself under another name, linked or not, dethrones nobody', async () => {
        await land(BOSS, 140_007_090, { linked: false });
        await hook(BOSS, 141_000_000, await land(BOSS, 141_000_000, { alias: 'Boss_2' }), 'Boss_2');

        expect(sentDMs).toEqual([]);
    });

    it('a score that log() dropped as a duplicate takes nothing', async () => {
        await land(BOSS, 140_007_090);
        await hook(BOSS, 140_007_090, null);

        expect(sentDMs).toEqual([]);
        expect(await feed('new_high_score')).toEqual([]);
        expect(await trophies()).toEqual([]);
    });
});

describe('E25 — several games stored before the first hook runs', () => {
    it('the first game to pass #1 sends the one DM, and is the one that names who it passed', async () => {
        const post = vi.spyOn(DiscordScorePostService, 'onScoreRanked').mockResolvedValue(undefined);
        const games = [20_000_000, 150_000_000, 160_000_000, 30_000_000];
        const ids: number[] = [];
        for (const score of games) ids.push(await land(BOSS, score));
        for (const [i, score] of games.entries()) await hook(BOSS, score, ids[i]!);

        expect(sentDMs.map(d => d.userId)).toEqual([OWNER.id]);
        expect(sentDMs[0]!.content).toContain((150_000_000).toLocaleString());
        expect(await trophies()).toEqual([150_000_000, 160_000_000]);

        const named = post.mock.calls.map(c => c[0]).filter(p => p.resolvePreviousTopName);
        expect(named.map(p => p.score)).toEqual([150_000_000]);
        expect(await named[0]!.resolvePreviousTopName!()).toBe(OWNER.name);
    });

    it('two players passing #1 together each dethrone the player they passed', async () => {
        const boss = await land(BOSS, 150_000_000);
        const rgk = await land(RGK, 160_000_000);
        await hook(BOSS, 150_000_000, boss);
        await hook(RGK, 160_000_000, rgk);

        expect(sentDMs.map(d => d.userId)).toEqual([OWNER.id, BOSS.id]);
    });

    it('goes by the order scores arrived, not when they were played', async () => {
        // Played a week ago on an offline cabinet, sent only now.
        const id = await land(BOSS, 150_000_000, { playedAt: '2026-01-01 00:00:00' });
        await hook(BOSS, 150_000_000, id);

        expect(sentDMs.map(d => d.userId)).toEqual([OWNER.id]);
    });
});

describe('E25 — "climbed to #N" needs a climb', () => {
    it('posts when a score moves the player up, not for a lower game', async () => {
        await submit(BOSS, 100_000_000);
        await submit(BOSS, 5_000_000);
        await submit(BOSS, 137_000_000);
        await submit(BOSS, 137_100_000); // a new best, but still #2

        expect(await feed('rank_change')).toEqual([
            `Bosstull climbed to #3 on ${GAME}`,
            `Bosstull climbed to #2 on ${GAME}`,
        ]);
    });
});

describe('E25 — game links survive Discord', () => {
    it('encodes the punctuation Discord leaves out of a link', async () => {
        expect(gamePageUrl('mox', GAME)).toBe('https://arcaid.test/mox/games/Viper%20Night%20Drivin%27');
        expect(gamePageUrl('mox', 'Jaws (LE)!')).toBe('https://arcaid.test/mox/games/Jaws%20%28LE%29%21');
        expect(decodeURIComponent(gamePageUrl('mox', GAME).split('/games/')[1]!)).toBe(GAME);

        await submit(BOSS, 140_007_090);
        expect(sentDMs[0]!.content).toContain('https://arcaid.test/mox/games/Viper%20Night%20Drivin%27');
    });
});
