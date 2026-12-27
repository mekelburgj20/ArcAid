import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { _resetForTesting, getDatabase } from '../database/database.js';
import { mergeOldWizardRows } from '../database/migrations/mergeOldWizardRows.js';
import { OLD_WIZARD_PAIRS } from '../database/migrations/oldWizardPairs.js';
import { setupTestDb } from './helpers.js';

/** C23.9 - migration 278: the approved list of old Wizard rows, merged into their VPS games. */

async function game(id: string, name: string, vpsId: string | null, from: string | null) {
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, normalized_name, type, platforms, features, status, vps_id, imported_from)
         VALUES (?, ?, LOWER(?), 'pinball', '["vpx"]', '[]', 'approved', ?, ?)`, id, name, name, vpsId, from,
    );
}
async function held(globalGameId: string) {
    const db = await getDatabase();
    await db.run(`INSERT INTO global_scores (id, global_game_id, player_id, score, origin_type) VALUES (?, ?, 'p1', 500, 'global')`, `s-${globalGameId}`, globalGameId);
    await db.run(`INSERT INTO games (id, name, status, global_game_id) VALUES (?, 'x', 'COMPLETED', ?)`, `g-${globalGameId}`, globalGameId);
}

describe('the list', () => {
    it('names 201 different rows, each with a VPS game', () => {
        expect(OLD_WIZARD_PAIRS).toHaveLength(201);
        expect(new Set(OLD_WIZARD_PAIRS.map(p => p[0])).size).toBe(201);
        expect(OLD_WIZARD_PAIRS.every(p => p[1].length > 0 && p[2].length > 0)).toBe(true);
    });
});

describe('mergeOldWizardRows', () => {
    it('moves what the old row held, keeps a record of it, and does nothing the second time', async () => {
        await setupTestDb();
        const db = await getDatabase();
        await game('old-1', 'Skate Ball - JP', null, 'wizard');
        await game('vps-1', 'Skateball', 'V1', 'vps');
        await held('old-1');
        const list = [['old-1', 'V1', 'Skate Ball - JP']] as const;

        expect(await mergeOldWizardRows(db, list)).toEqual({ merged: 1, skipped: [], failed: [] });
        expect(await db.get(`SELECT 1 FROM global_games WHERE id = 'old-1'`)).toBeUndefined();
        expect((await db.get(`SELECT global_game_id AS g FROM global_scores`)).g).toBe('vps-1');
        expect((await db.get(`SELECT global_game_id AS g FROM games WHERE id = 'g-old-1'`)).g).toBe('vps-1');
        const log = await db.get(`SELECT target_id, details FROM audit_log WHERE action = 'catalogue.merge_old_wizard_row'`);
        expect(log.target_id).toBe('vps-1');
        expect(JSON.parse(log.details)).toMatchObject({
            source: { id: 'old-1', name: 'Skate Ball - JP' }, held: { globalScores: ['s-old-1'], games: ['g-old-1'] },
        });

        expect(await mergeOldWizardRows(db, list)).toEqual({ merged: 0, skipped: [], failed: [] });
    });

    it('leaves a row alone without exactly one VPS game, and one failure does not stop the rest', async () => {
        await setupTestDb();
        const db = await getDatabase();
        await game('no-target', 'A', null, 'wizard');
        await game('not-old', 'B', null, 'steam-pinball');
        await game('old-2', 'C', null, 'wizard');
        await game('vps-2', 'C2', 'V2', 'vps');
        const r = await mergeOldWizardRows(db, [['no-target', 'GONE', 'A'], ['not-old', 'V2', 'B'], ['old-2', 'V2', 'C']]);
        expect(r).toMatchObject({ merged: 1, skipped: ['A'] });
        expect(r.failed).toHaveLength(1);
        expect((await db.all(`SELECT id FROM global_games WHERE id IN ('no-target', 'not-old', 'old-2')`)).map(x => x.id).sort())
            .toEqual(['no-target', 'not-old']);
    });
});

describe('on a real start', () => {
    let dir: string;
    const before = process.env.DB_PATH;
    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c23-9-'));
        await _resetForTesting();
        process.env.DB_PATH = path.join(dir, 'arcaid.db');
    });
    afterAll(async () => {
        await _resetForTesting();
        process.env.DB_PATH = before;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('runs inside the migrations without waiting for them, and is recorded', async () => {
        const [oldId, vpsId, name] = OLD_WIZARD_PAIRS[0]!;
        await getDatabase();
        await game(oldId, name, null, 'wizard');
        await game('target', 'The VPS game', vpsId, 'vps');
        await held(oldId);
        await (await getDatabase()).run(`DELETE FROM schema_migrations WHERE name = '278_merge_old_wizard_rows'`);
        await _resetForTesting();

        const db = await getDatabase();
        expect((await db.get(`SELECT global_game_id AS g FROM global_scores`)).g).toBe('target');
        expect(await db.get(`SELECT name FROM schema_migrations WHERE name = '278_merge_old_wizard_rows'`)).toBeTruthy();
    });
});
