import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { viewqueue } from '../discord/commands/viewqueue.js';
import { splitForDiscord, DISCORD_MESSAGE_MAX } from '../utils/discordMessageSplit.js';

/**
 * A54 - a long `/view-queue` went over Discord's 2,000 characters and the whole
 * reply was refused. It goes out in parts now, every game name whole.
 */

describe('splitForDiscord', () => {
    it('leaves a short text as it is', () => {
        expect(splitForDiscord('a\n\nb', 10)).toEqual(['a\n\nb']);
    });

    it('breaks between lines only, and names the group again at the top of a part', () => {
        const text = ['**Cup**', '1. Alpha', '2. Bravo', '3. Charlie', '', 'link'].join('\n');
        const parts = splitForDiscord(text, 30, i => (i >= 1 && i <= 3 ? '**Cup**' : null));
        expect(parts).toEqual(['**Cup**\n1. Alpha\n2. Bravo', '**Cup** (continued)\n3. Charlie', 'link']);
        for (const p of parts) expect(p.length).toBeLessThanOrEqual(30);
    });

    it('a part that starts at the gap before the next group does not name the last one again', () => {
        const text = ['**A**', '1. aaaa', '', '**B**', '1. bbbb'].join('\n');
        const under = ['**A**', '**A**', '**A**', '**B**', '**B**'];
        expect(splitForDiscord(text, 13, i => under[i]!)).toEqual(['**A**\n1. aaaa', '**B**\n1. bbbb']);
    });

    it('wraps a line longer than a message at a space, never cutting a word short', () => {
        const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
        const parts = splitForDiscord(long, 50);
        for (const p of parts) expect(p.length).toBeLessThanOrEqual(50);
        expect(parts.join(' ')).toBe(long);
        expect(parts.join('')).not.toContain('…');
    });
});

describe('/view-queue with a long queue', () => {
    const GUILD = '1200000000000000054';
    const ME = 'viewqueue-long-me';

    beforeEach(async () => {
        await setupTestDb();
        delete process.env.DISCORD_GUILD_ID;
    });

    it('answers in several messages under the limit, each game whole and in order', async () => {
        const roomId = await createTestRoom('vq-long', 'vq-long');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', GUILD);
        const db = await getDatabase();
        const names: string[] = [];
        for (const t of ['Monday Cup', 'Weekly Grind']) {
            const tournamentId = await createTestTournament(roomId, { name: t, type: 'DG' });
            // A linked account can hold two full queues (A53); names can be long.
            for (let i = 1; i <= 40; i++) {
                const name = `${t} - The Very Long Official Title of Table Number ${i} (Limited Collector Edition)`;
                names.push(name);
                await db.run(`INSERT INTO games (id, tournament_id, name, status, picker_discord_id, queue_order) VALUES (?, ?, ?, 'QUEUED', ?, ?)`,
                    crypto.randomUUID(), tournamentId, name, ME, i);
            }
        }

        const sent: string[] = [];
        const interaction = {
            user: { id: ME, tag: `${ME}#0000`, displayName: ME },
            guildId: GUILD,
            options: { getString: () => null, getUser: () => null, getFocused: () => '' },
            deferReply: async () => {},
            editReply: async (payload: string) => { sent.push(payload); },
            followUp: async (payload: { content: string; ephemeral: boolean }) => { expect(payload.ephemeral).toBe(true); sent.push(payload.content); },
            reply: async (payload: unknown) => { sent.push(JSON.stringify(payload)); },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any;
        await viewqueue.execute(interaction);

        expect(sent.length).toBeGreaterThan(3);
        for (const part of sent) expect(part.length).toBeLessThanOrEqual(DISCORD_MESSAGE_MAX);
        const all = sent.join('\n');
        let at = -1;
        for (const name of names) {
            const next = all.indexOf(name, at + 1);
            expect(next, name).toBeGreaterThan(at);
            at = next;
        }
        expect(all).not.toContain('…');
        expect(sent[0]!.startsWith('**Your Queue**')).toBe(true);
        // A part that starts inside a tournament's list says which one.
        for (const part of sent.slice(1)) {
            if (/^\d+\. /.test(part.split('\n')[0]!)) throw new Error(`a part starts with a bare game line:\n${part.slice(0, 80)}`);
        }
        expect(sent.some(p => p.startsWith('**Monday Cup** `DG` (continued)'))).toBe(true);
        expect(sent[sent.length - 1]).toContain('/vq-long/picks');
    });
});
