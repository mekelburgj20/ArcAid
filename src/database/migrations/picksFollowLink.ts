import type { Database } from 'sqlite';
import { PickAccountLinkService } from '../../services/PickAccountLinkService.js';

/**
 * Migration 269 (A53): Google logins linked before linking moved the picks get
 * what `IdentityLinkService.createLink` does now. Only links to a Discord
 * account that is not itself linked to another one; the rest are left alone.
 * A second run finds nothing to move.
 */
export async function picksFollowLink(db: Database): Promise<void> {
    const links = (await db.all(
        `SELECT provider_user_id AS login, canonical_user_id AS account FROM user_identity_links
          WHERE provider_user_id LIKE 'google:%' AND canonical_user_id NOT GLOB '*[^0-9]*' AND LENGTH(canonical_user_id) >= 17
            AND canonical_user_id NOT IN (SELECT provider_user_id FROM user_identity_links)
          ORDER BY created_at, provider_user_id`,
    )) as Array<{ login: string; account: string }>;

    let moved = 0;
    let joined = 0;
    await db.exec('BEGIN');
    try {
        for (const { login, account } of links) {
            const r = await PickAccountLinkService.movePicks(db, login, account);
            moved += r.moved;
            joined += r.joined;
        }
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }
    console.log(`[migration] 269: ${links.length} linked Google logins; ${moved} pick records moved to the linked account, ${joined} picks queued under both joined.`);
}
