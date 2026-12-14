import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';

/**
 * A44 — a score pulled from AtGames reaches the ONE score hook (toast, lobby
 * line, dethrone DM, top-N Discord post), as W115 did for Witness plays.
 *
 * A pull lands a batch, so it announces at most one play per table: the best
 * new one. A first pull that has a backlog, an old play and an event that is
 * over announce nothing.
 */

const sentDMs: Array<{ userId: string; content: string }> = [];

vi.mock('../utils/discord.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../utils/discord.js')>(),
    sendDirectMessage: vi.fn(async (userId: string, content: string) => {
        sentDMs.push({ userId, content });
        return true;
    }),
    isDiscordEnabledForRoom: async () => true,
}));

import { AtGamesPrivateClient } from '../services/AtGamesPrivateClient.js';
import { AtGamesEventSyncService, ATGAMES_ANNOUNCE_MAX_AGE_MS } from '../services/AtGamesEventSyncService.js';
import { LobbyFeedGenerator } from '../services/LobbyFeedGenerator.js';
import { DiscordScorePostService } from '../services/DiscordScorePostService.js';
import { NotificationService } from '../services/NotificationService.js';
import { getRoomTableStandings } from '../services/RoomTableStandings.js';
import { BanService } from '../services/BanService.js';
import { ATGAMES_AUTO_PULL_BACKOFF_MS } from '../engine/EventScheduler.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { normalizeGameName } from '../utils/catalogueUtils.js';
import { BLOCKED_TERMS } from '../utils/blocklistTerms.js';

const MINUTE = 60_000;
const AFM = { id: 50334, name: 'Attack from Mars' };
const TAF = { id: 50335, name: 'The Addams Family' };
const WYO = { account: 11, name: 'WyoCab', discordId: '300000000000000011' };
const BOB = { account: 12, name: 'BobCab', discordId: '300000000000000012' };
const ANN = { account: 13, name: 'AnnCab' }; // never linked

type Player = { account: number; name: string };
type Play = { game?: typeof AFM; player: Player; score: number; agoMs?: number };

let roomId: string;
let tournamentId: string;
let plays: Play[];

const atgamesTime = (ms: number) => `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)}.0`;

