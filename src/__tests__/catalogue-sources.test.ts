import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { inferImportedFrom } from '../utils/catalogueSource.js';
import { backfillCatalogueSources } from '../database/migrations/catalogueSources.js';
import { GlobalGameService, type GlobalGameInput } from '../services/GlobalGameService.js';
import { CatalogueHealthService } from '../services/CatalogueHealthService.js';

/**
 * C23.2 (ADR 0053 decision 4): every catalogue row records its source. The
 * cases are the four kinds of unstamped row the 2026-12-02 health report found
 * (README-era Wizard, Steam Pinball before C9, AtGames enrichments, the
 * room-made ones) and the writers that made them.
 */

const fsJson = (o: Record<string, string>) => JSON.stringify(o);

describe('inferImportedFrom', () => {
    it('takes the creator stamp on name first', () => {
        expect(inferImportedFrom({ field_sources: fsJson({ name: 'wizard', type: 'wizard', platforms: 'steam-pinball' }) }))
            .toEqual({ source: 'wizard', reason: 'creator' });
    });

    it('takes the only importer named when the insert was unstamped (Steam before C9)', () => {
        expect(inferImportedFrom({ field_sources: fsJson({ name: 'manual', type: 'manual', platforms: 'steam-pinball', artwork: 'steam-pinball' }) }))
            .toEqual({ source: 'steam-pinball', reason: 'only_source' });
        // A README-era row that predates field_sources' name stamp.
        expect(inferImportedFrom({ field_sources: fsJson({ manufacturer: 'wizard', platforms: 'wizard' }) }))
            .toEqual({ source: 'wizard', reason: 'only_source' });
    });

    it('falls to the strongest id when several importers wrote fields', () => {
        const both = fsJson({ platforms: 'atgames', artwork: 'steam-pinball' });
        expect(inferImportedFrom({ field_sources: both, atgames_id: '123' })).toEqual({ source: 'atgames', reason: 'id' });
        expect(inferImportedFrom({ field_sources: both, atgames_id: '123', opdb_id: 'GxyZ' })).toEqual({ source: 'opdb', reason: 'id' });
        expect(inferImportedFrom({ field_sources: both, opdb_id: 'GxyZ', vps_id: 'abc' })).toEqual({ source: 'vps', reason: 'id' });
    });

    it('reads a Wizard repo link when nothing else names a source', () => {
        expect(inferImportedFrom({
            field_sources: '{}',
            external_url: 'https://github.com/LegendsUnchained/vpx-standalone-alp4k/tree/main/external/spaceinvadersjp',
        })).toEqual({ source: 'wizard', reason: 'wizard_link' });
    });

    it('calls the rest manual, and ignores labels that are not imports', () => {
        expect(inferImportedFrom({ field_sources: fsJson({ name: 'manual', type: 'manual' }) })).toEqual({ source: 'manual', reason: 'manual' });
        expect(inferImportedFrom({ field_sources: fsJson({ name: 'merged', platforms: 'merged' }) })).toEqual({ source: 'manual', reason: 'manual' });
        expect(inferImportedFrom({ field_sources: 'not json' })).toEqual({ source: 'manual', reason: 'manual' });
        expect(inferImportedFrom({})).toEqual({ source: 'manual', reason: 'manual' });
    });
});

