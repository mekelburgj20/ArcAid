import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { CatalogueRecordService, steamRecordKey } from '../services/CatalogueRecordService.js';
import { CatalogueReviewService, startsProvisional } from '../services/CatalogueReviewService.js';
import { CatalogueHealthService } from '../services/CatalogueHealthService.js';

/**
 * C23.3.3 (ADR 0053 decision 3): an import lands on the game its record
 * names; an unanchored new pinball game from Steam / AtGames / Wizard / FX is
 * provisional, usable at once, and waits in the review queue. OPDB-only
 * machines are never queued (owner 2026-12-03).
 */

const steam = (name: string, appId = 444930) => ({
    name, type: 'pinball', imported_from: 'steam-pinball', commercial_release: true,
    source_record: { source: 'steam', key: steamRecordKey(appId, name) },
});

async function provisionalSince(id: string): Promise<string | null> {
    const db = await getDatabase();
    return (await db.get<{ provisional_since: string | null }>('SELECT provisional_since FROM global_games WHERE id = ?', id))!.provisional_since;
}

describe('startsProvisional', () => {
    it('queues an unanchored pinball game from a duplicate-prone source, and nothing else', () => {
        expect(startsProvisional(steam('Red Show Retro'))).toBe(true);
        expect(startsProvisional({ type: 'pinball', imported_from: 'atgames', atgames_id: 4411 })).toBe(true);
        // A VPS id anchors it; OPDB, VPS and people's rows are never queued; video games neither.
        expect(startsProvisional({ type: 'pinball', imported_from: 'wizard', vps_id: 'abc' })).toBe(false);
        expect(startsProvisional({ type: 'pinball', imported_from: 'opdb', opdb_id: 'GxyZ' })).toBe(false);
        expect(startsProvisional({ type: 'pinball', imported_from: 'vps', vps_id: 'abc' })).toBe(false);
        expect(startsProvisional({ type: 'pinball', imported_from: 'manual' })).toBe(false);
        expect(startsProvisional({ type: 'video_game', imported_from: 'atgames', atgames_id: 9 })).toBe(false);
        // No stable key: nothing would place it next time.
        expect(startsProvisional({ type: 'pinball', imported_from: 'steam-pinball' })).toBe(false);
    });
});

