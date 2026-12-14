import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { createSession, loadLoginCutoffs, refreshAccessToken, signToken, verifyToken, type TokenPayload } from '../api/auth.js';
import { optionalDiscordUser, optionalUser, requireAuth, requireDiscordUser, requireSuperAdmin } from '../api/middleware.js';
import { renderCalloutAction } from '../discord/calloutActions.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { WitnessDevicePlayersService } from '../services/WitnessDevicePlayersService.js';
import { WitnessPlaySessionService } from '../services/WitnessPlaySessionService.js';
import { WitnessService } from '../services/WitnessService.js';
import { resolveUserMention } from '../utils/discord.js';

/**
 * D24 - what still reached for a deleted account afterwards: a login token
 * already handed out, a chat reply about a pick, and a play a shared cabinet
 * sends late.
 */
const ME = '111111111111111111';
const GOOGLE = 'google:d24sub';
const BEE = '222222222222222222';
const KID = '333333333333333333';
const del = (id = ME) => AccountDeletionService.anonymizeUser(id, { actor: 'self' });

beforeEach(async () => { await setupTestDb(); });

describe('a login token handed out before the account was deleted', () => {
    const player = (discordId: string, over: Partial<TokenPayload> = {}) =>
        signToken({ role: 'player', gameRoomIds: [], discordId, username: 'x', ...over });

    function app() {
        const a = express();
        a.get('/player', requireDiscordUser, (_req, res) => { res.json({ ok: true }); });
        a.get('/admin', requireAuth, requireSuperAdmin, (_req, res) => { res.json({ ok: true }); });
        a.get('/guest-ok', optionalDiscordUser, (req, res) => { res.json({ who: req.user?.discordId ?? null }); });
        a.get('/any', optionalUser, (req, res) => { res.json({ who: req.user?.discordId ?? null }); });
        return a;
    }
    const as = (path: string, token: string) => request(app()).get(path).set('Authorization', `Bearer ${token}`);

    it('is refused like an expired one, for every role and for a linked Google login', async () => {
        const db = await getDatabase();
        await db.run(`INSERT INTO super_admins (discord_user_id) VALUES (?), ('another')`, ME);
        await db.run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', GOOGLE, ME);
        const [token, google, admin, other] = [player(ME), player(GOOGLE), player(ME, { role: 'super_admin' }), player(BEE)];
        // Handed out by the version before this one: whole seconds.
        const legacy = jwt.sign({ role: 'player', gameRoomIds: [], discordId: ME }, process.env.JWT_SECRET || 'arcaid-dev-secret-change-in-production', { expiresIn: '24h' });
        expect((await as('/player', token)).status).toBe(200);
        expect((await as('/player', legacy)).status).toBe(200);

        await del();

        const expired = await as('/player', 'not-a-token');
        for (const t of [token, google, legacy]) {
            const res = await as('/player', t);
            expect([res.status, res.body]).toEqual([expired.status, expired.body]);
        }
        expect((await as('/admin', admin)).status).toBe(401);
        expect((await as('/guest-ok', token)).body).toEqual({ who: null });
        expect((await as('/any', token)).body).toEqual({ who: null });
        expect((await as('/player', other)).status).toBe(200);
    });

    it('a new sign-in with the same id works at once', async () => {
        const db = await getDatabase();
        await db.run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', GOOGLE, ME);
        await del();
        for (const id of [ME, GOOGLE]) expect(verifyToken(player(id))).toMatchObject({ discordId: id });
        // Both sign-ins reach the same account as before, and its refresh works too.
        await createSession(GOOGLE, 'refresh-new', 'access-new');
        expect(verifyToken((await refreshAccessToken('refresh-new'))!.token)).toMatchObject({ discordId: ME });
    });

    it('a restart does not bring it back, and nothing about the person is kept past the longest token', async () => {
        const token = player(ME);
        await del();
        const db = await getDatabase();
        expect(JSON.stringify(await db.all('SELECT * FROM login_cutoffs'))).not.toContain(ME);

        // Forget what is in memory, then start up on the same database.
        const kept = await db.all('SELECT * FROM login_cutoffs');
        await db.run('DELETE FROM login_cutoffs');
        await loadLoginCutoffs(db);
        expect(verifyToken(token)).not.toBeNull();
        for (const k of kept) await db.run('INSERT INTO login_cutoffs VALUES (?, ?)', k.login_hash, k.cutoff_ms);
        await loadLoginCutoffs(db);
        expect(verifyToken(token)).toBeNull();

        await db.run('UPDATE login_cutoffs SET cutoff_ms = cutoff_ms - ?', 25 * 3600_000);
        await loadLoginCutoffs(db);
        expect(await db.get('SELECT COUNT(*) AS n FROM login_cutoffs')).toEqual({ n: 0 });
    });

    it('a refresh caught in the middle of the deletion hands out no token', async () => {
        await createSession(ME, 'refresh-1', 'access-1');
        const { AdminService } = await import('../services/AdminService.js');
        const spy = vi.spyOn(AdminService, 'isSuperAdmin').mockImplementationOnce(async () => { await del(); return false; });
        expect(await refreshAccessToken('refresh-1')).toBeNull();
        spy.mockRestore();
    });
});

