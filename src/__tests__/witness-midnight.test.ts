import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { WitnessEvidenceService } from '../services/WitnessEvidenceService.js';

/**
 * W123.1 — Midnight Madness, end to end through `GET /api/witness/score`:
 * stored, evaluated, flagged on the board. Nothing is refused and no rank
 * moves, `witness_flag_mode` = prevent included. The rule itself is
 * `midnight-rule.test.ts`.
 */

const USER = '123456789012345678';
const OTHER = '223456789012345678';
const DESKTOP = 'castcade-install-uuid-midnight';
const CABINET = 'cabinet-uuid-midnight';

const at = (iso: string) => Date.parse(iso) / 1000;

/**
 * The owner's game: LAST CALL, Congo, 2026-12-01 (Castcade 0.2.52). The score,
 * ROM, end, offset and `ran` are the real ones (the counter went up at
 * 08:01:47Z, ball 3). The START IS NOT: it was not recorded, so this is a
 * PLAUSIBLE FIXTURE VALUE, about 20 minutes before the end.
 */
const OWNERS_START_FIXTURE = at('2026-12-01T07:45:00Z');
const OWNERS_GAME = {
    table: 'Congo', rom: 'congo_21', score: 845_607_280,
    started: OWNERS_START_FIXTURE, ended: at('2026-12-01T08:04:48Z'),
    reason: 'game_over', utc_offset: -480,
    midnight: JSON.stringify({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran: true }),
};

/** Integrity evidence that passes every default rule, as Castcade sends it. */
const PASSING = {
    vps_game: '0-GeiE03', table_sha256: 'a'.repeat(64),
    ini: JSON.stringify({ set: 0, stock: true, flippers: false, difficulty: 0.5, accel: false }),
    build: JSON.stringify({
        vpx: { sha256: 'b'.repeat(64), version: '10.8.0', family: 'official' },
        vpinmame: { sha256: 'c'.repeat(64), version: '3.6.0', family: 'official' }, cheat: false,
    }),
};

let app: express.Express;
let roomId: string;

const bearer = (id: string) => `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: id, username: id })}`;

async function pair(device: string, type?: 'desktop'): Promise<string> {
    const code = await request(app).post('/api/me/witness/pairing-code').set('Authorization', bearer(USER)).send({});
    const res = await request(app).get('/api/witness/pair')
        .query({ code: code.body.code, device, username: 'Owner', ...(type ? { type } : {}) });
    const { WitnessService } = await import('../services/WitnessService.js');
    await WitnessService.setDeviceTarget(USER, device, { roomId, tournamentId: null });
    return res.body.token as string;
}

async function board(name = 'Congo', over: { mode?: string; globalGameId?: string } = {}) {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, integrity_mode)
         VALUES (?, 'Weekly', 'WG', 'pinball', '{}', 1, ?, 'rotation', ?)`,
        tournamentId, roomId, over.mode ?? 'open',
    );
    const gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date, global_game_id)
         VALUES (?, ?, ?, 'ACTIVE', ?, '2026-11-01T00:00:00Z', ?)`,
        gameId, tournamentId, name, roomId, over.globalGameId ?? null,
    );
    return { tournamentId, gameId };
}

