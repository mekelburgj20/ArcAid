import type { Database } from 'sqlite';
import { isProviderUserId } from '../../utils/identityProvider.js';

/**
 * Migration 274 (C3): a room tip shared to the Global page.
 *
 * `global_game_comments.origin_comment_id` names the room tip (`game_comments.id`)
 * a Global row is the copy of. NULL = written on the Global page. One copy per
 * room tip (unique). Deleting a room (its tips cascade) leaves the copies
 * standing, unlinked: the player shared them.
 */
export async function sharedTipsColumns(db: Database): Promise<void> {
    const cols = new Set((await db.all<Array<{ name: string }>>(`PRAGMA table_info(global_game_comments)`)).map(c => c.name));
    if (!cols.has('origin_comment_id')) {
        await db.exec(`ALTER TABLE global_game_comments ADD COLUMN origin_comment_id INTEGER
            REFERENCES game_comments (id) ON DELETE SET NULL`);
    }
    await db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_global_game_comments_origin
        ON global_game_comments (origin_comment_id) WHERE origin_comment_id IS NOT NULL`);
}

/**
 * The one-time copy (owner 2026-12-19). Every room tip or comment still shown,
 * written by a signed-in player (a Discord or Google account, never a guest's
 * browser id), on a room game linked to a catalogue game
 * (`linkedCatalogueGame`, the game page's rule), gets a Global copy linked to
 * it, with its own time and words. Never an `approval` room's: those rooms are
 * private, and their players share a new tip themselves. One the Global page
 * already has (a copy, or the same words by the same player on the same game)
 * is not copied again; a same-words row with no link is linked instead, so the
 * room page lists the tip once. A second run copies nothing.
 */
export async function copySharedTips(db: Database): Promise<void> {
    const { GameStatsScopeService } = await import('../../services/GameStatsScopeService.js');
    const rows = await db.all<Array<{ id: number; game_room_id: string; game_name: string; user_id: string; type: string; body: string }>>(
        `SELECT c.id, c.game_room_id, c.game_name, c.user_id, c.type, c.body
           FROM game_comments c
          WHERE c.hidden_at IS NULL AND c.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM global_game_comments g WHERE g.origin_comment_id = c.id)
          ORDER BY c.id`,
    );
    const policy = new Map<string, string | null>();
    for (const r of await db.all<Array<{ game_room_id: string; value: string }>>(
        `SELECT game_room_id, value FROM game_room_settings WHERE key = 'JOIN_POLICY'`,
    )) policy.set(r.game_room_id, r.value);

    const links = new Map<string, string | null>();
    const counts = { copied: 0, linked: 0, approval: 0, guest: 0, unlinked: 0 };
    await db.exec('BEGIN');
    try {
        for (const c of rows) {
            if (!isProviderUserId(c.user_id)) { counts.guest++; continue; }
            if (policy.get(c.game_room_id) === 'approval') { counts.approval++; continue; }
            const key = `${c.game_room_id}\n${c.game_name.toLowerCase()}`;
            if (!links.has(key)) links.set(key, await GameStatsScopeService.linkedCatalogueGame(c.game_room_id, c.game_name, db));
            const globalGameId = links.get(key);
            if (!globalGameId) { counts.unlinked++; continue; }

            const same = await db.get<{ id: number }>(
                `SELECT id FROM global_game_comments
                  WHERE global_game_id = ? AND discord_user_id = ? AND type = ? AND body = ?
                    AND origin_comment_id IS NULL AND deleted_at IS NULL
                  ORDER BY id LIMIT 1`,
                globalGameId, c.user_id, c.type, c.body,
            );
            if (same) {
                await db.run('UPDATE global_game_comments SET origin_comment_id = ? WHERE id = ?', c.id, same.id);
                counts.linked++;
                continue;
            }
            await db.run(
                `INSERT INTO global_game_comments
                    (global_game_id, discord_user_id, display_name, type, body, created_at, edited_at, origin_comment_id)
                 SELECT ?, user_id, display_name, type, body, created_at, edited_at, id FROM game_comments WHERE id = ?`,
                globalGameId, c.id,
            );
            counts.copied++;
        }
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }
    console.log(`[migration] 274: room tips and comments: ${counts.copied} copied to the Global page, ${counts.linked} already there (linked), ${counts.approval} kept in their approval room, ${counts.unlinked} on games with no catalogue link, ${counts.guest} by guests (room only).`);
}
