import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';

// This file picks more often than the real 5-per-minute pick limiter allows.
vi.mock('../api/rateLimit.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../api/rateLimit.js')>();
    const pass = (_req: unknown, _res: unknown, next: () => void) => next();
    return { ...actual, pickLimiter: pass };
});
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { PickAwardGate } from '../services/PickAwardGate.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { AutoPickSignalService } from '../services/AutoPickSignalService.js';
import { formatDisambiguation } from '../services/CatalogueDisambiguation.js';
import {
    buildGameAutocompleteChoices, parseGameChoice, choiceLabel, CATALOGUE_CHOICE_PREFIX,
} from '../discord/gameAutocomplete.js';

/**
 * A51.2 (v2.307.0, ADR 0053) — a pick names its catalogue GAME, not a name.
 *
 * "Big Trouble in Little China" is three VPS games (Original 2020, 2022 and
 * 2026). Every pick path used to send only the name, so the room game it made
 * was a tie: no link, scores off the Global Scoreboard. A pick may now carry
 * the catalogue id (and one of its VPS tables), checked against the
 * tournament and stored on the room game.
 */

const BTILC = 'Big Trouble in Little China';
const PLAYER = '111111111111111111';
const ADMIN = '999999999999999999';
const VPX_ONLY = JSON.stringify({
    engines: { required: ['vpx'], excluded: [] },
    devices: { required: [], excluded: [] },
});

let n = 0;

async function game(id: string, name: string, manufacturer: string, year: number, opts: { platforms?: string[]; authors?: string[][] } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, platforms, features, status)
         VALUES (?, ?, 'pinball', ?, ?, ?, '[]', 'approved')`,
        id, name, manufacturer, year, JSON.stringify(opts.platforms ?? ['vpx']),
    );
    let t = 0;
    for (const authors of opts.authors ?? []) {
        await db.run(
            `INSERT INTO global_game_tables (vps_table_id, global_game_id, vps_game_id, name, authors)
             VALUES (?, ?, ?, ?, ?)`,
            `${id}-t${++t}`, id, `vps-${id}`, name, JSON.stringify(authors),
        );
    }
}

/** Three VPS games of one name, and a fourth that only an AtGames cabinet runs. */
async function bigTrouble() {
    await game('btilc-2020', BTILC, 'Original', 2020, { authors: [['Viktor Lopez']] });
    await game('btilc-2022', BTILC, 'Original', 2022, { authors: [['Balutito', 'Tom Tower', 'Sixtoe']] });
    await game('btilc-2026', BTILC, 'Original', 2026, { authors: [['Vpxpinballwizards', 'Fren']] });
    await game('btilc-atg', BTILC, 'AtGames', 2025, { platforms: ['atgames_native'] });
}

async function setup(rules: string | null = VPX_ONLY, maxActive = 1) {
    const db = await getDatabase();
    const roomId = await createTestRoom(`pick-id-${++n}`, `Pick Id ${n}`);
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    const tournamentId = await createTestTournament(roomId, { name: `Pick Id Cup ${n}` });
    await db.run(
        'UPDATE tournaments SET platform_rules = ?, max_active_games = ?, winner_picks = 1 WHERE id = ?',
        rules, maxActive, tournamentId,
    );
    PickAwardGate.invalidate();
    return { roomId, tournamentId };
}

async function app() {
    const a = express();
    a.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    a.use('/api/rooms', roomsRouter);
    return a;
}

const playerToken = () => signToken({ role: 'player', gameRoomIds: [], discordId: PLAYER, username: 'Tester' } as never);
const adminToken = (roomId: string) =>
    signToken({ role: 'room_admin', gameRoomIds: [roomId], discordId: ADMIN, username: 'RoomAdmin' } as never);

async function pick(roomId: string, body: Record<string, unknown>) {
    return request(await app())
        .post(`/api/rooms/${roomId}/pick-game`)
        .set('Authorization', `Bearer ${playerToken()}`)
        .send(body);
}

async function queuedRows(tournamentId: string) {
    const db = await getDatabase();
    return db.all<Array<{ id: string; name: string; status: string; global_game_id: string | null; picked_vps_table_id: string | null }>>(
        `SELECT id, name, status, global_game_id, picked_vps_table_id FROM games
          WHERE tournament_id = ? AND name != '[Pending Pick]' ORDER BY rowid`,
        tournamentId,
    );
}

/** A finished run inside the cooldown window, linked (or not) to a catalogue game. */
async function recentRun(tournamentId: string, roomId: string, name: string, globalGameId: string | null) {
    const db = await getDatabase();
    const now = new Date().toISOString();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, end_date, game_room_id, global_game_id)
         VALUES (?, ?, ?, 'COMPLETED', ?, ?, ?, ?)`,
        crypto.randomUUID(), tournamentId, name, now, now, roomId, globalGameId,
    );
}

