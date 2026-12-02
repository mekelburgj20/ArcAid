import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { CatalogueHealthService, duplicateKey, type HealthCheckKey, type HealthReport } from '../services/CatalogueHealthService.js';

/**
 * C23.1 (ADR 0053 decision 7) — the catalogue health report. Its cases are the
 * 2026-12-02 findings: "X-Files (Sega 1997)" (an unstamped README-era Wizard
 * row, the same game as VPS's "The X Files (Sega, 1997)"), and Domino, a name
 * two real machines share.
 */

interface Row {
    id?: string;
    name: string;
    manufacturer?: string | null;
    year?: number | null;
    type?: string;
    status?: string;
    imported_from?: string | null;
    vps_id?: string | null;
    opdb_id?: string | null;
    ipdb_url?: string | null;
    external_url?: string | null;
    field_sources?: Record<string, string>;
}

async function row(r: Row): Promise<string> {
    const db = await getDatabase();
    const id = r.id ?? crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, status, imported_from, vps_id, opdb_id,
                                   ipdb_url, external_url, field_sources)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, r.name, r.type ?? 'pinball', r.manufacturer ?? null, r.year ?? null, r.status ?? 'approved',
        r.imported_from ?? null, r.vps_id ?? null, r.opdb_id ?? null, r.ipdb_url ?? null, r.external_url ?? null,
        JSON.stringify(r.field_sources ?? {}),
    );
    return id;
}

const find = (report: HealthReport, key: HealthCheckKey) => report.checks.find(c => c.key === key)!;
const ids = (report: HealthReport, key: HealthCheckKey) => find(report, key).items.flatMap(i => i.rows.map(r => r.id));

