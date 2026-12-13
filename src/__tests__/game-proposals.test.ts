import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { resolveProposalPlatforms } from '../services/GameProposalService.js';
import { CANONICAL_ENGINES, LEGACY_PLATFORM_MAP, mapLegacyPlatform } from '../utils/scoreProvenance.js';
import { pinGameToScoreboard } from '../engine/gameCreation.js';

/**
 * C20.1: arcade games in a room's library and proposals, known platforms only,
 * and the room's own list of proposals.
 */

let app: express.Express;
let roomId: string;
let token: string;

const adminOf = (id: string) => signToken({ role: 'room_admin', discordId: 'admin-1', username: 'Admin', gameRoomIds: [id] });

async function row(id: string, name: string, type: string, status = 'approved', submittedBy: string | null = null) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, platforms, features, status, imported_from, submitted_by_room_id, submitted_at)
         VALUES (?, ?, ?, '[]', '[]', ?, 'manual', ?, '2026-12-01T10:00:00.000Z')`,
        id, name, type, status, submittedBy,
    );
}

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms', roomsRouter);
    roomId = await createTestRoom('proposals', 'Proposals');
    token = adminOf(roomId);
});

const post = (path: string, body: object) =>
    request(app).post(`/api/rooms/${roomId}/game_library/${path}`).set('Authorization', `Bearer ${token}`).send(body);
const listProposals = (id = roomId, t = token) =>
    request(app).get(`/api/rooms/${id}/game_library/proposals`).set('Authorization', `Bearer ${t}`);

describe('room library', () => {
    it('lists an arcade game as a video game, with its own type beside it', async () => {
        await row('pac', 'Pac-Man', 'arcade');
        await row('smb', 'Super Mario Bros.', 'video_game');
        await row('mm', 'Medieval Madness', 'pinball');
        const res = await request(app).get(`/api/rooms/${roomId}/game_library`);
        const seen = Object.fromEntries(res.body.map((g: { name: string; type: string; mode: string }) => [g.name, [g.type, g.mode]]));
        expect(seen).toEqual({
            'Pac-Man': ['arcade', 'videogame'],
            'Super Mario Bros.': ['video_game', 'videogame'],
            'Medieval Madness': ['pinball', 'pinball'],
        });
    });

    it('pinning a name only a waiting arcade proposal holds makes no pinball game of it', async () => {
        await row('gal', 'Galaga', 'arcade', 'pending', roomId);
        await pinGameToScoreboard({ roomId, gameName: 'Galaga', createOnIScored: false });
        const db = await getDatabase();
        expect(await db.all(`SELECT id, type, status FROM global_games WHERE name = 'Galaga'`))
            .toEqual([{ id: 'gal', type: 'arcade', status: 'pending' }]);
    });
});

describe('platforms on a proposal', () => {
    it('accepts an arcade game, and files MAME as Arcade', async () => {
        const res = await post('submit_to_global', { name: 'Donkey Kong', type: 'arcade', platforms: ['MAME', 'arcade'] });
        expect(res.status).toBe(201);
        const db = await getDatabase();
        const stored = await db.get<{ type: string; platforms: string }>('SELECT type, platforms FROM global_games WHERE id = ?', res.body.globalGameId);
        expect(stored).toEqual({ type: 'arcade', platforms: '["arcade"]' });
    });

    it('leaves MAME unknown on the score axis (ADR 0051 decides that)', () => {
        expect(LEGACY_PLATFORM_MAP.mame).toBeUndefined();
        expect(mapLegacyPlatform('mame').engine).toBe('unknown');
    });

    it('refuses an unknown platform, names the known ones and stores nothing', async () => {
        for (const path of ['proposals', 'submit_to_global']) {
            const res = await post(path, { name: 'Donkey Kong', type: 'arcade', platforms: ['ZX Spectrum'] });
            expect(res.status, path).toBe(400);
            expect(res.body.error).toContain('"ZX Spectrum"');
            expect(res.body.error).toContain('Arcade, NES');
            expect(res.body.error).not.toContain('Visual Pinball X');
        }
        const db = await getDatabase();
        expect(await db.get('SELECT 1 FROM global_games')).toBeUndefined();
    });

    it('accepts every platform by the name the refusal shows and by its id', () => {
        for (const e of Object.values(CANONICAL_ENGINES)) {
            for (const spelling of [e.id, e.displayName]) {
                expect(resolveProposalPlatforms([spelling], 'arcade'), spelling).toMatchObject({ ok: true, platforms: [e.id] });
            }
        }
    });

    it('still folds the older availability ids', () => {
        expect(resolveProposalPlatforms(['vpxs'], 'pinball')).toEqual({ ok: true, platforms: ['vpx'], features: ['vpxs'] });
    });
});

describe('a game already proposed', () => {
    it('is waiting for approval, not in the catalogue, and says whose it is', async () => {
        await post('submit_to_global', { name: 'Galaga', type: 'arcade' });
        const check = await post('proposals', { name: 'galaga', type: 'arcade' });
        expect(check.body.exact).toMatchObject({ name: 'Galaga', status: 'pending', from_this_room: true });
        expect(check.body.exact).not.toHaveProperty('submitted_by_user_id');

        const again = await post('submit_to_global', { name: 'Galaga', type: 'arcade' });
        expect(again.status).toBe(409);
        expect(again.body.error).toContain('waiting for approval');

        const other = await createTestRoom('other', 'Other');
        const theirs = await request(app).post(`/api/rooms/${other}/game_library/proposals`)
            .set('Authorization', `Bearer ${adminOf(other)}`).send({ name: 'Galaga', type: 'arcade' });
        expect(theirs.body.exact).toMatchObject({ status: 'pending', from_this_room: false });
    });

    it('an approved game still reads as in the catalogue', async () => {
        await row('pac', 'Pac-Man', 'arcade');
        expect((await post('proposals', { name: 'Pac-Man', type: 'arcade' })).body.exact.status).toBe('approved');
        expect((await post('submit_to_global', { name: 'Pac-Man', type: 'arcade' })).body.error).toContain('already exists in the catalogue');
    });

    it('lists the room its own waiting and turned-down games, and no one else\'s', async () => {
        const other = await createTestRoom('other', 'Other');
        await row('a', 'Approved Game', 'arcade', 'approved', roomId);
        await row('r', 'Rejected Game', 'arcade', 'rejected', roomId);
        await row('p', 'Pending Game', 'video_game', 'pending', roomId);
        await row('o', 'Their Game', 'arcade', 'pending', other);
        const res = await listProposals();
        expect(res.status).toBe(200);
        expect(res.body.proposals.map((p: { name: string; status: string }) => [p.name, p.status]))
            .toEqual([['Pending Game', 'pending'], ['Rejected Game', 'rejected']]);
        expect((await listProposals(roomId, adminOf(other))).status).toBe(403);
    });
});

describe('CSV import', () => {
    it('sorts waiting and refused rows out, and imports an arcade game', async () => {
        await row('pac', 'Pac-Man', 'arcade');
        await row('gal', 'Galaga', 'arcade', 'pending', roomId);
        await row('no', 'Turned Down', 'arcade', 'rejected', roomId);
        const games = [
            { name: 'Pac-Man', type: 'arcade' },
            { name: 'Galaga', type: 'arcade' },
            { name: 'Turned Down', type: 'arcade' },
            { name: 'Frogger', type: 'arcade', platforms: ['ZX Spectrum'] },
            { name: 'Robotron', type: 'arcade', platforms: ['mame'] },
        ];
        const preview = await post('import-csv-preview', { games });
        expect(preview.body.rows.map((r: { bucket: string }) => r.bucket))
            .toEqual(['auto_link', 'waiting', 'refused', 'refused', 'auto_submit']);
        expect(preview.body.rows[2].error).toContain('turned down');
        expect(preview.body.rows[3].error).toContain('"ZX Spectrum"');
        expect(preview.body.summary).toEqual({ auto_link: 1, auto_submit: 1, needs_review: 0, waiting: 1, refused: 2, total: 5 });

        const commit = await post('import-csv-commit', { games: games.slice(3).map(input => ({ input, decision: 'submit_to_global' })) });
        expect(commit.body.counts).toEqual({ submitted_pending: 1, skipped: 0, errors: 1 });
        expect(commit.body.errors[0]).toMatchObject({ index: 0 });
        const db = await getDatabase();
        expect(await db.get(`SELECT type, platforms, status FROM global_games WHERE name = 'Robotron'`))
            .toEqual({ type: 'arcade', platforms: '["arcade"]', status: 'pending' });
    });
});