describe('POST /:roomId/pick-game with a catalogue id', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    it('a tied name picked by id links the row the player chose', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();

        const res = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2022' });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('queued');
        expect(res.body.globalGameId).toBe('btilc-2022');
        const [row] = await queuedRows(tournamentId);
        expect(row!.global_game_id).toBe('btilc-2022');
        expect(row!.picked_vps_table_id).toBeNull();
    });

    it('the id is authoritative: the stored name is its row\'s, whatever was typed', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();

        const res = await pick(roomId, { tournamentId, gameName: 'big trouble', globalGameId: 'btilc-2026' });

        expect(res.status).toBe(200);
        expect(res.body.gameName).toBe(BTILC);
        const [row] = await queuedRows(tournamentId);
        expect(row!.name).toBe(BTILC);
        expect(row!.global_game_id).toBe('btilc-2026');
    });

    it('a win pick fulfilled at once activates the chosen game, linked', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();
        const db = await getDatabase();
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, game_room_id)
             VALUES (?, ?, '[Pending Pick]', 'QUEUED', ?, 'WINNER', ?, ?)`,
            crypto.randomUUID(), tournamentId, PLAYER, new Date().toISOString(), roomId,
        );

        const res = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2020', vpsTableId: 'btilc-2020-t1' });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('activated');
        const active = await db.get(
            `SELECT global_game_id, picked_vps_table_id FROM games WHERE tournament_id = ? AND status = 'ACTIVE'`, tournamentId,
        );
        expect(active.global_game_id).toBe('btilc-2020');
        expect(active.picked_vps_table_id).toBe('btilc-2020-t1');
    });

    it('a name-only pick behaves as before: queued, and a tie stays unlinked', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();

        const res = await pick(roomId, { tournamentId, gameName: BTILC });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('queued');
        expect(res.body.gameName).toBe(BTILC);
        const [row] = await queuedRows(tournamentId);
        expect(row!.global_game_id).toBeNull();
    });

    it('an id the tournament\'s rules do not allow is refused', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup(VPX_ONLY);

        const res = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-atg' });

        expect(res.status).toBe(400);
        expect(await queuedRows(tournamentId)).toHaveLength(0);
    });

    it('an id that is not an approved catalogue game is refused', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();

        const res = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'no-such-game' });

        expect(res.status).toBe(404);
        expect(await queuedRows(tournamentId)).toHaveLength(0);
    });

    it('stores the VPS table it names and shows it on /pick-status', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();

        const res = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2022', vpsTableId: 'btilc-2022-t1' });
        expect(res.status).toBe(200);

        const status = await request(await app())
            .get(`/api/rooms/${roomId}/pick-status`)
            .set('Authorization', `Bearer ${playerToken()}`)
            .expect(200);
        expect(status.body.queuedGames[0].global_game_id).toBe('btilc-2022');
        expect(status.body.queuedGames[0].picked_vps_table_id).toBe('btilc-2022-t1');
    });

    it('a table of another game is refused with a plain 400', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();

        const res = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2022', vpsTableId: 'btilc-2020-t1' });

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/different game/);
        expect(await queuedRows(tournamentId)).toHaveLength(0);
    });

    it('a table alone names its game', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();

        const res = await pick(roomId, { tournamentId, gameName: BTILC, vpsTableId: 'btilc-2026-t1' });

        expect(res.status).toBe(200);
        const [row] = await queuedRows(tournamentId);
        expect(row!.global_game_id).toBe('btilc-2026');
        expect(row!.picked_vps_table_id).toBe('btilc-2026-t1');
    });
});

describe('cooldown and duplicates are per catalogue game when the id is known', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    it('a recent run of one Big Trouble does not cool down another', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();
        await recentRun(tournamentId, roomId, BTILC, 'btilc-2020');

        const other = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2022' });
        expect(other.status).toBe(200);

        const same = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2020' });
        expect(same.status).toBe(400);
        expect(same.body.error).toMatch(/cooldown/);
    });

    it('a name-only pick and an unlinked run still share the cooldown, as before', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();
        await recentRun(tournamentId, roomId, BTILC, null);

        expect((await pick(roomId, { tournamentId, gameName: BTILC })).status).toBe(400);
        // Nothing says which game the unlinked run was, so it counts for each.
        expect((await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2022' })).status).toBe(400);
    });
});

describe('what still blocks a game of a shared name (review of #593)', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    async function liveRun(tournamentId: string, roomId: string, name: string, globalGameId: string) {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, start_date, game_room_id, global_game_id)
             VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)`,
            crypto.randomUUID(), tournamentId, name, new Date().toISOString(), roomId, globalGameId,
        );
    }

    it('a LIVE run of one game keeps every game of its name unpickable, as the twin guard does', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup(VPX_ONLY, 2);
        await liveRun(tournamentId, roomId, BTILC, 'btilc-2020');

        const res = await request(await app()).get(`/api/rooms/${roomId}/game-availability/${tournamentId}`).expect(200);
        const row = (res.body.games as Array<{ global_game_id: string; available: boolean; lastStatus: string }>)
            .find(r => r.global_game_id === 'btilc-2022')!;
        expect(row.available).toBe(false);
        expect(row.lastStatus).toBe('ACTIVE');
        expect(await TournamentEngine.getInstance().isGameEligible(tournamentId, BTILC, undefined, { globalGameId: 'btilc-2022' })).toBe(false);

        const choices = await buildGameAutocompleteChoices(
            { id: tournamentId, mode: 'pinball', game_room_id: roomId, platform_rules: VPX_ONLY }, BTILC,
        );
        for (const c of choices) expect(c.name).toMatch(/\(recently played\)$/);
    });

    it('a recent run under a variant name still cools down a game picked by id', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();
        await recentRun(tournamentId, roomId, `${BTILC} (VPW)`, 'some-other-row');

        const res = await pick(roomId, { tournamentId, gameName: BTILC, globalGameId: 'btilc-2022' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/cooldown/);

        const list = await request(await app()).get(`/api/rooms/${roomId}/game-availability/${tournamentId}`).expect(200);
        const row = (list.body.games as Array<{ global_game_id: string; available: boolean }>).find(r => r.global_game_id === 'btilc-2022')!;
        expect(row.available).toBe(false);
    });

    it('every catalogue:<id> choice carries its label even when the 25-choice cut splits its name', async () => {
        await bigTrouble();
        for (let i = 1; i <= 23; i++) await game(`tab-${i}`, `Big Tab ${String(i).padStart(2, '0')}`, 'Williams', 1990);
        await game('bt-unique', 'Big Top', 'Gottlieb', 1964);
        const { tournamentId, roomId } = await setup(VPX_ONLY);

        const choices = await buildGameAutocompleteChoices(
            { id: tournamentId, mode: 'pinball', game_room_id: roomId, platform_rules: VPX_ONLY }, 'Big T',
        );

        expect(choices).toHaveLength(25);
        const shared = choices.filter(c => c.value.startsWith(CATALOGUE_CHOICE_PREFIX));
        expect(shared.length).toBeGreaterThan(0);
        expect(shared.length).toBeLessThan(3);
        for (const c of shared) expect(c.name).toMatch(/^Big Trouble in Little China \(Original \d{4}, /);
    });

    it('each game of a shared name shows its own all-time high', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();
        const db = await getDatabase();
        for (const [gid, score, who] of [['btilc-2020', 500, 'Ann'], ['btilc-2022', 300, 'Bob']] as const) {
            const gameId = crypto.randomUUID();
            await db.run(
                `INSERT INTO games (id, tournament_id, name, status, start_date, end_date, game_room_id, global_game_id)
                 VALUES (?, ?, ?, 'COMPLETED', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z', ?, ?)`,
                gameId, tournamentId, BTILC, roomId, gid,
            );
            await db.run(
                `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp)
                 VALUES (?, ?, 'COMMUNITY', ?, ?, ?, ?)`,
                `${gameId}-${who.toLowerCase()}`, gameId, `u-${who}`, who, score, new Date().toISOString(),
            );
        }

        const res = await request(await app()).get(`/api/rooms/${roomId}/game-availability/${tournamentId}`).expect(200);
        const byId = Object.fromEntries((res.body.games as Array<{ global_game_id: string; allTimeHigh: number | null; allTimeHighPlayer: string | null }>)
            .map(r => [r.global_game_id, [r.allTimeHigh, r.allTimeHighPlayer]]));
        expect(byId['btilc-2020']).toEqual([500, 'Ann']);
        expect(byId['btilc-2022']).toEqual([300, 'Bob']);
        expect(byId['btilc-2026']).toEqual([null, null]);
    });
});

