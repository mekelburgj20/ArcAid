import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

/**
 * X4 — `ARCAID_ENV` outbound guards (docs/infrastructure-improvement-plan.md §6).
 *
 * A copy of Arcaid that is not production (a laptop holding the repo `.env`
 * with production's Discord token and iScored login; a staging server on a
 * copy of prod's database) must reach nobody: no channel post, no DM, no
 * browser push, no iScored write or login, no AtGames sign-in. Each edge is
 * driven here twice, with its transport mocked: blocked on `development`,
 * sent on `production`. Nothing here reaches a real service.
 */

const discordRest = vi.hoisted(() => ({
    post: vi.fn(async (route: string) => (route.includes('/users/@me/channels') ? { id: 'dm-channel' } : { id: 'msg-1', poll: { answers: [] } })),
    patch: vi.fn(async () => ({})),
    get: vi.fn(async () => ({ type: 0 })),
}));
vi.mock('discord.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('discord.js')>();
    class REST {
        constructor(_opts?: unknown) {}
        setToken() { return this; }
        post = discordRest.post;
        patch = discordRest.patch;
        get = discordRest.get;
    }
    return { ...actual, REST };
});

const pushSend = vi.hoisted(() => vi.fn(async () => ({ statusCode: 201, body: '', headers: {} })));
vi.mock('web-push', () => ({ default: { sendNotification: pushSend } }));

const axiosPost = vi.hoisted(() => vi.fn());
vi.mock('axios', async (importOriginal) => {
    const actual = await importOriginal<typeof import('axios')>();
    return { ...actual, default: { ...actual.default, post: axiosPost } };
});

const creds = vi.hoisted(() => ({
    value: {
        username: 'iscored-user', password: 'pw', publicUrl: 'https://www.iscored.info/testroom',
        gameroomName: 'testroom', source: 'room' as const,
    },
}));
vi.mock('../utils/iscoredCreds.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/iscoredCreds.js')>();
    return { ...actual, getIScoredCredsForRoom: async () => creds.value };
});

const warns = vi.hoisted(() => [] as string[]);
vi.mock('../utils/logger.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/logger.js')>();
    return { ...actual, logWarn: (msg: string, ...rest: unknown[]) => { warns.push(msg); actual.logWarn(msg, ...rest); } };
});

const {
    arcaidEnv, isOutboundAllowed, outboundAllowed, outboundAllowList, OutboundBlockedError, PROCESS_ONLY_ENV_KEYS,
} = await import('../utils/outboundGuard.js');
const { sendChannelEmbed, sendChannelMessage, sendDirectMessage, closeChannelEmbed, _resetChannelTypeCacheForTests } =
    await import('../utils/discord.js');
const { postPoll, expirePoll, editMessageContent } = await import('../utils/discordPolls.js');
const { WebPushService } = await import('../services/WebPushService.js');
const { syncScoreToIScored } = await import('../services/IScoredSubmitSync.js');
const { IScoredApiClient } = await import('../engine/IScoredApiClient.js');
const { IScoredSessionRegistry } = await import('../engine/IScoredSessionRegistry.js');
const { AtGamesPrivateClient, AtGamesAuthError, AtGamesBlockedError, clearAtGamesSessions } =
    await import('../services/AtGamesPrivateClient.js');
const { getVersionInfo } = await import('../utils/version.js');
const { loadSettingsToEnv } = await import('../utils/secretsMigration.js');
const { SettingsService } = await import('../services/SettingsService.js');
const { EmbedBuilder } = await import('discord.js');

const fetchMock = vi.fn(async () => new Response(JSON.stringify({ gameName: 'G', GameID: '1', scores: [] }), { status: 200 }));

const savedEnv = { ARCAID_ENV: process.env.ARCAID_ENV, ARCAID_OUTBOUND_ALLOW: process.env.ARCAID_OUTBOUND_ALLOW };

function setEnv(env: string | undefined, allow?: string) {
    if (env === undefined) delete process.env.ARCAID_ENV; else process.env.ARCAID_ENV = env;
    if (allow === undefined) delete process.env.ARCAID_OUTBOUND_ALLOW; else process.env.ARCAID_OUTBOUND_ALLOW = allow;
}

/** A fake Playwright client: records what was asked of it, opens nothing. */
function fakeIScoredClient() {
    const calls: string[] = [];
    const client = {
        connect: vi.fn(async () => { calls.push('connect'); }),
        disconnect: vi.fn(async () => { calls.push('disconnect'); }),
        submitScore: vi.fn(async () => { calls.push('submitScore'); }),
    };
    return { client, calls };
}

