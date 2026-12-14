import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { EmbedBuilder } from 'discord.js';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { RoomGameTagsService } from '../services/RoomGameTagsService.js';
import { buildGameAutocompleteChoices } from '../discord/gameAutocomplete.js';
import { catalogueSnapshot, roomTagSnapshot, snapshotCount, MAX_SNAPSHOTS } from '../discord/autocompleteSnapshot.js';
import { viewstats } from '../discord/commands/viewstats.js';
import { activategame } from '../discord/commands/activategame.js';
import { listscores, splitEmbeds } from '../discord/commands/listscores.js';

vi.mock('../utils/logger.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/logger.js')>();
    return { ...actual, logWarn: vi.fn(), logError: vi.fn() };
});
import { logWarn, logError } from '../utils/logger.js';

/**
 * E2 — autocompletes answer inside Discord's 3 seconds, a late answer is a
 * WARN, and `/list-scores` works past 10 active games.
 */

const GUILD = '5000000000000000001';

async function seedCatalogue(name: string, opts: { type?: string; platforms?: string[]; year?: number } = {}) {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, platforms, features, status, year) VALUES (?, ?, ?, ?, '[]', 'approved', ?)`,
        id, name, opts.type ?? 'pinball', JSON.stringify(opts.platforms ?? ['vpx']), opts.year ?? null,
    );
    return id;
}

/** Counts the whole-catalogue reads the autocompletes used to make per keystroke. */
async function countCatalogueReads() {
    const db = await getDatabase();
    const spy = vi.spyOn(db, 'all');
    return () => spy.mock.calls.filter(c => /FROM global_games WHERE status = 'approved'/.test(String(c[0]))).length;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function typed(command: any, focused: string, value: string, strings: Record<string, string> = {}): Promise<string[]> {
    let names: string[] = [];
    await command.autocomplete({
        guildId: GUILD, user: { id: 'typist' },
        options: {
            getFocused: (full?: boolean) => (full ? { name: focused, value } : value),
            getString: (n: string) => strings[n] ?? null,
        },
        respond: async (c: Array<{ name: string }>) => { names = c.map(x => x.name); },
    });
    return names;
}

const savedGuild = process.env.DISCORD_GUILD_ID;
beforeEach(async () => {
    await setupTestDb();
    delete process.env.DISCORD_GUILD_ID;
    vi.mocked(logWarn).mockClear();
    vi.mocked(logError).mockClear();
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (savedGuild === undefined) delete process.env.DISCORD_GUILD_ID;
    else process.env.DISCORD_GUILD_ID = savedGuild;
});

describe('autocomplete snapshot', () => {
    it('several keystrokes across the catalogue commands read the catalogue once, and still filter on what is typed', async () => {
        const roomId = await createTestRoom('snap-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', GUILD);
        await seedCatalogue('Medieval Madness');
        await seedCatalogue('Tales of the Arabian Nights');
        const reads = await countCatalogueReads();

        expect(await typed(viewstats, 'game-name', 'med')).toEqual(['Medieval Madness']);
        expect(await typed(viewstats, 'game-name', 'tales')).toEqual(['Tales of the Arabian Nights']);
        expect(await typed(activategame, 'game_name', 'MAD')).toEqual(['Medieval Madness']);
        expect((await buildGameAutocompleteChoices(null, 'arab')).map(c => c.name)).toEqual(['Tales of the Arabian Nights']);
        expect(reads()).toBe(1);
    });

    it('overlapping keystrokes share one load', async () => {
        await seedCatalogue('Medieval Madness');
        const reads = await countCatalogueReads();
        await Promise.all(['m', 'me', 'med'].map(q => buildGameAutocompleteChoices(null, q)));
        expect(reads()).toBe(1);
    });

    it('a failed load is not kept: the next keystroke tries again', async () => {
        await seedCatalogue('Medieval Madness');
        const db = await getDatabase();
        vi.spyOn(db, 'all').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
        await expect(catalogueSnapshot()).rejects.toThrow('SQLITE_BUSY');
        expect((await catalogueSnapshot()).map(n => n.name)).toEqual(['Medieval Madness']);
    });

    it('a new catalogue game shows once the 60 seconds are over', async () => {
        await seedCatalogue('Medieval Madness');
        expect(await catalogueSnapshot()).toHaveLength(1);
        await seedCatalogue('Attack from Mars');
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 50_000);
        expect(await catalogueSnapshot()).toHaveLength(1);
        clock.mockReturnValue(now + 61_000);
        expect(await catalogueSnapshot()).toHaveLength(2);
    });

    it("one room's tags never reach another room's list", async () => {
        const gameId = await seedCatalogue('Tagged Table', { platforms: ['vpx'] });
        const a = await createTestRoom('snap-tags-a');
        const b = await createTestRoom('snap-tags-b');
        await RoomGameTagsService.addTag(a, gameId, 'fx');
        const list = (roomId: string) => buildGameAutocompleteChoices({
            id: '', mode: 'pinball', game_room_id: roomId,
            platform_rules: JSON.stringify({ engines: { required: ['fx'], excluded: [] }, devices: { required: [], excluded: [] } }),
        }, '');
        expect((await list(a)).map(c => c.value)).toEqual(['Tagged Table']);
        expect(await list(b)).toEqual([]);
        expect((await list(a)).map(c => c.value)).toEqual(['Tagged Table']);
    });

    it('holds a bounded number of rooms', async () => {
        for (let i = 0; i < MAX_SNAPSHOTS + 20; i++) await roomTagSnapshot(`room-${i}`);
        expect(await snapshotCount()).toBe(MAX_SNAPSHOTS);
    });

    it('a game activated a moment ago reads "(recently played)" at once, inside the 60 seconds', async () => {
        await seedCatalogue('Medieval Madness');
        const roomId = await createTestRoom('snap-live');
        const tournament = { id: await createTestTournament(roomId), mode: 'pinball', game_room_id: roomId, platform_rules: null };
        expect((await buildGameAutocompleteChoices(tournament, 'med'))[0]!.name).toBe('Medieval Madness');
        await createTestGame(tournament.id, { name: 'Medieval Madness' });
        expect((await buildGameAutocompleteChoices(tournament, 'med'))[0]!.name).toBe('Medieval Madness (recently played)');
    });
});

describe('a late autocomplete answer is a WARN', () => {
    const envKeys = ['DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_ID'] as const;
    const saved = envKeys.map(k => process.env[k]);
    afterEach(() => envKeys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i];
    }));

    /** Runs the real InteractionCreate handler on a client that never connects. */
    async function dispatchFailing(error: unknown) {
        envKeys.forEach(k => { process.env[k] = 'test'; });
        const { DiscordClient } = await import('../discord/DiscordClient.js');
        const bot = new DiscordClient();
        const gateway = Object.assign(new EventEmitter(), { login: async () => 'ok' });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const internals = bot as any;
        internals.client = gateway;
        internals.commands.set('view-stats', { autocomplete: async () => { throw error; } });
        await bot.connect();
        vi.mocked(logWarn).mockClear();
        vi.mocked(logError).mockClear();
        await Promise.all(gateway.listeners('interactionCreate').map(fn => fn({
            isAutocomplete: () => true, commandName: 'view-stats', guildId: null, user: { id: 'u' },
        })));
    }

    it.each([40060, 10062])('Discord %i logs WARN, no ERROR', async (code) => {
        await dispatchFailing(Object.assign(new Error('late'), { code }));
        expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('view-stats'));
        expect(logError).not.toHaveBeenCalled();
    });

    it('anything else stays an ERROR', async () => {
        await dispatchFailing(new Error('SQLITE_ERROR'));
        expect(logError).toHaveBeenCalledTimes(1);
        expect(logWarn).not.toHaveBeenCalled();
    });
});

describe('/list-scores with many active games', () => {
    type Sent = { via: 'edit' | 'followUp'; embeds: EmbedBuilder[]; ephemeral?: boolean };
    let seq = 0;

    async function run(ephemeral: boolean, games: number) {
        const roomId = await createTestRoom(`ls-${++seq}`);
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', GUILD);
        const tId = await createTestTournament(roomId);
        for (let i = 1; i <= games; i++) await createTestGame(tId, { name: `Table ${i}` });
        const sent: Sent[] = [];
        await listscores.execute({
            user: { id: `ls-user-${seq}` }, guildId: GUILD, ephemeral,
            options: { getString: () => null, getUser: () => null, getInteger: () => null },
            deferReply: async () => {},
            editReply: async (p: { embeds: EmbedBuilder[] }) => { sent.push({ via: 'edit', embeds: p.embeds }); },
            followUp: async (p: { embeds: EmbedBuilder[]; ephemeral?: boolean }) => { sent.push({ via: 'followUp', ...p }); },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        return sent;
    }

    it.each([true, false])('23 games arrive in three messages, all private = %s like the first', async (ephemeral) => {
        const sent = await run(ephemeral, 23);
        expect(sent.map(s => [s.via, s.embeds.length])).toEqual([['edit', 10], ['followUp', 10], ['followUp', 3]]);
        expect(sent.slice(1).every(s => s.ephemeral === ephemeral)).toBe(true);
        const titles = sent.flatMap(s => s.embeds.map(e => e.data.title));
        expect(new Set(titles).size).toBe(23);
    });

    it('10 games stay one message', async () => {
        expect((await run(true, 10)).map(s => [s.via, s.embeds.length])).toEqual([['edit', 10]]);
    });

    it('splits on 6,000 characters of text too, keeping the order', () => {
        const embeds = [1, 2, 3, 4, 5].map(n => new EmbedBuilder().setTitle(`T${n}`).setDescription('x'.repeat(2500)));
        expect(splitEmbeds(embeds).map(m => m.map(e => e.data.title))).toEqual([['T1', 'T2'], ['T3', 'T4'], ['T5']]);
    });
});
