import type { Database } from 'sqlite';

/**
 * Migration 267 (B7): a pick that started at once was saved without its picker.
 * Only the rotation log has them, and it is cleared after 180 days.
 */
export async function gamesPickerFromLog(db: Database): Promise<void> {
    const picks = `event_type = 'game_activated' AND queue_owner IS NOT NULL AND queue_owner != 'DELETED'
        AND (source IN ('web_pick', 'discord_pick') OR actor = 'system:timeout')`;
    await db.run(
        `UPDATE games SET picker_discord_id = (
                SELECT queue_owner FROM rotation_events WHERE game_id = games.id AND ${picks} ORDER BY id DESC LIMIT 1)
          WHERE picker_discord_id IS NULL AND status IN ('ACTIVE', 'COMPLETED', 'ARCHIVED')
            AND id IN (SELECT game_id FROM rotation_events WHERE ${picks})`);
}
