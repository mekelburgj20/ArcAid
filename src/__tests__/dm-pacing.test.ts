import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * E26 — Discord DM pacing. At 03:00 UTC about twenty "tournament starting" DMs
 * went out at once; Discord refused some with 40003 ("You are opening direct
 * messages too fast") and they were lost. `sendDirectMessage` now queues every
 * DM, paces channel opens and sends, remembers each player's DM channel, and
 * retries a "too fast" refusal. Discord's REST client is faked; the clock is
 * fake too, so the waits cost nothing.
 */

const rest = vi.hoisted(() => ({
    post: vi.fn(),
}));
vi.mock('discord.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('discord.js')>();
    class REST {
        constructor(_opts?: unknown) {}
        setToken() { return this; }
        post = rest.post;
    }
    return { ...actual, REST };
});

const nudge = vi.hoisted(() => ({ clear: vi.fn(async () => {}), record: vi.fn(async () => {}) }));
vi.mock('../services/DmNudgeService.js', () => ({ DmNudgeService: nudge }));

const logs = vi.hoisted(() => ({ warn: [] as string[], error: [] as string[], info: [] as string[] }));
vi.mock('../utils/logger.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/logger.js')>();
    return {
        ...actual,
        logWarn: (msg: string) => { logs.warn.push(msg); },
        logError: (msg: string) => { logs.error.push(msg); },
        logInfo: (msg: string) => { logs.info.push(msg); },
    };
});

const { sendDirectMessage, _resetDmStateForTests } = await import('../utils/discord.js');
const { DM_PACING, dmRetryDelayMs, isDmSlowDown } = await import('../utils/dmPacing.js');

const OPEN_ROUTE = '/users/@me/channels';
const channelOf = (userId: string) => `dm-${userId}`;

/** Every REST call, in order, with the fake clock's time. */
let calls: Array<{ at: number; route: string; body: any }>;
/** Per message route: refusals to throw before it succeeds. */
let refusals: Map<string, unknown[]>;

function discordError(code: number, message: string, extra: Record<string, unknown> = {}) {
    return Object.assign(new Error(message), { code, status: 400, rawError: { code, message, ...extra } });
}

const opens = () => calls.filter(c => c.route === OPEN_ROUTE);
const messages = () => calls.filter(c => c.route !== OPEN_ROUTE);

const savedEnv = { ARCAID_ENV: process.env.ARCAID_ENV, DISCORD_BOT_TOKEN: process.env.DISCORD_BOT_TOKEN };
let t0: number;

beforeEach(() => {
    vi.useFakeTimers();
    t0 = Date.now();
    process.env.ARCAID_ENV = 'production';
    process.env.DISCORD_BOT_TOKEN = 'test-token';
    _resetDmStateForTests();
    calls = [];
    refusals = new Map();
    logs.warn.length = 0; logs.error.length = 0; logs.info.length = 0;
    nudge.clear.mockClear(); nudge.record.mockClear();
    rest.post.mockReset().mockImplementation(async (route: string, opts?: { body?: any }) => {
        calls.push({ at: Date.now() - t0, route, body: opts?.body });
        if (route === OPEN_ROUTE) return { id: channelOf(opts!.body.recipient_id) };
        const queued = refusals.get(route);
        if (queued && queued.length > 0) throw queued.shift();
        return { id: `msg-${calls.length}` };
    });
});

afterEach(async () => {
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
});

/** Run the fake clock until every promise given has settled. */
async function settle<T>(promises: Array<Promise<T>>): Promise<T[]> {
    const all = Promise.all(promises);
    await vi.runAllTimersAsync();
    return all;
}

