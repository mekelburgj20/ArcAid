import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestSubmission } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { WitnessService } from '../services/WitnessService.js';
import { CabinetMenuBoardService } from '../services/CabinetMenuBoardService.js';
import { UNKNOWN_PLAYER } from '../services/CabinetFrameService.js';
import { fitMenuText, menuBoardJson, menuTextWidth, nameBudget, MENU_BOARD_ROWS } from '../utils/cabinetMenuBoard.js';

/**
 * W132.8 (docs/cabinet-frames-plan.md "The launcher menu") - the list the
 * AtGames launcher shows while the Witness tile is highlighted.
 *
 * Pinned, worst-bug-first:
 *   1. The route is the device's (bare 401) and its body is the whole SDK file.
 *   2. Never a stale board: nothing when no last landing is on an open card.
 *   3. The board is the current player's LAST-played open card.
 *   4. Never a raw id; lines cut to the widths measured on the 4KP.
 */

const USER = '123456789012345678';
const RIVAL = '234567890123456789';
const PARTNER = '345678901234567890';
const STRANGER = '456789012345678901';
const CABINET = 'CAB0000000000328';

let app: express.Express;
let token: string;

const nowSec = () => Math.floor(Date.now() / 1000);
const iso = (sec: number) => new Date(sec * 1000).toISOString();
const sqliteUtc = (sec: number) => iso(sec).replace('T', ' ').slice(0, 19);

async function member(roomId: string, user = USER) {
    const db = await getDatabase();
    await db.run(`INSERT OR IGNORE INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, user, roomId);
}

async function profile(user: string, name: string) {
    const db = await getDatabase();
    await db.run(`INSERT OR REPLACE INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)`, user, name);
}

async function rotation(roomId: string, name: string, table: string) {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format)
         VALUES (?, ?, 'DG', 'pinball', '{}', 1, ?, 'rotation')`,
        tournamentId, name, roomId,
    );
    const gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
        gameId, tournamentId, table, roomId, iso(nowSec() - 3600),
    );
    return { tournamentId, gameId };
}

/** A score this device landed on `gameId` for `user`, `agoSec` ago. */
async function landed(gameId: string, user: string, agoSec: number, outcome = 'ingested') {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO witness_evidence (device_id, canonical_user_id, outcome, game_id, table_name, score, played_at, created_at)
         VALUES (?, ?, ?, ?, 'table', 1000, ?, ?)`,
        CABINET, user, outcome, gameId, iso(nowSec() - agoSec), sqliteUtc(nowSec() - agoSec),
    );
}

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
    const { code } = await WitnessService.createPairingCode(USER);
    token = (await WitnessService.redeemPairingCode(code, CABINET, null, 'atgames')).token;
});
afterEach(() => vi.restoreAllMocks());

describe('fitting CE\'s widths', () => {
    it('measures widths: narrow I, wide W, an average capital is 1', () => {
        expect(menuTextWidth('ABCDEFGHIJ')).toBeCloseTo(9.45);
        expect(menuTextWidth('WWWWWWWWWW')).toBeCloseTo(13);
        expect(menuTextWidth('IIIIIIIIIIIIIIII')).toBeCloseTo(7.2);
    });

    it('cuts as the 4KP showed: 10 capitals beside a 7-digit score, fewer beside a long one, never an ellipsis', () => {
        expect(nameBudget(900_000)).toBe(10);
        expect(nameBudget(5)).toBe(10);
        expect(nameBudget(1_234_567_890)).toBeCloseTo(7.45);
        expect(fitMenuText('ABCDEFGHIJKL', nameBudget(900_000))).toBe('ABCDEFGHIJ'); // the 11th touched the score on the 4KP
        expect(fitMenuText('WWWWWWWWWW', 10)).toBe('WWWWWWW');
        expect(fitMenuText('IIIIIIIIIIIIIIIIIIIIIIII', 10)).toHaveLength(22);
        expect(fitMenuText('BIG SCORE', nameBudget(1_234_567_890))).toBe('BIG SCOR'); // ran into 1,234,567,890 on the 4KP
        expect(fitMenuText('WEEKLY GRIND', 12)).toBe('WEEKLY GRIND');
        expect(fitMenuText('AB CDEFGHIJ', 2.5)).toBe('AB'); // the space left at the cut is trimmed
        expect(fitMenuText('ANYTHING', 10)).not.toContain('…');
    });

    it('the file: SDK format, ten rows at most, printable ASCII, no quote or backslash, empty accountName omitted', () => {
        const rows = Array.from({ length: 12 }, (_, i) => ({ name: `P"LAYER\\ ${i} ★`, score: 1000 - i, accountName: i === 0 ? '' : 'AC/DC' }));
        const file = JSON.parse(menuBoardJson(rows));
        expect(file.version).toBe(1);
        expect(file.scores).toHaveLength(MENU_BOARD_ROWS);
        expect(file.scores[0]).toEqual({ name: 'PLAYER 0', score: 1000 });
        expect(file.scores[1]).toEqual({ name: 'PLAYER 1', score: 999, accountName: 'AC/DC' });
        expect(menuBoardJson(rows)).toMatch(/^[\x20-\x7E]*$/);
        expect(JSON.parse(menuBoardJson([]))).toEqual({ version: 1, scores: [] });
    });

    it('drops a row with no name left or a score that is not a safe whole number', () => {
        const file = JSON.parse(menuBoardJson([
            { name: '★★', score: 5 }, { name: 'OK', score: Number.MAX_SAFE_INTEGER + 10 }, { name: 'FINE', score: 7.9 },
        ]));
        expect(file.scores).toEqual([{ name: 'FINE', score: 7 }]);
    });
});