async function catalogue(name: string, vpsId: string | null = null) {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, vps_id) VALUES (?, ?, 'pinball', 'approved', ?)`, id, name, vpsId,
    );
    return id;
}

const send = (device: string, token: string, query: Record<string, unknown>) =>
    request(app).get('/api/witness/score').query({ device, token, ...query });

async function stored(score: number) {
    const db = await getDatabase();
    return db.all<Array<{
        outcome: string; utc_offset: number | null; midnight: string | null; device_started_ts: number | null;
        midnight_result: string | null; verdict: string | null; reasons: string; score_history_id: number | null;
    }>>(
        `SELECT outcome, utc_offset, midnight, device_started_ts, midnight_result, verdict, reasons, score_history_id
           FROM witness_evidence WHERE score = ? ORDER BY id`, score,
    );
}

const publicRead = async (tournamentId: string) =>
    (await request(app).get(`/api/rooms/${roomId}/tournaments/${tournamentId}/integrity`)).body;

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    const { default: integrityRouter } = await import('../api/routes/integrity.js');
    app.use('/api', globalRouter);
    app.use('/api', integrityRouter);
    roomId = await createTestRoom();
    const db = await getDatabase();
    for (const user of [USER, OTHER]) {
        await db.run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, user, roomId);
    }
}, 30_000);

describe('the owner\'s game (2026-12-01)', () => {
    it('lands, keeps its pass, and is flagged as counted by the machine', async () => {
        const { tournamentId, gameId } = await board();
        const token = await pair(DESKTOP, 'desktop');
        const res = await send(DESKTOP, token, { ...OWNERS_GAME, ...PASSING });
        expect(res.body).toMatchObject({ ok: true, status: 'ingested' });
        expect(res.body.reasons).toBeUndefined();

        const [row] = await stored(OWNERS_GAME.score);
        expect(row).toMatchObject({
            outcome: 'ingested', midnight_result: 'counted', utc_offset: -480,
            device_started_ts: OWNERS_START_FIXTURE, verdict: 'pass', reasons: '[]',
        });
        expect(JSON.parse(row!.midnight!)).toEqual({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran: true });

        const body = await publicRead(tournamentId);
        const id = String(row!.score_history_id);
        expect(body.midnights).toEqual({ [id]: { by: 'counted' } });
        // Its own map: the Sanctioned verdict is exactly what it would have been.
        expect(body.verdicts).toEqual({ [id]: { verdict: 'pass', reasons: [] } });

        const { LeaderboardService } = await import('../services/LeaderboardService.js');
        expect((await LeaderboardService.getForGame(gameId)).map(e => e.score)).toEqual([OWNERS_GAME.score]);

        // The runner's rows read the stored evidence back whole.
        expect((await WitnessEvidenceService.listForTournament(tournamentId))[0]).toMatchObject({
            midnightResult: 'counted', deviceStartedTs: OWNERS_START_FIXTURE, playedAt: '2026-12-01 08:04:48', verdict: 'pass',
            evidence: {
                vpsGame: '0-GeiE03', utcOffset: -480, midnightOnly: false,
                midnight: { setting: 'on', adjustment: 'A.2 14 Special Mode', ran: true },
            },
        });
        // And so does the player's own list.
        expect((await WitnessEvidenceService.recentPlaysForUser(USER))[0]).toMatchObject({ midnight: 'counted' });
    });

    it('is flagged without utc_offset too', async () => {
        const { tournamentId } = await board();
        const token = await pair(DESKTOP, 'desktop');
        const { utc_offset: _dropped, ...noOffset } = OWNERS_GAME;
        expect((await send(DESKTOP, token, noOffset)).body.status).toBe('ingested');
        const [row] = await stored(OWNERS_GAME.score);
        expect(row).toMatchObject({ midnight_result: 'counted', utc_offset: null });
        expect((await publicRead(tournamentId)).midnights).toEqual({ [String(row!.score_history_id)]: { by: 'counted' } });
    });

    it('still ranks first in an event with witness_flag_mode = prevent', async () => {
        const db = await getDatabase();
        const { EventService } = await import('../services/EventService.js');
        const { EventResultService } = await import('../services/EventResultService.js');
        const { LeaderboardService } = await import('../services/LeaderboardService.js');
        const tournamentId = crypto.randomUUID();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, witness_flag_mode)
             VALUES (?, 'LAST CALL', 'DG', 'pinball', '{"timezone":"UTC"}', 1, ?, 'event', 'prevent')`,
            tournamentId, roomId,
        );
        const [round] = await EventService.createOrUpdateEvent(tournamentId, {
            rounds: [{
                roundNo: 1, gameName: 'Congo',
                scheduledStartAt: '2026-12-01T02:00:00.000Z', scheduledEndAt: '2026-12-02T02:00:00.000Z',
            }],
            checkinRequired: false,
        });
        await db.run(`UPDATE games SET status = 'ACTIVE' WHERE id = ?`, round!.id);
        await db.run(
            `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source,
                submitted_during_tournament_id, submitted_by_user_id, platform, engine, device, created_at)
             VALUES ('Congo', ?, ?, 'Other', ?, 500000000, 'tournament', ?, ?, 'vpx', 'vpx', 'pc', '2026-12-01 05:00:00')`,
            roomId, round!.id, OTHER, tournamentId, OTHER,
        );

        const token = await pair(DESKTOP, 'desktop');
        expect((await send(DESKTOP, token, { ...OWNERS_GAME, ...PASSING })).body.status).toBe('ingested');
        const [row] = await stored(OWNERS_GAME.score);
        expect(row).toMatchObject({ midnight_result: 'counted', verdict: 'pass' });

        const event = (await db.get('SELECT * FROM tournaments WHERE id = ?', tournamentId)) as Parameters<typeof EventResultService.getRoundBoardDetail>[0];
        const roundRow = (await db.get('SELECT * FROM games WHERE id = ?', round!.id)) as Parameters<typeof EventResultService.getRoundBoardDetail>[1];
        const standings = (await EventResultService.getRoundBoardDetail(event, roundRow)).board;
        expect(standings.scores.map(e => e.score)).toEqual([OWNERS_GAME.score, 500_000_000]);
        expect(standings.notCounted).toEqual([]);
        expect((await LeaderboardService.getForGame(round!.id)).map(e => [e.rank, e.score]))
            .toEqual([[1, OWNERS_GAME.score], [2, 500_000_000]]);
    });
});

