import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { ScoreReportService } from '../services/ScoreReportService.js';
import { ContentReportService } from '../services/ContentReportService.js';
import { CommentReportService } from '../services/CommentReportService.js';

/** B46: every resolved report names who resolved it; a raw id never reaches the page. */
const ADMIN = '123456789012345678';
const LISTS = {
    rooms: () => ContentReportService.list({ status: 'resolved', type: 'room' }),
    names: () => ContentReportService.list({ status: 'resolved', type: 'player_name' }),
    scores: () => ScoreReportService.listResolved(),
    comments: () => CommentReportService.list({ status: 'resolved' }),
};

describe('resolved reports name the admin', () => {
    beforeEach(async () => {
        await setupTestDb();
        const db = await getDatabase();
        await db.run(`INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, 'Krob')`, ADMIN);
        for (const type of ['room', 'player_name']) {
            await db.run(
                `INSERT INTO content_reports (target_type, target_key, target_name, reporter_user_id, resolved_at, resolved_by, resolution)
                 VALUES (?, 'k', 'X', 'r', datetime('now'), ?, 'dismissed')`, type, ADMIN);
        }
        await db.run(
            `INSERT INTO score_reports (id, score_id, reporter_discord_id, resolved_at, resolved_by, resolution)
             VALUES ('s1', 'g1', 'r', datetime('now'), ?, 'dismissed')`, ADMIN);
        await db.run(
            `INSERT INTO comment_reports (comment_id, reporter_discord_id, resolved_at, resolved_by, resolution)
             VALUES (1, 'r', datetime('now'), ?, 'dismissed')`, ADMIN);
    });

    it.each(Object.keys(LISTS) as Array<keyof typeof LISTS>)('%s', async (list) => {
        expect(await LISTS[list]()).toMatchObject([{ resolved_by: ADMIN, resolved_by_name: 'Krob' }]);
    });
});
