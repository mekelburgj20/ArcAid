/**
 * Migration 229 (W131.4, ADR 0045, docs/shared-device-plan.md §6) - moving a
 * play on a shared Witness device to the player who really played it.
 *
 * - `witness_play_moves`: one request. Either side starts it (`initiated_by`
 *   is `from_user_id` for "Not me", `to_user_id` for "That was me"); the
 *   other side accepts or declines. `status`: pending | accepted | declined |
 *   cancelled | expired | failed. `reason` says why for the last three.
 * - `witness_play_move_items`: the trail rows (`witness_evidence.id`) of the
 *   plays the request holds, one row per trail row; `play_key` groups them.
 * - `witness_evidence.moved_to_move_id`: set on the giver's rows when a move
 *   is accepted (the play is no longer theirs); `moved_from_move_id`: set on
 *   the rows the receiver's landing wrote. A play is moved at most once.
 *
 * No FKs, like the rest of the trail: the record outlives the rows it names.
 */
import type { Database } from 'sqlite';

export async function witnessPlayMoves(db: Database): Promise<void> {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS witness_play_moves (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            device_id TEXT NOT NULL,
            from_user_id TEXT NOT NULL,
            to_user_id TEXT NOT NULL,
            initiated_by TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            decided_at TEXT,
            decided_by TEXT,
            reason TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_witness_play_moves_from ON witness_play_moves(from_user_id, status);
        CREATE INDEX IF NOT EXISTS idx_witness_play_moves_to ON witness_play_moves(to_user_id, status);
        CREATE INDEX IF NOT EXISTS idx_witness_play_moves_status ON witness_play_moves(status, created_at);

        CREATE TABLE IF NOT EXISTS witness_play_move_items (
            move_id INTEGER NOT NULL,
            evidence_id INTEGER NOT NULL,
            play_key TEXT NOT NULL,
            PRIMARY KEY (move_id, evidence_id)
        );
        CREATE INDEX IF NOT EXISTS idx_witness_play_move_items_evidence ON witness_play_move_items(evidence_id);
    `);
    const evidence = (await db.all(`PRAGMA table_info(witness_evidence)`)) as Array<{ name: string }>;
    if (!evidence.some(c => c.name === 'moved_to_move_id')) {
        await db.exec(`ALTER TABLE witness_evidence ADD COLUMN moved_to_move_id INTEGER`);
    }
    if (!evidence.some(c => c.name === 'moved_from_move_id')) {
        await db.exec(`ALTER TABLE witness_evidence ADD COLUMN moved_from_move_id INTEGER`);
    }
}