describe('what each game is stored and shipped as', () => {
    const ACROSS = { started: at('2026-12-01T07:50:00Z'), ended: at('2026-12-01T08:10:00Z'), utc_offset: -480, reason: 'game_over' };

    it('ran false across midnight: not flagged; on Junk Yard: flagged', async () => {
        const congo = await board('Congo');
        const junk = await board('Junk Yard');
        const token = await pair(DESKTOP, 'desktop');
        const midnight = '{"ran":false}';
        expect((await send(DESKTOP, token, { ...ACROSS, table: 'Congo', rom: 'congo_21', score: 1000, midnight })).body.status).toBe('ingested');
        expect((await send(DESKTOP, token, { ...ACROSS, table: 'Junk Yard', rom: 'jy_12', score: 2000, midnight })).body.status).toBe('ingested');
        expect((await stored(1000))[0]!.midnight_result).toBe('cleared');
        expect((await publicRead(congo.tournamentId)).midnights).toEqual({});
        const [row] = await stored(2000);
        expect(row!.midnight_result).toBe('clock');
        expect((await publicRead(junk.tournamentId)).midnights).toEqual({ [String(row!.score_history_id)]: { by: 'clock' } });
    });

    it('neither param: not checked, and it still lands', async () => {
        const { tournamentId } = await board();
        const token = await pair(DESKTOP, 'desktop');
        const { utc_offset: _dropped, ...times } = ACROSS;
        expect((await send(DESKTOP, token, { ...times, table: 'Congo', rom: 'congo_21', score: 1000 })).body.status).toBe('ingested');
        expect((await stored(1000))[0]).toMatchObject({ midnight_result: 'not_checked', utc_offset: null, midnight: null });
        expect((await publicRead(tournamentId)).midnights).toEqual({});
        expect((await WitnessEvidenceService.listForTournament(tournamentId))[0]).toMatchObject({ midnightResult: 'not_checked', evidence: null });
    });

    it('malformed params and times never cost the score', async () => {
        await board();
        const token = await pair(DESKTOP, 'desktop');
        const bad = { table: 'Congo', rom: 'congo_21', reason: 'game_over' };
        const a = await send(DESKTOP, token, { ...bad, ...ACROSS, score: 1000, utc_offset: 'PST', midnight: '{not json', ...PASSING });
        expect(a.status).toBe(200);
        expect(a.body.status).toBe('ingested');
        // The other evidence survived, verdict included.
        expect((await stored(1000))[0]).toMatchObject({ midnight_result: 'not_checked', verdict: 'pass' });
        // No start at all, then one that is after the end.
        expect((await send(DESKTOP, token, { ...bad, score: 2000, ended: ACROSS.ended, utc_offset: -480 })).body.status).toBe('ingested');
        expect((await stored(2000))[0]).toMatchObject({ midnight_result: 'not_checked', device_started_ts: null, utc_offset: -480 });
        expect((await send(DESKTOP, token, { ...bad, score: 3000, started: ACROSS.ended, ended: ACROSS.started, utc_offset: -480 })).body.status).toBe('ingested');
        expect((await stored(3000))[0]!.midnight_result).toBe('not_checked');
    });

    it('the device\'s OWN times decide, never the clock_offset-corrected ones', async () => {
        const { tournamentId } = await board();
        const token = await pair(DESKTOP, 'desktop');
        // A clock set five hours ahead to reach midnight: on the server's clock the game was at 19:00 local.
        const res = await send(DESKTOP, token, { ...ACROSS, table: 'Congo', rom: 'congo_21', score: 1000, clock_offset: -18_000 });
        expect(res.body.status).toBe('ingested');
        expect((await stored(1000))[0]).toMatchObject({ midnight_result: 'clock', device_started_ts: ACROSS.started });
        expect(Object.values((await publicRead(tournamentId)).midnights)).toEqual([{ by: 'clock' }]);
        // And the other way round: only the corrected times would cross midnight.
        await send(DESKTOP, token, {
            table: 'Congo', rom: 'congo_21', score: 2000, reason: 'game_over', utc_offset: -480,
            started: ACROSS.started + 18_000, ended: ACROSS.ended + 18_000, clock_offset: -18_000,
        });
        expect((await stored(2000))[0]!.midnight_result).toBe('outside');
    });

    it('another title: the rule does not apply, and "not checked" is never said', async () => {
        await board('Theatre of Magic');
        const token = await pair(DESKTOP, 'desktop');
        await send(DESKTOP, token, { ...ACROSS, table: 'Theatre of Magic', rom: 'tom_13', score: 1000, midnight: '{"ran":true}' });
        const { utc_offset: _dropped, ...times } = ACROSS;
        await send(DESKTOP, token, { ...times, table: 'Theatre of Magic', rom: 'tom_13', score: 2000, ended: times.ended + 60 });
        expect((await stored(1000))[0]).toMatchObject({ midnight_result: null, utc_offset: -480 });
        expect((await stored(2000))[0]!.midnight_result).toBeNull();
    });

    it('the catalogue game decides the title, and the ROM family is the fallback', async () => {
        const linked = await catalogue('Congo', '0-GeiE03');
        const token = await pair(DESKTOP, 'desktop');
        // The room's own name, matched through the VPS game, with a ROM that says nothing.
        await board('Jungle Night', { globalGameId: linked });
        await send(DESKTOP, token, { ...ACROSS, table: 'whatever', rom: 'custom', vps_game: '0-GeiE03', score: 1000 });
        expect((await stored(1000))[0]).toMatchObject({ outcome: 'ingested', midnight_result: 'clock' });
        // A board the catalogue does not know: the ROM.
        await board('Local Table');
        await send(DESKTOP, token, { ...ACROSS, table: 'Local Table', rom: 'nbaf_31', score: 2000 });
        expect((await stored(2000))[0]).toMatchObject({ outcome: 'ingested', midnight_result: 'clock' });
    });

    it('a play that only reaches Global, or lands nowhere, is checked and stored too', async () => {
        const token = await pair(DESKTOP, 'desktop');
        await send(DESKTOP, token, { ...ACROSS, table: 'Congo', rom: 'congo_21', score: 1000 });
        expect((await stored(1000))[0]).toMatchObject({ outcome: 'no_match', midnight_result: 'clock' });
        await catalogue('WHO dunnit');
        await send(DESKTOP, token, { ...ACROSS, table: 'WHO dunnit', rom: null, score: 2000 });
        expect((await stored(2000))[0]).toMatchObject({ outcome: 'global', midnight_result: 'clock' });
        expect((await WitnessEvidenceService.recentPlaysForUser(USER))[0]).toMatchObject({ midnight: 'clock' });
    });

    it('a re-post answers as before and keeps the flag, whatever it carries the second time', async () => {
        const { tournamentId } = await board();
        const token = await pair(DESKTOP, 'desktop');
        const now = Math.floor(Date.now() / 1000);
        const play = { table: 'Congo', rom: 'congo_21', score: 1000, reason: 'game_over', started: now - 600, ended: now - 5 };
        expect((await send(DESKTOP, token, { ...play, midnight: '{"ran":true}' })).body.status).toBe('ingested');
        // No utc_offset: the play is timed from the real clock, so with an
        // offset it could straddle that offset's midnight and read `cleared`
        // (it did, run just after 00:00 UTC). Without one, `ran` false decides.
        expect((await send(DESKTOP, token, { ...play, midnight: '{"ran":false}' })).body.status).toBe('ingested');
        const rows = await stored(1000);
        expect(rows.map(r => [r.outcome, r.midnight_result])).toEqual([['ingested', 'counted'], ['duplicate', 'not_counted']]);
        expect((await publicRead(tournamentId)).midnights).toEqual({ [String(rows[0]!.score_history_id)]: { by: 'counted' } });
    });
});