describe('Discord text', () => {
    it('the pick status names a deleted picker without a mention', async () => {
        const db = await getDatabase();
        const roomId = await createTestRoom();
        const tId = await createTestTournament(roomId);
        for (const [id, picker] of [['p1', ME], ['p2', BEE], ['p3', GOOGLE]]) {
            await db.run(
                `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at)
                 VALUES (?, ?, '[Pending Pick]', 'QUEUED', ?, 'WINNER', ?)`, id, tId, picker, new Date().toISOString());
        }
        await del();
        const text = (await renderCalloutAction('pick_status', { roomIds: [roomId], legacyEnv: false, notMemberOf: [] }, [{ id: roomId, name: 'R', slug: 'r' }]))!;
        expect(text).toContain('Deleted player');
        expect(text).not.toContain('DELETED');
        expect(text).toContain(`<@${BEE}>`);
        expect(text).not.toContain(GOOGLE);
    });

    it('a mention of a deleted account is its neutral name', async () => {
        expect(await resolveUserMention('DELETED', 'DELETED')).toEqual({ text: '**Deleted player**', pingIds: [] });
        expect(await resolveUserMention('DELETED-ab12', 'PinWizard')).toEqual({ text: '**PinWizard**', pingIds: [] });
    });
});

describe('a play a shared cabinet sends late (cabinets re-send up to seven days)', () => {
    const CAB = 'cab-d24';
    const HOUR = 3600;
    const now = () => Math.floor(Date.now() / 1000);
    let token: string;

    async function join(player: string): Promise<void> {
        const { code } = await WitnessDevicePlayersService.createInvite(BEE, CAB);
        await WitnessDevicePlayersService.acceptInvite(player, code);
    }
    /** BEE paired the cabinet ten days ago; the others joined nine days ago. */
    async function cabinet(...players: string[]): Promise<void> {
        const db = await getDatabase();
        const { code } = await WitnessService.createPairingCode(BEE);
        token = (await WitnessService.redeemPairingCode(code, CAB, null, 'atgames')).token;
        await db.run(`UPDATE witness_devices SET clock_offset_at = datetime('now')`);
        for (const p of players) await join(p);
        await db.run(`UPDATE witness_device_players SET added_at = datetime('now', CASE canonical_user_id WHEN ? THEN '-10 days' ELSE '-9 days' END)`, BEE);
    }
    async function played(user: string, hoursAgo: number, endHoursAgo: number | null): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO witness_play_sessions (device_id, canonical_user_id, started_by, started_at, ended_at) VALUES (?, ?, ?, datetime(?, 'unixepoch'), datetime(?, 'unixepoch'))`,
            CAB, user, user, now() - hoursAgo * HOUR, endHoursAgo == null ? null : now() - endHoursAgo * HOUR);
    }
    const at = (hoursAgo: number, over: Record<string, unknown> = {}) =>
        WitnessPlaySessionService.resolve(CAB, { clockOffset: 0, startedTs: now() - hoursAgo * HOUR, ...over });

    it('is nobody\'s when its player is gone, with one person left on the cabinet or several', async () => {
        for (const rest of [[], [KID]]) {
            await setupTestDb();
            await cabinet(ME, ...rest);
            await played(ME, 30, 20);
            await played(ME, 5, null);
            await del();
            for (const hours of [25, 4]) expect((await at(hours))!.kind, `${hours} h ago`).toBe('gone');
            // Before, between and after: the default player's, as always.
            for (const hours of [40, 10, -1]) expect((await at(hours))!.userId, `${hours} h ago`).toBe(BEE);
        }
    });

    it('is nobody\'s when the person who is gone was the one playing by default', async () => {
        await cabinet(ME);
        await WitnessPlaySessionService.setDefaultPlayer(BEE, CAB, ME);
        await played(BEE, 30, 20);
        await del();
        expect((await at(10))!.kind).toBe('gone');
        expect((await at(25))!.userId).toBe(BEE);
        expect((await at(-1))!.userId).toBe(BEE);
    });

    it('follows the player the cabinet itself names', async () => {
        const db = await getDatabase();
        await cabinet(ME, KID);
        const slot = async (id: string) => (await db.get('SELECT slot FROM witness_device_players WHERE canonical_user_id = ?', id)).slot;
        const [mine, kids] = [await slot(ME), await slot(KID)];
        await played(ME, 30, 20);
        await del();
        expect((await at(10, { slot: mine }))!.kind).toBe('gone');
        // A cabinet that still holds the old slot does not cost the others their new games.
        expect((await at(-1, { slot: mine }))!.userId).toBe(BEE);
        expect(await at(25, { slot: kids })).toMatchObject({ userId: KID, kind: 'device' });
    });

    it('the cabinet gets an answer it will not retry, and nothing is filed', async () => {
        const db = await getDatabase();
        await cabinet(ME);
        await played(ME, 30, 20);
        await del();
        const started = now() - 25 * HOUR;
        const late = { atgamesUniqueId: CAB, token, tableName: 'mm', startedTs: started, clockOffset: '0' };
        expect(await WitnessService.recordVpxScore({ ...late, score: 5000, endedTs: started + 600 })).toMatchObject({ status: 'no_match' });
        expect(await WitnessService.recordAttempt({ ...late, key: 'k1' })).toMatchObject({ status: 'no_match' });
        expect(await WitnessService.recordObservation({ atgamesUniqueId: CAB, token, tableName: 'mm', launchTs: started, exitTs: started + 600, clockOffset: '0' } as any)).toBe(true);
        for (const table of ['score_history', 'global_scores', 'witness_evidence', 'witness_observations', 'attempts']) {
            expect(await db.get(`SELECT COUNT(*) AS n FROM ${table}`), table).toEqual({ n: 0 });
        }
    });

    it('keeps only when somebody who is gone was playing, for eight days', async () => {
        const db = await getDatabase();
        await cabinet(ME, KID);
        await played(ME, 24 * 20, 24 * 19);
        await played(ME, 30, 20);
        await del();
        const all = [...await db.all('SELECT * FROM witness_play_sessions'), ...await db.all(`SELECT * FROM witness_device_players WHERE removed_at IS NOT NULL`)];
        expect(all).toHaveLength(2);
        expect(JSON.stringify(all)).not.toContain(ME);
        // The people on the cabinet see nobody new.
        expect((await WitnessDevicePlayersService.listPlayers(BEE, CAB))!.map(p => p.userId)).toEqual([BEE, KID]);

        expect(await WitnessPlaySessionService.pruneGone()).toBe(0);
        await db.run(`UPDATE witness_play_sessions SET ended_at = datetime('now', '-9 days')`);
        await db.run(`UPDATE witness_device_players SET removed_at = datetime('now', '-9 days') WHERE removed_at IS NOT NULL`);
        expect(await WitnessPlaySessionService.pruneGone()).toBe(2);
    });

    it('coming back on the same account starts over', async () => {
        await cabinet(ME, KID);
        await played(ME, 30, 20);
        await del();
        await join(ME);
        await played(ME, 0, null);
        expect((await at(25))!.kind).toBe('gone');
        expect(await at(-1)).toMatchObject({ userId: ME, kind: 'session' });
    });
});
