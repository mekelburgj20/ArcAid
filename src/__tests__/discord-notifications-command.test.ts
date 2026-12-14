import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { NotificationService, PREF_TYPE_KEYS, playReminderHoursOf } from '../services/NotificationService.js';
import { notifications } from '../discord/commands/notifications.js';

/**
 * E30 - `/arcaid-notifications` listed its actions as fixed choices, 24 of the
 * 25 Discord allows, so the next notification types would not have fitted. They
 * are suggestions now, which have no such limit: typing finds any of them.
 */

let userSeq = 0;
/** A fresh player per call: the command has a 3 s per-user cooldown. */
const nextUser = () => `7000000000000000${String(++userSeq).padStart(3, '0')}`;

async function suggest(typed = '') {
    let out: Array<{ name: string; value: string }> = [];
    await notifications.autocomplete!({
        options: { getFocused: () => typed },
        respond: async (c: typeof out) => { out = c; },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return out;
}

async function run(action: string, userId = nextUser()) {
    const replies: string[] = [];
    const push = async (p: unknown) => { replies.push(typeof p === 'string' ? p : JSON.stringify(p)); };
    await notifications.execute({
        user: { id: userId }, options: { getString: () => action },
        deferReply: async () => {}, reply: push, editReply: push,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return { userId, reply: replies[0] ?? '' };
}

beforeEach(async () => { await setupTestDb(); });

describe('/arcaid-notifications', () => {
    it('has no fixed choices, so a new type never hits the limit of 25', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const option = (notifications.data.toJSON() as any).options[0];
        expect(option).toMatchObject({ name: 'action', required: true, autocomplete: true });
        expect(option.choices ?? []).toEqual([]);
        const all = await suggest();
        expect(all.length).toBeLessThanOrEqual(25);
        expect(all[0]).toEqual({ name: 'Show current settings', value: 'show' });
    });

    // A type missing here is missing from the command: add it to PREF_LABELS.
    it.each(PREF_TYPE_KEYS.map(k => [k]))('%s is suggested, and choosing it flips it', async key => {
        const choice = (await suggest(key)).find(c => c.value === key);
        expect(choice?.name).toMatch(/^Toggle: ./);
        expect((await suggest(choice!.name.toUpperCase())).map(c => c.value)).toEqual([key]);

        const userId = nextUser();
        const before = (await NotificationService.getPrefs(userId))[key];
        await run(key, userId);
        expect((await NotificationService.getPrefs(userId))[key]).toBe(!before);
    });

    it('every value the command took before still works', async () => {
        for (const hours of [24, 48, 72]) {
            const { userId, reply } = await run(`play_delay_${hours}`);
            expect(reply).toContain(`${hours} hours`);
            expect(playReminderHoursOf(await NotificationService.getPrefs(userId))).toBe(hours);
        }
        expect((await suggest('delay')).map(c => c.value)).toEqual(['play_delay_24', 'play_delay_48', 'play_delay_72']);

        const { userId } = await run('enable_all');
        const prefs = await NotificationService.getPrefs(userId);
        expect(PREF_TYPE_KEYS.filter(k => !prefs[k])).toEqual([]);
        expect((await run('disable_all')).reply).toContain('disabled');
        expect((await run('chat_responses_off')).reply).toContain('OFF');
        expect((await run('chat_responses_on')).reply).toContain('ON');
        // Every type on one embed, which Discord caps at 25 fields.
        expect((await run('show')).reply).toContain('Passed by a Player You Follow');
    });

    it('typed text works when it names an action, and changes nothing when it does not', async () => {
        const named = await run('friend score');
        expect((await NotificationService.getPrefs(named.userId)).friendScore).toBe(true);
        for (const text of ['nonsense', 'toString']) {
            const { userId, reply } = await run(text);
            expect(reply).toContain('Choose one from the list');
            expect(Object.keys(await NotificationService.getPrefs(userId)).sort()).toEqual(Object.keys(await NotificationService.getPrefs(nextUser())).sort());
        }
    });
});