describe('a burst of DMs', () => {
    it('goes out in the order asked, opening each player\'s channel once', async () => {
        const users = ['100000000000000001', '100000000000000002', '100000000000000003'];
        const sends: Array<Promise<boolean>> = [];
        const expected: Array<{ to: string; text: string }> = [];
        for (let i = 0; i < 4; i++) {
            for (const u of users) {
                sends.push(sendDirectMessage(u, `message ${i} for ${u}`, { type: 'tournamentStarting' }));
                expected.push({ to: u, text: `message ${i} for ${u}` });
            }
        }

        expect(await settle(sends)).toEqual(sends.map(() => true));
        expect(opens().map(c => c.body.recipient_id)).toEqual(users);
        expect(messages().map(c => ({ to: c.route.split('/')[2]!.slice(3), text: c.body.content }))).toEqual(expected);
        expect(logs.error).toEqual([]);
    });

    it('spreads channel opens out after the burst allowance, one a second', async () => {
        const users = Array.from({ length: 6 }, (_, i) => `2000000000000000${String(i).padStart(2, '0')}`);
        expect(await settle(users.map(u => sendDirectMessage(u, 'starting soon')))).toEqual(users.map(() => true));

        const at = opens().map(c => c.at);
        expect(at.slice(0, DM_PACING.openBurst)).toEqual([0, 0, 0]);
        for (let i = DM_PACING.openBurst; i < at.length; i++) {
            expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(DM_PACING.openIntervalMs);
        }
        // Messages to already-open channels are paced too, but more lightly.
        const sentAt = messages().map(c => c.at);
        expect(sentAt).toEqual([...sentAt].sort((a, b) => a - b));
    });

    it('a second DM to the same player reuses the channel, also on a later call', async () => {
        const u = '300000000000000001';
        expect(await settle([sendDirectMessage(u, 'one'), sendDirectMessage(u, 'two')])).toEqual([true, true]);
        expect(await settle([sendDirectMessage(u, 'three')])).toEqual([true]);
        expect(opens()).toHaveLength(1);
        expect(messages().map(c => c.body.content)).toEqual(['one', 'two', 'three']);
    });
});

describe('Discord says too fast (40003)', () => {
    it('waits, retries and delivers; the player\'s next DM still follows it', async () => {
        const u = '400000000000000001';
        refusals.set(`/channels/${channelOf(u)}/messages`, [discordError(40003, 'You are opening direct messages too fast.')]);

        const first = sendDirectMessage(u, 'first', { type: 'tournamentStarting' });
        const second = sendDirectMessage(u, 'second', { type: 'tournamentStarting' });
        expect(await settle([first, second])).toEqual([true, true]);

        const msgs = messages();
        expect(msgs.map(c => c.body.content)).toEqual(['first', 'first', 'second']);
        expect(msgs[1]!.at - msgs[0]!.at).toBeGreaterThanOrEqual(DM_PACING.retryBackoffMs[0]!);
        expect(logs.warn.some(w => w.includes('40003') && w.includes('retry 1 of 3'))).toBe(true);
        expect(logs.error).toEqual([]);
        expect(nudge.record).not.toHaveBeenCalled();
    });

    it('a refused channel open is retried too', async () => {
        const u = '400000000000000002';
        let refused = false;
        rest.post.mockImplementation(async (route: string, opts?: { body?: any }) => {
            calls.push({ at: Date.now() - t0, route, body: opts?.body });
            if (route === OPEN_ROUTE && !refused) { refused = true; throw discordError(40003, 'too fast'); }
            return route === OPEN_ROUTE ? { id: channelOf(u) } : { id: 'msg' };
        });
        expect(await settle([sendDirectMessage(u, 'hello')])).toEqual([true]);
        expect(opens()).toHaveLength(2);
        expect(messages()).toHaveLength(1);
    });

    it('gives up after three retries and logs it', async () => {
        const u = '400000000000000003';
        refusals.set(`/channels/${channelOf(u)}/messages`, Array.from({ length: 10 }, () => discordError(40003, 'too fast')));
        expect(await settle([sendDirectMessage(u, 'hello')])).toEqual([false]);
        expect(messages()).toHaveLength(1 + DM_PACING.retryBackoffMs.length);
        expect(logs.error.some(e => e.includes(u))).toBe(true);
        expect(nudge.record).not.toHaveBeenCalled(); // a slow-down is no reason to tell the player to fix their settings
    });

    it('a caller waits at most callerWaitMs; the DM still goes, and says so', async () => {
        const u = '400000000000000004';
        // 5 s + 10 s + 20 s of backoff: longer than a caller waits.
        refusals.set(`/channels/${channelOf(u)}/messages`, [1, 2, 3].map(() => discordError(40003, 'too fast')));
        const result = sendDirectMessage(u, 'late but sent');
        await vi.advanceTimersByTimeAsync(DM_PACING.callerWaitMs);
        expect(await result).toBe(false);
        expect(logs.info.some(l => l.includes(u))).toBe(false);

        await vi.runAllTimersAsync();
        expect(messages()).toHaveLength(4);
        expect(logs.info.some(l => l.includes(u) && l.includes('after its caller stopped waiting'))).toBe(true);
    });
});

