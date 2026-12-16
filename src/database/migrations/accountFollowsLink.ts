import type { Database } from 'sqlite';
import { PlayerAccountLinkService } from '../../services/PlayerAccountLinkService.js';
import { linkedGoogleLogins } from './linkedLogins.js';

/**
 * Migration 270 (A54): Google logins linked before linking moved comments,
 * ratings, My Tables, requests and the rest get what
 * `IdentityLinkService.createLink` does now. A second run finds nothing.
 *
 * Scores too: a browser that kept the Google login after the link could post
 * under it for up to a day. Places and attempts are not touched (264 says why).
 *
 * Runs after every other migration (`repair` in `database.ts`).
 */
export async function accountFollowsLink(db: Database): Promise<void> {
    const links = await linkedGoogleLogins(db);
    let scores = 0;
    let moved = 0;
    let joined = 0;
    await db.exec('BEGIN');
    try {
        for (const { login, account } of links) {
            scores += await PlayerAccountLinkService.moveScores(db, login, account);
            const r = await PlayerAccountLinkService.moveRecords(db, login, account);
            moved += r.moved;
            joined += r.joined;
        }
        // Boards cached by player id; none of their counts changed.
        if (scores + moved + joined > 0) {
            await db.exec('DELETE FROM leaderboard_cache; DELETE FROM global_leaderboard_cache; DELETE FROM ranking_groups_cache;');
        }
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }
    console.log(`[migration] 270: ${links.length} linked Google logins; ${scores} score columns and ${moved} other records moved to the linked account, ${joined} held under both joined.`);
}
