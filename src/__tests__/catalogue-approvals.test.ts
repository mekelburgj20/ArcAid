import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createTestRoom, setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { APPROVE_MAX, CatalogueApprovalService } from '../services/CatalogueApprovalService.js';
import { CatalogueReviewService } from '../services/CatalogueReviewService.js';
import { CatalogueSameNameService } from '../services/CatalogueSameNameService.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { normalizeGameName } from '../utils/catalogueUtils.js';

/** C20.2.2: the approvals list a page at a time, approving many, and the same-name notes. */

let app: express.Express;
const superToken = () => signToken({ role: 'super_admin', discordId: 'super-1', gameRoomIds: [] });
const post = (path: string, body: object = {}) => request(app).post(`/api/admin/catalogue/${path}`).set('Authorization', `Bearer ${superToken()}`).send(body);
const get = (path: string) => request(app).get(`/api/admin/catalogue/${path}`).set('Authorization', `Bearer ${superToken()}`);

async function seed(id: string, name: string, over: Record<string, unknown> = {}) {
    const row = {
        id, name, normalized_name: normalizeGameName(name), type: 'video_game', platforms: '["nes"]', status: 'pending',
        created_at: '2026-12-01 10:00:00', imported_from: 'igdb', ...over,
    };
    const cols = Object.keys(row);
    await (await getDatabase()).run(
        `INSERT INTO global_games (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...Object.values(row),
    );
}
const statusOf = async (id: string) => (await (await getDatabase()).get('SELECT status FROM global_games WHERE id = ?', id))?.status;

beforeAll(async () => { await import('../api/routes/admin.js'); }, 60_000);
beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    app.use('/api/admin', (await import('../api/routes/admin.js')).default);
});

describe('the approvals list', () => {
    it('pages through a bulk import that shares one second and has no submitted_at, missing and repeating nothing', async () => {
        for (let i = 0; i < 25; i++) await seed(`g${i}`, `Game ${i}`);
        const seen: string[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 5; page++) {
            const r = await CatalogueApprovalService.list({ limit: 10, cursor });
            expect(r.total).toBe(25);
            seen.push(...r.data.map(g => g.id));
            cursor = r.nextCursor;
            if (!cursor) break;
        }
        expect(seen).toHaveLength(25);
        expect(new Set(seen).size).toBe(25);
    });

    it("puts rooms' own games before the bulk import, names the sender, and never shows an id", async () => {
        const room = await createTestRoom('rtx', 'RTX Pinball');
        const db = await getDatabase();
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name) VALUES ('111111111111111111', 'Sam')`);
        // Two aliases for one person used to show the game twice.
        await db.run(`INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES ('111111111111111111', 'SAM1'), ('111111111111111111', 'SAM2')`);
        await seed('bulk', 'Zelda', { created_at: '2026-12-10 10:00:00' });
        await seed('sent', 'Black Hole', { type: 'pinball', submitted_by_room_id: room, submitted_by_user_id: '111111111111111111', submitted_at: '2026-11-01T10:00:00.000Z' });
        await seed('ghost', 'Xenon', { type: 'pinball', submitted_by_room_id: room, submitted_by_user_id: '222222222222222222', submitted_at: '2026-10-01T10:00:00.000Z' });
        const res = await get('pending');
        expect(res.body.data.map((g: { id: string }) => g.id)).toEqual(['sent', 'ghost', 'bulk']);
        expect(res.body.data[0]).toMatchObject({ sent_by: 'Sam', room: { name: 'RTX Pinball', slug: 'rtx' } });
        expect(JSON.stringify(res.body)).not.toContain('2222222222');
        expect(res.body.data.map((g: { id: string }) => g.id)).toHaveLength(3);
        expect((await get('pending?from=rooms')).body.total).toBe(2);
        expect((await get('pending?from=imports')).body.data[0].id).toBe('bulk');
        expect((await get('pending?type=pinball&q=xen')).body.data.map((g: { id: string }) => g.id)).toEqual(['ghost']);
    });

    it('answers a page of thousands quickly', async () => {
        const db = await getDatabase();
        await db.exec('BEGIN');
        for (let i = 0; i < 6000; i++) await seed(`p${i}`, `Pending Game ${i}`);
        for (let i = 0; i < 6000; i++) await seed(`a${i}`, `Pending Game ${i}`, { type: 'arcade', status: 'approved' });
        await db.exec('COMMIT');
        const t = performance.now();
        const first = await CatalogueApprovalService.list({ limit: 200 });
        const second = await CatalogueApprovalService.list({ limit: 200, cursor: first.nextCursor });
        const ms = performance.now() - t;
        console.log(`two pages of 200 from 6000 waiting: ${Math.round(ms)} ms`);
        expect(second.data).toHaveLength(200);
        expect(second.data[0]!.same_name).toHaveLength(1);
        expect(ms).toBeLessThan(4000);
    }, 60_000);
});

