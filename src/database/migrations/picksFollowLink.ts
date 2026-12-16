import type { Database } from 'sqlite';
import { PickAccountLinkService } from '../../services/PickAccountLinkService.js';
import { linkedGoogleLogins } from './linkedLogins.js';

/**
 * Migration 269 (A53): Google logins linked before linking moved the picks get
 * what `IdentityLinkService.createLink` does now. A second run finds nothing
 * to move. Runs after every other migration (`repair` in `database.ts`).
 */
export async function picksFollowLink(db: Database): Promise<void> {
    const links = await linkedGoogleLogins(db);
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