async function addRound(no: number, game: typeof AFM, startMs: number, endMs: number) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, round_no, scheduled_start_at, scheduled_end_at)
         VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`,
        crypto.randomUUID(), tournamentId, game.name, roomId, no,
        new Date(startMs).toISOString(), new Date(endMs).toISOString(),
    );
}

/** One pull of everything in `plays`, in the order AtGames sent it. */
async function pull(opts?: { dryRun?: boolean }) {
    const result = await AtGamesEventSyncService.syncTournament(tournamentId, opts);
    await drainBackgroundTasks();
    return result;
}

/** A pull that is not the first: one old score is already on the board, landed quietly. */
async function pullTheBacklog(player: Player = BOB, score = 1_000) {
    plays = [{ player, score, agoMs: ATGAMES_ANNOUNCE_MAX_AGE_MS + MINUTE }];
    await pull();
}

async function feed(type: string) {
    const db = await getDatabase();
    const rows = await db.all<Array<{ title: string }>>(
        'SELECT title FROM lobby_feed_events WHERE game_room_id = ? AND type = ? ORDER BY id', roomId, type,
    );
    return rows.map(r => r.title);
}

const hookSpy = () => vi.spyOn(LobbyFeedGenerator, 'onScoreSubmitted');
let post: ReturnType<typeof vi.spyOn<typeof DiscordScorePostService, 'onScoreRanked'>>;

beforeEach(async () => {
    await setupTestDb();
    sentDMs.length = 0;
    NotificationService._resetForTesting();
    process.env.DISCORD_BOT_TOKEN = 'test-token';
    roomId = await createTestRoom(`ag-${crypto.randomUUID().slice(0, 8)}`, 'AtGames Room');
    const db = await getDatabase();
    for (const [key, value] of [
        ['ISCORED_ENABLED', 'false'], ['ATGAMES_EMAIL', 'owner@example.com'], ['ATGAMES_PASSWORD', 'pw'], ['ATGAMES_DEVICE_FP', 'fp'],
    ]) {
        await db.run(`INSERT OR REPLACE INTO game_room_settings (game_room_id, key, value) VALUES (?, ?, ?)`, roomId, key, value);
    }
    for (const g of [AFM, TAF]) {
        await db.run(
            `INSERT INTO global_games (id, name, normalized_name, type, atgames_id, status, platforms, features)
             VALUES (?, ?, ?, 'pinball', ?, 'approved', '["atgames_native"]', '[]')`,
            crypto.randomUUID(), g.name, normalizeGameName(g.name), g.id,
        );
    }
    for (const p of [WYO, BOB]) {
        await db.run(
            `INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)`,
            `atgames:${p.account}`, p.discordId,
        );
        await db.run(
            `INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES (?, ?)`, p.discordId, p.name,
        );
        await db.run(
            `INSERT INTO user_preferences (discord_user_id, notification_prefs) VALUES (?, ?)`,
            p.discordId, JSON.stringify({ rankDethroned: true }),
        );
    }
    tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, end_grace_sec, atgames_tournament_id)
         VALUES (?, 'Stream Night', 'DG', 'pinball', '{"timezone":"UTC"}', 1, ?, 'event', 60, '1170')`,
        tournamentId, roomId,
    );
    const now = Date.now();
    await addRound(1, AFM, now - 180 * MINUTE, now + 60 * MINUTE);
    await addRound(2, TAF, now - 180 * MINUTE, now + 60 * MINUTE);

    plays = [];
    vi.spyOn(AtGamesPrivateClient.prototype, 'getPrivateTournament').mockImplementation(async () => ({
        id: 1170, name: 'Stream Night',
        games: [AFM, TAF].map(g => ({
            game_id: g.id,
            rankings: plays.filter(p => (p.game ?? AFM).id === g.id).map(p => ({
                account: p.player.account, user_name: p.player.name, game_id: g.id,
                score: String(p.score), created_at: atgamesTime(Date.now() - (p.agoMs ?? MINUTE)),
            })),
        })),
    }) as never);
    post = vi.spyOn(DiscordScorePostService, 'onScoreRanked').mockResolvedValue(undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.DISCORD_BOT_TOKEN;
    NotificationService._resetForTesting();
});

describe('A44 — a pulled AtGames score reaches the score hook', () => {
    it('a new play fires the hook as source atgames, gets its rank, a lobby line and the dethrone DM', async () => {
        await pullTheBacklog(BOB, 1_000);
        const hook = hookSpy();

        plays = [...plays, { player: WYO, score: 5_000 }];
        await pull();

        const row = await (await getDatabase()).get<{ id: number }>(`SELECT id FROM score_history WHERE score = 5000`);
        expect(hook).toHaveBeenCalledTimes(1);
        expect(hook.mock.calls[0]![0]).toMatchObject({
            gameRoomId: roomId, gameName: AFM.name, username: WYO.name, score: 5_000,
            discordUserId: WYO.discordId, source: 'atgames', historyId: row!.id, tournamentId,
        });
        expect(post.mock.calls.map(c => c[0])).toMatchObject([{ rank: 1, total: 2, isNewRoomTop: true, score: 5_000 }]);
        expect(await feed('new_high_score')).toHaveLength(1);
        expect(sentDMs.map(d => d.userId)).toEqual([BOB.discordId]);
    });

    it('many new plays on one table announce the best one only, against the board as it was before the pull', async () => {
        await pullTheBacklog(BOB, 1_000);

        // Worst first: the lower play must not become "the #1 it was taken from".
        plays = [...plays, { player: ANN, score: 2_000 }, { player: WYO, score: 5_000 }];
        const result = await pull();

        expect(result.ingested).toBe(2);
        expect(post.mock.calls.map(c => c[0].score)).toEqual([5_000]);
        expect(await post.mock.calls[0]![0].resolvePreviousTopName!()).toBe(BOB.name);
        expect(sentDMs.map(d => d.userId)).toEqual([BOB.discordId]);
        expect(await feed('score_posted')).toHaveLength(1);
    });

    it('each table gets its own announcement; two rounds of one table share one', async () => {
        await pullTheBacklog();
        const now = Date.now();
        await (await getDatabase()).run(
            `UPDATE games SET scheduled_end_at = ? WHERE tournament_id = ? AND round_no = 1`,
            new Date(now - 12 * MINUTE).toISOString(), tournamentId,
        );
        await addRound(3, AFM, now - 10 * MINUTE, now + 60 * MINUTE);

        plays = [
            { player: WYO, score: 5_000, agoMs: 20 * MINUTE },  // round 1
            { player: WYO, score: 7_000 },                      // round 3, same table
            { game: TAF, player: WYO, score: 3_000 },
            { game: TAF, player: ANN, score: 4_000 },
        ];
        const result = await pull();

        expect(result.ingested).toBe(4);
        expect(post.mock.calls.map(c => [c[0].gameName, c[0].score])).toEqual([[AFM.name, 7_000], [TAF.name, 4_000]]);
    });

    it('an unlinked account is announced by its AtGames name, never its id', async () => {
        await pullTheBacklog();
        const hook = hookSpy();

        plays = [...plays, { player: ANN, score: 5_000 }];
        await pull();

        expect(hook.mock.calls[0]![0].discordUserId).toBeUndefined();
        expect(post.mock.calls[0]![0].displayName).toBe(ANN.name);
        expect((await feed('score_posted')).join()).not.toContain('atgames:');
    });
});

