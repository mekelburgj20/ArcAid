import { logInfo } from '../../utils/logger.js';

/**
 * Migration 271: scoring a Live Event by its tables (A21, owner 2026-12-15).
 *
 * A round may now hold several tables, and an event's Ranking offers the same
 * methods as the Rankings page (Max 10, Best Game (PAPA), Countdown, Average
 * Rank) beside the raw-score ones, so `tournaments.aggregate_method` gains four
 * values (TEXT, no CHECK: nothing to rebuild) and these four settings:
 *
 *   - `event_best_n`: how many of a player's tables count (NULL = all);
 *   - `event_min_tables`: Average Rank only, the tables a player must have
 *     played to be ranked (NULL = every table);
 *   - `event_points_top`: Countdown only, the points for 1st (NULL = 100);
 *   - `event_tie_break`: `'best_finish'` breaks a tied total by the better
 *     single-table place; NULL or `'none'` shares the place, as Rankings does.
 *
 * Every existing event reads NULL, which is exactly how it ranked before.
 * Idempotent: each column is PRAGMA-guarded.
 */
type Db = {
    exec(sql: string): Promise<unknown>;
    all<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]>;
};

export async function eventTableScoring(db: Db): Promise<void> {
    const existing = (await db.all('PRAGMA table_info(tournaments)')) as Array<{ name: string }>;
    const have = new Set(existing.map(c => c.name));
    for (const [name, ddl] of [
        ['event_best_n', 'INTEGER'],
        ['event_min_tables', 'INTEGER'],
        ['event_points_top', 'INTEGER'],
        ['event_tie_break', 'TEXT'],
    ] as const) {
        if (have.has(name)) continue;
        await db.exec(`ALTER TABLE tournaments ADD COLUMN ${name} ${ddl}`);
        logInfo(`Migration 271: added tournaments.${name}`);
    }
}
