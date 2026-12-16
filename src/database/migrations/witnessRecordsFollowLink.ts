import type { Database } from 'sqlite';
import { WitnessAccountLinkService } from '../../services/WitnessAccountLinkService.js';

/** Tournament places and attempts, by what one person may have only one set of. */
const PER_TOURNAMENT_OR_GAME = [
    ['tournament_participants', 'user_id', 'tournament_id'], ['tournament_roster', 'user_id', 'tournament_id'],
    ['attempts', 'canonical_user_id', 'game_id'], ['attempt_starts', 'canonical_user_id', 'game_id'],
    ['attempt_pauses', 'canonical_user_id', 'game_id'],
] as const;

/**
 * Migration 264 (D30), the column: `witness_device_players.merged_slots`, the
 * slots of a place that was merged into this one, for a device that still sends
 * the old one.
 */
export async function witnessMergedSlots(db: Database): Promise<void> {
    const cols = (await db.all('PRAGMA table_info(witness_device_players)')) as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'merged_slots')) {
        await db.exec('ALTER TABLE witness_device_players ADD COLUMN merged_slots TEXT');
    }
}

/**
 * Migration 264 (D30), the repair: Google logins linked before linking moved
 * the Witness records get what `IdentityLinkService.createLink` does now. Runs
 * after every other migration (`repair` in `database.ts`).
 *
 * Their tournament places and attempts move only where the linked account has
 * none of its own in that table for that tournament or game: adding two sets
 * up could put a running tournament's count over its limit.
 */
export async function witnessRecordsFollowLink(db: Database): Promise<void> {
    const links = (await db.all(
        `SELECT provider_user_id AS login, canonical_user_id AS account FROM user_identity_links
          WHERE provider_user_id LIKE 'google:%' ORDER BY created_at, provider_user_id`,
    )) as Array<{ login: string; account: string }>;

    let records = 0;
    let entries = 0;
    let left = 0;
    await db.exec('BEGIN');
    try {
        for (const { login, account } of links) {
            records += await WitnessAccountLinkService.moveRecords(db, login, account);
            for (const [table, person, key] of PER_TOURNAMENT_OR_GAME) {
                entries += (await db.run(
                    `UPDATE ${table} SET ${person} = ?
                      WHERE ${person} = ? AND ${key} NOT IN (SELECT ${key} FROM ${table} WHERE ${person} = ?)`,
                    account, login, account,
                )).changes ?? 0;
                left += (await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${person} = ?`, login)).n;
            }
        }
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }
    console.log(`[migration] 264: ${links.length} linked Google logins; ${records} Witness records and ${entries} tournament places or attempts moved to the linked account, ${left} left where it has its own.`);
}
