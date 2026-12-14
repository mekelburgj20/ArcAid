import type { Database } from 'sqlite';

/**
 * Migration 268 (A6): a player can queue a table that is in cooldown, and can
 * ask an admin to let that one pick play once.
 *
 *   tournaments.cooldown_overrides_enabled  the host's own switch; off.
 *   games.cooldown_override_granted_at      on a QUEUED row: an admin allowed
 *       this pick before its cooldown ends. Cleared when the row leaves the
 *       queue, and when the cooldown ends by itself.
 *   games.queue_wait_chosen                 the player queued it knowing it was
 *       in cooldown, so the Picks badge does not nag about it.
 *   cooldown_override_requests              one row per request. `game_id` goes
 *       NULL with the pick (the request is then closed, not lost), and one
 *       pick can have one pending request. `close_reason` says why an
 *       `expired` one closed.
 */
export async function cooldownOverrides(db: Database): Promise<void> {
    const has = async (table: string, column: string) =>
        ((await db.all(`PRAGMA table_info(${table})`)) as Array<{ name: string }>).some(c => c.name === column);

    if (!(await has('tournaments', 'cooldown_overrides_enabled'))) {
        await db.exec('ALTER TABLE tournaments ADD COLUMN cooldown_overrides_enabled INTEGER NOT NULL DEFAULT 0');
    }
    if (!(await has('games', 'cooldown_override_granted_at'))) {
        await db.exec('ALTER TABLE games ADD COLUMN cooldown_override_granted_at TEXT');
    }
    if (!(await has('games', 'queue_wait_chosen'))) {
        await db.exec('ALTER TABLE games ADD COLUMN queue_wait_chosen INTEGER NOT NULL DEFAULT 0');
    }
    await db.exec(`
        CREATE TABLE IF NOT EXISTS cooldown_override_requests (
            id TEXT PRIMARY KEY,
            game_room_id TEXT NOT NULL REFERENCES game_rooms(id) ON DELETE CASCADE,
            tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
            game_id TEXT REFERENCES games(id) ON DELETE SET NULL,
            game_name TEXT NOT NULL,
            requester_user_id TEXT NOT NULL,
            days_remaining_at_request INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
            close_reason TEXT,
            requested_at TEXT NOT NULL,
            resolved_by TEXT,
            resolved_at TEXT,
            discord_channel_id TEXT,
            discord_message_id TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cooldown_requests_one_pending
            ON cooldown_override_requests(game_id) WHERE status = 'pending';
        CREATE INDEX IF NOT EXISTS idx_cooldown_requests_room
            ON cooldown_override_requests(game_room_id, status);
        CREATE INDEX IF NOT EXISTS idx_cooldown_requests_player
            ON cooldown_override_requests(tournament_id, requester_user_id, status);
    `);
}
