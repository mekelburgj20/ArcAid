import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GameArtService } from '../services/GameArtService.js';

/**
 * v2.240.0 (B25) — table art and winner avatars on the results pages
 * (owner 2026-11-10: "History pages need some love").
 *
 * Art follows the score card's fallback rule: the approved catalogue row
 * matched by name, local file before wheel before remote URL, as a public URL.
 * Avatars come from the one profile chain, resolved at read.
 */

async function catalogue(id: string, name: string, imgs: { local?: string; wheel?: string; remote?: string; status?: string; maker?: string }) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, local_image_path, wheel_image_path, image_url, status, manufacturer)
         VALUES (?, ?, 'pinball', ?, ?, ?, ?, ?)`,
        id, name, imgs.local ?? null, imgs.wheel ?? null, imgs.remote ?? null, imgs.status ?? 'approved', imgs.maker ?? null,
    );
}

async function score(opts: { roomId: string; tournamentId: string; game: string; user: string; owner?: string; score: number; at: string }) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id,
            submitted_by_user_id, score, source, submitted_from_room_id, submitted_during_tournament_id, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 'tournament', ?, ?, ?)`,
        opts.game, opts.roomId, opts.user, opts.owner ?? 'SYSTEM', opts.owner ?? null, opts.score,
        opts.roomId, opts.tournamentId, opts.at,
    );
}

async function app() {
    await setupTestDb();
    const a = express();
    a.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    a.use('/api/rooms', roomsRouter);
    return a;
}

describe('GameArtService.artForNames', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('picks local art, then wheel, then the remote URL, by name in any casing', async () => {
        await catalogue('gg-1', 'Godzilla', { local: 'data/catalogue-images/godzilla.png', wheel: 'data/catalogue-images/godzilla-wheel.png' });
        await catalogue('gg-2', 'Darius', { wheel: 'data/catalogue-images/darius-wheel.png', remote: 'https://cdn.example/darius.jpg' });
        await catalogue('gg-3', 'Funhouse', { remote: 'https://cdn.example/funhouse.jpg' });

        const art = await GameArtService.artForNames(['GODZILLA', 'darius', 'Funhouse', 'Nothing Here', null, '']);

        expect(art.get('godzilla')).toBe('/api/catalogue-images/godzilla.png');
        expect(art.get('darius')).toBe('/api/catalogue-images/darius-wheel.png');
        expect(art.get('funhouse')).toBe('https://cdn.example/funhouse.jpg');
        expect(art.has('nothing here')).toBe(false);
    });

    it('ignores catalogue rows that are not approved, and rows with no art', async () => {
        await catalogue('gg-p', 'Pending Table', { local: 'data/catalogue-images/p.png', status: 'pending' });
        await catalogue('gg-n', 'Bare Table', {});

        const art = await GameArtService.artForNames(['Pending Table', 'Bare Table']);

        expect(art.has('pending table')).toBe(false);
        expect(art.has('bare table')).toBe(false);
    });
});

describe('a name two catalogue games share (v2.339.0)', () => {
    beforeEach(async () => {
        await setupTestDb();
        await catalogue('a-stern', 'Batman', { local: 'data/catalogue-images/stern.png' });
        // One name, two machines: the catalogue's identity index tells them apart by year.
        await (await getDatabase()).run("UPDATE global_games SET manufacturer = 'Stern', year = 2008 WHERE id = 'a-stern'");
        await catalogue('b-de', 'Batman', { remote: 'https://cdn.example/de.jpg' });
    });

    it('resolves to neither: no id and no art', async () => {
        expect((await GameArtService.catalogueForNames(['Batman'])).size).toBe(0);
        expect((await GameArtService.artForNames(['batman'])).size).toBe(0);
    });

    it('a game linked to one of them wears that one; an unlinked game wears none', async () => {
        const roomId = await createTestRoom('bat', 'Bat');
        const tournamentId = await createTestTournament(roomId);
        const linked = await createTestGame(tournamentId, roomId, 'Batman');
        const unlinked = await createTestGame(tournamentId, roomId, 'Batman');
        const db = await getDatabase();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'b-de', linked);
        await db.run('UPDATE games SET global_game_id = NULL WHERE id = ?', unlinked);

        const art = await GameArtService.artForGames([{ gameId: linked, name: 'Batman' }, { gameId: unlinked, name: 'Batman' }]);
        expect(art[0]).toBe('https://cdn.example/de.jpg');
        expect(art[1]).toBeNull();

        const { LeaderboardService } = await import('../services/LeaderboardService.js');
        const { cards } = await (LeaderboardService as any).loadBoardCards(roomId);
        const card = cards.find((c: any) => c.id === unlinked);
        if (card) expect(card.global_game_id ?? null).toBeNull();
    });
});