describe("A44 — a live event's opening scores", () => {
    it('a first pull of fresh plays announces the best per table, like any other pull', async () => {
        plays = [{ player: BOB, score: 4_000 }, { player: WYO, score: 5_000 }, { game: TAF, player: BOB, score: 1 }];
        await pull();
        expect(post.mock.calls.map(c => [c[0].gameName, c[0].score])).toEqual([[AFM.name, 5_000], [TAF.name, 1]]);
    });

    it('an old play that does not land does not make the opening score a catch-up', async () => {
        // Left the table before round 1 opened: out of every window.
        plays = [{ player: BOB, score: 4_000, agoMs: 200 * MINUTE }, { player: WYO, score: 5_000 }];
        expect((await pull()).ingested).toBe(1);
        expect(post.mock.calls.map(c => c[0].score)).toEqual([5_000]);
    });
});

describe('A44 — what a pull keeps quiet', () => {
    it('a first pull with an old play in it is a catch-up: it lands them all and announces nothing', async () => {
        const hook = hookSpy();
        await pull(); // nobody has played yet: not the first pull that brings scores

        // One old play anywhere makes the batch a backlog, its fresh plays included.
        plays = [
            { player: WYO, score: 5_000 }, { player: BOB, score: 4_000 },
            { game: TAF, player: BOB, score: 1, agoMs: ATGAMES_ANNOUNCE_MAX_AGE_MS + MINUTE },
        ];
        const result = await pull();

        expect(result.ingested).toBe(3);
        expect(result.affectedGameIds).toHaveLength(2); // the boards still refresh
        expect(hook).not.toHaveBeenCalled();
    });

    it('a play that is old when it arrives lands quietly; a newer, lower one is judged with it on the board', async () => {
        await pullTheBacklog(BOB, 1_000);

        plays = [...plays, { player: ANN, score: 9_000, agoMs: ATGAMES_ANNOUNCE_MAX_AGE_MS + 5 * MINUTE }];
        expect((await pull()).ingested).toBe(1);
        expect(post).not.toHaveBeenCalled();
        expect(sentDMs).toEqual([]);

        plays = [
            ...plays,
            { game: TAF, player: WYO, score: 50, agoMs: ATGAMES_ANNOUNCE_MAX_AGE_MS + 5 * MINUTE },
            { player: WYO, score: 5_000, agoMs: ATGAMES_ANNOUNCE_MAX_AGE_MS - 5 * MINUTE },
        ];
        expect((await pull()).ingested).toBe(2);
        expect(post.mock.calls.map(c => [c[0].score, c[0].rank])).toEqual([[5_000, 2]]);
        expect(sentDMs).toEqual([]);
    });

    it('the age limit outlasts a failed read and its retry', () => {
        expect(ATGAMES_ANNOUNCE_MAX_AGE_MS).toBeGreaterThan(ATGAMES_AUTO_PULL_BACKOFF_MS);
    });

    it('a repeat pull, and two pulls at once, announce a play once', async () => {
        await pullTheBacklog();
        const hook = hookSpy();

        plays = [...plays, { player: WYO, score: 5_000 }];
        const results = await Promise.all([pull(), pull()]);
        await pull();

        expect(results.map(r => r.ingested).sort()).toEqual([0, 1]);
        expect(hook).toHaveBeenCalledTimes(1);
    });

    it('a preview announces nothing', async () => {
        await pullTheBacklog();
        const hook = hookSpy();

        plays = [...plays, { player: WYO, score: 5_000 }];
        expect((await pull({ dryRun: true })).ingested).toBe(1);
        expect(hook).not.toHaveBeenCalled();
    });

    it('an event that is over or called off announces nothing', async () => {
        await pullTheBacklog();
        const hook = hookSpy();
        await (await getDatabase()).run('UPDATE tournaments SET is_active = 0 WHERE id = ?', tournamentId);

        plays = [...plays, { player: WYO, score: 5_000 }];
        expect((await pull()).ingested).toBe(1);
        expect(hook).not.toHaveBeenCalled();
    });

    it('a banned player and a blocked name are passed over for the next best play', async () => {
        await pullTheBacklog();
        const hook = hookSpy();
        vi.spyOn(BanService, 'isIdentityBanned')
            .mockImplementation(async (id, room) => ({ banned: id === WYO.discordId && room === roomId }) as never);

        plays = [
            ...plays,
            { player: WYO, score: 9_000 },
            { player: { account: 14, name: `x${BLOCKED_TERMS[0]}x` }, score: 8_000 },
            { player: ANN, score: 7_000 },
        ];
        expect((await pull()).ingested).toBe(3);
        expect(hook.mock.calls.map(c => c[0].username)).toEqual([ANN.name]);
    });
});