describe('a cabinet', () => {
    const PLAY = {
        table: 'Congo (Williams 1995)', rom: 'congo_21', slug: 'vpx-congo', reason: 'game_over',
        started: at('2026-12-01T07:50:00Z'), ended: at('2026-12-01T08:10:00Z'),
    };

    it('is flagged and still has no verdict: no Flagged chip, no "no evidence" chip', async () => {
        const { tournamentId } = await board();
        const token = await pair(CABINET);
        expect((await send(CABINET, token, { ...PLAY, score: 1000, utc_offset: -480, midnight: '{"ran_span":true}' })).body.status).toBe('ingested');
        const [row] = await stored(1000);
        expect(row).toMatchObject({ midnight_result: 'clock', verdict: null, reasons: '[]' });
        const body = await publicRead(tournamentId);
        expect(body.midnights).toEqual({ [String(row!.score_history_id)]: { by: 'clock' } });
        expect(body.verdicts).toEqual({});
        expect((await WitnessEvidenceService.listForTournament(tournamentId))[0]).toMatchObject({
            midnightResult: 'clock', evidence: { midnightOnly: true, utcOffset: -480, midnight: { ran_span: true } },
        });
    });

    it.each<[string, 'desktop' | undefined, string]>([
        ['an older Castcade', 'desktop', DESKTOP], ['a cabinet', undefined, CABINET],
    ])('%s: the params change neither its Open play nor its Sanctioned outcome', async (_who, type, device) => {
        const token = await pair(device, type);
        const params = { utc_offset: -480, midnight: '{"ran":false}' };
        const open = await board();
        for (const [score, extra] of [[1000, {}], [2000, params]] as const) {
            expect((await send(device, token, { ...PLAY, score, ...extra })).body.status).toBe('ingested');
            expect((await stored(score))[0]).toMatchObject({ outcome: 'ingested', verdict: null, reasons: '[]' });
        }
        expect((await publicRead(open.tournamentId)).verdicts).toEqual({});

        await (await getDatabase()).run(`UPDATE tournaments SET integrity_mode = 'sanctioned' WHERE id = ?`, open.tournamentId);
        const answers = [];
        for (const [score, extra] of [[3000, {}], [4000, params]] as const) {
            answers.push((await send(device, token, { ...PLAY, score, ...extra })).body);
        }
        expect(answers[1]).toEqual(answers[0]);
        expect(answers[0].status).toBe(type === 'desktop' ? 'not_sanctioned' : 'no_match');
        const [without] = await stored(3000);
        const [withParams] = await stored(4000);
        expect(withParams).toMatchObject({ outcome: 'not_sanctioned', verdict: 'flagged', reasons: without!.reasons });
        expect(JSON.parse(without!.reasons)[0]).toMatch(/^no evidence came with this score/);
    });
});

