import crypto from 'crypto';
import { getDatabase } from '../database/database.js';
import { boardOwnerExpr } from './globalBoardSlice.js';

/**
 * A site-wide ban and the Global Scoreboard (B51, owner 2026-12-26): while the
 * ban is in force the player's scores are on no Global board, and they are back
 * the moment it is lifted or runs out. Nothing on the score changes: every
 * public reader of `global_scores` asks here, at read time. A room ban (its
 * `game_room_id` set) never counts.
 */

/** SQL: this `user_bans` row bites now. Both sides go through `datetime()`: the raw strings do not compare. */
export const BAN_IN_FORCE_SQL = `lifted_at IS NULL AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))`;

/** Every login a site-wide ban in force reaches: `BanService.expandIdentityCandidates` over all of them, as SQL. */
export const BANNED_IDS_SQL = `
    WITH banned(id) AS (
        SELECT discord_user_id FROM user_bans WHERE game_room_id IS NULL AND ${BAN_IN_FORCE_SQL}
    ), known(id) AS (
        SELECT id FROM banned
        UNION SELECT l.canonical_user_id FROM user_identity_links l JOIN banned b ON l.provider_user_id = b.id
    )
    SELECT id FROM known
    UNION SELECT l.provider_user_id FROM user_identity_links l JOIN known k ON l.canonical_user_id = k.id`;

/** An SQL condition: this `global_scores` row's player is not banned site-wide. `table` is its name or alias. */
export function notBannedSql(table: string): string {
    return `${boardOwnerExpr(table)} NOT IN (${BANNED_IDS_SQL})`;
}

/**
 * Who is banned site-wide right now, as a short text; '' for nobody. A cached
 * board is good only for the bans it was worked out under, so it keeps this and
 * compares it on every read. That is also how a ban that runs out is noticed:
 * nothing is written when it does.
 */
export async function globalBanStamp(): Promise<string> {
    const db = await getDatabase();
    const rows = await db.all<Array<{ id: string }>>(`SELECT id FROM (${BANNED_IDS_SQL}) ORDER BY id`);
    return rows.length === 0 ? '' : crypto.createHash('sha256').update(JSON.stringify(rows.map(r => r.id))).digest('hex').slice(0, 32);
}
