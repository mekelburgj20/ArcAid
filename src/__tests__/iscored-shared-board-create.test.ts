import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { IScoredSessionRegistry } from '../engine/IScoredSessionRegistry.js';
import { IScoredClient } from '../engine/IScoredClient.js';
import { createIScoredGame } from '../engine/iscoredGameCreate.js';
import { createIScoredBoardAfterActivation } from '../engine/iscoredBoardAfterActivation.js';
import { getIScoredCredsForRoom } from '../utils/iscoredCreds.js';
import { activategame } from '../discord/commands/activategame.js';

/**
 * F1 (c) — one entry per game on an iScored board (the "Clown Deluxe" duplicate
 * on RTX's board, 2026-08-21), without ever taking an entry Arcaid did not make:
 * the board may be shared, and an entry Arcaid links is later locked and deleted.
 * iScored itself is a fake board in memory; `fetch` answers the score read.
 */

interface Entry { id: string; name: string; locked: boolean; tags: string[] }

let board: Entry[];
let scores: Record<string, unknown>;
let client: IScoredClient;
let createGame: ReturnType<typeof vi.fn>;
let setGameTags: ReturnType<typeof vi.fn>;

const OLD = new Date(Date.now() - 60 * 60_000).toISOString();

const entry = (id: string, name: string, over: Partial<Entry> = {}): Entry => ({ id, name, locked: false, tags: [], ...over });

async function seedRoom(slug: string) {
    const roomId = await createTestRoom(slug, slug);
    for (const [k, v] of [['ISCORED_USERNAME', 'f1acct'], ['ISCORED_PASSWORD', 'pw'], ['ISCORED_PUBLIC_URL', 'https://iscored.info/f1acct']] as const) {
        await GameRoomSettingsService.set(roomId, k, v);
    }
    return { roomId, tournamentId: await createTestTournament(roomId, { name: slug, type: 'DG' }) };
}

async function addGame(roomId: string, tournamentId: string, iscoredId: string | null, status = 'ACTIVE', name = 'Clown Deluxe') {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO games (id, tournament_id, name, status, iscored_id, start_date, game_room_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, tournamentId, name, status, iscoredId, new Date().toISOString(), roomId,
    );
    return id;
}

/** Note that Arcaid made this entry, as `createIScoredGame` does. */
const madeByArcaid = async (iscoredId: string, gameId: string | null = null, at = OLD) =>
    (await getDatabase()).run('INSERT INTO iscored_created_games (iscored_id, game_id, created_at) VALUES (?, ?, ?)', iscoredId, gameId, at);

const iscoredIdOf = async (gameId: string) =>
    (await (await getDatabase()).get('SELECT iscored_id FROM games WHERE id = ?', gameId))?.iscored_id;

beforeEach(async () => {
    await setupTestDb();
    board = [];
    scores = {};
    createGame = vi.fn(async (name: string) => {
        const id = `NEW_${board.length + 1}`;
        board.push(entry(id, name.replace(/'/g, '')));
        return id;
    });
    setGameTags = vi.fn(async (id: string, tag: string) => { board.find(g => g.id === id)?.tags.push(tag); });
    client = {
        connect: async () => {}, disconnect: async () => {},
        createGame, setGameTags,
        setGameStatus: vi.fn(async () => {}),
        repositionLineup: vi.fn(async () => {}),
        getGamesOnIScored: vi.fn(async () => board.map(g => ({ ...g, hidden: false }))),
    } as unknown as IScoredClient;
    IScoredSessionRegistry.getInstance().setClientFactoryForTests(() => client);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const id = String(url).split('?')[0]!.split('/').pop()!;
        if (!(id in scores)) throw new Error('offline (test)');
        return { ok: true, json: async () => scores[id] };
    }));
});

