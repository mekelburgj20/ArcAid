import { describe, it, expect, beforeEach } from 'vitest';
import { getDatabase } from '../database/database.js';
import { resolveProfiles, looksLikeUserId, presentableName, NEUTRAL_PLAYER_LABEL } from '../services/PlayerProfileResolver.js';
import { setupTestDb } from './helpers.js';

/**
 * B33 — a Global Scoreboard row showed `google:<digits>`: a Witness play by a
 * linked account with no profile name stored the id as `iscored_username`.
 * Owner ruling 2026-10-18: never render a raw id. The alias stays a key; the
 * name is resolved at READ.
 */
describe('B33: a raw id is never a rendered name', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('looksLikeUserId recognises ids and not names', () => {
        expect(looksLikeUserId('google:1234567890')).toBe(true);
        expect(looksLikeUserId('atgames:77')).toBe(true);
        expect(looksLikeUserId('1342178162058068048')).toBe(true);
        expect(looksLikeUserId('Wyo')).toBe(false);
        expect(looksLikeUserId(null)).toBe(false);
        expect(presentableName('google:1', null)).toBe(NEUTRAL_PLAYER_LABEL);
        expect(presentableName('google:1', 'Wyo')).toBe('Wyo');
    });

    it('resolveProfiles gives an id-aliased row a neutral name, or the login name', async () => {
        const db = await getDatabase();
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name, username) VALUES ('google:1', NULL, NULL)`);
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name, username) VALUES ('google:2', NULL, 'login2')`);
        const [a, b, c] = await resolveProfiles([
            { submitted_by_user_id: 'google:1', discord_user_id: 'google:1', iscored_username: 'google:1' },
            { submitted_by_user_id: 'google:2', discord_user_id: 'google:2', iscored_username: 'google:2' },
            { submitted_by_user_id: 'google:1', discord_user_id: 'google:1', iscored_username: 'RealAlias' },
        ]);
        expect(a!.display_name).toBe('A player');
        expect(b!.display_name).toBe('login2');
        // A real alias is untouched: the name still comes from `iscored_username`.
        expect(c!.display_name).toBeNull();
    });
});
