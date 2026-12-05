import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { ScoreHistoryService } from '../services/ScoreHistoryService.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { GameNameReconcileService } from '../services/GameNameReconcileService.js';
import { backfillScoreCatalogueIds } from '../database/migrations/scoreCatalogueId.js';

/**
 * C23.4.4 (v2.309.2, ADR 0053 decision 5): every score records its catalogue
 * game, `score_history.global_game_id`, so stats across rooms match by id
 * (owner 2026-12-04: never by name).
 *
 * Pinned:
 *   - `log` stamps the room game's link; with no game, the one approved row of
 *     the name; a tie stores NULL; an explicit id wins;
 *   - a deleted room game (game_id -> NULL) leaves the id in place;
 *   - a catalogue merge moves it, a catalogue delete clears it;
 *   - Game Names sets the target's id and Undo restores the old one;
 *   - migration 246's backfill: game link first, then the chain; a tie stays NULL.
 */

let roomId: string;
let tournamentId: string;

async function addGame(name: string, extra: Record<string, unknown> = {}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    const cols = ['id', 'name', 'type', 'status', 'platforms', ...Object.keys(extra)];
    await db.run(
        `INSERT INTO global_games (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        id, name, 'pinball', 'approved', '["vpx"]', ...Object.values(extra),
    );
    return id;
}

async function addRoomGame(name: string, link: string | null): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, global_game_id, start_date)
         VALUES (?, ?, ?, 'ACTIVE', ?, ?, datetime('now', '-1 hour'))`,
        id, tournamentId, name, roomId, link,
    );
    return id;
}

async function stored(historyId: number | null): Promise<string | null> {
    const db = await getDatabase();
    const row = await db.get<{ global_game_id: string | null }>('SELECT global_game_id FROM score_history WHERE id = ?', historyId);
    return row?.global_game_id ?? null;
}

const base = { gameRoomId: '', username: 'p1', discordUserId: 'u1', source: 'community' as const };

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom(`sci-${crypto.randomUUID().slice(0, 6)}`, 'Stats Room');
    base.gameRoomId = roomId;
    tournamentId = crypto.randomUUID();
    const db = await getDatabase();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id)
         VALUES (?, 'Weekly', 'DG', 'pinball', '{"timezone":"UTC"}', 1, ?)`,
        tournamentId, roomId,
    );
});

describe('ScoreHistoryService.log records the catalogue game', () => {
    it('stamps the room game\'s link, even when another row shares the name', async () => {
        const williams = await addGame('Space Shuttle', { manufacturer: 'Williams', year: 1984 });
        await addGame('Space Shuttle', { manufacturer: 'Taito do Brasil', year: 1985 });
        const gameId = await addRoomGame('Space Shuttle', williams);
        const id = await ScoreHistoryService.log({ ...base, gameName: 'Space Shuttle', gameId, score: 1000, source: 'tournament' });
        expect(await stored(id)).toBe(williams);

        // Deleting the room game unlinks the score from it (ADR 0005); the catalogue id stays.
        const db = await getDatabase();
        await db.run('UPDATE score_history SET game_id = NULL WHERE game_id = ?', gameId);
        expect(await stored(id)).toBe(williams);
    });

    it('uses the one approved row of the name when there is no game, and NULL on a tie', async () => {
        const afm = await addGame('Attack from Mars');
        const one = await ScoreHistoryService.log({ ...base, gameName: 'Attack from Mars', score: 5 });
        expect(await stored(one)).toBe(afm);

        await addGame('Titan', { manufacturer: 'Gottlieb', year: 1982 });
        await addGame('Titan', { manufacturer: 'Taito', year: 1983 });
        const tie = await ScoreHistoryService.log({ ...base, gameName: 'Titan', score: 6 });
        expect(tie).not.toBeNull();
        expect(await stored(tie)).toBeNull();

        const off = await ScoreHistoryService.log({ ...base, gameName: 'Not In The Catalogue', score: 7 });
        expect(await stored(off)).toBeNull();
    });

    it('takes an explicit id over the chain', async () => {
        await addGame('Firepower');
        const other = await addGame('Firepower II');
        const id = await ScoreHistoryService.log({ ...base, gameName: 'Firepower', score: 9, globalGameId: other });
        expect(await stored(id)).toBe(other);
    });
});

describe('catalogue merge and delete', () => {
    it('a merge moves the scores\' id onto the survivor; a delete clears it', async () => {
        const keep = await addGame('Medieval Madness');
        const gone = await addGame('Medieval Madness (Remake)');
        const id = await ScoreHistoryService.log({ ...base, gameName: 'Medieval Madness (Remake)', score: 11 });
        expect(await stored(id)).toBe(gone);

        await GlobalGameService.merge(keep, gone);
        expect(await stored(id)).toBe(keep);

        await GlobalGameService.delete(keep);
        expect(await stored(id)).toBeNull();
    });
});

describe('Game Names', () => {
    it('points the renamed scores at the target, and Undo restores the old id', async () => {
        const target = await addGame('Arkanoid (Pinball)');
        const db = await getDatabase();
        const before = await db.run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, source)
             VALUES ('Arkanoid', ?, 'p1', 'u1', 100, 'tournament')`, roomId,
        );
        const { id } = await GameNameReconcileService.apply(roomId, 'Arkanoid', target, null);
        expect(await stored(before.lastID as number)).toBe(target);

        const undone = await GameNameReconcileService.undo(id, null);
        expect(await stored(before.lastID as number)).toBeNull();
        expect(undone.restored).toBe(1);
    });
});