describe('admin queue-on-behalf with a catalogue id', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    it('links the chosen game and its table; a second game of the name is not a duplicate', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup();
        const url = `/api/rooms/${roomId}/admin/tournaments/${tournamentId}/queue`;
        const a = await app();

        const first = await request(a).post(url).set('Authorization', `Bearer ${adminToken(roomId)}`)
            .send({ forUserId: PLAYER, gameName: BTILC, globalGameId: 'btilc-2022', vpsTableId: 'btilc-2022-t1' });
        expect(first.status).toBe(200);
        expect(first.body.queue[0].global_game_id).toBe('btilc-2022');
        expect(first.body.queue[0].picked_vps_table_id).toBe('btilc-2022-t1');

        const again = await request(a).post(url).set('Authorization', `Bearer ${adminToken(roomId)}`)
            .send({ forUserId: PLAYER, gameName: BTILC, globalGameId: 'btilc-2022' });
        expect(again.status).toBe(409);

        const other = await request(a).post(url).set('Authorization', `Bearer ${adminToken(roomId)}`)
            .send({ forUserId: PLAYER, gameName: BTILC, globalGameId: 'btilc-2026' });
        expect(other.status).toBe(200);
        const links = (await queuedRows(tournamentId)).map(r => r.global_game_id).sort();
        expect(links).toEqual(['btilc-2022', 'btilc-2026']);
    });
});

