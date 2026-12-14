import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame, createTestSubmission } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { NotificationService } from '../services/NotificationService.js';
import { WebPushService } from '../services/WebPushService.js';
import { LobbyFeedGenerator } from '../services/LobbyFeedGenerator.js';
import { AutoPickSignalService } from '../services/AutoPickSignalService.js';
import { formatScorePost } from '../services/DiscordScorePostService.js';
import { resolvePick } from '../engine/pickResolution.js';
import { listscores } from '../discord/commands/listscores.js';
import { listwinners } from '../discord/commands/listwinners.js';
import { viewstats } from '../discord/commands/viewstats.js';
import { loadCalloutRooms, renderCalloutAction } from '../discord/calloutActions.js';
import { resolveUserMention } from '../utils/discord.js';
import { escapeMd, plainMd } from '../utils/runRecapText.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

/**
 * E30 - a player picks their own name, so in a Discord message it is text,
 * never formatting: no hidden link, no ping, no broken bold.
 */

const EVIL = '[free](http://bad.example) @everyone <@1> *x*';
const GUILD = '8000000000000000001';
const EVIL_ID = '810000000000000001';
const OTHER_ID = '810000000000000002';
const GAME = 'Fish *Tales*';

const safe = (text: string) => {
    expect(text).toContain(escapeMd('[free](http://bad.example)'));
    expect(text).not.toMatch(/(?<!\\)\[free/);
    expect(text).not.toContain('@everyone');
};

const savedToken = process.env.DISCORD_BOT_TOKEN;
let roomId: string;
let tournamentId: string;
beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom('esc', 'esc');
    await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', GUILD);
    tournamentId = await createTestTournament(roomId, { name: 'Weekly' });
    await (await getDatabase()).run(
        'INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', EVIL_ID, EVIL);
});
afterEach(() => {
    vi.restoreAllMocks();
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
});

describe('direct messages about another player', () => {
    async function land(id: string, name: string, score: number) {
        const row = await (await getDatabase()).run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, source, submitted_by_user_id)
             VALUES (?, ?, ?, ?, ?, 'community', ?)`, GAME, roomId, name, id, score, id);
        return row.lastID as number;
    }

    it('the dethroned and friend score messages escape the player and the game', async () => {
        const notify = vi.spyOn(NotificationService, 'notify').mockResolvedValue(true);
        await (await getDatabase()).run('INSERT INTO friendships (id, user_id, friend_user_id) VALUES (\'f\', ?, ?)', OTHER_ID, EVIL_ID);
        await (await getDatabase()).run("INSERT INTO user_mappings (iscored_username, discord_user_id) VALUES ('Pete', ?)", OTHER_ID);
        await land(OTHER_ID, 'Pete', 100);
        const historyId = await land(EVIL_ID, EVIL, 200);
        await LobbyFeedGenerator.onScoreSubmitted({
            gameRoomId: roomId, gameName: GAME, username: EVIL, score: 200,
            discordUserId: EVIL_ID, source: 'community', historyId,
        });
        await drainBackgroundTasks();
        const sent = notify.mock.calls.map(c => c[0]);
        expect(sent.map(s => s.type).sort()).toEqual(['friendScore', 'rankDethroned']);
        for (const { message } of sent) {
            safe(message);
            expect(message).toContain(escapeMd(GAME));
        }
    });

    it('a web push body made from such a message reads as plain text', async () => {
        process.env.DISCORD_BOT_TOKEN = 'test-token';
        const push = vi.spyOn(WebPushService, 'sendToUser').mockResolvedValue(undefined as never);
        await NotificationService.mergePrefs(`google:${OTHER_ID}`, { rankDethroned: true, webPush: true });
        await NotificationService.notify({
            userId: `google:${OTHER_ID}`, type: 'rankDethroned',
            message: `You lost **${escapeMd(GAME)}** to ${escapeMd(EVIL)}. Use \`/pick-game\`.\nhttps://arcaid.app`,
        });
        await drainBackgroundTasks();
        expect(push.mock.calls[0]![1].body).toBe(`You lost ${GAME} to ${EVIL}. Use /pick-game.`);
    });

    it('plainMd undoes escapeMd', () => {
        for (const name of [EVIL, 'a**b', 'back\\slash', '`tick`', 'under_score_', 'plain']) {
            expect(plainMd(`**${escapeMd(name)}**`)).toBe(name);
        }
    });
});

describe('channel posts', () => {
    it('the score post', () => {
        const text = formatScorePost({ displayName: EVIL, score: 1, gameName: GAME, rank: 1, previousTopName: EVIL });
        safe(text);
        expect(text.match(/\\\[free/g)).toHaveLength(2);
    });

    it('a player named instead of mentioned', async () => {
        safe((await resolveUserMention('google:1', EVIL)).text);
    });

    it("a hand-off line, and the credit for other players' queues", async () => {
        const { narrative } = await resolvePick({
            tournamentId, places: [{ playerId: EVIL_ID, iscoredUsername: EVIL }],
            nextQueuedFor: async () => ({ id: 'g', name: GAME }) as never,
            labelFor: async () => EVIL, isRoomMember: async () => true,
            startPlaceIndex: 0, dynastyBlockedWinner: true,
        });
        safe(narrative.join(' '));
        safe(await AutoPickSignalService.queueCredit([{ userId: EVIL_ID }] as never));
    });
});

describe('replies that list players', () => {
    async function reply(command: typeof listscores, strings: Record<string, string> = {}) {
        const out: string[] = [];
        const push = async (p: unknown) => { out.push(JSON.stringify(p)); };
        await command.execute({
            user: { id: `82000000000000000${Math.floor(Math.random() * 10)}`, displayName: 'Asker' }, guildId: GUILD, ephemeral: true,
            options: { getUser: () => null, getInteger: () => null, getString: (n: string) => strings[n] ?? null },
            deferReply: async () => {}, reply: push, editReply: push, followUp: push,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        return JSON.parse(out[0]!);
    }

    it('/list-scores, /list-winners, /view-stats and the chat answer for leaders', async () => {
        const active = await createTestGame(tournamentId, { name: 'Open Table', status: 'ACTIVE' });
        const done = await createTestGame(tournamentId, { name: 'Done Table', status: 'COMPLETED', endDate: new Date().toISOString() });
        for (const gameId of [active, done]) await createTestSubmission(gameId, { username: EVIL, score: 500 });

        safe((await reply(listscores)).embeds[0].description);
        safe((await reply(listwinners)).embeds[0].description);
        const stats = (await reply(viewstats, { 'game-name': 'Done Table' })).embeds[0];
        safe(stats.fields.find((f: { name: string }) => f.name === 'Record Holder').value);
        safe((await renderCalloutAction('leaders', { roomIds: [roomId], legacyEnv: false, notMemberOf: [] }, await loadCalloutRooms([roomId])))!);
    });
});