beforeEach(async () => {
    await setupTestDb();
    process.env.DISCORD_BOT_TOKEN = 'test-token';
    discordRest.post.mockClear();
    discordRest.patch.mockClear();
    discordRest.get.mockClear();
    pushSend.mockClear();
    axiosPost.mockReset();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    warns.length = 0;
    _resetChannelTypeCacheForTests();
    clearAtGamesSessions();
});

afterEach(async () => {
    await drainBackgroundTasks();
    setEnv(savedEnv.ARCAID_ENV, savedEnv.ARCAID_OUTBOUND_ALLOW);
    IScoredSessionRegistry.getInstance().setClientFactoryForTests(null);
    vi.unstubAllGlobals();
});

describe('which copy of Arcaid this is', () => {
    it('is "test" under vitest when ARCAID_ENV is unset, and every edge stays open', () => {
        setEnv(undefined);
        expect(arcaidEnv()).toBe('test');
        expect(isOutboundAllowed('discord-announce')).toBe(true);
        expect(isOutboundAllowed('atgames')).toBe(true);
    });

    it('reads ARCAID_ENV trimmed and case-blind; only "production" is production', () => {
        setEnv('  Production ');
        expect(arcaidEnv()).toBe('production');
        expect(isOutboundAllowed('discord-dm')).toBe(true);
        for (const env of ['staging', 'development', 'prod', 'test']) {
            setEnv(env);
            expect(arcaidEnv()).toBe(env);
            expect(isOutboundAllowed('discord-dm')).toBe(false);
        }
    });

    it('ARCAID_OUTBOUND_ALLOW lets named edges (or all) through on a non-production copy', () => {
        setEnv('staging', 'discord-announce, Discord-DM,nonsense');
        expect([...outboundAllowList()].sort()).toEqual(['discord-announce', 'discord-dm']);
        expect(isOutboundAllowed('discord-announce')).toBe(true);
        expect(isOutboundAllowed('discord-dm')).toBe(true);
        expect(isOutboundAllowed('web-push')).toBe(false);
        setEnv('staging', 'all');
        expect(isOutboundAllowed('iscored-session')).toBe(true);
        expect(isOutboundAllowed('atgames')).toBe(true);
    });

    it('a blocked edge writes one log line naming the edge and the summary', () => {
        setEnv('development');
        expect(outboundAllowed('web-push', 'push (arcaid-turnToPick)')).toBe(false);
        expect(warns).toEqual(['[outbound] blocked web-push (ARCAID_ENV=development): push (arcaid-turnToPick)']);
        setEnv('production');
        expect(outboundAllowed('web-push', 'push')).toBe(true);
        expect(warns).toHaveLength(1);
    });

    it('/api/version reports it', () => {
        setEnv('staging');
        expect(getVersionInfo().env).toBe('staging');
        setEnv('production');
        expect(getVersionInfo().env).toBe('production');
    });
});

describe('the settings table can never declare a copy production', () => {
    it('loadSettingsToEnv skips ARCAID_ENV / ARCAID_OUTBOUND_ALLOW rows', async () => {
        setEnv('staging');
        const db = await getDatabase();
        await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('ARCAID_ENV', 'production')`);
        await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('ARCAID_OUTBOUND_ALLOW', 'all')`);
        await loadSettingsToEnv(db);
        expect(process.env.ARCAID_ENV).toBe('staging');
        expect(process.env.ARCAID_OUTBOUND_ALLOW).toBeUndefined();
        expect([...PROCESS_ONLY_ENV_KEYS].sort()).toEqual(['ARCAID_ENV', 'ARCAID_OUTBOUND_ALLOW']);
    });

    it('SettingsService.saveMany neither stores nor applies them', async () => {
        setEnv('staging');
        await SettingsService.saveMany({ ARCAID_ENV: 'production', ARCAID_OUTBOUND_ALLOW: 'all' });
        expect(process.env.ARCAID_ENV).toBe('staging');
        expect(process.env.ARCAID_OUTBOUND_ALLOW).toBeUndefined();
        expect(await SettingsService.get('ARCAID_ENV')).toBeNull();
    });
});