describe('a moved play', () => {
    async function moved(query: Record<string, unknown>, score: number) {
        const db = await getDatabase();
        const { WitnessDevicePlayersService } = await import('../services/WitnessDevicePlayersService.js');
        const { WitnessPlayMoveService } = await import('../services/WitnessPlayMoveService.js');
        const token = await pair(DESKTOP, 'desktop');
        await request(app).get('/api/witness/heartbeat').query({ device: DESKTOP, token, clock_offset: '0' });
        const invite = await WitnessDevicePlayersService.createInvite(USER, DESKTOP);
        await WitnessDevicePlayersService.acceptInvite(OTHER, invite.code);
        await db.run(`UPDATE witness_device_players SET added_at = datetime('now', '-1 day')`);
        await send(DESKTOP, token, { table: 'Congo', rom: 'congo_21', reason: 'game_over', score, ...query });
        const id = (await db.get<{ id: number }>('SELECT id FROM witness_evidence WHERE score = ?', score))!.id;
        const move = await WitnessPlayMoveService.request({ actorId: OTHER, deviceId: DESKTOP, playIds: [id] });
        await WitnessPlayMoveService.accept(move.id, USER);
        return db.get<{ canonical_user_id: string; outcome: string; score_history_id: number }>(
            `SELECT canonical_user_id, outcome, score_history_id FROM witness_evidence
              WHERE score = ? AND moved_from_move_id IS NOT NULL`, score,
        );
    }

    it('carries its midnight facts, its integrity evidence and its flag to the receiver', async () => {
        const { tournamentId } = await board();
        const row = await moved({ ...OWNERS_GAME, ...PASSING }, OWNERS_GAME.score);
        expect(row).toMatchObject({ canonical_user_id: OTHER, outcome: 'ingested' });
        const rows = await stored(OWNERS_GAME.score);
        expect(rows).toHaveLength(2);
        const { score_history_id: _a, ...before } = rows[0]!;
        const { score_history_id: _b, ...after } = rows[1]!;
        expect(after).toEqual(before);
        expect((await publicRead(tournamentId)).midnights[String(row!.score_history_id)]).toEqual({ by: 'counted' });
    });

    it('keeps a clock flag on a play that has no observation to take a start from', async () => {
        // A Global-only play files no observation, so the move rebuilds
        // `startedTs` as the END: only the stored device start keeps the flag.
        await catalogue('Congo');
        const { started, ended, utc_offset } = { started: at('2026-12-01T07:50:00Z'), ended: at('2026-12-01T08:10:00Z'), utc_offset: -480 };
        const row = await moved({ started, ended, utc_offset }, 1000);
        expect(row).toMatchObject({ canonical_user_id: OTHER, outcome: 'global' });
        expect((await stored(1000)).map(r => [r.midnight_result, r.device_started_ts, r.utc_offset]))
            .toEqual([['clock', started, -480], ['clock', started, -480]]);
    });

    it('stays not checked when the device never sent a start', async () => {
        await catalogue('Congo');
        await moved({ ended: at('2026-12-01T08:00:00Z'), utc_offset: -480 }, 1000);
        // Rebuilt from the end time alone it would read as a game exactly on midnight.
        expect((await stored(1000)).map(r => r.midnight_result)).toEqual(['not_checked', 'not_checked']);
    });
});