describe('permanent refusals', () => {
    it('50007 is not retried, raises the nudge, and the next DM opens the channel afresh', async () => {
        const u = '500000000000000001';
        refusals.set(`/channels/${channelOf(u)}/messages`, [discordError(50007, 'Cannot send messages to this user')]);
        expect(await settle([sendDirectMessage(u, 'hello', { type: 'tournamentWin' })])).toEqual([false]);
        expect(messages()).toHaveLength(1);
        expect(logs.warn).toEqual([]);
        expect(nudge.record).toHaveBeenCalledWith(u, 'send_failed', 'tournamentWin');

        expect(await settle([sendDirectMessage(u, 'again')])).toEqual([true]);
        expect(opens()).toHaveLength(2);
    });

    it('a transport error is not retried either', async () => {
        const u = '500000000000000002';
        refusals.set(`/channels/${channelOf(u)}/messages`, [new Error('ECONNRESET')]);
        expect(await settle([sendDirectMessage(u, 'hello')])).toEqual([false]);
        expect(messages()).toHaveLength(1);
        expect(nudge.record).not.toHaveBeenCalled();
    });
});

describe('the X4 outbound guard', () => {
    it('still blocks a DM on a non-production copy before anything is queued', async () => {
        process.env.ARCAID_ENV = 'development';
        expect(await sendDirectMessage('600000000000000001', 'hi', { type: 'turnToPick' })).toBe(false);
        expect(rest.post).not.toHaveBeenCalled();
        expect(logs.warn).toEqual(['[outbound] blocked discord-dm (ARCAID_ENV=development): DM (turnToPick)']);
    });
});

describe('dmRetryDelayMs', () => {
    it('retries only slow-down refusals, with the backoff steps, honouring a longer retry-after', () => {
        expect(isDmSlowDown(discordError(40003, 'too fast'))).toBe(true);
        expect(isDmSlowDown({ status: 429 })).toBe(true);
        expect(isDmSlowDown({ retryAfter: 1200, timeToReset: 1200 })).toBe(true);
        expect(isDmSlowDown(discordError(50007, 'no'))).toBe(false);
        expect(isDmSlowDown(discordError(50013, 'no'))).toBe(false);
        expect(isDmSlowDown(new Error('ECONNRESET'))).toBe(false);

        expect(dmRetryDelayMs(discordError(40003, 'x'), 0)).toBe(5_000);
        expect(dmRetryDelayMs(discordError(40003, 'x'), 1)).toBe(10_000);
        expect(dmRetryDelayMs(discordError(40003, 'x'), 2)).toBe(20_000);
        expect(dmRetryDelayMs(discordError(40003, 'x'), 3)).toBeNull();
        expect(dmRetryDelayMs(discordError(40003, 'x', { retry_after: 12.5 }), 0)).toBe(12_500);
        expect(dmRetryDelayMs(discordError(40003, 'x', { retry_after: 600 }), 0)).toBe(DM_PACING.retryAfterCapMs);
        expect(dmRetryDelayMs(discordError(50007, 'x'), 0)).toBeNull();
    });
});