describe('the Picks list: one row per catalogue game', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    it('lists each game of a shared name with its id and a label; a unique name gets none', async () => {
        await bigTrouble();
        await game('mm', 'Medieval Madness', 'Williams', 1997);
        const { roomId, tournamentId } = await setup(VPX_ONLY);

        const res = await request(await app()).get(`/api/rooms/${roomId}/game-availability/${tournamentId}`).expect(200);

        const rows = res.body.games as Array<{ name: string; global_game_id: string; disambiguation: string | null }>;
        const tied = rows.filter(r => r.name === BTILC);
        // The AtGames-only game is not offered to a VPX tournament.
        expect(tied.map(r => r.global_game_id).sort()).toEqual(['btilc-2020', 'btilc-2022', 'btilc-2026']);
        const label = Object.fromEntries(tied.map(r => [r.global_game_id, r.disambiguation]));
        expect(label['btilc-2020']).toBe('Original 2020, Viktor Lopez');
        expect(label['btilc-2022']).toBe('Original 2022, Balutito and team');
        expect(label['btilc-2026']).toBe('Original 2026, Vpxpinballwizards and team');
        expect(rows.find(r => r.name === 'Medieval Madness')?.disambiguation).toBeNull();
    });

    it('cools down only the game that was played', async () => {
        await bigTrouble();
        const { roomId, tournamentId } = await setup(VPX_ONLY);
        await recentRun(tournamentId, roomId, BTILC, 'btilc-2022');

        const res = await request(await app()).get(`/api/rooms/${roomId}/game-availability/${tournamentId}`).expect(200);

        const byId = Object.fromEntries((res.body.games as Array<{ global_game_id: string; available: boolean }>)
            .map(r => [r.global_game_id, r.available]));
        expect(byId['btilc-2022']).toBe(false);
        expect(byId['btilc-2020']).toBe(true);
        expect(byId['btilc-2026']).toBe(true);
    });
});