describe('placement by record', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('a new Steam table is a provisional game; OPDB and VPS ones are not', async () => {
        const s = await GlobalGameService.upsert(steam('Red Show Retro'));
        expect(s.action).toBe('inserted');
        expect(await provisionalSince(s.id)).not.toBeNull();
        const o = await GlobalGameService.upsert({ name: 'Titan', type: 'pinball', manufacturer: 'Gottlieb', year: 1982, opdb_id: 'titan', imported_from: 'opdb' });
        expect(await provisionalSince(o.id)).toBeNull();
        const v = await GlobalGameService.upsert({ name: 'Medusa', type: 'pinball', manufacturer: 'Bally', year: 1981, vps_id: 'medusa', imported_from: 'vps' });
        expect(await provisionalSince(v.id)).toBeNull();
    });

    it('once merged, the next import of that table lands on the survivor by its record', async () => {
        const vps = await GlobalGameService.upsert({ name: 'Locomotion', type: 'pinball', manufacturer: 'Zaccaria', year: 1981, vps_id: 'loco', imported_from: 'vps' });
        const queued = await GlobalGameService.upsert(steam('Locomotion Retro Edition'));
        expect(queued.id).not.toBe(vps.id);
        expect(await CatalogueReviewService.merge([{ sourceId: queued.id, targetId: vps.id }]))
            .toMatchObject({ merged: [{ sourceId: queued.id, targetId: vps.id }], failed: [] });
        const again = await GlobalGameService.upsert(steam('Locomotion Retro Edition'));
        expect(again).toEqual({ id: vps.id, action: 'updated' });
        const db = await getDatabase();
        const n = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM global_games WHERE name LIKE 'Locomotion%'`);
        expect(n!.n).toBe(1);
    });

    it('a record beats the id columns: an OPDB id a merge left behind still finds its survivor', async () => {
        const keep = await GlobalGameService.upsert({ name: 'Xenon', type: 'pinball', manufacturer: 'Bally', year: 1980, opdb_id: 'xenon-a', imported_from: 'opdb' });
        const other = await GlobalGameService.upsert({ name: 'Xenon (alt)', type: 'pinball', manufacturer: 'Bally', year: 1980, opdb_id: 'xenon-b', imported_from: 'opdb' });
        await GlobalGameService.merge(keep.id, other.id); // keep already had an OPDB id, so xenon-b's column stays behind
        const again = await GlobalGameService.upsert({ name: 'Xenon (alt)', type: 'pinball', manufacturer: 'Bally', year: 1980, opdb_id: 'xenon-b', imported_from: 'opdb' });
        expect(again).toEqual({ id: keep.id, action: 'updated' });
    });

    it('a VPS id landing on a provisional game settles it', async () => {
        const s = await GlobalGameService.upsert({ name: 'Space Cadet', type: 'pinball', manufacturer: 'Maxis', year: 1995, atgames_id: 77, imported_from: 'atgames' });
        expect(await provisionalSince(s.id)).not.toBeNull();
        const v = await GlobalGameService.upsert({ name: 'Space Cadet', type: 'pinball', manufacturer: 'Maxis', year: 1995, vps_id: 'cadet', imported_from: 'vps' });
        expect(v.id).toBe(s.id);
        expect(await provisionalSince(s.id)).toBeNull();
    });
});

describe('the review queue', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('lists provisional games with their records and the games their name finds, VPS first', async () => {
        const vps = await GlobalGameService.upsert({ name: 'Farfalla', type: 'pinball', manufacturer: 'Zaccaria', year: 1983, vps_id: 'farf', imported_from: 'vps' });
        const s = await GlobalGameService.upsert({ ...steam('Farfalla Deluxe'), dedup_name: 'Farfalla Deluxe' });
        const fresh = await GlobalGameService.upsert(steam('Red Show Retro'));
        // Make the name walk find the VPS row for the Steam one: an alias on the VPS row.
        const db = await getDatabase();
        await db.run(`UPDATE global_games SET name = 'Farfalla', normalized_name = (SELECT normalized_name FROM global_games WHERE id = ?) WHERE id = ?`, vps.id, s.id);

        const { items } = await CatalogueReviewService.list();
        const byId = new Map(items.map(i => [i.id, i]));
        expect([...byId.keys()].sort()).toEqual([s.id, fresh.id].sort());
        expect(byId.get(fresh.id)!.records).toEqual([{ source: 'steam', key: '444930:red show retro', name: 'Red Show Retro' }]);
        expect(byId.get(fresh.id)!.candidates).toEqual([]);
        expect(byId.get(s.id)!.candidates.map(c => c.id)).toEqual([vps.id]);
    });

    it('keep settles a game; merge refuses a settled one and bad batches', async () => {
        const a = await GlobalGameService.upsert(steam('Red Show Retro'));
        const b = await GlobalGameService.upsert(steam('Pinball Champ'));
        const settled = await GlobalGameService.upsert({ name: 'Titan', type: 'pinball', opdb_id: 't', imported_from: 'opdb' });
        expect(await CatalogueReviewService.keep([a.id])).toEqual({ kept: 1 });
        expect(await provisionalSince(a.id)).toBeNull();
        expect((await CatalogueReviewService.list()).items.map(i => i.id)).toEqual([b.id]);

        const r = await CatalogueReviewService.merge([{ sourceId: settled.id, targetId: a.id }]);
        expect(r.failed[0]!.error).toBe('Not a game waiting for review');
        await expect(CatalogueReviewService.merge([])).rejects.toThrow('Pick at least one');
        await expect(CatalogueReviewService.merge([{ sourceId: b.id, targetId: b.id }])).rejects.toThrow('itself');
        await expect(CatalogueReviewService.keep('nope')).rejects.toThrow('Pick at least one');
    });

    it('the health report flags a provisional game waiting over a week', async () => {
        const s = await GlobalGameService.upsert(steam('Red Show Retro'));
        const count = async () => (await CatalogueHealthService.report()).checks.find(c => c.key === 'review_waiting')!.count;
        expect(await count()).toBe(0);
        const db = await getDatabase();
        await db.run(`UPDATE global_games SET provisional_since = ? WHERE id = ?`, new Date(Date.now() - 8 * 86_400_000).toISOString(), s.id);
        expect(await count()).toBe(1);
    });
});

describe('routes', () => {
    beforeEach(async () => { await setupTestDb(); });

    async function app() {
        const a = express();
        a.use(express.json());
        const { default: adminRouter } = await import('../api/routes/admin.js');
        a.use('/api/admin', adminRouter);
        return a;
    }
    const token = () => signToken({ role: 'super_admin', gameRoomIds: [], discordId: 'root-1', username: 'root' } as never);

    it('lists, keeps and merges for a super admin; 400 on a malformed batch', async () => {
        const vps = await GlobalGameService.upsert({ name: 'Farfalla', type: 'pinball', vps_id: 'farf', imported_from: 'vps' });
        const a = await GlobalGameService.upsert(steam('Red Show Retro'));
        const b = await GlobalGameService.upsert(steam('Farfalla Retro'));
        const http = request(await app());
        const auth = { Authorization: `Bearer ${token()}` };

        const list = await http.get('/api/admin/catalogue/review').set(auth);
        expect(list.status).toBe(200);
        expect(list.body.items).toHaveLength(2);

        expect((await http.post('/api/admin/catalogue/review/keep').set(auth).send({ ids: [a.id] })).body).toMatchObject({ success: true, kept: 1 });
        const merged = await http.post('/api/admin/catalogue/review/merge').set(auth).send({ pairs: [{ sourceId: b.id, targetId: vps.id }] });
        expect(merged.body).toMatchObject({ success: true, merged: [{ sourceId: b.id, targetId: vps.id }] });
        expect((await http.post('/api/admin/catalogue/review/merge').set(auth).send({ pairs: 'x' })).status).toBe(400);
        expect((await CatalogueRecordService.forGame(vps.id)).map(r => r.source_key)).toContain('444930:farfalla retro');
        expect((await http.get('/api/admin/catalogue/review').set(auth)).body.items).toEqual([]);
    });
});