describe('A44 — an AtGames name is never matched to a person', () => {
    /** Nobody's account, but its AtGames name is Bob's iScored name. */
    const NAMESAKE = { account: 21, name: BOB.name };

    /** A score Bob posted himself, through Arcaid. */
    async function bobTypes(score: number) {
        const row = await (await getDatabase()).run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, source, submitted_by_user_id)
             VALUES (?, ?, ?, ?, ?, 'community', ?)`,
            AFM.name, roomId, BOB.name, BOB.discordId, score, BOB.discordId,
        );
        return row.lastID as number;
    }

    it("passing the namesake's #1 sends Bob no DM", async () => {
        await pullTheBacklog(NAMESAKE, 1_000);

        plays = [...plays, { player: WYO, score: 5_000 }];
        await pull();

        expect(sentDMs).toEqual([]);
        expect(await post.mock.calls[0]![0].resolvePreviousTopName!()).toBe(NAMESAKE.name);
    });

    it('the namesake passing Bob is another player passing Bob', async () => {
        await pullTheBacklog(ANN, 100);
        await bobTypes(1_000);

        plays = [...plays, { player: NAMESAKE, score: 5_000 }];
        await pull();

        expect(post.mock.calls[0]![0]).toMatchObject({ rank: 1, total: 3, isNewRoomTop: true });
        expect(sentDMs.map(d => d.userId)).toEqual([BOB.discordId]);
    });

    it('Bob passing the namesake takes #1 from somebody else', async () => {
        await pullTheBacklog(NAMESAKE, 1_000);
        const historyId = await bobTypes(5_000);
        await LobbyFeedGenerator.onScoreSubmitted({
            gameRoomId: roomId, gameName: AFM.name, username: BOB.name, score: 5_000,
            discordUserId: BOB.discordId, source: 'community', historyId,
        });
        await drainBackgroundTasks();

        expect(post.mock.calls[0]![0]).toMatchObject({ rank: 1, total: 2, isNewRoomTop: true });
        expect(post.mock.calls[0]![0].resolvePreviousTopName).toBeDefined();
        expect(sentDMs).toEqual([]);
    });

    it("a linked account with Bob's name is the account it is linked to", async () => {
        const CAT = '300000000000000022';
        const db = await getDatabase();
        await db.run(
            `INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)`,
            `atgames:${NAMESAKE.account}`, CAT,
        );
        await db.run(
            `INSERT INTO user_preferences (discord_user_id, notification_prefs) VALUES (?, ?)`,
            CAT, JSON.stringify({ rankDethroned: true }),
        );
        await pullTheBacklog(NAMESAKE, 1_000);

        plays = [...plays, { player: WYO, score: 5_000 }];
        await pull();

        expect(sentDMs.map(d => d.userId)).toEqual([CAT]);
    });

    it('a score stored before its account was linked belongs to the linked account', async () => {
        await pullTheBacklog(ANN, 1_000);
        await (await getDatabase()).run(
            `INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)`,
            `atgames:${ANN.account}`, '300000000000000013',
        );
        const standings = await getRoomTableStandings(roomId, AFM.name);
        expect(standings).toMatchObject([{ key: '300000000000000013', mappedUserId: '300000000000000013' }]);
    });

    it("the namesake earns nothing in Bob's name", async () => {
        const db = await getDatabase();
        for (let i = 0; i < 12; i++) {
            await db.run(
                `INSERT INTO community_scores (game_name, game_room_id, iscored_username, discord_user_id, score) VALUES (?, ?, ?, ?, ?)`,
                `Table ${i}`, roomId, BOB.name, BOB.discordId, 10,
            );
        }
        await pullTheBacklog(ANN, 100);
        plays = [...plays, { player: NAMESAKE, score: 5_000 }];
        await pull();

        expect(await db.all('SELECT * FROM player_achievements')).toEqual([]);
        expect(await feed('player_milestone')).toEqual([]);
        expect(await feed('new_high_score')).toHaveLength(1);
    });

    it('an unclaimed iScored score still counts as the person who owns the name', async () => {
        await (await getDatabase()).run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, source)
             VALUES (?, ?, ?, ?, 1000, 'sync')`,
            AFM.name, roomId, BOB.name.toUpperCase(), `iscored:${BOB.name}`,
        );
        expect(await getRoomTableStandings(roomId, AFM.name)).toMatchObject([{ key: BOB.discordId, mappedUserId: BOB.discordId }]);
    });
});