describe('migration 246 backfill', () => {
    it('fills from the game link first, then the chain; a tie stays NULL', async () => {
        const db = await getDatabase();
        const linked = await addGame('Black Knight', { manufacturer: 'Williams', year: 1980 });
        await addGame('Black Knight', { manufacturer: 'Stern', year: 2019 });
        const gameId = await addRoomGame('Black Knight', linked);
        const only = await addGame('Funhouse');
        const ins = async (name: string, game: string | null) => (await db.run(
            `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source)
             VALUES (?, ?, ?, 'p1', 'u1', 1, 'tournament')`, name, roomId, game,
        )).lastID as number;
        const viaGame = await ins('Black Knight', gameId);
        const tied = await ins('Black Knight', null);
        const viaName = await ins('funhouse ', null);

        const r = await backfillScoreCatalogueIds(db);
        expect(await stored(viaGame)).toBe(linked);
        expect(await stored(tied)).toBeNull();
        expect(await stored(viaName)).toBe(only);
        expect(r.byGame).toBe(1);
        expect(r.byChain).toBe(1);
        expect(r.tiedRows).toBe(1);

        // An OLD score of a shared name never takes the game live under that name today.
        const stern = await addGame('TMNT', { manufacturer: 'Stern', year: 2020 });
        await addGame('TMNT', { manufacturer: 'Data East', year: 1991 });
        const oldGame = crypto.randomUUID();
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id) VALUES (?, ?, 'TMNT', 'COMPLETED', ?)`,
            oldGame, tournamentId, roomId,
        );
        await addRoomGame('TMNT', stern); // ACTIVE now, linked to Stern
        const oldByGame = (await db.run(
            `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source, submitted_during_tournament_id)
             VALUES ('TMNT', ?, ?, 'p1', 'u1', 1, 'tournament', ?)`, roomId, oldGame, tournamentId,
        )).lastID as number;
        const oldUnlinked = (await db.run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, source, submitted_during_tournament_id)
             VALUES ('TMNT', ?, 'p1', 'u1', 2, 'tournament', ?)`, roomId, tournamentId,
        )).lastID as number;
        await backfillScoreCatalogueIds(db);
        expect(await stored(oldByGame)).toBeNull();
        expect(await stored(oldUnlinked)).toBeNull();

        // Idempotent: nothing left to fill.
        const again = await backfillScoreCatalogueIds(db);
        expect(again.byGame + again.byChain).toBe(0);
    });
});
