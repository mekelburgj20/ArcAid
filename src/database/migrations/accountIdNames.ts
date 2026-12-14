import type { Database } from 'sqlite';

/**
 * Migration 263 (D28): a Global score whose stored name is its player's own
 * account id (a play by a login that had no profile) gets the player's current
 * name, by the label chain of `resolveUserLabels`. A player with no profile, or
 * no usable name, is left alone.
 *
 * `global_scores` only. On a room's tables the name is a key (`submissions.id`
 * is `<game>-<name>`, and a delete finds its row by that name), so renaming one
 * could collide or keep a deleted score on a board.
 */
const ACCOUNT_ID = /^(google:\d+|atgames:\d+|\d{17,20})$/;
const personOf = (id: string) =>
    `COALESCE((SELECT l.canonical_user_id FROM user_identity_links l WHERE l.provider_user_id = ${id}), ${id})`;

export async function accountIdNames(db: Database): Promise<void> {
    const rows = (await db.all<Array<{ id: string; global_game_id: string; stored: string; name: string | null }>>(
        `SELECT gs.id, gs.global_game_id, gs.iscored_username AS stored,
                CASE WHEN p.discord_user_id IS NOT NULL THEN COALESCE(NULLIF(p.display_name, ''), NULLIF(p.username, ''),
                    (SELECT m.iscored_username FROM user_mappings m WHERE m.discord_user_id = p.discord_user_id ORDER BY m.created_at LIMIT 1)) END AS name
           FROM global_scores gs
           LEFT JOIN user_profiles p ON p.discord_user_id = ${personOf('gs.submitted_by_user_id')}
          WHERE ${personOf('gs.iscored_username')} = ${personOf('gs.submitted_by_user_id')}`,
    )).filter(r => ACCOUNT_ID.test(r.stored));
    const named = rows.filter(r => r.name && !ACCOUNT_ID.test(r.name));
    for (const row of named) {
        await db.run('UPDATE global_scores SET iscored_username = ? WHERE id = ?', row.name, row.id);
        await db.run('DELETE FROM global_leaderboard_cache WHERE global_game_id = ?', row.global_game_id);
    }
    console.log(`[migration] 263: ${named.length} Global scores had an account id for a name and got the player's; ${rows.length - named.length} left (no name known).`);
}
