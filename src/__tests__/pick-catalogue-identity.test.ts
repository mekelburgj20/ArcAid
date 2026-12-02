import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { GlobalScoreService } from '../services/GlobalScoreService.js';
import { LeaderboardService } from '../services/LeaderboardService.js';
import { PickAwardGate } from '../services/PickAwardGate.js';
import { ScoreProvenanceService } from '../services/ScoreProvenanceService.js';
import { rememberCatalogueEntry, resolveCatalogueEntry } from '../services/CatalogueEntryResolver.js';

/**
 * v2.296.6 — a pick is ONE catalogue row, not a name.
 *
 * RTX Pinball's AtGames-only Daily Grind had three "Teenage Mutant Ninja
 * Turtles" picks queued (2026-12-01). Picking had chosen AtGames' table, but
 * every later read took the first row of that name: Data East's machine, which
 * has no AtGames engine to submit under.
 */
const TMNT = 'Teenage Mutant Ninja Turtles';
const PLAYER = '111111111111111111';
const ATGAMES_ONLY = JSON.stringify({
    engines: { required: ['atgames_native'], excluded: ['real'] },
    devices: { required: ['atgames'], excluded: [] },
});
const VPX_ONLY = JSON.stringify({
    engines: { required: ['vpx'], excluded: ['real'] },
    devices: { required: [], excluded: [] },
});

let n = 0;

async function row(id: string, name: string, manufacturer: string, year: number, platforms: string[], opts: { features?: string[]; image?: string } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, platforms, features, image_url, status)
         VALUES (?, ?, 'pinball', ?, ?, ?, ?, ?, 'approved')`,
        id, name, manufacturer, year, JSON.stringify(platforms), JSON.stringify(opts.features ?? []), opts.image ?? null,
    );
}

/** Data East first, so the old `LIMIT 1` would answer with it. */
async function turtles() {
    await row('de', TMNT, 'Data East', 1991, ['vpx', 'real', 'fp'], { image: 'https://img.example/de.jpg' });
    await row('stern', TMNT, 'Stern', 2020, ['real', 'fp']);
    await row('atg', TMNT, 'AtGames', 2026, ['atgames_native'], { features: ['atgames'], image: 'https://img.example/atg.jpg' });
}

async function tournament(rules: string | null) {
    const db = await getDatabase();
    const roomId = await createTestRoom(`identity-${++n}`, `Identity ${n}`);
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    const tournamentId = await createTestTournament(roomId, { name: `Daily Grind ${n}` });
    await db.run('UPDATE tournaments SET platform_rules = ?, max_active_games = 1 WHERE id = ?', rules, tournamentId);
    return { roomId, tournamentId };
}

/** A games row as it was before this change: no catalogue link. */
async function unlinked(roomId: string, tournamentId: string, name: string, status: string) {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, game_room_id, picker_discord_id, queue_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, tournamentId, name, status, status === 'ACTIVE' ? new Date().toISOString() : null, roomId,
        status === 'QUEUED' ? PLAYER : null, status === 'QUEUED' ? 1 : null,
    );
    return id;
}

async function link(gameId: string): Promise<string | null> {
    const db = await getDatabase();
    return (await db.get<{ g: string | null }>('SELECT global_game_id AS g FROM games WHERE id = ?', gameId))?.g ?? null;
}

async function api() {
    const app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
    return app;
}

describe('remembering the catalogue row', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('a new pick stores the one row the tournament allows', async () => {
        await turtles();
        const { tournamentId } = await tournament(ATGAMES_ONLY);

        const game = await TournamentEngine.getInstance().queueGame(tournamentId, TMNT, undefined, undefined, PLAYER);

        expect(await link(game.id)).toBe('atg');
    });

    it('a pick queued BEFORE this change gets its row when the rotation promotes it', async () => {
        await turtles();
        const { roomId, tournamentId } = await tournament(ATGAMES_ONLY);
        const queued = await unlinked(roomId, tournamentId, TMNT, 'QUEUED');

        await TournamentEngine.getInstance().runMaintenance(tournamentId);

        const db = await getDatabase();
        expect((await db.get('SELECT status FROM games WHERE id = ?', queued))?.status).toBe('ACTIVE');
        expect(await link(queued)).toBe('atg');
    });

    it('so does one that goes live from the winner\'s queue when a game closes', async () => {
        await turtles();
        await row('prev', 'Previous Table', 'AtGames', 2025, ['atgames_native']);
        const db = await getDatabase();
        const { roomId, tournamentId } = await tournament(ATGAMES_ONLY);
        await db.run('UPDATE tournaments SET winner_picks = 1 WHERE id = ?', tournamentId);
        PickAwardGate.invalidate();
        const closing = await unlinked(roomId, tournamentId, 'Previous Table', 'ACTIVE');
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp)
             VALUES (?, ?, ?, ?, 'Leo', 99999, ?)`,
            `${closing}-leo`, closing, PLAYER, PLAYER, new Date().toISOString(),
        );
        const queued = await unlinked(roomId, tournamentId, TMNT, 'QUEUED');

        await TournamentEngine.getInstance().runMaintenance(tournamentId);

        expect((await db.get('SELECT status FROM games WHERE id = ?', closing))?.status).not.toBe('ACTIVE');
        expect((await db.get('SELECT status FROM games WHERE id = ?', queued))?.status).toBe('ACTIVE');
        expect(await link(queued)).toBe('atg');
        // The game already being played is never linked after the fact.
        expect(await link(closing)).toBeNull();
    });

    it('an interactive activation stores it too', async () => {
        await turtles();
        const { tournamentId } = await tournament(ATGAMES_ONLY);

        const game = await TournamentEngine.getInstance().activateGame(tournamentId, TMNT);

        expect(await link(game.id)).toBe('atg');
    });

    it('never stores a guess when several rows fit', async () => {
        await row('b22', 'Big Trouble in Little China', 'Original', 2022, ['vpx']);
        await row('b26', 'Big Trouble in Little China', 'Original', 2026, ['vpx']);
        const { tournamentId } = await tournament(VPX_ONLY);

        const game = await TournamentEngine.getInstance().queueGame(tournamentId, 'Big Trouble in Little China', undefined, undefined, PLAYER);

        expect(await link(game.id)).toBeNull();
    });

    it('never changes a link already there, and leaves a placeholder alone', async () => {
        await turtles();
        const db = await getDatabase();
        const { roomId, tournamentId } = await tournament(ATGAMES_ONLY);
        const set = await unlinked(roomId, tournamentId, TMNT, 'QUEUED');
        await db.run("UPDATE games SET global_game_id = 'stern' WHERE id = ?", set);
        const placeholder = await unlinked(roomId, tournamentId, '[Pending Pick]', 'QUEUED');

        await rememberCatalogueEntry(set);
        await rememberCatalogueEntry(placeholder);
        await rememberCatalogueEntry('no-such-game');

        expect(await link(set)).toBe('stern');
        expect(await link(placeholder)).toBeNull();
    });

    it('deleting a catalogue row clears the links to it', async () => {
        await turtles();
        const { tournamentId } = await tournament(ATGAMES_ONLY);
        const game = await TournamentEngine.getInstance().queueGame(tournamentId, TMNT, undefined, undefined, PLAYER);

        await GlobalGameService.delete('atg');

        expect(await link(game.id)).toBeNull();
    });
});