describe('GameArtService.catalogueForNames — names no catalogue row holds exactly (v2.292.4)', () => {
    beforeEach(async () => { await setupTestDb(); });

    async function setCol(id: string, col: 'normalized_name' | 'dedup_aliases', value: string) {
        const db = await getDatabase();
        await db.run(`UPDATE global_games SET ${col} = ? WHERE id = ?`, value, id);
    }

    it('places a merged-away name on the ONE row its normalized key names', async () => {
        // The Old Wizard Rows merge folded "Star Wars Trilogy" into this row;
        // "Special Edition" normalizes away, so no alias was recorded.
        await catalogue('gg-swt', 'Star Wars Trilogy Special Edition', { local: 'data/catalogue-images/vps/swt.webp' });
        await setCol('gg-swt', 'normalized_name', 'star wars trilogy');

        const m = await GameArtService.catalogueForNames(['Star Wars Trilogy']);

        expect(m.get('star wars trilogy')).toEqual({ globalGameId: 'gg-swt', art: '/api/catalogue-images/vps/swt.webp' });
        expect((await GameArtService.artForNames(['Star Wars Trilogy'])).get('star wars trilogy'))
            .toBe('/api/catalogue-images/vps/swt.webp');
    });

    it('normalizes rows that carry no stored key too', async () => {
        await catalogue('gg-swt', 'Star Wars Trilogy Special Edition', { remote: 'https://cdn.example/swt.jpg' });

        const m = await GameArtService.catalogueForNames(['Star Wars Trilogy']);

        expect(m.get('star wars trilogy')?.globalGameId).toBe('gg-swt');
    });

    it('falls back to a dedup alias', async () => {
        await catalogue('gg-shadow', 'The Shadow', { remote: 'https://cdn.example/shadow.jpg' });
        await setCol('gg-shadow', 'normalized_name', 'shadow');
        await setCol('gg-shadow', 'dedup_aliases', JSON.stringify(['Shadow, The']));

        const m = await GameArtService.catalogueForNames(['Shadow, The']);

        expect(m.get('shadow, the')).toEqual({ globalGameId: 'gg-shadow', art: 'https://cdn.example/shadow.jpg' });
    });

    it('resolves nothing when two rows share the normalized key', async () => {
        await catalogue('gg-b1', 'Bond 60th (Limited Edition)', { remote: 'https://cdn.example/b1.jpg' });
        await catalogue('gg-b2', 'Bond 60th (Limited Edition) (Original, 2023)', { remote: 'https://cdn.example/b2.jpg' });
        await setCol('gg-b1', 'normalized_name', 'bond 60th');
        await setCol('gg-b2', 'normalized_name', 'bond 60th');

        const m = await GameArtService.catalogueForNames(['Bond 60th - Limited Edition']);

        expect(m.has('bond 60th - limited edition')).toBe(false);
    });

    it('never overrides an exact match, even one without art', async () => {
        await catalogue('gg-exact', 'Secrets of Croft Manor', {});
        await catalogue('gg-other', 'Secrets of Croft Manor (Original)', { remote: 'https://cdn.example/o.jpg' });
        await setCol('gg-other', 'normalized_name', 'secrets of croft manor');

        const m = await GameArtService.catalogueForNames(['Secrets of Croft Manor']);

        expect(m.get('secrets of croft manor')).toEqual({ globalGameId: 'gg-exact', art: null });
    });

    it('the score card takes the fallback\'s art and catalogue link', async () => {
        const a = await app();
        const roomId = await createTestRoom();
        const tId = await createTestTournament(roomId, { name: 'Weekly Grind - VPX', type: 'WG' });
        await createTestGame(tId, { name: 'Star Wars Trilogy', status: 'ACTIVE' });
        await catalogue('gg-swt', 'Star Wars Trilogy Special Edition', { local: 'data/catalogue-images/vps/swt.webp' });

        const res = await request(a).get(`/api/rooms/${roomId}/leaderboard`);

        expect(res.status).toBe(200);
        const card = (res.body.leaderboards ?? res.body).find((c: any) => c.gameName === 'Star Wars Trilogy');
        expect(card.imageUrl).toBe('/api/catalogue-images/vps/swt.webp');
        expect(card.globalGameId).toBe('gg-swt');
    });
});