afterEach(async () => {
    const reg = IScoredSessionRegistry.getInstance();
    reg.setClientFactoryForTests(null);
    await reg.shutdown();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('createIScoredGame — when an entry already on the board is used', () => {
    it('uses an open, empty leftover that Arcaid made, apostrophes and case aside', async () => {
        const { roomId } = await seedRoom('reuse');
        board = [entry('77', 'BLACKWATER JPs', { tags: ['DG'] })];
        await madeByArcaid('77');
        scores = { 77: { scores: [] } };

        expect(await createIScoredGame(client, { roomId, name: "Blackwater JP's", tag: 'dg' })).toBe('77');
        expect(createGame).not.toHaveBeenCalled();
    });

    it('uses the entry made for this very game even when it is fresh and has scores', async () => {
        const { roomId, tournamentId } = await seedRoom('same-game');
        const gameId = await addGame(roomId, tournamentId, null);
        board = [entry('78', 'Clown Deluxe')];
        await madeByArcaid('78', gameId, new Date().toISOString());

        expect(await createIScoredGame(client, { roomId, name: 'Clown Deluxe', tag: 'DG', gameId })).toBe('78');
        expect(createGame).not.toHaveBeenCalled();
    });

    it('a second create for a game that is already linked returns its own entry', async () => {
        const { roomId, tournamentId } = await seedRoom('linked-self');
        const gameId = await addGame(roomId, tournamentId, '79');
        board = [entry('79', 'Clown Deluxe')];
        expect(await createIScoredGame(client, { roomId, name: 'Clown Deluxe', gameId })).toBe('79');
        expect(createGame).not.toHaveBeenCalled();
    });
});

describe('createIScoredGame — when a new entry is added instead', () => {
    /** Expects a create, and that the entry already there is not claimed as Arcaid's. */
    async function expectNew(roomId: string, over: Partial<Parameters<typeof createIScoredGame>[1]> = {}) {
        const id = await createIScoredGame(client, { roomId, name: 'Clown Deluxe', tag: 'DG', ...over });
        expect(id).toMatch(/^NEW_/);
        expect(createGame).toHaveBeenCalledTimes(1);
    }

    it('the entry was made by somebody else, even an empty one', async () => {
        const { roomId } = await seedRoom('stranger');
        board = [entry('80', 'Clown Deluxe')];
        scores = { 80: { scores: [] } };
        await expectNew(roomId);
        const rows = await (await getDatabase()).all('SELECT iscored_id FROM iscored_created_games');
        expect(rows.map((r: { iscored_id: string }) => r.iscored_id)).toEqual(['NEW_2']);
    });

    it('the entry has scores, or the scores cannot be read', async () => {
        const { roomId } = await seedRoom('scored');
        board = [entry('81', 'Clown Deluxe')];
        await madeByArcaid('81');
        scores = { 81: { scores: [{ name: 'Old Player', score: '5000' }] } };
        await expectNew(roomId);

        createGame.mockClear();
        board = [entry('81', 'Clown Deluxe')];
        scores = {};
        await expectNew(roomId);

        createGame.mockClear();
        board = [entry('81', 'Clown Deluxe')];
        scores = { 81: { error: 'no such room' } };
        await expectNew(roomId);
    });

    it.each(['ACTIVE', 'COMPLETED', 'ARCHIVED'])('another tournament of the room holds it (%s)', async (status) => {
        const { roomId } = await seedRoom('other-t');
        const other = await createTestTournament(roomId, { name: 'Weekly', type: 'WG' });
        await addGame(roomId, other, '82', status);
        board = [entry('82', 'Clown Deluxe')];
        await madeByArcaid('82');
        scores = { 82: { scores: [] } };
        await expectNew(roomId);
    });

    it('another room on the same board holds it', async () => {
        const a = await seedRoom('room-a');
        const b = await seedRoom('room-b');
        await addGame(a.roomId, a.tournamentId, '83');
        board = [entry('83', 'Clown Deluxe')];
        await madeByArcaid('83');
        scores = { 83: { scores: [] } };
        await expectNew(b.roomId);
    });

    it('it was only just made for another game, whose link may still be on its way', async () => {
        const { roomId, tournamentId } = await seedRoom('in-flight');
        const other = await addGame(roomId, tournamentId, null);
        board = [entry('84', 'Clown Deluxe')];
        await madeByArcaid('84', other, new Date().toISOString());
        scores = { 84: { scores: [] } };
        await expectNew(roomId);
    });

    it('it is tagged for something else, or locked, or has another name', async () => {
        const { roomId } = await seedRoom('tagged');
        board = [entry('85', 'Clown Deluxe', { tags: ['WG'] }), entry('86', 'Clown Deluxe', { locked: true }), entry('87', 'Clown')];
        for (const id of ['85', '86', '87']) { await madeByArcaid(id); scores[id] = { scores: [] }; }
        await expectNew(roomId);
    });

    it('the board cannot be read', async () => {
        const { roomId } = await seedRoom('unread');
        (client as unknown as { getGamesOnIScored: unknown }).getGamesOnIScored = async () => { throw new Error('down'); };
        await expectNew(roomId);
    });
});

describe('the paths that create a board entry', () => {
    async function recreate(roomId: string, gameId: string) {
        const app = express();
        app.use(express.json());
        const { default: roomsRouter } = await import('../api/routes/rooms.js');
        app.use('/api/rooms', roomsRouter);
        return request(app)
            .post(`/api/rooms/${roomId}/admin/game-states/${gameId}/sync-iscored`)
            .set('Authorization', `Bearer ${signToken({ role: 'room_admin', gameRoomIds: [roomId] })}`)
            .send({ action: 'recreate' });
    }

    it('a create that failed at the tag step and is retried from Game States leaves one entry', async () => {
        const { roomId, tournamentId } = await seedRoom('retry');
        const gameId = await addGame(roomId, tournamentId, null);
        setGameTags.mockRejectedValueOnce(new Error('tag box never loaded'));
        await createIScoredBoardAfterActivation({
            roomId, tournamentId, tournamentType: 'DG', gameId, gameName: 'Clown Deluxe',
            creds: (await getIScoredCredsForRoom(roomId))!,
        });
        expect(await iscoredIdOf(gameId)).toBeNull();

        const res = await recreate(roomId, gameId);
        expect(res.status).toBe(200);
        expect(board.map(g => g.id)).toEqual(['NEW_1']);
        expect(await iscoredIdOf(gameId)).toBe('NEW_1');
    });

    it('repairing a dead link always adds a new entry', async () => {
        const { roomId, tournamentId } = await seedRoom('repair');
        const gameId = await addGame(roomId, tournamentId, 'GONE');
        board = [entry('90', 'Clown Deluxe', { tags: ['DG'] })];
        await madeByArcaid('90', gameId);
        scores = { 90: { scores: [] } };

        const res = await recreate(roomId, gameId);
        expect(res.body.newId).toBe('NEW_2');
        expect(await iscoredIdOf(gameId)).toBe('NEW_2');
    });

    it('/activate-game on a table that is already live adds nothing to the board', async () => {
        const { roomId, tournamentId } = await seedRoom('twice');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'f1-guild');
        await addGame(roomId, tournamentId, '91');
        const replies: unknown[] = [];
        await activategame.execute({
            user: { id: 'admin-1', tag: 'admin#1', displayName: 'Admin' }, guildId: 'f1-guild', channelId: 'c1',
            options: { getString: (n: string) => (n === 'tournament' ? 'twice' : 'clown deluxe') },
            deferReply: async () => {}, editReply: async (p: unknown) => { replies.push(p); },
        } as never);
        expect(JSON.stringify(replies.at(-1))).toContain('already active');
        expect(createGame).not.toHaveBeenCalled();
    });
});

describe('IScoredClient.createGame — pressing Create once', () => {
    /** A client whose page only counts presses; the board list is scripted per read. */
    function pageClient(reads: Array<Array<{ id: string; name: string }> | Error>) {
        let pressed = 0;
        const locator = (sel: string): unknown => ({
            click: async () => { if (sel.includes('Create Blank Game')) pressed++; },
            fill: async () => {}, waitFor: async () => {},
            locator,
        });
        const c = new IScoredClient({ username: 'x', password: 'y' });
        Object.assign(c as object, {
            page: {
                url: () => 'https://iscored.info/settings.php', goto: async () => {},
                locator, waitForLoadState: async () => {}, screenshot: async () => {},
                evaluate: async () => ({ ok: false, text: '' }),
            },
            saveErrorScreenshot: async () => null,
            getAllGames: async () => {
                const next = reads.length > 1 ? reads.shift()! : reads[0]!;
                if (next instanceof Error) throw next;
                return next;
            },
        });
        return { c, presses: () => pressed };
    }

    async function run(c: IScoredClient) {
        vi.useFakeTimers();
        const result = c.createGame('Clown Deluxe').then(id => ({ id }), (err: Error) => ({ err: err.message }));
        await vi.advanceTimersByTimeAsync(30_000);
        return result;
    }

    const before = [{ id: '1', name: 'Taxi' }];
    const made = [...before, { id: '2', name: 'CLOWN DELUXE' }];

    it('a create that worked but timed out is found, not repeated', async () => {
        const { c, presses } = pageClient([before, new Error('timeout'), made]);
        expect(await run(c)).toEqual({ id: '2' });
        expect(presses()).toBe(1);
    });

    it('a create that did nothing is tried again', async () => {
        const { c, presses } = pageClient([before, before, before, made]);
        expect(await run(c)).toEqual({ id: '2' });
        expect(presses()).toBe(2);
    });

    it('the last attempt is checked too', async () => {
        const { c, presses } = pageClient([before, before, before, new Error('timeout'), made]);
        expect(await run(c)).toEqual({ id: '2' });
        expect(presses()).toBe(2);
    });

    it('nothing is pressed again when the board cannot be read or only a strange entry is new', async () => {
        for (const read of [new Error('down'), [], [...before, { id: '3', name: 'Bad Cats' }]] as const) {
            const { c, presses } = pageClient([before, new Error('timeout'), read as never]);
            expect(await run(c)).toHaveProperty('err');
            expect(presses()).toBe(1);
            vi.useRealTimers();
        }
    });

    it('nothing is pressed when the list before the create is empty without iScored saying so', async () => {
        const { c, presses } = pageClient([[]]);
        expect(await run(c)).toHaveProperty('err');
        expect(presses()).toBe(0);
    });
});