describe('approving', () => {
    it('approves many, names the ones it could not, and writes one audit entry', async () => {
        await seed('a', 'Zelda');
        await seed('b', 'Metroid');
        await seed('done', 'Kirby', { status: 'approved' });
        await seed('no', 'E.T.', { status: 'rejected' });
        const res = await post('pending/approve', { ids: ['a', 'done', 'gone', 'no', 'b', 'a'] });
        expect(res.status).toBe(200);
        expect(res.body.approved).toEqual([{ id: 'a', name: 'Zelda' }, { id: 'b', name: 'Metroid' }]);
        expect(res.body.failed).toEqual([
            { id: 'done', name: 'Kirby', error: 'Already approved.' },
            { id: 'gone', name: null, error: 'Not there any more (merged or deleted).' },
            { id: 'no', name: 'E.T.', error: 'Turned down in the meantime.' },
        ]);
        expect([await statusOf('a'), await statusOf('b'), await statusOf('no')]).toEqual(['approved', 'approved', 'rejected']);
        const logs = await (await getDatabase()).all(`SELECT actor, target_id FROM audit_log WHERE action = 'catalogue.pending_approve'`);
        expect(logs).toEqual([{ actor: 'super-1', target_id: 'bulk' }]);
    });

    it('refuses an empty, malformed or oversized list before writing anything', async () => {
        await seed('a', 'Zelda');
        for (const ids of [undefined, [], 'a', ['a', 7], ['a', '']]) expect((await post('pending/approve', { ids })).status).toBe(400);
        const many = ['a', ...Array.from({ length: APPROVE_MAX }, (_, i) => `x${i}`)];
        expect((await post('pending/approve', { ids: many })).body.error).toBe(`At most ${APPROVE_MAX} games at once`);
        expect(await statusOf('a')).toBe('pending');
    });

    it('still approves and turns down one at a time', async () => {
        await seed('a', 'Zelda');
        await seed('b', 'Metroid');
        expect((await post('pending/a/approve')).body).toEqual({ ok: true, gameId: 'a', status: 'approved' });
        expect((await post('pending/a/approve')).status).toBe(409);
        expect((await post('pending/nope/approve')).status).toBe(404);
        expect((await post('pending/b/reject', { reason: 'a ROM hack' })).status).toBe(200);
        const logs = await (await getDatabase()).all(`SELECT action, target_id FROM audit_log ORDER BY rowid`);
        expect(logs).toEqual([{ action: 'catalogue.pending_approve', target_id: 'a' }, { action: 'catalogue.pending_reject', target_id: 'b' }]);
    });
});

describe('same-name notes', () => {
    const names = async (name: string, type: string, id: string | null = null) =>
        (await CatalogueSameNameService.forGame({ id, name, type })).map(g => g.id);

    it('finds the same title under another type, "Pinball" in a pinball title or not', async () => {
        await seed('arc', 'Galaga', { type: 'arcade', status: 'approved' });
        await seed('pin', 'Galaga (Pinball)', { type: 'pinball', status: 'approved' });
        await seed('wait', 'Galaga', { type: 'pinball', status: 'pending', year: 1990 });
        expect(await names('Galaga', 'video_game')).toEqual(['arc', 'pin']);
        expect(await names('Galaga', 'arcade', 'arc')).toEqual(['pin']);
        expect(await names('Galaga Pinball', 'pinball', 'pin')).toEqual(['arc']);
    });

    it('a game whose own title ends in "Pinball" keeps its namesakes of that full name', async () => {
        await seed('v', 'Pokemon Pinball', { status: 'approved' });
        await seed('p', 'Pokemon Pinball', { type: 'pinball', status: 'approved' });
        expect(await names('Pokemon Pinball', 'pinball', 'p')).toEqual(['v']);
        expect(await names('Pokemon Pinball', 'video_game', 'v')).toEqual(['p']);
    });

    it('editions of one machine are not namesakes; a second game of the very same name is', async () => {
        await seed('pro', 'Iron Maiden (Pro)', { type: 'pinball', status: 'approved', year: 2018 });
        await seed('prem', 'Iron Maiden (Premium)', { type: 'pinball', status: 'approved', year: 2018 });
        await seed('old', 'Iron Maiden', { type: 'pinball', status: 'approved', year: 1982 });
        expect(await names('Iron Maiden (Pro)', 'pinball', 'pro')).toEqual([]);
        expect(await names('iron maiden', 'pinball')).toEqual(['old']);
    });

    it('a game waiting in the review queue names the one across the pinball line', async () => {
        await seed('pin', 'Galaga', { type: 'pinball', status: 'approved' });
        await seed('arc', 'Galaga', { type: 'arcade', status: 'approved', provisional_since: '2026-12-01T00:00:00Z' });
        const [item] = (await CatalogueReviewService.list()).items;
        expect(item!.same_name).toMatchObject([{ id: 'pin', type: 'pinball' }]);
        expect(item!.candidates).toEqual([]);
    });

    it('a note never blocks: both games of one name are approved', async () => {
        await seed('pin', 'Galaga', { type: 'pinball', status: 'approved' });
        await seed('arc', 'Galaga', { type: 'arcade' });
        expect((await get('pending')).body.data[0].same_name).toHaveLength(1);
        expect((await post('pending/approve', { ids: ['arc'] })).body.approved).toHaveLength(1);
        expect((await GlobalGameService.getById('arc'))!.status).toBe('approved');
    });
});