describe('discord-announce', () => {
    it('blocks channel embeds, messages, edits and polls on a non-production copy', async () => {
        setEnv('development');
        expect(await sendChannelEmbed('C1', new EmbedBuilder().setTitle('Now Active'))).toBeUndefined();
        expect(await sendChannelMessage('C1', 'hello')).toBeUndefined();
        expect(await closeChannelEmbed('C1', 'M1', new EmbedBuilder().setTitle('Done'))).toBe(false);
        const poll = await postPoll({ channelId: 'C1', content: 'x', question: 'Pick?', answers: ['A', 'B'], durationHours: 24 });
        expect(poll.ok).toBe(false);
        expect((await expirePoll('C1', 'M1')).ok).toBe(false);
        expect((await editMessageContent('C1', 'M1', 'x')).ok).toBe(false);
        expect(discordRest.post).not.toHaveBeenCalled();
        expect(discordRest.patch).not.toHaveBeenCalled();
        expect(warns.filter(w => w.includes('blocked discord-announce'))).toHaveLength(6);
        // No "could not post" problem row for a send that was never attempted.
        await drainBackgroundTasks();
        const db = await getDatabase();
        const rows = await db.get(`SELECT COUNT(*) AS c FROM activity_log`);
        expect(rows.c).toBe(0);
    });

    it('sends them on production', async () => {
        setEnv('production');
        expect(await sendChannelEmbed('C1', new EmbedBuilder().setTitle('Now Active'))).toEqual({ threadId: null, messageId: 'msg-1' });
        expect(await sendChannelMessage('C1', 'hello')).toEqual({ threadId: null, messageId: 'msg-1' });
        expect(await closeChannelEmbed('C1', 'M1', new EmbedBuilder().setTitle('Done'))).toBe(true);
        expect((await postPoll({ channelId: 'C1', content: 'x', question: 'Pick?', answers: ['A'], durationHours: 24 })).ok).toBe(true);
        expect((await expirePoll('C1', 'M1')).ok).toBe(true);
        expect((await editMessageContent('C1', 'M1', 'x')).ok).toBe(true);
        expect(discordRest.post).toHaveBeenCalledTimes(4);
        expect(discordRest.patch).toHaveBeenCalledTimes(2);
        expect(warns.filter(w => w.includes('[outbound]'))).toHaveLength(0);
    });

    it('a staging copy allowed discord-announce posts, but still DMs nobody', async () => {
        setEnv('staging', 'discord-announce');
        expect(await sendChannelMessage('C1', 'hello')).toEqual({ threadId: null, messageId: 'msg-1' });
        expect(await sendDirectMessage('100000000000000001', 'hi')).toBe(false);
        expect(discordRest.post).toHaveBeenCalledTimes(1);
    });
});

describe('discord-dm', () => {
    it('sends no DM on a non-production copy, and records no "cannot DM" nudge', async () => {
        setEnv('development');
        expect(await sendDirectMessage('100000000000000001', 'secret text', { type: 'turnToPick' })).toBe(false);
        expect(discordRest.post).not.toHaveBeenCalled();
        expect(warns).toEqual(['[outbound] blocked discord-dm (ARCAID_ENV=development): DM (turnToPick)']);
        expect(warns.join(' ')).not.toContain('secret text');
        await drainBackgroundTasks();
        const db = await getDatabase();
        const nudged = await db.get(
            `SELECT COUNT(*) AS c FROM user_preferences WHERE discord_user_id = ? AND notification_prefs LIKE '%_dmNudge%'`,
            '100000000000000001',
        );
        expect(nudged.c).toBe(0);
    });

    it('sends it on production', async () => {
        setEnv('production');
        expect(await sendDirectMessage('100000000000000001', 'hi')).toBe(true);
        expect(discordRest.post).toHaveBeenCalledTimes(2); // open the DM channel, then the message
    });
});

describe('web-push', () => {
    async function seed(userId: string) {
        const db = await getDatabase();
        await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('WEB_PUSH_VAPID_PUBLIC_KEY', 'test-public-key')`);
        await db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('WEB_PUSH_VAPID_PRIVATE_KEY', 'test-private-key')`);
        await db.run(
            `INSERT INTO push_subscriptions (discord_user_id, endpoint, p256dh, auth) VALUES (?, ?, 'k', 'a')`,
            userId, `https://push.example/${userId}`,
        );
        WebPushService._resetForTesting();
    }

    it('pushes to no browser on a non-production copy', async () => {
        setEnv('staging');
        await seed('100000000000000002');
        expect(await WebPushService.sendToUser('100000000000000002', { title: 'Your turn', body: 'b', tag: 'arcaid-turnToPick' })).toBe(0);
        expect(pushSend).not.toHaveBeenCalled();
        expect(warns).toEqual(['[outbound] blocked web-push (ARCAID_ENV=staging): push (arcaid-turnToPick)']);
    });

    it('pushes on production', async () => {
        setEnv('production');
        await seed('100000000000000003');
        expect(await WebPushService.sendToUser('100000000000000003', { title: 'Your turn', body: 'b' })).toBe(1);
        expect(pushSend).toHaveBeenCalledTimes(1);
    });
});

