import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { createSeason, openPollDirect } from './seasonHelpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { CatalogueNameService } from '../services/CatalogueNameService.js';
import { catalogueLinkFor, exactGameForAutoPick, resolveCatalogueEntry, sharedNameRefusal } from '../services/CatalogueEntryResolver.js';
import { GameArtService } from '../services/GameArtService.js';
import { SeasonPollService } from '../services/SeasonPollService.js';
import { ThrowdownService } from '../services/ThrowdownService.js';
import { exactGameOption, buildGameAutocompleteChoices } from '../discord/gameAutocomplete.js';
import { applyLibraryDefaults, libraryStyleFor } from '../utils/gameLibraryDefaults.js';
import { sharedPollOptionLabel } from '../utils/pollOptionLabel.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { pinGameToScoreboard } from '../engine/gameCreation.js';

/**
 * C23.4.7 / C23.4.8 / C23.5.1: every way to start a game saves WHICH game, a
 * room's admins say which one theirs is, and a VPS game carries VPS's name.
 */

const BT = 'Big Trouble in Little China';
const OLD = `${BT} (Original, 2020)`;

async function row(id: string, name: string, over: { vps?: string; year?: number; stamp?: string; platforms?: string[] } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, normalized_name, type, manufacturer, year, platforms, features, image_url, status, imported_from, vps_id, field_sources)
         VALUES (?, ?, LOWER(?), 'pinball', 'Original', ?, ?, '[]', ?, 'approved', 'vps', ?, ?)`,
        id, name, name, over.year ?? 2020, JSON.stringify(over.platforms ?? ['vpx']), `https://img.example/${id}.jpg`, over.vps ?? null,
        over.stamp ? JSON.stringify({ name: over.stamp }) : null,
    );
}
const nameOf = async (id: string) => (await (await getDatabase()).get('SELECT name FROM global_games WHERE id = ?', id)).name;
const linkOf = async (id: string) => (await (await getDatabase()).get('SELECT global_game_id AS l FROM games WHERE id = ?', id)).l;
const rename = async (id: string, vps: string, name: string) => CatalogueNameService.applyVpsName(await getDatabase(), id, vps, name);

let roomId: string;
let tournamentId: string;
beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom('exact', 'Exact');
    tournamentId = await createTestTournament(roomId);
});

describe('VPS names win', () => {
    it('renames, and everything saved under the old name still finds the game', async () => {
        await row('bt20', OLD, { vps: 'v20' });
        const db = await getDatabase();
        const loose = await createTestGame(tournamentId, { name: OLD });
        expect(await rename('bt20', 'v20', BT)).toBe('renamed');
        expect(await nameOf('bt20')).toBe(BT);
        expect(await linkOf(loose)).toBe('bt20');
        expect(await catalogueLinkFor({ name: OLD })).toMatchObject({ id: 'bt20' });
        expect((await resolveCatalogueEntry({ gameName: OLD }))?.entry.id).toBe('bt20');
        expect((await GameArtService.artForNames([OLD])).size).toBe(1);
        // A second night changes nothing.
        expect(await rename('bt20', 'v20', BT)).toBe('same');
        expect((await db.get('SELECT dedup_aliases AS a FROM global_games WHERE id = ?', 'bt20')).a).toBe(JSON.stringify([OLD]));
    });

    it('an old name still finds its own picture when others now share the new one', async () => {
        await row('bt20', OLD, { vps: 'v20' });
        await row('bt22', BT, { vps: 'v22', year: 2022 });
        await rename('bt20', 'v20', BT);
        const art = await GameArtService.artForNames([OLD, BT]);
        expect([...art.values()]).toEqual(['https://img.example/bt20.jpg']);
    });

    it('keeps a name a person chose', async () => {
        await row('a', 'TRON Classic Neon', { vps: 'va', stamp: 'manual' });
        await row('b', 'Better Name', { vps: 'vb', stamp: 'super_admin' });
        await row('c', 'Killer Instinct (Original, 2024)', { vps: 'vc', stamp: 'manual' });
        expect(await rename('a', 'va', 'TRON Legacy')).toBe('kept');
        expect(await rename('b', 'vb', 'VPS Name')).toBe('kept');
        expect(await rename('c', 'vc', 'Killer Instinct')).toBe('renamed');
    });

    it('waits while renaming would settle an unidentified room game by itself', async () => {
        await row('s1', 'Star Trek', { vps: 'v1', year: 1979 });
        await row('s2', 'Star Trek', { vps: 'v2', year: 1991 });
        const game = await createTestGame(tournamentId, { name: 'Star Trek' });
        expect(await rename('s1', 'v1', 'Star Trek (Bally)')).toBe('waiting');
        expect(await linkOf(game)).toBeNull();
    });

    it("the room's look follows the game, and never another game of the name", async () => {
        await row('bt20', OLD, { vps: 'v20' });
        await row('bt22', BT, { vps: 'v22', year: 2022 });
        const db = await getDatabase();
        await db.run("INSERT INTO style_catalogue (id, title) VALUES ('sty', 'x')").catch(() => {});
        await db.run('PRAGMA foreign_keys = OFF');
        await db.run('INSERT INTO game_room_game_library (game_room_id, game_name, catalogue_style_id) VALUES (?, ?, ?)', roomId, OLD, 'sty');
        await rename('bt20', 'v20', BT);
        expect((await libraryStyleFor(db, roomId, BT, 'bt20'))?.catalogue_style_id).toBe('sty');
        expect(await libraryStyleFor(db, roomId, BT, 'bt22')).toBeUndefined();
        const game = await createTestGame(tournamentId, { name: BT });
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'bt20', game);
        await applyLibraryDefaults(db, roomId, game, BT);
        expect((await db.get('SELECT catalogue_style_id AS s FROM games WHERE id = ?', game)).s).toBe('sty');
    });
});

