import type { Database } from 'sqlite';
import { logInfo, logWarn } from '../../utils/logger.js';
import { OLD_WIZARD_PAIRS } from './oldWizardPairs.js';

/**
 * Migration 278 (C23.9): merges each README-era Wizard row on the approved list
 * into the catalogue game holding its VPS id, through the same service as
 * Global Catalogue -> Old Wizard Rows, so scores, ratings, comments and room
 * games move.
 *
 * A pair whose old row is gone, or whose VPS id is not on exactly one approved
 * pinball row, is left alone: it stays on that page. One failed merge does not
 * stop the others or the start. The deleted row, and the ids of the scores and
 * room games it held, go to `audit_log`, because a merge has no undo.
 * A second run finds no old rows.
 */
export async function mergeOldWizardRows(
    db: Database, list: typeof OLD_WIZARD_PAIRS = OLD_WIZARD_PAIRS,
): Promise<{ merged: number; skipped: string[]; failed: string[] }> {
    const skipped: string[] = [];
    const failed: string[] = [];
    let merged = 0;
    const { WizardLegacyMergeService } = await import('../../services/WizardLegacyMergeService.js');

    for (const [sourceId, vpsId, name] of list) {
        const source = await db.get<Record<string, unknown>>(`SELECT * FROM global_games WHERE id = ?`, sourceId);
        if (!source) continue; // merged already, or a database that never had it
        const targets = await db.all<Array<{ id: string }>>(
            `SELECT id FROM global_games WHERE vps_id = ? AND status = 'approved' AND type = 'pinball'`, vpsId,
        );
        if (targets.length !== 1) {
            skipped.push(name);
            continue;
        }
        const targetId = targets[0]!.id;
        const ids = async (table: 'global_scores' | 'games' | 'score_history') =>
            (await db.all<Array<{ id: string | number }>>(`SELECT id FROM ${table} WHERE global_game_id = ?`, sourceId)).map(r => r.id);
        const held = {
            globalScores: await ids('global_scores'), games: await ids('games'), scoreHistory: await ids('score_history'),
        };
        const result = await WizardLegacyMergeService.merge([{ sourceId, targetId }], db);
        if (result.merged.length !== 1) {
            failed.push(`${name}: ${result.failed[0]?.error ?? 'unknown'}`);
            continue;
        }
        merged++;
        await db.run(
            `INSERT INTO audit_log (actor, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?)`,
            'migration 278', 'catalogue.merge_old_wizard_row', 'global_game', targetId, JSON.stringify({ source, held }),
        );
    }

    if (merged > 0) logInfo(`Old Wizard rows (278): ${merged} merged into their VPS games`);
    if (skipped.length > 0) logWarn(`Old Wizard rows (278): ${skipped.length} left alone, no single VPS game: ${skipped.join(', ')}`);
    if (failed.length > 0) logWarn(`Old Wizard rows (278): ${failed.length} failed: ${failed.join('; ')}`);
    return { merged, skipped, failed };
}
