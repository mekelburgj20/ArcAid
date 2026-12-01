import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { buildEventSlugs, EventSlugService } from '../services/EventSlugService.js';
import { EventRoundArtService } from '../services/EventRoundArtService.js';
import { maybeBuildOgShell, resetShellCacheForTests } from '../api/ogMeta.js';
import { eventPageUrl } from '../utils/publicLinks.js';

/**
 * B36 (owner 2026-12-01) — an event's link is its name, and each round on its
 * page wears its score card's look. Nothing is stored: a shared link must keep
 * opening its own event when other events come and go.
 */
let app: express.Express;
let roomId: string;
let seq = 0;

async function addEvent(name: string, opts: { id?: string; room?: string; status?: string; game?: string; format?: string } = {}) {
    const db = await getDatabase();
    const id = opts.id ?? crypto.randomUUID();
    const gameId = crypto.randomUUID();
    const room = opts.room ?? roomId;
    const start = new Date(Date.now() - 3_600_000).toISOString();
    const end = new Date(Date.now() + 3_600_000).toISOString();
    await db.run(
        `INSERT INTO tournaments (id, name, type, format, is_active, game_room_id, cadence, created_at)
         VALUES (?, ?, 'TAG', ?, 1, ?, '{"timezone":"UTC"}', ?)`,
        id, name, opts.format ?? 'event', room, `2026-01-01 00:00:${String(seq++).padStart(2, '0')}`,
    );
    await db.run(
        `INSERT INTO games (id, tournament_id, game_room_id, name, status, round_no, scheduled_start_at, scheduled_end_at, start_date)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        gameId, id, room, opts.game ?? 'Congo', opts.status ?? 'ACTIVE', start, end, start,
    );
    return { id, gameId };
}

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom(`slug-${seq}`, 'Slug Room');
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms', roomsRouter);
});

describe('event slugs', () => {
    it('uses the name; a later namesake adds its id; a name with no letters keeps its id', () => {
        const slugs = buildEventSlugs([
            { id: 'aaaa1111-x', name: 'LAST CALL Congo' },
            { id: 'bbbb2222-x', name: 'Last Call: Congo!' },
            { id: 'cccc3333-x', name: '🎃' },
        ]);
        expect([...slugs.values()]).toEqual(['last_call_congo', 'last_call_congo_bbbb', 'cccc3333-x']);
    });

    it('never gives two events one address', () => {
        const slugs = buildEventSlugs([
            { id: 'aaaa1111', name: 'Flip' },
            { id: 'zzzz0000', name: 'Flip bbbb' },
            { id: 'bbbb2222', name: 'Flip' },
            { id: 'bbbb3333', name: 'Flip' },
        ]);
        expect(new Set(slugs.values()).size).toBe(4);
    });

    it('opens the same event by id, slug and loose spelling, and only in its own room', async () => {
        const { id } = await addEvent('LAST CALL Congo');
        for (const ref of [id, 'last_call_congo', 'LAST-CALL-Congo', 'last call congo']) {
            expect(await EventSlugService.resolve(roomId, ref)).toBe(id);
        }
        expect(await EventSlugService.resolve(roomId, 'last_call')).toBeNull();
        expect(await EventSlugService.resolve(roomId, '---')).toBeNull();
        const other = await createTestRoom(`slug-other-${seq}`, 'Other');
        expect(await EventSlugService.resolve(other, 'last_call_congo')).toBeNull();
        expect(await EventSlugService.resolve(other, id)).toBeNull();
    });

    it('a shared namesake link still opens its own event after the older one is deleted', async () => {
        const first = await addEvent('Friday Flip', { id: 'aaaa1111-0000' });
        const second = await addEvent('Friday Flip', { id: 'bbbb2222-0000' });
        const third = await addEvent('Friday Flip', { id: 'cccc3333-0000' });
        expect(await EventSlugService.resolve(roomId, 'friday_flip')).toBe(first.id);

        const db = await getDatabase();
        await db.run('DELETE FROM games WHERE tournament_id = ?', first.id);
        await db.run('DELETE FROM tournaments WHERE id = ?', first.id);
        expect(await EventSlugService.resolve(roomId, 'friday_flip_bbbb')).toBe(second.id);
        expect(await EventSlugService.resolve(roomId, 'friday_flip_cccc')).toBe(third.id);
    });

    it('is never claimed by a rotation tournament', async () => {
        await addEvent('Weekly', { format: 'rotation' });
        const { id } = await addEvent('Weekly');
        expect((await EventSlugService.forRoom(roomId)).get(id)).toBe('weekly');
    });

    it('the page, the tournament list and the board all carry the slug', async () => {
        const { id } = await addEvent('LAST CALL Congo');
        const page = await request(app).get(`/api/rooms/${roomId}/events/last_call_congo`);
        expect(page.status).toBe(200);
        expect(page.body.event).toMatchObject({ id, slug: 'last_call_congo', tag: 'TAG' });
        expect((await request(app).get(`/api/rooms/${roomId}/events/${id}`)).body.event.slug).toBe('last_call_congo');
        expect((await request(app).get(`/api/rooms/${roomId}/events/nope`)).status).toBe(404);

        const list = await request(app).get(`/api/rooms/${roomId}/tournaments`);
        expect(list.body.find((t: { id: string }) => t.id === id).event_slug).toBe('last_call_congo');
        const board = await request(app).get(`/api/rooms/${roomId}/leaderboard`);
        expect(board.body.find((b: { tournamentId: string }) => b.tournamentId === id).eventSlug).toBe('last_call_congo');
    });

    it('a link preview works for the slug and always names the readable address', async () => {
        const { id } = await addEvent('LAST CALL Congo');
        const db = await getDatabase();
        const room = await db.get<{ slug: string }>('SELECT slug FROM game_rooms WHERE id = ?', roomId);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-b36-'));
        fs.writeFileSync(path.join(dir, 'index.html'), '<html><head><title>Arcaid</title></head><body></body></html>');
        resetShellCacheForTests();
        const og = express();
        og.use(async (req, res) => { res.send(await maybeBuildOgShell(req, dir) ?? 'PLAIN'); });
        for (const ref of ['last_call_congo', id]) {
            const res = await request(og).get(`/${room!.slug}/events/${ref}`).set('User-Agent', 'Discordbot/2.0');
            expect(res.text).toContain('LAST CALL Congo');
            expect(res.text).toMatch(new RegExp(`og:url" content="[^"]*/${room!.slug}/events/last_call_congo"`));
        }
        const miss = await request(og).get(`/${room!.slug}/events/nope`).set('User-Agent', 'Discordbot/2.0');
        expect(miss.text).toBe('PLAIN');
        resetShellCacheForTests();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('a Discord link is written the same way', () => {
        expect(eventPageUrl('the_wizard_room', 'last_call_congo')).toMatch(/\/the_wizard_room\/events\/last_call_congo$/);
    });
});

describe('round card art', () => {
    async function catalogue(id: string, name: string, image: string) {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO global_games (id, name, status, image_url) VALUES (?, ?, 'approved', ?)`,
            id, name, image,
        );
    }

    it('gives a live round exactly what its score card has on the board', async () => {
        await catalogue('gg-congo', 'Congo', 'https://img.test/congo.webp');
        const { id, gameId } = await addEvent('Art Night');
        const db = await getDatabase();
        await db.run('UPDATE games SET bg_zoom = 150, bg_pos_x = 20, bg_style_id = ?, display_name = ? WHERE id = ?', 'style-1', 'Congo!', gameId);

        const art = (await EventRoundArtService.forEvent(id)).get(gameId)!;
        const board = (await request(app).get(`/api/rooms/${roomId}/leaderboard`)).body
            .find((b: { gameId: string }) => b.gameId === gameId);
        for (const key of Object.keys(art) as Array<keyof typeof art>) {
            expect({ [key]: art[key] }).toEqual({ [key]: board[key] });
        }
        expect(art).toMatchObject({ imageUrl: 'https://img.test/congo.webp', bgZoom: 150, bgPosX: 20, bgStyleId: 'style-1', displayName: 'Congo!' });

        const page = await request(app).get(`/api/rooms/${roomId}/events/art_night`);
        expect(page.body.rounds[0].art).toEqual(art);
    });

    it('a round that has not started wears the look the room saved for its game', async () => {
        const { id, gameId } = await addEvent('Soon', { status: 'SCHEDULED', game: 'TNA' });
        const db = await getDatabase();
        await db.run('PRAGMA foreign_keys = OFF');
        await db.run(
            `INSERT INTO game_room_game_library (game_room_id, game_name, bg_style_id, bg_zoom) VALUES (?, 'TNA', 'saved-style', 120)`,
            roomId,
        );
        expect((await EventRoundArtService.forEvent(id)).get(gameId)).toMatchObject({ bgStyleId: 'saved-style', bgZoom: 120 });

        // Once live, the row alone decides: an admin who removed the style sees none.
        await db.run(`UPDATE games SET status = 'ACTIVE' WHERE id = ?`, gameId);
        expect((await EventRoundArtService.forEvent(id)).get(gameId)!.bgStyleId).toBeNull();
    });

    it('prefers the game\'s own catalogue row over a namesake, and a game in no catalogue has no art', async () => {
        await catalogue('gg-own', 'Congo (Williams)', 'https://img.test/own.webp');
        await catalogue('gg-name', 'Congo', 'https://img.test/name.webp');
        const own = await addEvent('Own');
        const db = await getDatabase();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'gg-own', own.gameId);
        expect((await EventRoundArtService.forEvent(own.id)).get(own.gameId)!.imageUrl).toBe('https://img.test/own.webp');

        const none = await addEvent('None', { game: 'Not A Table' });
        expect((await EventRoundArtService.forEvent(none.id)).get(none.gameId)!.imageUrl).toBeNull();
    });
});