describe('a shared name', () => {
    beforeEach(async () => {
        await row('bt20', BT, { vps: 'v20' });
        await row('bt22', BT, { vps: 'v22', year: 2022 });
        await row('solo', 'Firepower');
    });

    it('is refused with the games it could be; one game of the name is not', async () => {
        const r = await sharedNameRefusal({ name: BT, tournamentId, roomId });
        expect(r?.code).toBe('GAME_NAME_SHARED');
        expect(r!.choices.map(c => c.id).sort()).toEqual(['bt20', 'bt22']);
        expect(new Set(r!.choices.map(c => c.label)).size).toBe(2);
        expect(await sharedNameRefusal({ name: 'Firepower', tournamentId, roomId })).toBeNull();
    });

    it('auto-pick names one of them, never just the name', async () => {
        const seen = new Set<string>();
        for (const r of [0, 0.99]) seen.add((await exactGameForAutoPick({ name: BT, tournamentId, roomId }, () => r))!.globalGameId!);
        expect([...seen].sort()).toEqual(['bt20', 'bt22']);
    });

    it('Discord: the option carries the game, a typed name is asked about', async () => {
        const t = await (await getDatabase()).get('SELECT id, mode, game_room_id, platform_rules FROM tournaments WHERE id = ?', tournamentId);
        const choices = await buildGameAutocompleteChoices(t, 'big trouble');
        expect(choices.map(c => c.value).sort()).toEqual(['catalogue:bt20', 'catalogue:bt22']);
        expect(await exactGameOption(t, 'catalogue:bt22')).toEqual({ ok: true, gameName: BT, chosen: { globalGameId: 'bt22', vpsTableId: null } });
        expect(await exactGameOption(t, BT)).toMatchObject({ ok: false });
        expect(await exactGameOption(t, 'Firepower')).toEqual({ ok: true, gameName: 'Firepower' });
        expect(await exactGameOption(t, 'catalogue:gone')).toMatchObject({ ok: false });
    });

    it('a Throwdown needs the choice, and a rematch is the same game', async () => {
        const start = (over: object) => ThrowdownService.create('u-1', { gameName: BT, durationMinutes: 60, ...over });
        await expect(start({})).rejects.toMatchObject({ code: 'GAME_NAME_SHARED', choices: expect.any(Array) });
        const db = await getDatabase();
        const gameOf = async (id: string) => (await db.get('SELECT global_game_id AS l FROM games WHERE tournament_id = ?', id)).l;
        const td = await start({ globalGameId: 'bt22' });
        expect(await gameOf(td.tournamentId)).toBe('bt22');
        await db.run("UPDATE games SET status = 'COMPLETED' WHERE tournament_id = ?", td.tournamentId);
        const again = await start({ rematchOf: td.tournamentId });
        expect(await gameOf(again.tournamentId)).toBe('bt22');
    });

    it('a pin takes the game it was given, under a former name too', async () => {
        const pinned = await pinGameToScoreboard({ roomId, gameName: BT, globalGameId: 'bt20' });
        expect(await linkOf(pinned.gameId)).toBe('bt20');
    });
});

