import { GlobalGameService, GlobalGameInput, isHomebrewRow, extractIpdbMachineId } from './GlobalGameService.js';
import { SyncLogService } from './SyncLogService.js';
import { getDatabase } from '../database/database.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';
import fs from 'fs';
import path from 'path';

/**
 * OPDB's public full export, "V2" (https://docs.matchplay.events/data-exports):
 * one JSON file, rebuilt daily, no key. opdb.org's own `/api/export` is gone
 * and answers 404.
 */
export const OPDB_EXPORT_URL = 'https://mp-data.sfo3.cdn.digitaloceanspaces.com/opdb-v2.json';

/**
 * The last import from the old address ran on 2026-04-25 and added every
 * machine OPDB had. One that OPDB had by then and the catalogue lacks today
 * was merged or removed since, so it is not added again. Re-adding "Evel
 * Knievel (EM)" made the next VPS sync move a VPX table to it.
 */
const OLD_IMPORT_DAY = '2026-04-25';

/** One row of the export. Only the fields the import reads; the file has more. */
export interface OPDBEntry {
    opdbId: string;
    /** `machineGroup` is a heading over related machines, not a machine. */
    entryType: 'machineGroup' | 'machine' | 'alias';
    name: string;
    /** False = a placeholder grouping editions that have rows of their own ("Rush (Premium/LE)"). */
    physicalMachine?: boolean;
    /** When OPDB added the row. */
    createdAt?: string;
    year?: number | null;
    manufacturer?: { name?: string; fullName?: string } | null;
    type?: string | null;              // ss, em, me
    display?: string | null;           // dmd, lcd, alphanumeric, reels, lights, cga
    playerCount?: number | null;
    ipdbId?: number | null;
    description?: string | null;
    features?: Array<{ name?: string }>;
    images?: Array<{ primary?: boolean; type?: string; urls?: { large?: string; medium?: string } }>;
}

/** The primary (or first) picture, large before medium. */
function imageUrlOf(entry: OPDBEntry): string | undefined {
    const image = entry.images?.find(i => i.primary) ?? entry.images?.[0];
    return image?.urls?.large || image?.urls?.medium;
}

/** An export row as catalogue input, or null for a row that is not a machine. */
export function opdbEntryToInput(entry: OPDBEntry): GlobalGameInput | null {
    if (!entry.opdbId || !entry.name) return null;
    if (entry.entryType !== 'machine' && entry.entryType !== 'alias') return null;
    if (entry.physicalMachine === false) return null;

    const features = (entry.features ?? []).map(f => f.name).filter((n): n is string => !!n);
    if (entry.display) features.unshift(`display_${entry.display}`);

    return {
        name: entry.name,
        manufacturer: entry.manufacturer?.name || entry.manufacturer?.fullName || null,
        year: entry.year || null,
        type: 'pinball',
        subtype: entry.type || null,
        platforms: ['real'],
        players: entry.playerCount || null,
        opdb_id: entry.opdbId,
        ipdb_url: entry.ipdbId ? `https://www.ipdb.org/machine.cgi?id=${entry.ipdbId}` : null,
        description: entry.description || null,
        features,
        imported_from: 'opdb',
        image_url: imageUrlOf(entry) || null,
        fill_only: true,
    };
}

/**
 * Downloads an image to local disk. Returns local path or undefined on failure.
 */
async function downloadImage(url: string, filename: string | undefined): Promise<string | undefined> {
    if (!filename) return undefined;
    try {
        const dir = path.join(process.cwd(), 'data', 'catalogue-images', 'opdb');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        const resp = await fetch(url);
        if (!resp.ok) return undefined;

        const buffer = Buffer.from(await resp.arrayBuffer());
        const ext = path.extname(url.split('?')[0] || '') || '.jpg';
        const safeName = filename.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
        const filePath = path.join(dir, `${safeName}${ext}`);
        fs.writeFileSync(filePath, buffer);
        return `data/catalogue-images/opdb/${safeName}${ext}`;
    } catch {
        return undefined;
    }
}