describe('iscored-submit', () => {
    async function activeLinkedGame() {
        const roomId = await createTestRoom('x4-room');
        const tournamentId = await createTestTournament(roomId);
        const gameId = await createTestGame(tournamentId, { name: 'Medieval Madness' });
        const db = await getDatabase();
        await db.run(`UPDATE games SET iscored_id = 'isc-1', game_room_id = ? WHERE id = ?`, roomId, gameId);
        return { roomId, gameId };
    }

    it('mirrors no score to iScored on a non-production copy (and never throws)', async () => {
        setEnv('development');
        const { roomId, gameId } = await activeLinkedGame();
        await expect(syncScoreToIScored({ roomId, gameName: 'Medieval Madness', username: 'Alice', score: 1000, gameId })).resolves.toBeUndefined();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(warns).toEqual([`[outbound] blocked iscored-submit (ARCAID_ENV=development): score for "Medieval Madness" in room ${roomId}`]);
        expect(warns.join(' ')).not.toContain('Alice');
    });

    it('mirrors it on production', async () => {
        setEnv('production');
        const { roomId, gameId } = await activeLinkedGame();
        await syncScoreToIScored({ roomId, gameName: 'Medieval Madness', username: 'Alice', score: 1000, gameId });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain('/testroom/isc-1/submitScore');
    });

    it('IScoredApiClient refuses every write on a non-production copy, reads stay open', async () => {
        setEnv('staging');
        const api = new IScoredApiClient({ gameroomName: 'testroom' });
        await expect(api.submitScore('isc-1', 'Alice', 5)).rejects.toBeInstanceOf(OutboundBlockedError);
        await expect(api.createEvent('E')).rejects.toBeInstanceOf(OutboundBlockedError);
        await expect(api.startEvent('1')).rejects.toBeInstanceOf(OutboundBlockedError);
        await expect(api.stopEvent('1')).rejects.toBeInstanceOf(OutboundBlockedError);
        expect(fetchMock).not.toHaveBeenCalled();
        await api.getGameScores('isc-1');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('iscored-session', () => {
    it('opens no Playwright session on a non-production copy: a failed login to its caller', async () => {
        setEnv('development');
        const fake = fakeIScoredClient();
        IScoredSessionRegistry.getInstance().setClientFactoryForTests(() => fake.client as never);
        const fn = vi.fn(async () => 'done');
        await expect(IScoredSessionRegistry.getInstance().withSession(creds.value, fn)).rejects.toBeInstanceOf(OutboundBlockedError);
        expect(fn).not.toHaveBeenCalled();
        expect(fake.calls).toEqual([]);
        expect(warns).toEqual(['[outbound] blocked iscored-session (ARCAID_ENV=development): session for testroom (room)']);
    });

    it('opens it on production', async () => {
        setEnv('production');
        const fake = fakeIScoredClient();
        IScoredSessionRegistry.getInstance().setClientFactoryForTests(() => fake.client as never);
        expect(await IScoredSessionRegistry.getInstance().withSession(creds.value, async () => 'done')).toBe('done');
        expect(fake.calls).toEqual(['connect']);
        await IScoredSessionRegistry.getInstance().shutdown();
    });
});

describe('atgames', () => {
    const atCreds = { email: 'host@example.com', password: 'pw', deviceFp: 'fp-1' };

    it('never signs in on a non-production copy: an AtGamesAuthError every caller handles', async () => {
        setEnv('staging');
        const client = new AtGamesPrivateClient(atCreds);
        const err = await client.ensureSession().catch(e => e);
        expect(err).toBeInstanceOf(AtGamesBlockedError);
        expect(err).toBeInstanceOf(AtGamesAuthError);
        expect(err.message).toContain('ARCAID_ENV=staging');
        await expect(client.createPrivateTournament({ name: 'T', startDate: 'a', endDate: 'b', gameIds: [1] })).rejects.toBeInstanceOf(AtGamesBlockedError);
        await expect(client.joinPrivateTournament('CODE')).rejects.toBeInstanceOf(AtGamesBlockedError);
        await expect(client.listPrivateTournaments()).rejects.toBeInstanceOf(AtGamesBlockedError);
        expect(axiosPost).not.toHaveBeenCalled();
        expect(warns.join(' ')).not.toContain('host@example.com');
    });

    it('signs in on production', async () => {
        setEnv('production');
        const payload = Buffer.from(JSON.stringify({ id: 7, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
        axiosPost.mockResolvedValue({ data: { account: { token: `h.${payload}.s` } }, headers: {} });
        const session = await new AtGamesPrivateClient(atCreds).ensureSession();
        expect(session.token).toBe(`h.${payload}.s`);
        expect(axiosPost).toHaveBeenCalledTimes(1);
    });
});
