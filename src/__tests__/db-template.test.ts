import { describe, it, expect, inject } from 'vitest';
import fs from 'node:fs';
import type { Database } from 'sqlite';
import { _resetForTesting, getDatabase, initDatabase } from '../database/database.js';
import { createTestRoom, setupTestDb } from './helpers.js';

// X34: `setupTestDb` hands out a copy of a database made once per run. The rest of
// the suite is only worth something if that copy is what the app would have made.

/** Different in every build, by design. Everything else must match to the byte. */
const PER_BUILD: Record<string, string[]> = {
    schema_migrations: ['applied_at'],
    global_standings_stamp: ['stamp'],
};

const PRAGMAS = [
    'application_id', 'auto_vacuum', 'automatic_index', 'busy_timeout', 'cache_size', 'cache_spill', 'cell_size_check',
    'defer_foreign_keys', 'encoding', 'foreign_keys', 'freelist_count', 'ignore_check_constraints', 'journal_mode',
    'journal_size_limit', 'legacy_alter_table', 'locking_mode', 'max_page_count', 'page_count', 'page_size', 'query_only',
    'read_uncommitted', 'recursive_triggers', 'reverse_unordered_selects', 'secure_delete', 'synchronous', 'temp_store',
    'trusted_schema', 'user_version',
];

async function everythingIn(db: Database) {
    const schema = await db.all<Array<{ type: string; name: string }>>('SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master ORDER BY rowid');
    const temp = await db.all('SELECT * FROM sqlite_temp_master');
    const rows: Record<string, unknown[]> = {};
    for (const { name } of schema.filter(o => o.type === 'table')) {
        rows[name] = (await db.all<Array<Record<string, unknown>>>(`SELECT * FROM "${name}"`)).map(row => {
            for (const column of PER_BUILD[name] ?? []) {
                expect(row[column], `${name}.${column}`).toBeTruthy();
                row[column] = '(per build)';
            }
            return row;
        });
    }
    const pragmas: Record<string, unknown> = {};
    for (const name of PRAGMAS) pragmas[name] = await db.all(`PRAGMA ${name}`);
    return { schema, temp, rows, pragmas };
}

describe('the ready-made test database', () => {
    it('is in use (null is watch mode)', () => {
        const template = inject('testDbTemplate');
        expect(template === null || fs.existsSync(template)).toBe(true);
    });

    it('equals a database built by the real initDatabase', async () => {
        const copy = await everythingIn(await setupTestDb());
        await _resetForTesting();
        const built = await everythingIn(await initDatabase());

        expect(copy.schema).toEqual(built.schema);
        expect(copy.temp).toEqual(built.temp);
        expect(copy.rows).toEqual(built.rows);
        expect(copy.pragmas).toEqual(built.pragmas);
        expect(copy.pragmas.foreign_keys).toEqual([{ foreign_keys: 1 }]);
        expect(copy.rows.schema_migrations!.length).toBeGreaterThan(200);
    });

    it('is whole, and refuses a row with no parent', async () => {
        const db = await setupTestDb();
        expect(await db.all('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        await expect(db.run(`INSERT INTO game_room_settings (game_room_id, key, value) VALUES ('nobody', 'k', 'v')`))
            .rejects.toThrow(/FOREIGN KEY/);
    });

    it('is the one handle of the app, asked for twice or at the same time', async () => {
        const [a, b, c] = await Promise.all([setupTestDb(), getDatabase(), setupTestDb()]);
        expect(b).toBe(a);
        expect(c).toBe(a);
        expect(await setupTestDb()).toBe(a);
    });

    it('is a new copy every time: what one test writes, the next never sees', async () => {
        for (let i = 0; i < 2; i++) {
            const db = await setupTestDb();
            expect(await db.get('SELECT COUNT(*) AS n FROM game_rooms')).toEqual({ n: 0 });
            expect(await db.get(`SELECT name FROM sqlite_master WHERE name = 'scratch'`)).toBeUndefined();
            await createTestRoom();
            await db.exec('CREATE TABLE scratch (id INTEGER)');
            await _resetForTesting();
        }
    });
});
