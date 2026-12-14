import { getDatabase } from '../database/database.js';

/** One player's best on a room's table. */
export interface TableStanding {
    /** Account id (the row's, else its linked alias's), else `iscored:<name>`; an unlinked AtGames account is `atgames:<id>`. */
    key: string;
    /** The name as stored on the best row. */
    name: string;
    /** The account this name is linked to in `user_mappings`, if any; for an AtGames score, the account it is linked to. */
    mappedUserId: string | null;
    /** 1 when the best row came from AtGames: its `name` then says nothing about who this is. */
    fromAtGames: number;
    score: number;
}

/**
 * Room-wide standings of one table (E25): best per player, highest first, a tie
 * to whoever posted it first.
 *
 * `uptoId` gives the standings AS OF that `score_history` row, inclusive, so
 * `uptoId = row.id - 1` is the board the row's score landed on. Ids follow the
 * order scores ARRIVED. `created_at` cannot do this: for a Witness or AtGames
 * score it is when the game was PLAYED, and a cabinet that was offline sends
 * hours of games at once.
 *
 * An AtGames score belongs to its account link and never to its name: an
 * AtGames name can equal a stranger's iScored name (A44).
 *
 * Reads `score_history` alone, the union of every score source.
 */
export async function getRoomTableStandings(
    gameRoomId: string,
    gameName: string,
    uptoId: number | null = null,
): Promise<TableStanding[]> {
    const db = await getDatabase();
    return db.all<TableStanding[]>(
        `WITH scored AS (
             SELECT sh.id, sh.score, sh.iscored_username AS name,
                    sh.source = 'atgames' AS fromAtGames,
                    CASE WHEN sh.source = 'atgames' THEN COALESCE(sh.submitted_by_user_id, il.canonical_user_id)
                         ELSE um.discord_user_id END AS mappedUserId,
                    COALESCE(sh.submitted_by_user_id, il.canonical_user_id, um.discord_user_id,
                             CASE WHEN sh.source = 'atgames' AND sh.discord_user_id LIKE 'atgames:%' THEN sh.discord_user_id END,
                             'iscored:' || LOWER(sh.iscored_username)) AS key
               FROM score_history sh
               LEFT JOIN user_mappings um ON um.iscored_username = sh.iscored_username COLLATE NOCASE
                                         AND sh.source <> 'atgames'
               LEFT JOIN user_identity_links il ON il.provider_user_id = sh.discord_user_id
                                               AND sh.source = 'atgames'
              WHERE sh.game_room_id = ? AND LOWER(sh.game_name) = LOWER(?)
                AND sh.orphaned_at IS NULL
                AND (? IS NULL OR sh.id <= ?)
         ), ranked AS (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY key ORDER BY score DESC, id ASC) AS rn
               FROM scored
         )
         SELECT key, name, mappedUserId, fromAtGames, score
           FROM ranked WHERE rn = 1
          ORDER BY score DESC, id ASC`,
        gameRoomId, gameName, uptoId, uptoId,
    );
}