export class OPDBImportService {
    /**
     * Imports every machine and edition from OPDB's public daily export.
     * On a row the catalogue already has it only fills blanks (`fill_only`).
     */
    static async importFromOPDB(): Promise<{
        imported: number;
        updated: number;
        skipped: number;
        total: number;
    }> {
        const syncLogId = await SyncLogService.start('opdb');
        const errors: string[] = [];

        try {
            logInfo('OPDB Import: fetching the full export...');
            const resp = await fetch(OPDB_EXPORT_URL, { headers: { 'Accept': 'application/json' } });

            if (!resp.ok) {
                throw new Error(`OPDB export returned ${resp.status}`);
            }

            const payload = await resp.json() as { entries?: OPDBEntry[] };
            const machines = (Array.isArray(payload?.entries) ? payload.entries : [])
                .map(entry => ({ entry, input: opdbEntryToInput(entry) }))
                .filter((m): m is { entry: OPDBEntry; input: GlobalGameInput } => m.input !== null);
            // A changed format must fail loudly, not pass as "nothing new".
            if (machines.length === 0) {
                throw new Error('OPDB export held no machines; its format may have changed');
            }
            logInfo(`OPDB Import: received ${machines.length} machines`);

            const db = await getDatabase();
            const hadOldImport = !!(await db.get(
                `SELECT 1 FROM global_games WHERE imported_from = 'opdb' AND substr(imported_at, 1, 10) <= ? LIMIT 1`,
                OLD_IMPORT_DAY,
            ));
            const lookalikes: string[] = [];

            let inserted = 0;
            let updated = 0;
            let skipped = 0;

            for (const { entry, input } of machines) {
                try {
                    const check = await this.checkNew(entry, input, hadOldImport);
                    if (check.skip) {
                        if (check.lookalike) lookalikes.push(check.lookalike);
                        skipped++;
                        continue;
                    }
                    if (check.name) input.name = check.name;
                    const result = await GlobalGameService.upsert(input);
                    if (result.action === 'inserted') inserted++;
                    else if (result.action === 'updated') updated++;
                    else skipped++;
                    await this.storePicture(result.id, input);
                } catch (err) {
                    const msg = `Failed to import OPDB machine "${input.name}": ${err}`;
                    logError(msg);
                    errors.push(msg);
                    skipped++;
                }
            }

            logInfo(`OPDB Import: inserted ${inserted}, updated ${updated}, skipped ${skipped}`);
            if (lookalikes.length > 0) {
                logWarn(`OPDB Import: ${lookalikes.length} machine(s) not added, each may already be here under another maker: ${lookalikes.join('; ')}`);
            }

            await SyncLogService.complete(syncLogId, {
                summary: lookalikes.length > 0
                    ? `${lookalikes.length} not added, may already be here under another maker: ${lookalikes.join('; ')}`
                    : undefined,
                status: errors.length > 0 ? 'partial' : 'success',
                records_imported: inserted,
                records_updated: updated,
                records_skipped: skipped,
                errors: errors.length > 0 ? errors : undefined,
            });

            return { imported: inserted, updated, skipped, total: machines.length };
        } catch (err) {
            logError('OPDB Import failed:', err);
            await SyncLogService.complete(syncLogId, {
                status: 'error',
                errors: [String(err)],
            });
            throw err;
        }
    }

    /**
     * For a machine the catalogue does not hold (by id, IPDB link or name):
     * whether to skip it, and the name to add it under when its own is taken.
     */
    private static async checkNew(
        entry: OPDBEntry, input: GlobalGameInput, hadOldImport: boolean,
    ): Promise<{ skip?: boolean; lookalike?: string; name?: string }> {
        if (await GlobalGameService.findByExternalId('opdb', entry.opdbId)) return {};
        const { exact, possible } = await GlobalGameService.findCandidates(input);
        if (exact) return {};
        if (hadOldImport && entry.createdAt && entry.createdAt.slice(0, 10) <= OLD_IMPORT_DAY) return { skip: true };

        // Same name and (nearly) the same year, and no OPDB id yet: most likely
        // this machine with its maker spelled another way ("Video Dens"). A
        // fan-made table is never the real machine, and nor is a row whose
        // IPDB number is a different one (Taito's 1983 Titan is not Gottlieb's).
        const year = input.year;
        const ipdb = extractIpdbMachineId(input.ipdb_url);
        const twin = year == null ? undefined : possible.find(g => {
            const theirs = extractIpdbMachineId(g.ipdb_url);
            return !g.opdb_id && !isHomebrewRow(g) && g.year != null && Math.abs(g.year - year) <= 1
                && !(ipdb && theirs && ipdb !== theirs);
        });
        const fullName = `${input.name} (${input.manufacturer}, ${year})`;
        if (twin) return { skip: true, lookalike: `${fullName} ~ ${twin.name} (${twin.manufacturer}, ${twin.year})` };

        // Rooms find a table by its exact name. A second row with that name
        // hides its ratings there and makes its Global match a guess.
        const db = await getDatabase();
        if (!input.manufacturer || year == null
            || !(await db.get('SELECT 1 FROM global_games WHERE LOWER(name) = LOWER(?) LIMIT 1', input.name))) return {};
        // The longer name must not match a row the plain one did not.
        const renamed = await GlobalGameService.findCandidates({ ...input, name: fullName });
        return renamed.exact
            ? { skip: true, lookalike: `${fullName} ~ ${renamed.exact.name}` }
            : { name: fullName };
    }

    /** Saves a local copy of OPDB's picture, only for a row that shows it and has no copy yet. */
    private static async storePicture(gameId: string, input: GlobalGameInput): Promise<void> {
        if (!input.image_url || !input.opdb_id) return;
        const db = await getDatabase();
        const row = await db.get<{ image_url: string | null; local_image_path: string | null }>(
            'SELECT image_url, local_image_path FROM global_games WHERE id = ?', gameId,
        );
        if (row?.image_url !== input.image_url || row.local_image_path) return;
        const localPath = await downloadImage(input.image_url, input.opdb_id);
        if (!localPath) return;
        await db.run(
            'UPDATE global_games SET local_image_path = ? WHERE id = ? AND image_url = ? AND local_image_path IS NULL',
            localPath, gameId, input.image_url,
        );
    }

    /**
     * Searches OPDB typeahead (unauthenticated). Used for "Did you mean?" suggestions.
     */
    static async typeaheadSearch(query: string): Promise<Array<{
        id: string;
        name: string;
        supplementary: string;
        display: string;
    }>> {
        const resp = await fetch(
            `https://opdb.org/api/search/typeahead?q=${encodeURIComponent(query)}`
        );
        if (!resp.ok) {
            logError(`OPDB typeahead returned ${resp.status}`);
            return [];
        }
        return resp.json();
    }
}