describe('catalogue health report', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('finds the X-Files duplicate, and the old Wizard row Old Wizard Rows cannot see', async () => {
        const stray = await row({
            name: 'X-Files (Sega 1997)', manufacturer: 'Sega', year: 1997,
            field_sources: { manufacturer: 'wizard', year: 'wizard', platforms: 'wizard' },
        });
        const sega = await row({ name: 'The X Files (Sega, 1997)', manufacturer: 'Sega', year: 1997, imported_from: 'vps', vps_id: 'ImqfuWt4' });
        const original = await row({ name: 'The X Files', manufacturer: 'Original', year: 2021, imported_from: 'vps', vps_id: '5NfcMMW_Ap' });

        const report = await CatalogueHealthService.report();

        const dupes = find(report, 'likely_duplicates');
        expect(dupes.count).toBe(1);
        expect(dupes.items[0]!.rows.map(r => r.id).sort()).toEqual([stray, sega].sort());
        expect(ids(report, 'likely_duplicates')).not.toContain(original);
        expect(ids(report, 'old_wizard_rows_hidden')).toEqual([stray]);
        expect(ids(report, 'old_wizard_rows')).toEqual([]);
        expect(ids(report, 'no_source')).toEqual([stray]);
    });

    it('counts a stamped README-era row as an old Wizard row, and not a manifest one', async () => {
        const old = await row({ name: 'Medusa - JP', manufacturer: 'Bally', year: 1981, imported_from: 'wizard' });
        await row({
            name: 'Some Manifest Table', manufacturer: 'Original', year: 2024, imported_from: 'wizard',
            external_url: 'https://vpxtablemanager.com/catalog/#table=vpx-some',
        });

        const report = await CatalogueHealthService.report();

        expect(ids(report, 'old_wizard_rows')).toEqual([old]);
        expect(ids(report, 'old_wizard_rows_hidden')).toEqual([]);
    });

    it('lists a source id held by two rows', async () => {
        const a = await row({ name: 'Getaway', manufacturer: 'Williams', year: 1992, imported_from: 'vps', vps_id: 'same' });
        const b = await row({ name: 'The Getaway: High Speed II', manufacturer: 'Williams', year: 1992, imported_from: 'wizard', vps_id: 'same' });

        const report = await CatalogueHealthService.report();

        const shared = find(report, 'shared_ids');
        expect(shared.count).toBe(1);
        expect(shared.items[0]!.label).toBe('vps_id same');
        expect(shared.items[0]!.rows.map(r => r.id).sort()).toEqual([a, b].sort());
    });

    it('splits rows no source vouches for by whether anything uses them', async () => {
        const db = await getDatabase();
        const unused = await row({ name: 'Nobody Plays This', imported_from: 'manual' });
        const played = await row({ name: 'Someone Plays This', imported_from: 'manual' });
        const vouched = await row({ name: 'Real Machine', manufacturer: 'Gottlieb', year: 1977, imported_from: 'opdb', opdb_id: 'G1' });
        const roomId = await createTestRoom('health', 'Health');
        const tournamentId = await createTestTournament(roomId);
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id) VALUES (?, ?, ?, 'COMPLETED', ?)`,
            crypto.randomUUID(), tournamentId, 'someone plays this', roomId,
        );

        const report = await CatalogueHealthService.report();

        expect(ids(report, 'no_id_unused')).toEqual([unused]);
        expect(ids(report, 'no_id_used')).toEqual([played]);
        expect([...ids(report, 'no_id_unused'), ...ids(report, 'no_id_used')]).not.toContain(vouched);
    });

    it('lists names two machines share, without alerting on them', async () => {
        await row({ name: 'Domino', manufacturer: 'Gottlieb', year: 1968, imported_from: 'vps', vps_id: 'W9nUt5Ok' });
        await row({ name: 'Domino', manufacturer: 'Williams', year: 1952, imported_from: 'opdb', opdb_id: 'G2' });

        const report = await CatalogueHealthService.report();

        const names = find(report, 'shared_names');
        expect(names.count).toBe(1);
        expect(names.alerts).toBe(false);
        expect(find(report, 'likely_duplicates').count).toBe(0);
    });

    it('reads approved rows only', async () => {
        await row({ name: 'Proposed', status: 'pending' });

        const report = await CatalogueHealthService.report();

        expect(report.approvedRows).toBe(0);
        expect(find(report, 'no_source').count).toBe(0);
    });

    it('the nightly pass stores the counts and names only the alerting checks that rose', async () => {
        const db = await getDatabase();
        await db.run(
            'INSERT INTO catalogue_health_snapshots (taken_at, counts) VALUES (?, ?)',
            '2026-12-01 10:30:00', JSON.stringify({ no_source: 0, shared_names: 0, likely_duplicates: 5 }),
        );
        await row({ name: 'Unstamped', manufacturer: 'Bally', year: 1980 });
        await row({ name: 'Twin', manufacturer: 'Bally', year: 1980, imported_from: 'vps', vps_id: 'v1' });
        await row({ name: 'Twin', manufacturer: 'Stern', year: 2000, imported_from: 'vps', vps_id: 'v2' });

        const report = await CatalogueHealthService.report();
        expect(report.previous?.counts.no_source).toBe(0);
        expect(CatalogueHealthService.rises(report, report.previous)).toEqual([{ key: 'no_source', from: 0, to: 1 }]);

        await CatalogueHealthService.recordNightly();

        const snaps = await db.all<Array<{ counts: string }>>('SELECT counts FROM catalogue_health_snapshots ORDER BY id');
        expect(snaps).toHaveLength(2);
        expect(JSON.parse(snaps[1]!.counts)).toMatchObject({ no_source: 1, shared_names: 1, likely_duplicates: 0 });
    });

    it('the duplicate key needs a maker and a year, and reads a sort-form name to the front', () => {
        const base = { type: 'pinball', manufacturer: 'Bally', year: 1992 };
        expect(duplicateKey({ ...base, name: 'Addams Family, The (Bally 1992)' }))
            .toBe(duplicateKey({ ...base, name: 'The Addams Family' }));
        expect(duplicateKey({ ...base, manufacturer: null, name: 'The Addams Family' })).toBeNull();
        expect(duplicateKey({ ...base, year: null, name: 'The Addams Family' })).toBeNull();
    });
});
