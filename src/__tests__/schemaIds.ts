import { getDatabase } from '../database/database.js';

/**
 * Finding a person's id anywhere in the MIGRATED schema, for the tests that keep
 * account deletion (D23) and linking two logins (D30) complete.
 */

/** The name matches, but nobody's id is ever stored in it. */
export const NOT_A_PERSON: Record<string, string> = {
    'attempt_pauses.ended_by': "'player' or 'cap'",
    'catalogue_records.placed_by': 'which import rule placed the row',
    'deleted_score_suppressions.iscored_username_lower': 'see WORDS',
    'global_games.ra_imported_by': 'the importer run',
    'player_aliases.old_username': 'iScored names, not tied to an account',
    'player_aliases.new_username': 'as above',
    'local_admins.username': 'a room password login, not an account',
    'witness_evidence.signed_by': "the game machine's signing key",
    'witness_devices.atgames_username': 'see WORDS',
    'witness_pair_requests.atgames_username': 'see WORDS',
};

/** A column NAME that looks like it holds somebody's id. */
export const ID_LIKE = /user_id|discord_id|_by$|player_id|player_key|owner|actor|picker_discord|nominee|claimant|reporter|canonical|default_player|username|^target_id$/;

export interface Column { table: string; name: string; type: string; notnull: number; dflt_value: string | null; pk: number }

export async function schema(): Promise<Column[]> {
    const db = await getDatabase();
    const tables = await db.all<Array<{ name: string }>>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
    const out: Column[] = [];
    for (const { name } of tables) {
        for (const c of await db.all<Array<Omit<Column, 'table'>>>(`PRAGMA table_info("${name}")`)) out.push({ ...c, table: name });
    }
    return out;
}

/** One row per id-like column, holding `id` there and nothing else of note. */
export async function seedEverywhere(columns: Column[], ids: string[], isIdColumn: (key: string) => boolean): Promise<string[]> {
    const db = await getDatabase();
    await db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
    let n = 0;
    const seeded: string[] = [];
    for (const target of columns.filter(c => isIdColumn(`${c.table}.${c.name}`))) {
        for (const id of ids) {
            const cols = columns.filter(c => c.table === target.table
                && (c === target || (c.notnull && c.dflt_value === null) || (c.pk && !/INT/i.test(c.type))));
            const values = cols.map(c => {
                n++;
                if (c === target) return id;
                return /INT|REAL|NUM/i.test(c.type) ? 900_000 + n : `x${n}`;
            });
            await db.run(
                `INSERT INTO "${target.table}" (${cols.map(c => `"${c.name}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
                ...values);
        }
        seeded.push(`${target.table}.${target.name}`);
    }
    await db.exec('PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON;');
    return seeded;
}

/** Every column that still holds any of `ids`, anywhere in its text. */
export async function whereFound(columns: Column[], ids: string[]): Promise<string[]> {
    const db = await getDatabase();
    const found: string[] = [];
    for (const c of columns) {
        const hit = await db.get(
            `SELECT 1 FROM "${c.table}" WHERE ${ids.map(() => `instr(LOWER(CAST("${c.name}" AS TEXT)), ?) > 0`).join(' OR ')} LIMIT 1`,
            ...ids.map(i => i.toLowerCase()));
        if (hit) found.push(`${c.table}.${c.name}`);
    }
    return found;
}