describe('GlobalGameService.fillMissingArt (AtGames box art, v2.292.4)', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('fills a row with no art and leaves any row with art alone', async () => {
        const { GlobalGameService } = await import('../services/GlobalGameService.js');
        await catalogue('gg-bare', 'AtGames Only', {});
        await catalogue('gg-vps', 'Has Art', { local: 'data/catalogue-images/vps/x.webp' });

        expect(await GlobalGameService.fillMissingArt('gg-bare', 'https://assets.atgames.net/b_480w.png', 'atgames')).toBe(true);
        expect(await GlobalGameService.fillMissingArt('gg-vps', 'https://assets.atgames.net/v_480w.png', 'atgames')).toBe(false);

        const db = await getDatabase();
        const bare = await db.get<{ image_url: string; field_sources: string }>('SELECT image_url, field_sources FROM global_games WHERE id = ?', 'gg-bare');
        expect(bare?.image_url).toBe('https://assets.atgames.net/b_480w.png');
        expect(JSON.parse(bare!.field_sources).artwork).toBe('atgames');
        const vps = await db.get<{ image_url: string | null }>('SELECT image_url FROM global_games WHERE id = ?', 'gg-vps');
        expect(vps?.image_url).toBeNull();
    });
});

describe('results pages carry art and avatars', () => {
    it('History rows carry the table art and the winner\'s avatar', async () => {
        const a = await app();
        const db = await getDatabase();
        const roomId = await createTestRoom();
        const tId = await createTestTournament(roomId, { name: 'Daily Grind', type: 'DG' });
        await createTestGame(tId, {
            name: 'Godzilla', status: 'COMPLETED',
            startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-02T00:00:00.000Z',
        });
        await catalogue('gg-1', 'Godzilla', { local: 'data/catalogue-images/godzilla.png' });
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name, avatar_hash) VALUES ('111111111111111111', 'Pete', 'abc123')`);
        await score({ roomId, tournamentId: tId, game: 'Godzilla', user: 'PeteG', owner: '111111111111111111', score: 900, at: '2026-11-01T05:00:00.000Z' });

        const res = await request(a).get(`/api/rooms/${roomId}/history`);

        expect(res.body.results[0]).toMatchObject({
            image_url: '/api/catalogue-images/godzilla.png',
            winner_name: 'Pete',
            winner_discord_user_id: '111111111111111111',
            winner_avatar_hash: 'abc123',
            winner_avatar_url: null,
        });
    });

    it('a History row whose table has no art and no winner ships nulls', async () => {
        const a = await app();
        const roomId = await createTestRoom();
        const tId = await createTestTournament(roomId);
        await createTestGame(tId, { name: 'Unknown Table', status: 'COMPLETED', endDate: '2026-11-02T00:00:00.000Z' });

        const res = await request(a).get(`/api/rooms/${roomId}/history`);

        expect(res.body.results[0]).toMatchObject({
            image_url: null, winner_discord_user_id: null, winner_avatar_hash: null, winner_avatar_url: null,
        });
    });

    it('the tournament page\'s per-table boards carry their art', async () => {
        const a = await app();
        const roomId = await createTestRoom();
        const tId = await createTestTournament(roomId);
        await createTestGame(tId, { name: 'Godzilla', status: 'COMPLETED', endDate: '2026-11-02T00:00:00.000Z' });
        await catalogue('gg-1', 'Godzilla', { wheel: 'data/catalogue-images/godzilla-wheel.png' });
        await score({ roomId, tournamentId: tId, game: 'Godzilla', user: 'Ann', score: 10, at: new Date().toISOString() });
        await score({ roomId, tournamentId: tId, game: 'No Art Table', user: 'Ann', score: 10, at: new Date().toISOString() });

        const res = await request(a).get(`/api/rooms/${roomId}/tournaments/${tId}/scores`);

        const byName = new Map(res.body.boards.map((b: { game_name: string }) => [b.game_name, b]));
        expect(byName.get('Godzilla')).toMatchObject({ image_url: '/api/catalogue-images/godzilla-wheel.png' });
        expect(byName.get('No Art Table')).toMatchObject({ image_url: null });
    });

    it('the Stats Players list carries avatars, and the Games list carries art', async () => {
        const a = await app();
        const db = await getDatabase();
        const roomId = await createTestRoom();
        const tId = await createTestTournament(roomId);
        const gameId = await createTestGame(tId, { name: 'Godzilla', status: 'COMPLETED', endDate: '2026-11-02T00:00:00.000Z' });
        await catalogue('gg-1', 'Godzilla', { local: 'data/catalogue-images/godzilla.png' });
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name, avatar_hash) VALUES ('222222222222222222', 'Bea', 'beef')`);
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp)
             VALUES (?, ?, '222222222222222222', '222222222222222222', 'BeaB', 500, ?)`,
            `${gameId}-beab`, gameId, new Date().toISOString(),
        );

        const players = await request(a).get(`/api/rooms/${roomId}/stats/enhanced/players`);
        expect(players.body.find((p: { iscored_username: string }) => p.iscored_username === 'BeaB'))
            .toMatchObject({ avatar_hash: 'beef', display_name: 'Bea' });

        const games = await request(a).get(`/api/rooms/${roomId}/stats/games-activity`);
        expect(games.body.find((g: { name: string }) => g.name === 'Godzilla'))
            .toMatchObject({ image_url: '/api/catalogue-images/godzilla.png' });
    });

    it('the player page carries the player\'s name and avatar, and art for the games it names', async () => {
        const a = await app();
        const db = await getDatabase();
        const roomId = await createTestRoom();
        const tId = await createTestTournament(roomId);
        const gameId = await createTestGame(tId, { name: 'Godzilla', status: 'COMPLETED', endDate: '2026-11-02T00:00:00.000Z' });
        await catalogue('gg-1', 'Godzilla', { local: 'data/catalogue-images/godzilla.png' });
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name, avatar_url) VALUES ('333333333333333333', 'Cy', 'https://lh3.example/cy.png')`);
        await db.run(`INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES ('333333333333333333', 'CyX')`);
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp)
             VALUES (?, ?, '333333333333333333', '333333333333333333', 'CyX', 700, ?)`,
            `${gameId}-cyx`, gameId, new Date().toISOString(),
        );

        const res = await request(a).get(`/api/rooms/${roomId}/stats/enhanced/player/333333333333333333`);

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            displayName: 'Cy',
            avatarUrl: 'https://lh3.example/cy.png',
            gameArt: { godzilla: '/api/catalogue-images/godzilla.png' },
        });
    });
});

describe('GameArtService.artForGames — two machines share a name (C23.4.6)', () => {
    let roomId: string;
    let tournamentId: string;
    let linked: string;
    const DE = '/api/catalogue-images/data-east.png';
    const STERN = '/api/catalogue-images/stern.png';

    beforeEach(async () => {
        await setupTestDb();
        // By name alone neither: a shared name is never the first row's.
        await catalogue('gg-a', 'Turtles', { local: 'data/catalogue-images/data-east.png', maker: 'Data East' });
        await catalogue('gg-b', 'Turtles', { local: 'data/catalogue-images/stern.png', maker: 'Stern' });
        roomId = await createTestRoom('turtles', 'Turtles Room');
        tournamentId = await createTestTournament(roomId);
        linked = await createTestGame(tournamentId, { name: 'Turtles' });
        await (await getDatabase()).run(
            `UPDATE games SET global_game_id = 'gg-b', game_room_id = ? WHERE id = ?`, roomId, linked);
    });

    it("answers in order, by the game's own link, and by name only without one", async () => {
        await catalogue('gg-c', 'Funhouse', { remote: 'https://cdn.example/funhouse.jpg' });
        const unlinked = await createTestGame(tournamentId, { name: 'Funhouse' });

        expect(await GameArtService.artForNames(['Turtles'])).toEqual(new Map());
        expect(await GameArtService.artForGames([
            { name: 'Turtles', gameId: linked },
            { name: 'Funhouse', gameId: unlinked },
            { name: 'Turtles', globalGameId: 'gg-a' },
            { name: 'Turtles', gameId: 'deleted-game', globalGameId: 'gg-b' },
            { name: null },
        ])).toEqual([STERN, 'https://cdn.example/funhouse.jpg', DE, STERN, null]);
    });

    it('a linked game with no picture shows none; a link to an unapproved row falls back to the name', async () => {
        await catalogue('gg-bare', 'Turtles', { maker: 'AtGames' });
        await catalogue('gg-pending', 'Turtles', { local: 'data/catalogue-images/p.png', status: 'pending', maker: 'Unknown' });
        expect(await GameArtService.artForGames([
            { name: 'Turtles', globalGameId: 'gg-bare' },
            { name: 'Turtles', globalGameId: 'gg-pending' },
        ])).toEqual([null, null]);
    });

    it('the tournament page, the live runs list and the room list wear the linked machine', async () => {
        await score({ roomId, tournamentId, game: 'Turtles', user: 'Al', score: 5, at: new Date().toISOString() });
        const { TournamentScoresService } = await import('../services/TournamentScoresService.js');
        const { RunRecapService } = await import('../services/RunRecapService.js');
        const { RoomActiveTablesService } = await import('../services/RoomActiveTablesService.js');

        expect((await TournamentScoresService.getTournamentScores(roomId, tournamentId))!.boards[0]!.image_url).toBe(STERN);
        expect((await RunRecapService.listLiveRuns(roomId, tournamentId))!.runs[0]!.image_url).toBe(STERN);
        expect((await RoomActiveTablesService.forRooms([roomId])).get(roomId)![0]!.imageUrl).toBe(STERN);
    });

    it("the required-table list never guesses: an unlinked game of a shared name has no catalogue game", async () => {
        const tied = await createTestGame(tournamentId, { name: 'Turtles', status: 'COMPLETED' });
        await catalogue('gg-c', 'Funhouse', {});
        const only = await createTestGame(tournamentId, { name: ' Funhouse', status: 'COMPLETED' });
        const { WitnessEvidenceService } = await import('../services/WitnessEvidenceService.js');

        const byId = new Map((await WitnessEvidenceService.getIntegrity(tournamentId))!.games.map(g => [g.gameId, g.globalGameId]));
        expect(byId.get(linked)).toBe('gg-b');
        expect(byId.get(tied)).toBeNull();
        expect(byId.get(only)).toBe('gg-c');
    });
});
