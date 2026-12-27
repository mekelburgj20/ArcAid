import type { Database } from 'sqlite';

/**
 * How `global_standings_cache` knows it is out of date (B32.2).
 *
 * The points of every player depend on every score that counts on the Global
 * Scoreboard, so one change anywhere makes the whole cache wrong. Those scores
 * have many writers: the submit and fan-out, soft delete, restore, hard delete,
 * the player's own sharing switch, a score correction, the admin backfill, an
 * anonymous merge and its reversal (which build their SQL from a table name), a
 * Google link, a catalogue merge or delete, account deletion, and whatever is
 * run by hand. A "please remember to invalidate" call misses one sooner or
 * later, and a deleted score still earning points is the bug. So the DATABASE
 * says it: triggers on what the points are computed from drop the cache and
 * change the stamp, inside the writer's own transaction.
 *
 * The stamp is a random token, not a counter. The app shares one connection, so
 * a read can land in the middle of a transaction that is then rolled back; a
 * counter would come back to a number the cache had already been stored under.
 *
 * A site-wide ban (B51) is the one change with no trigger here: one that runs out
 * writes nothing. The cache keeps `globalBanStamp` beside this stamp instead.
 *
 * Installed on every boot after the migrations, not once by a migration: a
 * table rebuild (create, copy, drop, rename) drops the table's triggers with it.
 * The boot also changes the stamp, so a release that changes the formula, the
 * Arcaid standard or the evaluation starts from an empty cache.
 */

const CHANGED = `
    UPDATE global_standings_stamp SET stamp = lower(hex(randomblob(16)));
    DELETE FROM global_standings_cache;`;

/** What each trigger watches. A column the points do not read is not listed, so a photo or a room link costs nothing. */
const TRIGGERS: Array<[name: string, when: string]> = [
    ['standings_score_added', 'AFTER INSERT ON global_scores'],
    ['standings_score_removed', 'AFTER DELETE ON global_scores'],
    ['standings_score_changed', `AFTER UPDATE OF global_game_id, player_id, submitted_by_user_id, iscored_username, score,
        submitted_at, exclude_from_global, deleted_at, orphaned_at, engine, device, source ON global_scores`],
    // The trail row is written after the score it describes, so it can turn "no evidence" into "passes".
    ['standings_evidence_added', 'AFTER INSERT ON witness_evidence WHEN NEW.global_score_id IS NOT NULL'],
    ['standings_evidence_changed', `AFTER UPDATE OF global_score_id, vps_game, vps_table, table_sha256, fingerprint, rom,
        ini, adjustments, build, engine ON witness_evidence
        WHEN NEW.global_score_id IS NOT NULL OR OLD.global_score_id IS NOT NULL`],
    ['standings_evidence_removed', 'AFTER DELETE ON witness_evidence WHEN OLD.global_score_id IS NOT NULL'],
    // A game taken off (or put on) the Global Scoreboard takes its tables with it.
    ['standings_game_listing', `AFTER UPDATE OF status, global_leaderboard ON global_games
        WHEN NEW.status IS NOT OLD.status OR NEW.global_leaderboard IS NOT OLD.global_leaderboard`],
    // B32.3 - an upheld appeal makes a score count in Witness only. A note, or a wait, changes nothing.
    ['standings_appeal_added', "AFTER INSERT ON standings_appeals WHEN NEW.status = 'upheld'"],
    ['standings_appeal_changed', `AFTER UPDATE OF status, global_score_id ON standings_appeals
        WHEN NEW.status = 'upheld' OR OLD.status = 'upheld'`],
    ['standings_appeal_removed', "AFTER DELETE ON standings_appeals WHEN OLD.status = 'upheld'"],
    // Two logins of one person are one player in the standings.
    ['standings_link_added', 'AFTER INSERT ON user_identity_links'],
    ['standings_link_changed', 'AFTER UPDATE ON user_identity_links'],
    ['standings_link_removed', 'AFTER DELETE ON user_identity_links'],
];

/** Migration 250: the cache, its stamp, and the index the Witness only view finds evidence by. */
export async function createStandingsCache(db: Database): Promise<void> {
    await db.exec(`
        -- One row per (window, view, category): the ranked players as ids and numbers,
        -- never a name or an avatar. window_key is the window's dates, so a new
        -- month never reads the last one's row.
        CREATE TABLE IF NOT EXISTS global_standings_cache (
            window_key TEXT NOT NULL,
            view TEXT NOT NULL,
            category TEXT NOT NULL,
            players TEXT NOT NULL,
            stamp TEXT NOT NULL,
            generated_at TEXT NOT NULL,
            PRIMARY KEY (window_key, view, category)
        );
        CREATE TABLE IF NOT EXISTS global_standings_stamp (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            stamp TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_witness_evidence_global ON witness_evidence(global_score_id)
            WHERE global_score_id IS NOT NULL;
    `);
}

export async function installStandingsStamp(db: Database): Promise<void> {
    await db.exec(`INSERT OR IGNORE INTO global_standings_stamp (id, stamp) VALUES (1, '');`);
    for (const [name, when] of TRIGGERS) {
        await db.exec(`DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} ${when} BEGIN ${CHANGED} END;`);
    }
    await db.exec(CHANGED);
}

/**
 * Migration 251 (B32.3): appeals against the Arcaid standard, and which plays
 * their player was already told about.
 *
 * `standings_appeals` holds the decision BESIDE the score, never on it (ADR 0044
 * decision 5): no player id (the score says whose it is, so a login link or an
 * account deletion needs no second fix here), one appeal per score, and gone with
 * the score when its row is really deleted. A soft-deleted score keeps its row:
 * the appeal is moot until a restore. `log_request_id` has no foreign key, because
 * a bundle has its own end (30 days after it was sent, or the player's Remove).
 */
export async function createStandingsAppeals(db: Database): Promise<void> {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS standings_appeals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            global_score_id TEXT NOT NULL UNIQUE REFERENCES global_scores(id) ON DELETE CASCADE,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'upheld', 'denied')),
            -- Why the score failed when the player appealed, as they read it (JSON).
            reasons TEXT NOT NULL DEFAULT '[]',
            note TEXT,
            log_request_id TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            decided_at TEXT,
            decided_by TEXT,
            decision_reason TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_standings_appeals_status ON standings_appeals(status);
        -- One alert per play, for good: a play is the trail's (device, end, score, table).
        CREATE TABLE IF NOT EXISTS standings_flag_alerts (
            canonical_user_id TEXT NOT NULL,
            play_key TEXT NOT NULL,
            global_score_id TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (canonical_user_id, play_key)
        );
    `);
}
