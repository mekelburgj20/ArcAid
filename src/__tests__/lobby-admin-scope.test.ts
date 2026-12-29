import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { AnnouncementService } from '../services/AnnouncementService.js';
import { CommunityShelfService } from '../services/CommunityShelfService.js';
import { LobbyFeedService } from '../services/LobbyFeedService.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { createSession, refreshAccessToken } from '../api/auth.js';
import { getDatabase } from '../database/database.js';

const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

describe('Lobby announcements and shelf', () => {
    let roomA: string;
    let roomB: string;
    beforeEach(async () => {
        await setupTestDb();
        roomA = await createTestRoom('lobby-a');
        roomB = await createTestRoom('lobby-b');
    });

    it('a new announcement shows at once', async () => {
        await AnnouncementService.create(roomA, { title: 'Now' });
        await AnnouncementService.create(roomA, { title: 'A minute ago', display_from: minutes(-1) });
        await AnnouncementService.create(roomA, { title: 'Later', display_from: minutes(5) });
        const titles = (await AnnouncementService.getActive(roomA)).map(a => a.title).sort();
        expect(titles).toEqual(['A minute ago', 'Now']);
    });

    it('an announcement goes when its end passes, not at the end of the UTC day', async () => {
        await AnnouncementService.create(roomA, { title: 'Over', display_from: minutes(-60), display_until: minutes(-1) });
        await AnnouncementService.create(roomA, { title: 'Still on', display_from: minutes(-60), display_until: minutes(5) });
        expect((await AnnouncementService.getActive(roomA)).map(a => a.title)).toEqual(['Still on']);
    });

    it('an edit changes only its own room, and only the editable fields', async () => {
        const a = await AnnouncementService.create(roomA, { title: 'Mine' });
        expect(await AnnouncementService.update(roomB, a.id, { title: 'Theirs' })).toBeNull();
        const edited = await AnnouncementService.update(roomA, a.id, {
            title: 'Edited', id: 'x', game_room_id: roomB, 'title = title, body': 'x',
        } as never);
        expect(edited).toMatchObject({ id: a.id, game_room_id: roomA, title: 'Edited', body: null });

        const s = await CommunityShelfService.create(roomA, { url: 'https://example.com', title: 'Shelf' });
        expect(await CommunityShelfService.update(roomB, s.id, { title: 'Theirs' })).toBeNull();
        expect(await CommunityShelfService.update(roomA, s.id, { title: 'Edited', game_room_id: roomB } as never))
            .toMatchObject({ game_room_id: roomA, title: 'Edited' });
    });

    it('an edit can clear a date', async () => {
        const a = await AnnouncementService.create(roomA, { title: 'Dated', display_until: minutes(5) });
        const edited = await AnnouncementService.update(roomA, a.id, { display_until: null } as never);
        expect(edited?.display_until).toBeNull();
    });

    it('a delete reaches only its own room', async () => {
        const a = await AnnouncementService.create(roomA, { title: 'Mine' });
        const s = await CommunityShelfService.create(roomA, { url: 'https://example.com', title: 'Shelf' });
        expect(await AnnouncementService.delete(roomB, a.id)).toBe(false);
        expect(await CommunityShelfService.delete(roomB, s.id)).toBe(false);
        expect(await AnnouncementService.getAll(roomA)).toHaveLength(1);
        expect(await CommunityShelfService.getAll(roomA)).toHaveLength(1);
        expect(await AnnouncementService.delete(roomA, a.id)).toBe(true);
        expect(await CommunityShelfService.delete(roomA, s.id)).toBe(true);
    });

    it('a sign-in session ends when it expires, not at the end of that UTC day', async () => {
        const db = await getDatabase();
        await createSession('discord-expiry', 'refresh-1', 'access-1');
        await db.run('UPDATE sessions SET expires_at = ?', minutes(5));
        const live = await refreshAccessToken('refresh-1');
        expect(live).not.toBeNull();
        await db.run('UPDATE sessions SET expires_at = ?', minutes(-1));
        expect(await refreshAccessToken(live!.refreshToken)).toBeNull();
    });
});

describe('Lobby feed switches', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('a kind the room switched off is not posted; an unset room posts everything', async () => {
        const room = await createTestRoom('lobby-switches');
        const post = (type: string) => LobbyFeedService.emit({ gameRoomId: room, type, title: type });
        expect(await post('tournament_active')).toBeGreaterThan(0);

        await GameRoomSettingsService.set(room, 'LOBBY_FEED_SETTINGS', JSON.stringify({ enabledTypes: ['tournament_results'] }));
        expect(await post('tournament_active')).toBe(0);
        expect(await post('player_milestone')).toBe(0);
        expect(await post('tournament_results')).toBeGreaterThan(0);
        // A pick prompt asks a player to act: it has no switch.
        expect(await post('pick_prompt')).toBeGreaterThan(0);
    });
});
