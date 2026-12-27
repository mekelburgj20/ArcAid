import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { _resetForTesting, getDatabase } from '../database/database.js';
import { retypedScoresToGlobal } from '../database/migrations/retypedScoresToGlobal.js';
import * as websocket from '../api/websocket.js';

/** B53 - scores deleted and typed again within minutes, before v2.324.5, go back on Global. */

const ANN = '100000000000000001';
const GAME = 'gg-b53';
let roomId: string;
let daily: string;
let card: string;

const run = async () => retypedScoresToGlobal(await getDatabase());
const live = async () => (await getDatabase()).all<any[]>('SELECT * FROM global_scores WHERE deleted_at IS NULL ORDER BY submitted_at');
const sql = async (q: string, ...a: unknown[]) => (await getDatabase()).run(q, ...a);

/** The Global copy of the first score, deleted (or not) at a time. */
async function copy(o: { deleted?: string | null; score?: number; secret?: number; game?: string; room?: string | null; user?: string; source?: string } = {}) {
    const id = crypto.randomUUID();
    const user = o.user ?? ANN;
    await sql(`INSERT INTO global_scores (id, global_game_id, player_id, submitted_by_user_id, iscored_username, score, origin_type, origin_game_room_id,
                   exclude_from_global, submitted_at, deleted_at, source)
               VALUES (?, ?, ?, ?, 'Ann', ?, 'game_room', ?, ?, '2026-11-02T11:00:00.000Z', ?, ?)`,
        id, o.game ?? GAME, user, user, o.score ?? 900, o.room === undefined ? roomId : o.room, o.secret ?? 0,
        o.deleted === undefined ? '2026-11-02 11:55:00' : o.deleted, o.source ?? 'tournament');
    return id;
}
/** The room score typed at 12:00. */
async function typed(o: { at?: string; source?: string; user?: string | null; game?: string | null; name?: string; same?: number; score?: number } = {}) {
    const res = await sql(
        `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source, submitted_from_room_id,
             submitted_during_tournament_id, submitted_by_user_id, global_game_id, created_at, engine, device, platform, photo_url, same_play_of)
         VALUES (?, ?, ?, 'ann', ?, ?, ?, ?, ?, ?, ?, ?, 'vpx', 'pc', 'vpx', '/p.png', ?)`,
        o.name ?? 'Taxi', roomId, card, o.user === undefined ? ANN : o.user, o.score ?? 900, o.source ?? 'tournament', roomId, daily,
        o.user === undefined ? ANN : o.user, o.game === undefined ? GAME : o.game, o.at ?? '2026-11-02 12:00:00', o.same ?? null);
    return res.lastID!;
}

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom('b53', 'B53');
    daily = await createTestTournament(roomId, { name: 'Daily' });
    await sql(`INSERT INTO global_games (id, name, type, platforms, status) VALUES (?, 'Taxi', 'pinball', '["vpx"]', 'approved'), ('gg-other', 'Whirlwind', 'pinball', '["vpx"]', 'approved')`, GAME);
    card = crypto.randomUUID();
    await sql(`INSERT INTO games (id, tournament_id, name, status, game_room_id, global_game_id) VALUES (?, ?, 'Taxi', 'ACTIVE', ?, ?)`, card, daily, roomId, GAME);
});

describe('B53 - what goes back', () => {
    it('a score typed again five minutes after its delete, as the fan-out would have written it, and once', async () => {
        const emit = vi.spyOn(websocket, 'emitScoreNewGlobal');
        await copy();
        const id = await typed();
        await sql(`INSERT INTO global_leaderboard_cache (global_game_id, scope, rankings, generated_at) VALUES (?, 'global', '{}', 'x')`, GAME);
        // The first delete's own tombstone: written before the score was typed again.
        await sql(`INSERT INTO deleted_score_suppressions (game_id, iscored_username_lower, suppressed_score, deleted_at) VALUES (?, 'ann', 900, '2026-11-02 11:55:00')`, card);
        expect(await run()).toEqual({ restored: [id], skipped: {} });
        expect(await live()).toMatchObject([{
            global_game_id: GAME, player_id: ANN, submitted_by_user_id: ANN, iscored_username: 'ann', score: 900, photo_url: '/p.png',
            origin_type: 'game_room', origin_game_room_id: roomId, origin_game_id: card, submitted_from_room_id: roomId,
            submitted_during_tournament_id: daily, exclude_from_global: 0, submitted_at: '2026-11-02T12:00:00.000Z',
            engine: 'vpx', device: 'pc', platform: 'vpx', source: 'tournament',
        }]);
        expect(await (await getDatabase()).all('SELECT * FROM global_leaderboard_cache')).toEqual([]);
        expect(await (await getDatabase()).all('SELECT * FROM lobby_feed_events')).toEqual([]);
        expect(emit).not.toHaveBeenCalled();
        expect(await run()).toEqual({ restored: [], skipped: { 'already on Global': [id] } });
        expect(await live()).toHaveLength(1);
    });

    it('two rows of one play get one copy', async () => {
        await copy();
        const first = await typed({ source: 'community' });
        const second = await typed({ at: '2026-11-02 12:02:00', same: first });
        expect(await run()).toEqual({ restored: [first], skipped: { 'already on Global': [second] } });
        expect(await live()).toHaveLength(1);
    });

    it('with no link of its own, a score is placed by its name, and a name two games share is not', async () => {
        await sql('UPDATE games SET global_game_id = NULL');
        await copy();
        const id = await typed({ game: null });
        await sql(`INSERT INTO global_games (id, name, type, platforms, status, manufacturer) VALUES ('gg-twin', 'Taxi', 'pinball', '["vpx"]', 'approved', 'Someone')`);
        expect(await run()).toEqual({ restored: [], skipped: { 'no catalogue game': [id] } });
        await sql(`DELETE FROM global_games WHERE id = 'gg-twin'`);
        expect((await run()).restored).toEqual([id]);
    });
});

