import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { AuditService } from '../services/AuditService.js';
import { CatalogueHealthService } from '../services/CatalogueHealthService.js';
import { CatalogueUnusedService, DELETE_UNUSED_MAX } from '../services/CatalogueUnusedService.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { WitnessPrivatePlayService } from '../services/WitnessPrivatePlayService.js';

/**
 * C23.6 (owner 2026-12-26) - deleting ticked rows of "No source id, nothing
 * uses it". Each row is tested again as it goes, by the list's own rule.
 */

const NAME = 'Nobody Plays This';
const by = { actor: 'root-1', ip: '127.0.0.1', correlationId: 'c1' };

async function game(over: Record<string, unknown> = {}): Promise<string> {
    return insert('global_games', { id: crypto.randomUUID(), name: NAME, type: 'pinball', status: 'approved', imported_from: 'manual', ...over });
}

/** One row of any table: what is not given and must be is filled in. */
async function insert(table: string, values: Record<string, unknown>): Promise<string> {
    const db = await getDatabase();
    const cols = await db.all<Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>>(`PRAGMA table_info(${table})`);
    const row: Record<string, unknown> = { ...values };
    for (const c of cols) {
        if (c.name in row || c.dflt_value !== null || (!c.notnull && !(c.pk && c.type === 'TEXT'))) continue;
        if (c.pk && c.type === 'INTEGER') continue;
        row[c.name] = c.type === 'TEXT' ? crypto.randomUUID() : 1;
    }
    await db.exec('PRAGMA foreign_keys = OFF');
    await db.run(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
    await db.exec('PRAGMA foreign_keys = ON');
    return String(row.id ?? '');
}

const exists = async (id: string) => !!(await (await getDatabase()).get('SELECT 1 FROM global_games WHERE id = ?', id));
async function listed(): Promise<string[]> {
    const report = await CatalogueHealthService.report();
    return report.checks.find(c => c.key === 'no_id_unused')!.items.flatMap(i => i.rows.map(r => r.id));
}

/** Every table that holds a catalogue game by its id. */
const BY_ID: Array<[table: string, column: string, says: string, extra?: Record<string, unknown>]> = [
    ['games', 'global_game_id', 'a room game', { name: 'Another name', status: 'QUEUED' }],
    ['score_history', 'global_game_id', 'a score', { game_name: 'Another name', source: 'community' }],
    ['global_scores', 'global_game_id', 'a Global Scoreboard score', { deleted_at: '2026-12-01 10:00:00' }],
    ['global_game_ratings', 'global_game_id', 'a rating', { rating: 4 }],
    ['game_ratings', 'moved_to', 'a rating', { game_name: 'Another name', rating: 4 }],
    ['global_game_comments', 'global_game_id', 'a comment or tip', { type: 'tip' }],
    ['player_tables', 'global_game_id', 'a My Tables entry', { platform: '' }],
    ['global_game_pins', 'global_game_id', 'a pin'],
    ['game_room_game_library', 'global_game_id', 'a room style', { game_name: 'Another name' }],
    ['room_game_tags', 'global_game_id', 'a room tag'],
    ['season_poll_candidates', 'global_game_id', 'a poll', { game_name: 'Another name', position: 1 }],
    ['global_game_tables', 'global_game_id', 'a table file'],
    ['global_game_roms', 'global_game_id', 'a ROM link'],
    ['game_feedback', 'global_game_id', 'a problem report'],
    ['game_name_reconciles', 'to_global_game_id', 'a Game Names merge', { counts: '{}' }],
];
/** ...by its name, in any letter case and with stray spaces. */
const BY_NAME: Array<[table: string, column: string, says: string, extra?: Record<string, unknown>]> = [
    ['games', 'name', 'a room game', { status: 'COMPLETED' }],
    ['score_history', 'game_name', 'a score', { source: 'tournament' }],
    ['community_scores', 'game_name', 'a score'],
    ['game_ratings', 'game_name', 'a rating', { rating: 3 }],
    ['game_comments', 'game_name', 'a comment or tip', { type: 'comment' }],
    ['game_room_game_library', 'game_name', 'a room style'],
    ['season_poll_candidates', 'game_name', 'a poll', { position: 1 }],
    ['player_achievements', 'game_name', 'an achievement', { type: 'room_record' }],
];

describe('deleting unused catalogue rows', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('deletes what the list calls unused, and keeps the whole row in the audit log', async () => {
        const id = await game({ manufacturer: 'Bally', year: 1980, dedup_aliases: '["Old Name"]' });
        expect(await listed()).toEqual([id]);

        expect(await CatalogueUnusedService.deleteUnused([id, id], by)).toEqual({ deleted: [{ id, name: NAME }], skipped: [], failed: [] });

        expect(await exists(id)).toBe(false);
        const audit = await AuditService.getByTarget('global_game', id);
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({ actor: 'root-1', action: 'catalogue.delete_unused' });
        expect(JSON.parse(audit[0]!.details).row).toMatchObject({
            id, name: NAME, manufacturer: 'Bally', year: 1980, type: 'pinball', imported_from: 'manual', dedup_aliases: '["Old Name"]',
        });
    });

    it.each(BY_ID)('a row held by id in %s.%s stays, off the list too', async (table, column, says, extra) => {
        const id = await game();
        await insert(table, { ...extra, [column]: id });

        const res = await CatalogueUnusedService.deleteUnused([id], by);

        expect(res).toEqual({ deleted: [], skipped: [{ id, name: NAME, reason: `In use: ${says}` }], failed: [] });
        expect(await exists(id)).toBe(true);
        expect(await listed()).toEqual([]);
    });

    it.each(BY_NAME)('a row held by name in %s.%s stays, off the list too', async (table, column, says, extra) => {
        const id = await game();
        await insert(table, { ...extra, [column]: ' nobody plays THIS ' });

        const res = await CatalogueUnusedService.deleteUnused([id], by);

        expect(res.skipped).toEqual([{ id, name: NAME, reason: `In use: ${says}` }]);
        expect(await exists(id)).toBe(true);
        expect(await listed()).toEqual([]);
    });

    it('no table that points at a catalogue game is missing from the rule', async () => {
        const db = await getDatabase();
        const columns = await db.all<Array<{ t: string; c: string }>>(
            `SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p
              WHERE m.type = 'table' AND (p.name LIKE '%global_game_id' OR p.name LIKE '%catalogue_game%')`,
        );
        const known = new Set(BY_ID.map(([t, c]) => `${t}.${c}`));
        // A cache, and the source records (a row one names is vouched for, tested below).
        known.add('global_leaderboard_cache.global_game_id').add('catalogue_records.global_game_id');
        expect(columns.map(x => `${x.t}.${x.c}`).filter(x => !known.has(x))).toEqual([]);
    });

    it('a name the app resolves to the row holds it; another game\'s own name does not', async () => {
        const renamed = await game({ name: 'Star Wars Trilogy Special', dedup_aliases: '["Star Wars Trilogy"]' });
        const spelled = await game({ name: 'Attack From Mars!', normalized_name: 'attack from mars' });
        const copy = await game({ name: 'Domino (Gottlieb 1968)', normalized_name: 'domino' });
        await game({ name: 'Domino', normalized_name: 'domino', imported_from: 'vps', vps_id: 'dom' });
        for (const name of ['Star Wars Trilogy', 'Attack from Mars', 'Domino']) await insert('games', { name, status: 'ACTIVE' });

        expect(await listed()).toEqual([copy]);
        const res = await CatalogueUnusedService.deleteUnused([renamed, spelled, copy], by);
        expect(res.deleted.map(d => d.id)).toEqual([copy]);
        expect(res.skipped.map(s => s.id)).toEqual([renamed, spelled]);
    });

    it('a score waiting on a sign-in holds the row until it expires', async () => {
        const id = await game();
        const draft = (expires: number) => insert('submission_drafts', {
            target_json: JSON.stringify({ kind: 'global', globalGameId: id }), expires_at: new Date(Date.now() + expires).toISOString(),
        });
        await draft(-60_000);
        expect(await listed()).toEqual([id]);
        await draft(60_000);
        expect((await CatalogueUnusedService.deleteUnused([id], by)).skipped[0]?.reason).toBe('In use: a score being posted');
    });

    describe('a play kept on Nowhere (ADR 0052)', () => {
        const USER = '123456789012345678';
        const hold = (tableName: string) => WitnessPrivatePlayService.hold({
            canonicalUserId: USER, deviceId: 'cab-1', tableName, rom: null, slug: 'vpx-other', score: 8_366_650,
            startedTs: 1_797_000_000, endedTs: 1_797_000_300,
        } as never, { via: null, partial: null });

        it('holds the row it could be posted to, until it is deleted, and says nothing of whose it is', async () => {
            const id = await game();
            const other = await game({ name: 'Another Table' });
            await hold('NOBODY_plays_this (Bally 1980)');

            expect(await WitnessPrivatePlayService.heldCatalogueIds()).toEqual([id]);
            expect(await listed()).toEqual([other]);
            const res = await CatalogueUnusedService.deleteUnused([id], by);
            expect(res).toEqual({ deleted: [], skipped: [{ id, name: NAME, reason: 'In use: a saved play' }], failed: [] });
            expect(await exists(id)).toBe(true);

            const [play] = await WitnessPrivatePlayService.listForUser(USER);
            await WitnessPrivatePlayService.remove(USER, play!.privatePlay!.id);
            expect(await listed()).toEqual([other, id]);
            expect((await CatalogueUnusedService.deleteUnused([id], by)).deleted).toEqual([{ id, name: NAME }]);
        });

        it('one kept between the check and the delete stops it too', async () => {
            const id = await game();
            const real = GlobalGameService.delete.bind(GlobalGameService);
            const spy = vi.spyOn(GlobalGameService, 'delete').mockImplementation(async (gameId, opts) => {
                await hold('Nobody Plays This');
                return real(gameId, opts);
            });
            const res = await CatalogueUnusedService.deleteUnused([id], by);
            spy.mockRestore();
            expect(res.skipped).toEqual([{ id, name: NAME, reason: 'Something started using it just now' }]);
            expect(await exists(id)).toBe(true);
        });
    });

    it.each([['vps_id', 'v1'], ['opdb_id', 'G1'], ['igdb_id', 7], ['atgames_id', 8], ['ra_id', 9], ['ipdb_url', 'https://www.ipdb.org/machine.cgi?id=1']])(
        'a row with a source id by now (%s) stays', async (column, value) => {
            const id = await game({ [column]: value });
            expect((await CatalogueUnusedService.deleteUnused([id], by)).skipped).toEqual([{ id, name: NAME, reason: 'A source vouches for it now' }]);
            expect(await exists(id)).toBe(true);
        });

    it('so does one a source record names, a typed-in video game, a pending row and one already gone', async () => {
        const recorded = await game({ name: 'Recorded' });
        await insert('catalogue_records', { source: 'steam', source_key: '1:x', global_game_id: recorded, placed_by: 'name' });
        const video = await game({ name: 'Video', type: 'video_game' });
        const pending = await game({ name: 'Pending', status: 'pending' });

        const res = await CatalogueUnusedService.deleteUnused([recorded, video, pending, 'nope'], by);

        expect(res.deleted).toEqual([]);
        expect(res.skipped.map(s => s.reason)).toEqual([
            'A source vouches for it now', 'A source vouches for it now', 'It is no longer an approved row', 'It is already gone',
        ]);
    });

    it('something that starts using the row after the check still stops the delete', async () => {
        const id = await game();
        const real = GlobalGameService.delete.bind(GlobalGameService);
        const spy = vi.spyOn(GlobalGameService, 'delete').mockImplementation(async (gameId, opts) => {
            await insert('global_scores', { global_game_id: gameId });
            return real(gameId, opts);
        });
        const res = await CatalogueUnusedService.deleteUnused([id], by);
        spy.mockRestore();

        expect(res.skipped).toEqual([{ id, name: NAME, reason: 'Something started using it just now' }]);
        expect(await exists(id)).toBe(true);
        expect(await (await getDatabase()).get('SELECT COUNT(*) AS n FROM global_scores')).toEqual({ n: 1 });
        expect(await AuditService.getByTarget('global_game', id)).toEqual([]);
    });

    it('no audit entry, no delete; the other rows still go', async () => {
        const [a, b] = [await game({ name: 'First' }), await game({ name: 'Second' })];
        const spy = vi.spyOn(AuditService, 'log').mockRejectedValueOnce(new Error('disk full'));
        const res = await CatalogueUnusedService.deleteUnused([a, b], by);
        spy.mockRestore();

        expect(res.failed.map(f => f.id)).toEqual([a]);
        expect(res.deleted.map(d => d.id)).toEqual([b]);
        expect(await exists(a)).toBe(true);
    });

    it('over HTTP: super admin only, and a bad batch is refused whole', async () => {
        const app = express();
        app.use(express.json());
        app.use('/api/admin', (await import('../api/routes/admin.js')).default);
        const post = (role: string, ids: unknown) => request(app).post('/api/admin/catalogue/health/delete-unused')
            .set({ Authorization: `Bearer ${signToken({ role, gameRoomIds: [], discordId: 'root-1', username: 'root' } as never)}` }).send({ ids });
        const id = await game();

        expect((await request(app).post('/api/admin/catalogue/health/delete-unused').send({ ids: [id] })).status).toBe(401);
        for (const role of ['room_admin', 'player']) expect((await post(role, [id])).status).toBe(403);
        for (const bad of [undefined, [], 'x', [1], Array.from({ length: DELETE_UNUSED_MAX + 1 }, (_, i) => `g${i}`)]) {
            expect((await post('super_admin', bad)).status).toBe(400);
        }
        expect(await exists(id)).toBe(true);

        const ok = await post('super_admin', [id]);
        expect(ok.status).toBe(200);
        expect(ok.body).toEqual({ deleted: [{ id, name: NAME }], skipped: [], failed: [] });
    });
});