describe('every reader uses the same row', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('the score check reads the row the rules allow, linked or not', async () => {
        await turtles();
        const { roomId, tournamentId } = await tournament(ATGAMES_ONLY);
        const id = await unlinked(roomId, tournamentId, TMNT, 'ACTIVE');

        expect((await ScoreProvenanceService.resolveForTournamentGame(tournamentId, TMNT)).submittable).toEqual(['atgames_native']);
        expect(await ScoreProvenanceService.validateForRoomGame(roomId, TMNT, 'atgames_native', 'atgames')).toMatchObject({ ok: true });

        await rememberCatalogueEntry(id);
        expect((await ScoreProvenanceService.resolveForTournamentGame(tournamentId, TMNT)).submittable).toEqual(['atgames_native']);
    });

    it('the score form offers exactly what the check accepts', async () => {
        await turtles();
        const { roomId, tournamentId } = await tournament(ATGAMES_ONLY);
        const id = await unlinked(roomId, tournamentId, TMNT, 'ACTIVE');

        const res = await request(await api()).get('/api/submit/platforms').query({ roomId, gameName: TMNT, gameId: id });

        expect(res.status).toBe(200);
        expect(res.body.submittable).toEqual(['atgames_native']);
        expect(res.body.features).toContain('atgames');
    });

    it('a card id from another room cannot choose the row', async () => {
        await turtles();
        const db = await getDatabase();
        const mine = await tournament(ATGAMES_ONLY);
        await unlinked(mine.roomId, mine.tournamentId, TMNT, 'ACTIVE');
        const other = await tournament(VPX_ONLY);
        const foreign = await unlinked(other.roomId, other.tournamentId, TMNT, 'ACTIVE');
        await db.run("UPDATE games SET global_game_id = 'de' WHERE id = ?", foreign);

        const res = await request(await api()).get('/api/submit/platforms')
            .query({ roomId: mine.roomId, gameName: TMNT, gameId: foreign });

        expect(res.body.submittable).toEqual(['atgames_native']);
    });

    it('two tournaments of one room each get their own table', async () => {
        await turtles();
        const db = await getDatabase();
        const a = await tournament(ATGAMES_ONLY);
        const vpxId = await createTestTournament(a.roomId, { name: 'VPX Grind' });
        await db.run('UPDATE tournaments SET platform_rules = ? WHERE id = ?', VPX_ONLY, vpxId);
        await unlinked(a.roomId, a.tournamentId, TMNT, 'ACTIVE');
        await unlinked(a.roomId, vpxId, TMNT, 'ACTIVE');

        expect((await resolveCatalogueEntry({ gameName: TMNT, tournamentId: a.tournamentId }))?.entry.id).toBe('atg');
        expect((await resolveCatalogueEntry({ gameName: TMNT, tournamentId: vpxId }))?.entry.id).toBe('de');
    });

    const fanOut = (roomId: string, gameName: string, extra: Record<string, unknown>) =>
        GlobalScoreService.fanOutFromRoomSubmission({
            gameRoomId: roomId, gameName, playerId: PLAYER, iscoredUsername: 'Leo', score: 1234,
            engine: 'atgames_native', device: 'atgames', platform: 'atgames', source: 'community', ...extra,
        });

    it('the Global copy lands on that row, without stamping the tournament', async () => {
        await turtles();
        const db = await getDatabase();
        const { roomId, tournamentId } = await tournament(ATGAMES_ONLY);
        await unlinked(roomId, tournamentId, TMNT, 'ACTIVE');

        const saved = await fanOut(roomId, TMNT, { catalogueTournamentId: tournamentId });

        expect(saved?.globalGameId).toBe('atg');
        const stored = await db.get('SELECT submitted_during_tournament_id AS t FROM global_scores WHERE id = ?', saved!.globalScoreId);
        expect(stored?.t).toBeNull();
    });

    it('a unique name still goes where the room library says', async () => {
        await row('plain', 'Only One', 'Bally', 1990, ['atgames_native']);
        await row('override', 'Only One Deluxe', 'Bally', 1991, ['atgames_native']);
        const db = await getDatabase();
        const { roomId, tournamentId } = await tournament(null);
        await unlinked(roomId, tournamentId, 'Only One', 'ACTIVE');
        await db.run(
            'INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, ?, ?)',
            roomId, 'Only One', 'override',
        );

        const saved = await fanOut(roomId, 'Only One', { catalogueTournamentId: tournamentId });

        expect(saved?.globalGameId).toBe('override');
    });

    // B37 (ADR 0053): the last step of the Global lookup took `LIMIT 1` of a
    // name, so a score could land on another machine's Global board.
    it('a name two rows hold, with nothing to tell them apart, files no Global copy', async () => {
        await turtles();
        const db = await getDatabase();
        const { roomId, tournamentId } = await tournament(null);
        await unlinked(roomId, tournamentId, TMNT, 'ACTIVE');

        const saved = await fanOut(roomId, TMNT, { catalogueTournamentId: tournamentId });

        expect(saved).toBeNull();
        expect((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM global_scores'))?.n).toBe(0);
    });

    it('a name only one row holds still reaches Global with no link', async () => {
        await row('domino-g', 'Domino', 'Gottlieb', 1968, ['vpx']);
        await row('other', 'Black Gold', 'Williams', 1975, ['vpx']);
        const { roomId } = await tournament(null);

        const saved = await fanOut(roomId, 'Domino', {});

        expect(saved?.globalGameId).toBe('domino-g');
    });

    it('the room library still decides a name two rows hold', async () => {
        await turtles();
        const db = await getDatabase();
        const { roomId } = await tournament(null);
        await db.run(
            'INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, ?, ?)',
            roomId, TMNT, 'stern',
        );

        const saved = await fanOut(roomId, TMNT, {});

        expect(saved?.globalGameId).toBe('stern');
    });

    it('the card shows the linked row\'s art and game info', async () => {
        await turtles();
        const { roomId, tournamentId } = await tournament(ATGAMES_ONLY);
        await TournamentEngine.getInstance().activateGame(tournamentId, TMNT);

        const cards = (await LeaderboardService.getActiveLeaderboards(roomId)).filter(c => c.gameName === TMNT);

        expect(cards).toHaveLength(1);
        expect(cards[0]!.imageUrl).toBe('https://img.example/atg.jpg');
        expect(cards[0]!.globalGameId).toBe('atg');
    });
});