describe('/pick-status pick_deadline', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    it('is the designation time plus the tournament\'s window for that picker', async () => {
        const { roomId, tournamentId } = await setup(null);
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET winner_pick_window_min = 45, runnerup_pick_window_min = 20 WHERE id = ?', tournamentId);
        const at = '2026-12-04T10:00:00.000Z';
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, game_room_id)
             VALUES (?, ?, '[Pending Pick]', 'QUEUED', ?, 'WINNER', ?, ?),
                    (?, ?, '[Pending Pick]', 'QUEUED', ?, 'RUNNER_UP', ?, ?),
                    (?, ?, '[Pending Pick]', 'QUEUED', ?, NULL, NULL, ?)`,
            'slot-w', tournamentId, PLAYER, at, roomId,
            'slot-r', tournamentId, PLAYER, '2026-12-04T11:00:00.000Z', roomId,
            'slot-n', tournamentId, PLAYER, roomId,
        );

        const res = await request(await app())
            .get(`/api/rooms/${roomId}/pick-status`)
            .set('Authorization', `Bearer ${playerToken()}`)
            .expect(200);

        const bySlot = Object.fromEntries(res.body.pendingPicks.map((p: { pick_slot_id: string; pick_deadline: string | null }) => [p.pick_slot_id, p.pick_deadline]));
        expect(bySlot['slot-w']).toBe('2026-12-04T10:45:00.000Z');
        expect(bySlot['slot-r']).toBe('2026-12-04T11:20:00.000Z');
        expect(bySlot['slot-n']).toBeNull();
        expect(res.body.pendingPicks[0]).not.toHaveProperty('winner_pick_window_min');
    });
});

describe('Discord autocomplete for shared names', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    it('offers one labelled choice per game of a shared name, valued by id; a unique name stays a plain name', async () => {
        await bigTrouble();
        await game('bt-unique', 'Big Top', 'Gottlieb', 1964);
        const { tournamentId, roomId } = await setup(VPX_ONLY);

        const choices = await buildGameAutocompleteChoices(
            { id: tournamentId, mode: 'pinball', game_room_id: roomId, platform_rules: VPX_ONLY }, 'Big T',
        );

        const tied = choices.filter(c => c.value.startsWith(CATALOGUE_CHOICE_PREFIX));
        expect(tied.map(c => c.value).sort()).toEqual([
            `${CATALOGUE_CHOICE_PREFIX}btilc-2020`, `${CATALOGUE_CHOICE_PREFIX}btilc-2022`, `${CATALOGUE_CHOICE_PREFIX}btilc-2026`,
        ]);
        expect(tied.map(c => c.name)).toContain(`${BTILC} (Original 2022, Balutito and team)`);
        expect(choices).toContainEqual({ name: 'Big Top', value: 'Big Top' });
        for (const c of choices) {
            expect(c.name.length).toBeLessThanOrEqual(100);
            expect(c.value.length).toBeLessThanOrEqual(100);
        }
    });

    it('a name only one game in the tournament can take is a plain choice, even if the catalogue holds more', async () => {
        await game('atg-only', 'Space Shuttle', 'Taito do Brasil', 1985, { platforms: ['atgames_native'] });
        await game('wms', 'Space Shuttle', 'Williams', 1984);
        const { tournamentId, roomId } = await setup(VPX_ONLY);

        const choices = await buildGameAutocompleteChoices(
            { id: tournamentId, mode: 'pinball', game_room_id: roomId, platform_rules: VPX_ONLY }, 'Space Shuttle',
        );

        expect(choices).toEqual([{ name: 'Space Shuttle', value: 'Space Shuttle' }]);
    });

    it('reads its values back', () => {
        expect(parseGameChoice(`${CATALOGUE_CHOICE_PREFIX}btilc-2022`)).toEqual({ gameName: null, globalGameId: 'btilc-2022' });
        expect(parseGameChoice('Medieval Madness')).toEqual({ gameName: 'Medieval Madness', globalGameId: null });
    });

    it('keeps the name whole and shortens only the label to fit 100 characters', () => {
        const name = 'A'.repeat(70);
        const label = choiceLabel(name, 'Original 2022, Somebody With A Very Long Name and team', '(recently played)');
        expect(label.length).toBeLessThanOrEqual(100);
        expect(label.startsWith(`${name} (Original`)).toBe(true);
        expect(label.endsWith('(recently played)')).toBe(true);
    });
});

describe('Discord /pick-game with a shared-name choice', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    function interaction(tournamentName: string, userId: string, guildId: string, game: string) {
        const replies: unknown[] = [];
        const i = {
            user: { id: userId, tag: `${userId}#0000`, displayName: 'Tester', toString: () => `<@${userId}>` },
            guildId,
            options: {
                getString: (name: string) => (name === 'tournament' ? tournamentName : name === 'game' ? game : null),
                getBoolean: () => null,
                getUser: () => null,
            },
            deferReply: async () => {},
            editReply: async (p: unknown) => { replies.push(p); return p; },
            reply: async (p: unknown) => { replies.push(p); return p; },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any;
        return { i, replies };
    }

    async function discordSetup() {
        const { roomId, tournamentId } = await setup(VPX_ONLY);
        const guildId = `guild-${roomId}`;
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', guildId);
        const db = await getDatabase();
        const t = await db.get<{ name: string }>('SELECT name FROM tournaments WHERE id = ?', tournamentId);
        return { roomId, tournamentId, guildId, name: t!.name };
    }

    it('activates the game the choice named, under its real name, linked', async () => {
        await bigTrouble();
        const { tournamentId, guildId, name } = await discordSetup();
        const { pickgame } = await import('../discord/commands/pickgame.js');

        const { i } = interaction(name, '333333333333333333', guildId, `${CATALOGUE_CHOICE_PREFIX}btilc-2026`);
        await pickgame.execute(i);

        const db = await getDatabase();
        const active = await db.get(`SELECT name, global_game_id FROM games WHERE tournament_id = ? AND status = 'ACTIVE'`, tournamentId);
        expect(active).toEqual({ name: BTILC, global_game_id: 'btilc-2026' });
    });

    it('refuses a choice the tournament does not allow', async () => {
        await bigTrouble();
        const { tournamentId, guildId, name } = await discordSetup();
        const { pickgame } = await import('../discord/commands/pickgame.js');

        const { i, replies } = interaction(name, '444444444444444444', guildId, `${CATALOGUE_CHOICE_PREFIX}btilc-atg`);
        await pickgame.execute(i);

        expect(String(replies.at(-1))).toMatch(/platform|not available/i);
        expect(await queuedRows(tournamentId)).toHaveLength(0);
    });
});