describe('A44 — a player who renames on AtGames', () => {
    const RENAMED = (p: Player): Player => ({ account: p.account, name: `${p.name} II` });

    async function rows() {
        return (await getDatabase()).all<Array<{ score: number }>>(
            `SELECT score FROM score_history WHERE source = 'atgames' ORDER BY id`,
        );
    }

    it.each([['linked', WYO], ['unlinked', ANN]])('%s: the stored score is not written again, in a preview either', async (_, player) => {
        plays = [{ player, score: 5_000 }];
        await pull();

        plays = [{ player: RENAMED(player), score: 5_000 }];
        const hook = hookSpy();
        expect((await pull({ dryRun: true })).duplicates).toBe(1);
        expect((await pull()).duplicates).toBe(1);
        expect(await rows()).toHaveLength(1);
        expect(hook).not.toHaveBeenCalled();

        // A better score under the new name is a new score.
        plays = [{ player: RENAMED(player), score: 6_000 }];
        expect((await pull()).ingested).toBe(1);
        expect((await rows()).map(r => r.score)).toEqual([5_000, 6_000]);
    });

    it('a score stored before the account was linked is recognised after the link and the rename', async () => {
        plays = [{ player: ANN, score: 5_000 }];
        await pull();
        await (await getDatabase()).run(
            `INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)`,
            `atgames:${ANN.account}`, '300000000000000013',
        );
        plays = [{ player: RENAMED(ANN), score: 5_000 }];
        expect((await pull()).duplicates).toBe(1);
    });

    it('a stored score that carries no account is still recognised by its name', async () => {
        plays = [{ player: ANN, score: 5_000 }];
        await pull();
        await (await getDatabase()).run(`UPDATE score_history SET discord_user_id = 'SYSTEM'`);
        expect((await pull()).duplicates).toBe(1);
    });

    it('the same score by another account is another score', async () => {
        plays = [{ player: ANN, score: 5_000 }, { player: WYO, score: 5_000 }, { player: BOB, score: 5_000 }];
        expect((await pull()).ingested).toBe(3);
    });
});
