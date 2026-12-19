import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * X37: a non-production copy holding the production bot token must not log the
 * Discord gateway in or register slash commands. The `discord-gateway` edge of
 * the X4 outbound guard covers both.
 */

const h = vi.hoisted(() => ({
    login: vi.fn(async () => 'ok'),
    restPut: vi.fn(async () => ({})),
}));

vi.mock('discord.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('discord.js')>();
    class FakeClient {
        login = h.login;
        once = vi.fn();
        on = vi.fn();
        isReady = () => false;
    }
    class FakeREST {
        setToken() { return this; }
        put = h.restPut;
    }
    return { ...actual, Client: FakeClient, REST: FakeREST };
});

import { DiscordClient } from '../discord/DiscordClient.js';
import { OUTBOUND_EDGES, isOutboundAllowed, outboundBlockedMessage } from '../utils/outboundGuard.js';

const saved = {
    env: process.env.ARCAID_ENV, allow: process.env.ARCAID_OUTBOUND_ALLOW,
    token: process.env.DISCORD_BOT_TOKEN, client: process.env.DISCORD_CLIENT_ID,
};

function setEnv(env: string | undefined, allow?: string) {
    if (env === undefined) delete process.env.ARCAID_ENV; else process.env.ARCAID_ENV = env;
    if (allow === undefined) delete process.env.ARCAID_OUTBOUND_ALLOW; else process.env.ARCAID_OUTBOUND_ALLOW = allow;
}

beforeEach(() => {
    process.env.DISCORD_BOT_TOKEN = 'test-token';
    process.env.DISCORD_CLIENT_ID = 'test-client';
    h.login.mockClear();
    h.restPut.mockClear();
});

afterEach(() => {
    setEnv(saved.env, saved.allow);
    if (saved.token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = saved.token;
    if (saved.client === undefined) delete process.env.DISCORD_CLIENT_ID; else process.env.DISCORD_CLIENT_ID = saved.client;
});

describe('the discord-gateway edge', () => {
    it('is a named edge, blocked off production, opened by name or by all', () => {
        expect(OUTBOUND_EDGES).toContain('discord-gateway');
        setEnv('development');
        expect(isOutboundAllowed('discord-gateway')).toBe(false);
        setEnv('development', 'discord-announce');
        expect(isOutboundAllowed('discord-gateway')).toBe(false);
        setEnv('development', 'discord-gateway');
        expect(isOutboundAllowed('discord-gateway')).toBe(true);
        setEnv('staging', 'all');
        expect(isOutboundAllowed('discord-gateway')).toBe(true);
        setEnv('production');
        expect(isOutboundAllowed('discord-gateway')).toBe(true);
        expect(outboundBlockedMessage('discord-gateway')).toContain('ARCAID_OUTBOUND_ALLOW=discord-gateway');
    });
});

describe('DiscordClient on a non-production copy', () => {
    it('never logs in and never registers commands', async () => {
        setEnv('development');
        const bot = new DiscordClient();
        await bot.deployCommands();
        await bot.connect();
        expect(h.login).not.toHaveBeenCalled();
        expect(h.restPut).not.toHaveBeenCalled();
        expect(bot.isReady()).toBe(false);
    });

    it('logs in and registers commands when the edge is allowed', async () => {
        setEnv('development', 'discord-gateway');
        const bot = new DiscordClient();
        await bot.deployCommands();
        await bot.connect();
        expect(h.login).toHaveBeenCalledWith('test-token');
        expect(h.restPut).toHaveBeenCalledTimes(1);
    });

    it('logs in and registers commands on production', async () => {
        setEnv('production');
        const bot = new DiscordClient();
        await bot.deployCommands();
        await bot.connect();
        expect(h.login).toHaveBeenCalledTimes(1);
        expect(h.restPut).toHaveBeenCalledTimes(1);
    });
});