describe('formatDisambiguation', () => {
    it('reads maker, year and the first author', () => {
        expect(formatDisambiguation({ manufacturer: 'Original', year: 2022, authors: ['Balutito', 'Sixtoe'] })).toBe('Original 2022, Balutito and team');
        expect(formatDisambiguation({ manufacturer: 'Williams', year: 1984, authors: [] })).toBe('Williams 1984');
        expect(formatDisambiguation({ manufacturer: null, year: null, authors: ['Solo'] })).toBe('Solo');
        expect(formatDisambiguation({})).toBe('');
    });
});

describe('auto-pick from the queues carries the game they named', () => {
    beforeEach(async () => { await setupTestDb(); PickAwardGate.invalidate(); });

    it('names the one game the contributing rows agree on, else nothing', async () => {
        await bigTrouble();
        const { tournamentId } = await setup();
        const engine = TournamentEngine.getInstance();
        const a = await engine.queueGame(tournamentId, BTILC, undefined, undefined, PLAYER, { globalGameId: 'btilc-2022', vpsTableId: 'btilc-2022-t1' });
        const b = await engine.queueGame(tournamentId, BTILC, undefined, undefined, ADMIN, { globalGameId: 'btilc-2022' });

        expect(await AutoPickSignalService.contributorsCatalogueGame([
            { userId: PLAYER, gameIds: [a.id], points: 3 },
            { userId: ADMIN, gameIds: [b.id], points: 3 },
        ])).toEqual({ globalGameId: 'btilc-2022', vpsTableId: 'btilc-2022-t1' });

        const c = await engine.queueGame(tournamentId, BTILC, undefined, undefined, '222222222222222222', { globalGameId: 'btilc-2026' });
        expect(await AutoPickSignalService.contributorsCatalogueGame([
            { userId: PLAYER, gameIds: [a.id], points: 3 },
            { userId: '222222222222222222', gameIds: [c.id], points: 3 },
        ])).toBeUndefined();
    });
});