describe('a host\'s reinstate of an over-the-limit play', () => {
    it('keeps the flag on the score it puts on the board', async () => {
        const { tournamentId, gameId } = await board();
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET max_attempts = 1 WHERE id = ?', tournamentId);
        const token = await pair(CABINET);
        const play = { table: 'Congo', rom: 'congo_21', reason: 'game_over', utc_offset: -480 };
        await send(CABINET, token, { ...play, score: 1000, started: at('2026-12-01T06:00:00Z'), ended: at('2026-12-01T06:10:00Z') });
        await send(CABINET, token, { ...play, score: 2000, started: at('2026-12-01T07:50:00Z'), ended: at('2026-12-01T08:10:00Z') });
        expect((await stored(2000))[0]).toMatchObject({ outcome: 'attempt_refused', midnight_result: 'clock' });
        expect((await publicRead(tournamentId)).midnights).toEqual({});

        const { AttemptService } = await import('../services/AttemptService.js');
        const attempts = await db.all<Array<{ id: number; status: string }>>('SELECT id, status FROM attempts WHERE game_id = ? ORDER BY id', gameId);
        await AttemptService.void(attempts.find(a => a.status === 'scored')!.id, 'host', tournamentId);
        const res = await AttemptService.reinstateAttempt(attempts.find(a => a.status === 'over_limit')!.id, tournamentId, 'host');
        expect((await publicRead(tournamentId)).midnights).toEqual({ [String(res.scoreHistoryId)]: { by: 'clock' } });
    });
});
