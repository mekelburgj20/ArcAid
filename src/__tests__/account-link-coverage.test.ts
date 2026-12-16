import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { ID_LIKE, NOT_A_PERSON, schema, seedEverywhere, whereFound, type Column } from './schemaIds.js';
import { getDatabase } from '../database/database.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';

/**
 * A54 - linking a Google login to a Discord account leaves nothing under the
 * Google login, against the MIGRATED schema.
 *
 * Every column whose NAME looks like a user id is filled with the Google login
 * and with somebody else, the login is linked, and the Google login must be gone
 * from the whole database. So a new `something_user_id` fails here until
 * `IdentityLinkService.createLink` (or one of the `*AccountLinkService`s it
 * calls) moves it, or it is listed below with the reason it stays.
 */

/** The Google login stays here ON PURPOSE. Each needs its reason. */
const STAYS: Record<string, string> = {
    'audit_log.actor': 'the record of who did what, as it was done',
    'audit_log.target_id': 'as above',
    'user_bans.discord_user_id': 'a ban names the login it was put on, and bites on both through the link (BanService, D22)',
    'friendships.user_id': 'a follow keeps the ids it was made with; FriendsService resolves both sides (B32.1)',
    'friendships.friend_user_id': 'as above',
    'super_admins.discord_user_id': 'super admin is given by hand to one id; linking never grants it to another',
};

const GOOGLE = 'google:a54coverage';
const ME = '545454545454545454';
const ANN = '232323232323232323';

/** `*username` columns hold names (iScored, Discord), never a login id. */
const isIdColumn = (key: string) => ID_LIKE.test(key.split('.')[1]!) && !/username/.test(key.split('.')[1]!) && !(key in NOT_A_PERSON);

describe('linking moves every column that can name the Google login (A54)', () => {
    let columns: Column[];

    beforeEach(async () => {
        await setupTestDb();
        columns = await schema();
    });

    it('the Google login is gone from the schema afterwards, unless it stays on purpose', async () => {
        const own = columns.filter(c => c.table !== 'user_identity_links');
        const seeded = await seedEverywhere(own, [ANN, GOOGLE], isIdColumn);
        // The pattern really finds them (and did not quietly stop matching).
        expect(seeded.length).toBeGreaterThan(110);
        for (const known of ['game_comments.user_id', 'global_game_ratings.discord_user_id', 'player_tables.user_id', 'join_requests.user_id', 'friendships.friend_user_id']) {
            expect(seeded).toContain(known);
        }

        // The seeded rows point at parents that do not exist; this is about the columns.
        const db = await getDatabase();
        await db.exec('PRAGMA foreign_keys = OFF');
        await IdentityLinkService.createLink(GOOGLE, ME);

        const found = (await whereFound(own, [GOOGLE])).sort();
        expect(found.filter(k => !(k in STAYS)), 'these columns still hold the Google login: move them in PlayerAccountLinkService, or list them in STAYS with the reason').toEqual([]);
        expect(found, 'what stays on purpose really stays').toEqual(Object.keys(STAYS).sort());
        // Nobody else's row was touched.
        const annLeft = await whereFound(own, [ANN]);
        expect(seeded.filter(k => !annLeft.includes(k)), 'somebody else\'s rows stay theirs').toEqual([]);

        // A second link (the repair path for a stale token) changes nothing.
        const dump = async () => {
            const out: unknown[] = [];
            for (const t of [...new Set(own.map(c => c.table))]) out.push(await db.all(`SELECT * FROM "${t}" ORDER BY rowid`));
            return JSON.stringify(out);
        };
        const after = await dump();
        await IdentityLinkService.createLink(GOOGLE, ME);
        expect(await dump()).toBe(after);
        await db.exec('PRAGMA foreign_keys = ON');
    });

    it('the list names only columns that exist', () => {
        const real = new Set(columns.map(c => `${c.table}.${c.name}`));
        expect(Object.keys(STAYS).filter(k => !real.has(k))).toEqual([]);
    });

    it('a new column that looks like a user id fails until it is handled', async () => {
        const db = await getDatabase();
        await db.exec('CREATE TABLE a54_new_thing (id INTEGER PRIMARY KEY, winner_user_id TEXT)');
        columns = await schema();
        await seedEverywhere(columns.filter(c => c.table === 'a54_new_thing'), [GOOGLE], isIdColumn);
        await IdentityLinkService.createLink(GOOGLE, ME);
        expect(await whereFound(columns.filter(c => c.table === 'a54_new_thing'), [GOOGLE])).toEqual(['a54_new_thing.winner_user_id']);
    });
});