describe('B53 - what stays off', () => {
    const left = async (reason: string, id: number) => {
        expect(await run()).toEqual({ restored: [], skipped: { [reason]: [id] } });
    };
    const notLookedAt = async () => expect(await run()).toEqual({ restored: [], skipped: {} });

    it('sharing off, under the score\'s login or the linked one', async () => {
        await copy();
        const id = await typed();
        await sql(`INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES ('google:9', ?)`, ANN);
        await sql(`INSERT INTO user_preferences (discord_user_id, share_to_global) VALUES ('google:9', 0)`);
        await left('sharing is off', id);
        await sql(`DELETE FROM user_preferences`);
        await sql(`INSERT INTO user_preferences (discord_user_id, share_to_global) VALUES (?, 0)`, ANN);
        await left('sharing is off', id);
    });

    it('a copy the player kept private, and a room that is not on Global', async () => {
        await copy({ secret: 1 });
        const id = await typed();
        await left('kept private', id);
        await sql('UPDATE global_scores SET exclude_from_global = 0');
        await sql(`INSERT INTO game_room_settings (game_room_id, key, value) VALUES (?, 'GLOBAL_SCOREBOARD_ENABLED', 'false')`, roomId);
        await left('the room is not on Global', id);
    });

    it('a score deleted since: its own copy, or either tombstone', async () => {
        await copy();
        const own = await copy({ deleted: '2026-11-03 09:00:00' });
        const id = await typed();
        await left('deleted since', id);
        await sql('DELETE FROM global_scores WHERE id = ?', own);
        await sql(`INSERT INTO deleted_score_suppressions (game_id, iscored_username_lower, suppressed_score, deleted_at) VALUES (?, 'ann', 900, '2026-11-03 09:00:00')`, card);
        await left('deleted since', id);
        await sql('DELETE FROM deleted_score_suppressions');
        await sql(`INSERT INTO auto_score_suppressions (source, owner_key, game_key, score) VALUES ('vpx', ?, 'taxi', 900)`, ANN);
        await left('deleted since', id);
    });

    it('one already on Global, from another room or under the linked login', async () => {
        await copy();
        const other = await copy({ deleted: null, room: null });
        const id = await typed();
        await left('already on Global', id);
        await sql(`INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES ('google:9', ?)`, ANN);
        await sql(`UPDATE global_scores SET player_id = 'google:9', submitted_by_user_id = 'google:9' WHERE id = ?`, other);
        await left('already on Global', id);
    });

    it('one typed long after, one removed after a report, and one of another game', async () => {
        const gone = await copy();
        const id = await typed({ at: '2026-11-02 13:00:00' });
        await left('typed more than 30 minutes later', id);
        await sql(`UPDATE score_history SET created_at = '2026-11-02 12:00:00'`);
        await sql(`INSERT INTO score_reports (id, score_id, reporter_discord_id, resolved_at, resolution) VALUES ('r', ?, 'x', 'then', 'deleted')`, gone);
        await left('removed after a report', id);
        await sql(`UPDATE score_reports SET resolution = 'dismissed'`);
        await sql(`UPDATE global_scores SET global_game_id = 'gg-other'`);
        await left('the deleted copy is of another game', id);
    });

    it('guests, iScored and machine scores, scores since the fix, and old scores with no Global history', async () => {
        await copy();
        await typed({ user: null });
        for (const source of ['sync', 'vpx', 'atgames']) await typed({ source });
        await typed({ score: 901 });
        await notLookedAt();
        await copy({ deleted: '2026-12-20 11:55:00', score: 77 });
        await typed({ score: 77, at: '2026-12-20 12:00:00' });
        await notLookedAt();
    });

    it('a score still there from before the delete', async () => {
        await copy();
        await typed({ at: '2026-11-02 11:50:00' });
        await notLookedAt();
    });
});

it('runs at a start on a database that has not had it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b53-'));
    const before = process.env.DB_PATH;
    await _resetForTesting();
    process.env.DB_PATH = path.join(dir, 'a.db');
    try {
        await getDatabase();
        roomId = await createTestRoom('b53', 'B53');
        daily = await createTestTournament(roomId, { name: 'Daily' });
        await sql(`INSERT INTO global_games (id, name, type, platforms, status) VALUES (?, 'Taxi', 'pinball', '["vpx"]', 'approved')`, GAME);
        await sql(`INSERT INTO games (id, tournament_id, name, status, game_room_id) VALUES (?, ?, 'Taxi', 'ACTIVE', ?)`, card, daily, roomId);
        await copy();
        await typed({ game: null });
        await sql(`DELETE FROM schema_migrations WHERE name = '275_retyped_scores_to_global'`);
        await _resetForTesting();
        expect(await live()).toHaveLength(1);
        expect(await (await getDatabase()).get(`SELECT name FROM schema_migrations WHERE name LIKE '275%'`)).toBeTruthy();
    } finally {
        await _resetForTesting();
        if (before === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = before;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
