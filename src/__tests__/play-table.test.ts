import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * A51.5: the table a pick chose rides on the scoreboard card and on every
 * "Now Active" post as "Play: <authors> v<version>" with its download link.
 * The words are built once (`PlayTableService`), so the card and Discord agree.
 */

const sent: Array<{ channelId: string; embed: any }> = [];

vi.mock('../utils/discord.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/discord.js')>();
    return {
        ...actual,
        resolveAnnouncementChannelId: async () => 'announce-channel',
        sendChannelEmbed: async (channelId: string, embed: any) => {
            sent.push({ channelId, embed: embed.data ?? embed });
        },
    };
});

const { setupTestDb, createTestRoom, createTestTournament, createTestGame } = await import('./helpers.js');
const { getDatabase } = await import('../database/database.js');
const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');
const { PickAwardGate } = await import('../services/PickAwardGate.js');
const { TournamentEngine } = await import('../engine/TournamentEngine.js');
const { LeaderboardService } = await import('../services/LeaderboardService.js');
const { PlayTableService, playTableFromRow, discordPlayLine, versionText } = await import('../services/PlayTableService.js');

const PETE = '1452664655334867070';
let n = 0;

async function seedTable(id: string, opts: { authors?: string[]; version?: string | null; downloads?: string[]; name?: string } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_game_tables (vps_table_id, global_game_id, vps_game_id, name, authors, version, download_urls)
         VALUES (?, 'gg-tmnt', 'vps-tmnt', ?, ?, ?, ?)`,
        id, opts.name ?? 'TMNT', JSON.stringify(opts.authors ?? ['JPSalas']),
        opts.version === undefined ? '1.2' : opts.version,
        JSON.stringify(opts.downloads ?? ['https://www.vpuniverse.com/files/file/123-tmnt/']),
    );
}

async function seedRoom() {
    const roomId = await createTestRoom(`play-${++n}`, 'Play Room');
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    const tournamentId = await createTestTournament(roomId, { name: 'Daily Grind' });
    PickAwardGate.invalidate();
    return { roomId, tournamentId };
}

describe('PlayTableService: the words', () => {
    it('reads "<authors> v<version>" and the first web download link', () => {
        const t = playTableFromRow({
            vps_table_id: 't1', name: 'TMNT', authors: '["JPSalas","Tom Tower"]', version: '1.2',
            download_urls: '["javascript:alert(1)","https://www.vpuniverse.com/files/file/123/"]',
        });
        expect(t.label).toBe('JPSalas, Tom Tower v1.2');
        expect(t.downloadUrl).toBe('https://www.vpuniverse.com/files/file/123/');
        expect(t.downloadHost).toBe('vpuniverse.com');
    });

    it('keeps a "v" VPS already wrote, and a word version as written', () => {
        expect(versionText('v2.0')).toBe('v2.0');
        expect(versionText('2.0')).toBe('v2.0');
        expect(versionText('Mod')).toBe('Mod');
        expect(versionText('  ')).toBeNull();
    });

    it('falls back to the table name with no author or version, and has no link without a download', () => {
        const t = playTableFromRow({ vps_table_id: 't2', name: 'TMNT (Data East 1991)', authors: '[]', version: null, download_urls: null });
        expect(t.label).toBe('TMNT (Data East 1991)');
        expect(t.downloadUrl).toBeNull();
        expect(discordPlayLine(t)).toBe('Play: **TMNT (Data East 1991)**');
    });

    it('escapes a masked link written into the label', () => {
        const line = discordPlayLine({ vpsTableId: 'x', label: '[x](https://evil.example)', downloadUrl: null, downloadHost: null });
        expect(line).toBe('Play: **\\[x\\](https://evil.example)**');
    });

    it('escapes Discord markdown in the label and brackets in the link', () => {
        const line = discordPlayLine({ vpsTableId: 'x', label: 'Big_Al v1', downloadUrl: 'https://example.com/a_(b)', downloadHost: 'example.com' });
        expect(line).toBe('Play: **Big\\_Al v1** · [Download (example.com)](https://example.com/a_%28b%29)');
    });
});

describe('A51.5: the card and the posts name the chosen table', () => {
    beforeEach(async () => {
        await setupTestDb();
        PickAwardGate.invalidate();
        sent.length = 0;
    });

    it('an open card carries playTable; a card whose pick named no table carries null', async () => {
        const db = await getDatabase();
        await seedTable('vt-1');
        const { roomId, tournamentId } = await seedRoom();
        const picked = await createTestGame(tournamentId, { name: 'TMNT', status: 'ACTIVE' });
        await db.run('UPDATE games SET picked_vps_table_id = ? WHERE id = ?', 'vt-1', picked);
        const other = await createTestTournament(roomId, { name: 'Weekly' });
        await createTestGame(other, { name: 'Medieval Madness', status: 'ACTIVE' });

        const cards = await LeaderboardService.getActiveLeaderboards(roomId);
        const tmnt = cards.find(c => c.gameName === 'TMNT')!;
        expect(tmnt.playTable).toEqual({
            vpsTableId: 'vt-1', label: 'JPSalas v1.2',
            downloadUrl: 'https://www.vpuniverse.com/files/file/123-tmnt/', downloadHost: 'vpuniverse.com',
        });
        expect(cards.find(c => c.gameName === 'Medieval Madness')!.playTable).toBeNull();
    });

    it('a table VPS no longer lists says nothing', async () => {
        const db = await getDatabase();
        const { roomId, tournamentId } = await seedRoom();
        const picked = await createTestGame(tournamentId, { name: 'TMNT', status: 'ACTIVE' });
        await db.run('UPDATE games SET picked_vps_table_id = ? WHERE id = ?', 'gone', picked);
        const cards = await LeaderboardService.getActiveLeaderboards(roomId);
        expect(cards[0]!.playTable).toBeNull();
        expect(await PlayTableService.discordLineForGame(picked)).toBeNull();
    });

    it('an interactive activation post adds the Play line, by the game id or the ACTIVE row of the name', async () => {
        const db = await getDatabase();
        await seedTable('vt-2');
        const { tournamentId } = await seedRoom();
        const gameId = await createTestGame(tournamentId, { name: 'TMNT', status: 'ACTIVE' });
        await db.run('UPDATE games SET picked_vps_table_id = ? WHERE id = ?', 'vt-2', gameId);
        const engine = TournamentEngine.getInstance();

        await engine.announceGameActivated({ tournamentId, gameName: 'TMNT', gameId });
        await engine.announceGameActivated({ tournamentId, gameName: 'tmnt' });

        expect(sent).toHaveLength(2);
        for (const s of sent) {
            expect(s.embed.description).toContain('Get your scores in!');
            expect(s.embed.description).toContain('Play: **JPSalas v1.2** · [Download (vpuniverse.com)](https://www.vpuniverse.com/files/file/123-tmnt/)');
        }
    });

    it('a post for a game with no chosen table is unchanged', async () => {
        const { tournamentId } = await seedRoom();
        await createTestGame(tournamentId, { name: 'TMNT', status: 'ACTIVE' });
        await TournamentEngine.getInstance().announceGameActivated({ tournamentId, gameName: 'TMNT' });
        expect(sent[0]!.embed.description).not.toContain('Play:');
    });

    it('a rotation that activates a queued pick names its table', async () => {
        const db = await getDatabase();
        await seedTable('vt-3', { authors: ['Bigus', 'Sixtoe'], version: '2.0.1' });
        const { tournamentId } = await seedRoom();
        const activeId = await createTestGame(tournamentId, { name: 'Scared Stiff', status: 'ACTIVE' });
        await db.run(`INSERT INTO user_profiles (discord_user_id, username, display_name) VALUES (?, 'peteg', 'PeteG')`, PETE);
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp)
             VALUES (?, ?, ?, ?, 'PeteG', 104264550, ?)`,
            `${activeId}-peteg`, activeId, PETE, PETE, new Date().toISOString(),
        );
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, queue_order, picked_vps_table_id)
             VALUES ('q-tmnt', ?, 'TMNT', 'QUEUED', ?, 1, 'vt-3')`,
            tournamentId, PETE,
        );

        await TournamentEngine.getInstance().runMaintenance(tournamentId);

        const now = sent.find(s => String(s.embed?.title ?? '') === 'Now Active: TMNT');
        expect(now, `posts: ${sent.map(s => s.embed?.title).join(' | ')}`).toBeTruthy();
        expect(now!.embed.description).toContain('Play: **Bigus, Sixtoe v2.0.1**');
    });
});