describe('Pick by poll', () => {
    it('holds two games of one name, tells them apart, and plays the one that won', async () => {
        await row('bt20', BT, { vps: 'v20' });
        await row('bt22', BT, { vps: 'v22', year: 2022 });
        const { tournamentId: tid, roomId: seasonRoom, season } = await createSeason({ pollPicks: true });
        await expect(SeasonPollService.createDraft(season, { candidates: [{ game_name: BT }] })).rejects.toMatchObject({ code: 'GAME_NAME_SHARED' });
        await expect(SeasonPollService.createDraft(season, {
            candidates: [{ game_name: BT, global_game_id: 'bt20' }, { game_name: BT, global_game_id: 'bt20' }],
        })).rejects.toMatchObject({ code: 'CANDIDATE_DUPLICATE' });
        const draft = await SeasonPollService.createDraft(season, {
            candidates: [{ game_name: BT, global_game_id: 'bt20' }, { game_name: BT, global_game_id: 'bt22' }],
        });
        const candidates = await SeasonPollService.getCandidates(draft.id);
        expect(new Set(candidates.map(c => c.label)).size).toBe(2);
        const found = await SeasonPollService.listCandidates(season, { q: 'big trouble' } as never);
        expect(found.every(f => !!f.told_apart_by)).toBe(true);

        await openPollDirect(draft.id, { closesAt: new Date(Date.now() + 60_000).toISOString(), messageId: null });
        const db = await getDatabase();
        await SeasonPollService.vote(seasonRoom, draft.id, '4000000000000000001', 2);
        await SeasonPollService.closeAndResolve(season, (await SeasonPollService.getPoll(draft.id))!, new Date(Date.now() + 120_000));
        const g = await db.get("SELECT global_game_id AS l FROM games WHERE tournament_id = ? AND status = 'QUEUED'", tid);
        expect(g?.l).toBe('bt22');
        expect((await db.get('SELECT result_position AS p FROM season_polls WHERE id = ?', draft.id)).p).toBe(2);
    });

    it('option labels stay in Discord\'s 55 and stay different', () => {
        const long = 'Indiana Jones The Pinball Adventure Special Edition Ultra';
        for (const name of [BT, long]) {
            const a = sharedPollOptionLabel(name, 'Original 2022, Balutito and team');
            const b = sharedPollOptionLabel(name, 'Original 2020, MerlinRTP');
            expect(a.length).toBeLessThanOrEqual(55);
            expect(a).not.toBe(b);
        }
    });
});

describe('web routes', () => {
    let app: express.Express;
    const admin = (...rooms: string[]) => `Bearer ${signToken({ role: 'room_admin', gameRoomIds: rooms, username: 'a', discordId: '300000000000000009' })}`;
    beforeEach(async () => {
        await row('bt20', BT, { vps: 'v20' });
        await row('bt22', BT, { vps: 'v22', year: 2022 });
        await (await getDatabase()).run("INSERT INTO global_game_tables (vps_table_id, global_game_id, vps_game_id) VALUES ('tab22', 'bt22', 'v22')");
        app = express();
        app.use(express.json());
        const { default: rooms } = await import('../api/routes/rooms.js');
        app.use('/api/rooms', rooms);
    });

    const activate = (body: object) => request(app).post(`/api/rooms/${roomId}/tournaments/${tournamentId}/activate-game`)
        .set('Authorization', admin(roomId)).send({ gameName: BT, ...body });

    it('activation asks for the game, and takes its table version', async () => {
        const refused = await activate({});
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ code: 'GAME_NAME_SHARED' });
        expect(refused.body.choices).toHaveLength(2);
        expect((await activate({ globalGameId: 'bt20', vpsTableId: 'tab22' })).status).toBe(400);
        expect((await activate({ globalGameId: 'bt22', vpsTableId: 'tab22' })).status).toBe(200);
        const g = await (await getDatabase()).get("SELECT global_game_id AS l, picked_vps_table_id AS t FROM games WHERE tournament_id = ? AND status = 'ACTIVE'", tournamentId);
        expect(g).toEqual({ l: 'bt22', t: 'tab22' });
    });

    it('a pin asks too', async () => {
        const res = await request(app).post(`/api/rooms/${roomId}/games/pin`).set('Authorization', admin(roomId)).send({ gameName: BT });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('GAME_NAME_SHARED');
    });

    it("a room's admins see and answer their own games only", async () => {
        const other = await createTestRoom('elsewhere', 'Elsewhere');
        const mine = await createTestGame(tournamentId, { name: BT });
        const theirs = await createTestGame(await createTestTournament(other), { name: BT });
        const list = (room: string, auth = admin(roomId)) => request(app).get(`/api/rooms/${room}/admin/games-to-identify`).set('Authorization', auth);
        expect((await list(other)).status).toBe(403);
        const first = (await list(roomId)).body;
        expect(first.tied.map((i: { label: string }) => i.label)).toEqual([BT]);
        expect(first.tied[0].rows).toHaveLength(2);

        const answer = (room: string, body: object) => request(app).post(`/api/rooms/${room}/admin/game-link`)
            .set('Authorization', admin(roomId)).send({ name: BT, from: null, globalGameId: 'bt20', ...body });
        expect((await answer(other, {})).status).toBe(403);
        // The body cannot point it at another room.
        expect((await answer(roomId, { roomId: other })).status).toBe(200);
        expect(await linkOf(mine)).toBe('bt20');
        expect(await linkOf(theirs)).toBeNull();
        const after = (await list(roomId)).body;
        expect(after.tied).toEqual([]);
        expect(after.linked).toHaveLength(1);
    });
});

describe('the engine', () => {
    it('queues the exact game', async () => {
        await row('bt20', BT, { vps: 'v20' });
        await row('bt22', BT, { vps: 'v22', year: 2022 });
        const g = await TournamentEngine.getInstance().queueGame(tournamentId, BT, undefined, undefined, undefined, { globalGameId: 'bt22' });
        expect(await linkOf(g.id)).toBe('bt22');
    });
});