async function rawRow(r: {
    name: string; status?: string; imported_from?: string | null; field_sources?: Record<string, string>;
    atgames_id?: string | null; external_url?: string | null;
}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, imported_from, field_sources, atgames_id, external_url)
         VALUES (?, ?, 'pinball', ?, ?, ?, ?, ?)`,
        id, r.name, r.status ?? 'approved', r.imported_from ?? null, JSON.stringify(r.field_sources ?? {}),
        r.atgames_id ?? null, r.external_url ?? null,
    );
    return id;
}

async function sourceOf(id: string): Promise<string | null> {
    const db = await getDatabase();
    return (await db.get<{ imported_from: string | null }>('SELECT imported_from FROM global_games WHERE id = ?', id))!.imported_from;
}

describe('migration 237: backfillCatalogueSources', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('fills every row without a source, leaves stamped rows alone, and runs once', async () => {
        const xFiles = await rawRow({ name: 'X-Files (Sega 1997)', field_sources: { manufacturer: 'wizard', platforms: 'wizard' } });
        const redShow = await rawRow({ name: 'Red Show Retro', field_sources: { name: 'manual', type: 'manual', platforms: 'steam-pinball' } });
        const farfalla = await rawRow({ name: 'Farfalla Deluxe', imported_from: '  ', atgames_id: '4411', field_sources: { platforms: 'atgames', artwork: 'steam-pinball' } });
        const proposal = await rawRow({ name: 'Arkanoid', status: 'pending' });
        const vps = await rawRow({ name: 'The X Files', imported_from: 'vps' });

        const tally = await backfillCatalogueSources(await getDatabase());
        expect(tally).toEqual({
            'wizard (only_source)': 1,
            'steam-pinball (only_source)': 1,
            'atgames (id)': 1,
            'manual (manual)': 1,
        });
        expect(await sourceOf(xFiles)).toBe('wizard');
        expect(await sourceOf(redShow)).toBe('steam-pinball');
        expect(await sourceOf(farfalla)).toBe('atgames');
        expect(await sourceOf(proposal)).toBe('manual');
        expect(await sourceOf(vps)).toBe('vps');

        expect(await backfillCatalogueSources(await getDatabase())).toEqual({});
    });

    it('moves an unstamped README-era row into Old Wizard Rows and empties the health report\'s no-source line', async () => {
        await rawRow({ name: 'X-Files (Sega 1997)', field_sources: { manufacturer: 'wizard', platforms: 'wizard' } });
        const before = await CatalogueHealthService.report();
        const count = (r: typeof before, key: string) => r.checks.find(c => c.key === key)!.count;
        expect(count(before, 'no_source')).toBe(1);
        expect(count(before, 'old_wizard_rows_hidden')).toBe(1);
        expect(count(before, 'old_wizard_rows')).toBe(0);

        await backfillCatalogueSources(await getDatabase());
        const after = await CatalogueHealthService.report();
        expect(count(after, 'no_source')).toBe(0);
        expect(count(after, 'old_wizard_rows_hidden')).toBe(0);
        expect(count(after, 'old_wizard_rows')).toBe(1);
    });
});

describe('every writer records a source', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('upsert records the caller\'s source and stamps field_sources with it', async () => {
        const { id } = await GlobalGameService.upsert({ name: 'Domino', type: 'pinball', manufacturer: 'Gottlieb', year: 1968, imported_from: 'opdb' });
        const db = await getDatabase();
        const row = await db.get<{ imported_from: string; field_sources: string }>('SELECT imported_from, field_sources FROM global_games WHERE id = ?', id);
        expect(row!.imported_from).toBe('opdb');
        expect(JSON.parse(row!.field_sources)).toMatchObject({ name: 'opdb', type: 'opdb', manufacturer: 'opdb' });
    });

    it('upsert records manual when a caller slips past the type with none', async () => {
        const input = { name: 'Untyped Caller', type: 'pinball' } as unknown as GlobalGameInput;
        const { id } = await GlobalGameService.upsert(input);
        expect(await sourceOf(id)).toBe('manual');
    });

    const adminToken = (roomId: string) =>
        signToken({ role: 'room_admin', discordId: 'admin-1', username: 'Admin', gameRoomIds: [roomId] });

    async function app() {
        const a = express();
        a.use(express.json());
        const { default: roomsRouter } = await import('../api/routes/rooms.js');
        a.use('/api/rooms', roomsRouter);
        return a;
    }

    it('a room\'s proposal is a manual row with field_sources', async () => {
        const roomId = await createTestRoom('c232-propose');
        const res = await request(await app())
            .post(`/api/rooms/${roomId}/game_library/submit_to_global`)
            .set('Authorization', `Bearer ${adminToken(roomId)}`)
            .send({ name: 'Arkanoid', type: 'video_game', manufacturer: 'Taito', year: 1986 });
        expect(res.status).toBe(201);
        const db = await getDatabase();
        const row = await db.get<{ status: string; imported_from: string; field_sources: string }>(
            'SELECT status, imported_from, field_sources FROM global_games WHERE id = ?', res.body.globalGameId);
        expect(row!.status).toBe('pending');
        expect(row!.imported_from).toBe('manual');
        expect(JSON.parse(row!.field_sources)).toMatchObject({ name: 'manual', type: 'manual', manufacturer: 'manual', year: 'manual' });
    });

    it('a room\'s CSV import writes manual rows too', async () => {
        const roomId = await createTestRoom('c232-csv');
        const res = await request(await app())
            .post(`/api/rooms/${roomId}/game_library/import-csv-commit`)
            .set('Authorization', `Bearer ${adminToken(roomId)}`)
            .send({ games: [{ input: { name: 'Galaga', type: 'video_game', platforms: ['mame'] }, decision: 'submit_to_global' }] });
        expect(res.status).toBe(200);
        expect(res.body.submitted_pending ?? res.body.counts?.submitted_pending).toBe(1);
        const db = await getDatabase();
        const row = await db.get<{ imported_from: string; field_sources: string }>(
            `SELECT imported_from, field_sources FROM global_games WHERE name = 'Galaga'`);
        expect(row!.imported_from).toBe('manual');
        expect(JSON.parse(row!.field_sources)).toMatchObject({ name: 'manual', type: 'manual', platforms: 'manual' });
    });
});
