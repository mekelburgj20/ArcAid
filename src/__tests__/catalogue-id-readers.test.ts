import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { pinGameToScoreboard } from '../engine/gameCreation.js';
import { AutoPickSignalService } from '../services/AutoPickSignalService.js';
import { CabinetFrameService } from '../services/CabinetFrameService.js';
import { WitnessService } from '../services/WitnessService.js';
import type { CabinetGlobalData } from '../services/cabinetFrameTypes.js';

/**
 * C23 follow-ups: what still found a catalogue game by its name. "Domino" is
 * two machines; nothing may take whichever comes first, or add the two up.
 */
async function game(id: string, name: string, over: Record<string, unknown> = {}) {
    const db = await getDatabase();
    const cols: Record<string, unknown> = {
        id, name, type: 'pinball', platforms: '["vpx"]', features: '[]', status: 'approved', imported_from: 'manual', manufacturer: id, ...over,
    };
    const keys = Object.keys(cols);
    await db.run(`INSERT INTO global_games (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(k => cols[k]));
}
async function rate(id: string, user: string, rating: number, platform = '', at = '2026-12-01 00:00:00') {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_game_ratings (global_game_id, discord_user_id, platform, rating, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        id, user, platform, rating, at, at,
    );
}
const ratingsOf = async (id: string) => (await getDatabase()).all(
    `SELECT discord_user_id AS who, platform, rating, updated_at AS at FROM global_game_ratings WHERE global_game_id = ? ORDER BY who, platform`, id);
const pinnedLink = async (gameId: string) =>
    (await (await getDatabase()).get<{ id: string | null }>('SELECT global_game_id AS id FROM games WHERE id = ?', gameId))?.id ?? null;

beforeEach(async () => {
    await setupTestDb();
    await game('domino-a', 'Domino');
    await game('domino-b', 'Domino');
});

describe('merging two games', () => {
    it('keeps each player\'s newer opinion, per platform', async () => {
        await rate('domino-a', 'ada', 2, '', '2026-01-01 00:00:00');
        await rate('domino-b', 'ada', 5, '', '2026-06-01 00:00:00');
        await rate('domino-a', 'ada', 4, 'vpx', '2026-06-01 00:00:00');
        await rate('domino-b', 'ada', 1, 'vpx', '2026-01-01 00:00:00');
        await rate('domino-b', 'ben', 3, 'fp', '2026-02-01 00:00:00');
        await rate('domino-a', 'cat', 1, '', '2026-02-01 00:00:00');
        await GlobalGameService.merge('domino-a', 'domino-b');
        expect(await ratingsOf('domino-a')).toEqual([
            { who: 'ada', platform: '', rating: 5, at: '2026-06-01 00:00:00' },
            { who: 'ada', platform: 'vpx', rating: 4, at: '2026-06-01 00:00:00' },
            { who: 'ben', platform: 'fp', rating: 3, at: '2026-02-01 00:00:00' },
            { who: 'cat', platform: '', rating: 1, at: '2026-02-01 00:00:00' },
        ]);
        expect(await ratingsOf('domino-b')).toEqual([]);
    });
});

describe('pinning a game without naming which one', () => {
    it('a name two games share pins unlinked, with neither game\'s details, and makes no third game', async () => {
        const db = await getDatabase();
        await db.run(`UPDATE global_games SET display_name = 'Domino (A)'`);
        const roomId = await createTestRoom('pins', 'Pins');
        const { gameId } = await pinGameToScoreboard({ roomId, gameName: 'Domino' });
        expect(await db.get('SELECT global_game_id, display_name FROM games WHERE id = ?', gameId)).toEqual({ global_game_id: null, display_name: null });
        expect(await db.get(`SELECT COUNT(*) AS n FROM global_games`)).toEqual({ n: 2 });
    });

    it('the page\'s own choice wins; else the room\'s game list settles it', async () => {
        const db = await getDatabase();
        const one = await createTestRoom('one', 'One');
        expect(await pinnedLink((await pinGameToScoreboard({ roomId: one, gameName: 'Domino', globalGameId: 'domino-b' })).gameId)).toBe('domino-b');
        const two = await createTestRoom('two', 'Two');
        await db.run(`INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, 'Domino', 'domino-b')`, two);
        expect(await pinnedLink((await pinGameToScoreboard({ roomId: two, gameName: 'domino' })).gameId)).toBe('domino-b');
    });

    it('a choice that is not a game of that name is ignored', async () => {
        await game('other', 'Other Game');
        const roomId = await createTestRoom('pins', 'Pins');
        expect(await pinnedLink((await pinGameToScoreboard({ roomId, gameName: 'Domino', globalGameId: 'other' })).gameId)).toBeNull();
        expect(await pinnedLink((await pinGameToScoreboard({ roomId, gameName: 'Other Game', globalGameId: 'domino-a' })).gameId)).toBe('other');
    });
});

describe('autopick\'s rating signal', () => {
    it('is the rating of the game a pick would be, never two games added up', async () => {
        const db = await getDatabase();
        await game('solo', 'Solo');
        const roomId = await createTestRoom('auto', 'Auto');
        const tournamentId = await createTestTournament(roomId);
        await rate('domino-a', 'ada', 1);
        await rate('domino-b', 'ben', 5);
        await rate('solo', 'ada', 4);
        const load = async () => (await AutoPickSignalService.load({ tournamentId, gameRoomId: roomId, names: ['Domino', 'Solo'] })).ratings;
        // Nothing says which Domino: it counts as unrated.
        expect([...await load()]).toEqual([['solo', { sum: 4, count: 1, memberLow: false }]]);
        // The room's game list does.
        await db.run(`INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, 'Domino', 'domino-b')`, roomId);
        expect((await load()).get('domino')).toEqual({ sum: 5, count: 1, memberLow: false });
    });
});

describe('the cabinet\'s Global board', () => {
    const USER = '123456789012345678';
    const CABINET = 'CAB0000000000C23';
    const score = async (gameId: string, player: string, value: number) => {
        const id = crypto.randomUUID();
        await (await getDatabase()).run(
            `INSERT INTO global_scores (id, global_game_id, player_id, iscored_username, score, origin_type, submitted_at, engine, device)
             VALUES (?, ?, ?, ?, ?, 'global', datetime('now'), 'vpx', 'pc')`, id, gameId, player, player, value);
        return id;
    };
    const boards = async () => (await CabinetFrameService.screensFor(CABINET)).screens
        .filter(s => s.key === 'global').map(s => (s.backglass!.input.data as CabinetGlobalData).rows.map(r => r.score));

    beforeEach(async () => {
        const { code } = await WitnessService.createPairingCode(USER);
        await WitnessService.redeemPairingCode(code, CABINET, null, 'atgames');
        await score('domino-a', 'ada', 111);
        await score('domino-b', 'ben', 222);
    });

    it('is the game the card is linked to', async () => {
        const db = await getDatabase();
        const roomId = await createTestRoom('cab', 'Cab');
        await db.run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, USER, roomId);
        const tournamentId = await createTestTournament(roomId);
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date, global_game_id) VALUES ('card', ?, 'Domino', 'ACTIVE', ?, ?, 'domino-b')`,
            tournamentId, roomId, new Date(Date.now() - 3600_000).toISOString());
        expect(await boards()).toEqual([['222']]);
        // Not linked, and nothing settles it: no board rather than a guess.
        await db.run(`UPDATE games SET global_game_id = NULL`);
        expect(await boards()).toEqual([]);
    });

    it('is the game the last score went to on Global', async () => {
        const db = await getDatabase();
        const id = await score('domino-b', USER, 333);
        await db.run(
            `INSERT INTO witness_evidence (device_id, canonical_user_id, outcome, table_name, score, played_at, global_score_id)
             VALUES (?, ?, 'global', 'Domino', 333, datetime('now'), ?)`, CABINET, USER, id);
        expect(await boards()).toEqual([['333', '222']]);
    });
});