describe('which board', () => {
    it('the current player\'s last-played open card: top ten, YOU on their row, the table on the rest, never an id', async () => {
        const room = await createTestRoom('mox', 'Mox Game Room');
        await member(room);
        await profile(USER, 'Justin');
        await profile(RIVAL, 'Mike');
        const older = await rotation(room, 'Weekly', 'Medieval Madness');
        const newer = await rotation(room, 'Daily', 'AC/DC');
        await createTestSubmission(newer.gameId, { username: 'mike', discordUserId: RIVAL, score: 2_940_110 });
        await createTestSubmission(newer.gameId, { username: 'justin', discordUserId: USER, score: 1_234_560 });
        await createTestSubmission(newer.gameId, { username: STRANGER, discordUserId: STRANGER, score: 5 });
        await createTestSubmission(older.gameId, { username: 'justin', discordUserId: USER, score: 9_999 });
        await landed(older.gameId, USER, 3600);
        await landed(newer.gameId, USER, 600);
        await landed(older.gameId, USER, 60, 'global'); // not a board landing: does not count as played here

        expect(await CabinetMenuBoardService.forDevice(CABINET)).toEqual([
            { name: 'MIKE', score: 2_940_110, accountName: 'AC/DC' },
            { name: 'JUSTIN', score: 1_234_560, accountName: 'YOU' },
            { name: UNKNOWN_PLAYER, score: 5, accountName: 'AC/DC' },
        ]);
    });

    it('nothing when the last-played card has closed and no other landing is open: never a stale board', async () => {
        const room = await createTestRoom('mox', 'Mox Game Room');
        await member(room);
        const { gameId } = await rotation(room, 'Daily', 'AC/DC');
        await createTestSubmission(gameId, { username: 'justin', discordUserId: USER, score: 100 });
        await landed(gameId, USER, 600);
        expect(await CabinetMenuBoardService.forDevice(CABINET)).toHaveLength(1);
        const db = await getDatabase();
        await db.run(`UPDATE games SET status = 'COMPLETED' WHERE id = ?`, gameId);
        expect(await CabinetMenuBoardService.forDevice(CABINET)).toEqual([]);
    });

    it('nothing when the player has never landed a score on an open card here', async () => {
        const room = await createTestRoom('mox', 'Mox Game Room');
        await member(room);
        const { gameId } = await rotation(room, 'Daily', 'AC/DC');
        await createTestSubmission(gameId, { username: 'mike', discordUserId: RIVAL, score: 100 });
        expect(await CabinetMenuBoardService.forDevice(CABINET)).toEqual([]);
    });

    it('is the CURRENT player\'s: a partner playing sees their own last board, not the pairer\'s', async () => {
        const room = await createTestRoom('mox', 'Mox Game Room');
        await member(room);
        await member(room, PARTNER);
        await profile(PARTNER, 'Pat');
        const mine = await rotation(room, 'Daily', 'AC/DC');
        const theirs = await rotation(room, 'Weekly', 'Medieval Madness');
        await createTestSubmission(mine.gameId, { username: 'justin', discordUserId: USER, score: 100 });
        await createTestSubmission(theirs.gameId, { username: 'pat', discordUserId: PARTNER, score: 200 });
        await landed(mine.gameId, USER, 60);
        await landed(theirs.gameId, PARTNER, 600);

        const { WitnessPlaySessionService } = await import('../services/WitnessPlaySessionService.js');
        vi.spyOn(WitnessPlaySessionService, 'playingAs').mockResolvedValue({ userId: PARTNER, label: 'Pat' } as never);
        expect(await CabinetMenuBoardService.forDevice(CABINET)).toEqual([
            { name: 'PAT', score: 200, accountName: 'YOU' },
        ]);
    });

    it('nothing for an unknown or unpaired device', async () => {
        expect(await CabinetMenuBoardService.forDevice('NOPE')).toEqual([]);
        await WitnessService.revokeDevice(USER, CABINET);
        expect(await CabinetMenuBoardService.forDevice(CABINET)).toEqual([]);
    });
});

describe('the device route', () => {
    const menu = (q: Record<string, string> = {}, tok: string | null = token) =>
        request(app).get('/api/witness/menu-board').query({ device: CABINET, ...(tok !== null ? { token: tok } : {}), ...q });

    it('bare 401 for no token, a wrong one, an unknown device', async () => {
        for (const res of [await menu({}, null), await menu({}, 'wrong'), await menu({ device: 'NOPE' })]) {
            expect(res.status).toBe(401);
        }
    });

    it('answers the whole file: an empty list with nothing to show, the board once there is one', async () => {
        const empty = await menu();
        expect(empty.status).toBe(200);
        expect(empty.headers['cache-control']).toBe('no-store');
        expect(empty.text).toBe('{"version":1,"scores":[]}');

        const room = await createTestRoom('mox', 'Mox Game Room');
        await member(room);
        const { gameId } = await rotation(room, 'Daily', 'AC/DC');
        await createTestSubmission(gameId, { username: 'justin', discordUserId: USER, score: 1_234_560 });
        await landed(gameId, USER, 60);
        const res = await menu();
        expect(res.status).toBe(200);
        expect(JSON.parse(res.text)).toEqual({ version: 1, scores: [{ name: 'JUSTIN', score: 1_234_560, accountName: 'YOU' }] });
        expect(res.text).toMatch(/^[\x20-\x7E]*$/);
    });
});
