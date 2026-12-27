import { GlobalGameService, GlobalGameInput } from './GlobalGameService.js';
import { CatalogueNameService } from './CatalogueNameService.js';
import { SyncLogService } from './SyncLogService.js';
import { VPS_FORMAT_MAP } from '../utils/platformMapping.js';
import { foldCataloguePlatforms } from '../utils/scoreProvenance.js';
import { logInfo, logError, logWarn } from '../utils/logger.js';
import { getDatabase } from '../database/database.js';
import { normalizeRom } from './GlobalGameRomService.js';
import fs from 'fs';
import path from 'path';
import { trackBackground } from '../utils/backgroundTasks.js';

interface VpsTable {
    id: string;
    name: string;
    manufacturer?: string;
    year?: number;
    type?: string;          // SS, EM, PM, OG
    theme?: string[];
    designers?: string[];
    players?: number;
    ipdbUrl?: string;
    imgUrl?: string;
    updatedAt?: number;     // Unix timestamp
    lastCreatedAt?: number;
    broken?: boolean;
    features?: string[];
    tableFiles?: VpsTableFile[];
    b2sFiles?: VpsFile[];
    wheelArtFiles?: VpsFile[];
    romFiles?: VpsFile[];
    topperFiles?: VpsFile[];
    pupPackFiles?: VpsFile[];
    povFiles?: VpsFile[];
    altColorFiles?: VpsFile[];
    altSoundFiles?: VpsFile[];
    mediaPackFiles?: VpsFile[];
    tutorialFiles?: VpsTutorialFile[];
    ruleFiles?: VpsFile[];
}

interface VpsTableFile {
    id: string;
    /** Unix ms; the file's own last change (A51.1). */
    updatedAt?: number;
    createdAt?: number;
    tableFormat?: string;
    features?: string[];
    authors?: string[];
    version?: string;
    edition?: string;
    imgUrl?: string;
    comment?: string;
    urls?: Array<{ url: string; broken?: boolean }>;
}

interface VpsFile {
    id?: string;
    urls?: Array<{ url: string; broken?: boolean }>;
    imgUrl?: string;
    version?: string;
}

interface VpsTutorialFile {
    id?: string;
    title?: string;
    youtubeId?: string;
    urls?: Array<{ url: string; broken?: boolean }>;
}

/**
 * Extracts a VPS entry's table formats as ENGINES plus the availability
 * FEATURES they imply (ADR 0016 catalogue phase §5).
 *
 * `VPS_FORMAT_MAP` emits legacy ids, two of which are not engines: `BAM` is a
 * table requirement on the `fp` engine, and the FX ids carry device halves. The
 * shared fold separates them, so a BAM table lands as `platforms: ['fp'],
 * features: ['bam']` and a VPS sync can no longer re-pollute what migration 129
 * cleaned (hazard H-F).
 *
 * **Unmapped `tableFormat` strings keep their historical treatment** — verbatim
 * lower-cased, on the engine axis. VPS adds formats before we learn about them,
 * and a game whose ONLY format is new would otherwise import with no platforms
 * at all. They come back from the fold as `dropped` rather than silently
 * surviving, so the decision to re-append them is visible here rather than
 * implicit. (Migration 129 makes the opposite call for existing rows, with
 * logging; see its module doc.)
 *
 * The result is no longer `.sort()`ed: engine order is first-seen, which is the
 * primary-chip rule (hazard H-E). Sorting would let alphabetical accident pick
 * a game's headline engine.
 */
function extractPlatformsAndFeatures(table: VpsTable): { platforms: string[]; features: string[] } {
    if (!table.tableFiles) return { platforms: [], features: [] };
    const legacy: string[] = [];
    for (const tf of table.tableFiles) {
        if (!tf.tableFormat) continue;
        const canonical = VPS_FORMAT_MAP[tf.tableFormat] || tf.tableFormat.toLowerCase();
        if (!legacy.includes(canonical)) legacy.push(canonical);
    }
    const fold = foldCataloguePlatforms(legacy);
    return { platforms: [...fold.engines, ...fold.dropped], features: fold.features };
}

/**
 * Builds a display name including manufacturer and year when available.
 * e.g. "Pistol Poker (Alvin G., 1993)"
 */
function buildGameName(table: VpsTable): string {
    const parts: string[] = [];
    if (table.manufacturer) parts.push(table.manufacturer);
    if (table.year) parts.push(String(table.year));
    if (parts.length > 0) {
        return `${table.name} (${parts.join(', ')})`;
    }
    return table.name;
}

/**
 * Extracts unique table authors across all table files.
 */
function extractAuthors(table: VpsTable): string[] {
    const authors = new Set<string>();
    if (!table.tableFiles) return [];
    for (const tf of table.tableFiles) {
        if (tf.authors) {
            for (const a of tf.authors) {
                if (a) authors.add(a);
            }
        }
    }
    return [...authors].sort();
}

/**
 * Extracts the best non-broken download URL per table format.
 */
function extractDownloadUrls(table: VpsTable): Array<{ format: string; url: string; version?: string }> {
    if (!table.tableFiles) return [];
    const downloads: Array<{ format: string; url: string; version?: string }> = [];

    for (const tf of table.tableFiles) {
        if (!tf.tableFormat || !tf.urls?.length) continue;
        const format = VPS_FORMAT_MAP[tf.tableFormat] || tf.tableFormat.toLowerCase();
        const validUrl = tf.urls.find(u => !u.broken);
        if (validUrl) {
            downloads.push({
                format,
                url: validUrl.url,
                version: tf.version,
            });
        }
    }
    return downloads;
}

/**
 * Extracts unique feature tags across all table files.
 */
function extractFeatures(table: VpsTable): string[] {
    const features = new Set<string>();
    if (table.features) {
        for (const f of table.features) features.add(f);
    }
    if (table.tableFiles) {
        for (const tf of table.tableFiles) {
            if (tf.features) {
                for (const f of tf.features) features.add(f);
            }
        }
    }
    return [...features].sort();
}

/**
 * Extracts tutorial URLs from VPS tutorialFiles.
 */
function extractTutorials(table: VpsTable): Array<{ title?: string; youtubeId?: string; url?: string }> {
    if (!table.tutorialFiles?.length) return [];
    return table.tutorialFiles
        .filter(t => t.youtubeId || t.urls?.length)
        .map(t => ({
            title: t.title,
            youtubeId: t.youtubeId,
            url: t.urls?.find(u => !u.broken)?.url,
        }));
}

/**
 * Extracts rules document URLs from VPS ruleFiles.
 */
function extractRulesUrls(table: VpsTable): Array<{ url: string; version?: string }> {
    if (!table.ruleFiles?.length) return [];
    const urls: Array<{ url: string; version?: string }> = [];
    for (const rf of table.ruleFiles) {
        if (rf.urls) {
            const validUrl = rf.urls.find(u => !u.broken);
            if (validUrl) {
                urls.push({ url: validUrl.url, version: rf.version });
            }
        }
    }
    return urls;
}

/**
 * Gets the first non-broken wheel art URL from VPS wheelArtFiles.
 */
function getWheelArtUrl(table: VpsTable): string | undefined {
    if (!table.wheelArtFiles?.length) return undefined;
    for (const wf of table.wheelArtFiles) {
        if (wf.urls) {
            const validUrl = wf.urls.find(u => !u.broken);
            if (validUrl) return validUrl.url;
        }
        if (wf.imgUrl) return wf.imgUrl;
    }
    return undefined;
}

/**
 * Resolves the best available primary image URL for a VPS table.
 * Many VPS entries (~60%) lack a top-level `imgUrl` but still have a usable
 * image on one of their tableFiles or b2sFiles. Fall back through them so
 * the catalogue shows art wherever VPS has any image at all.
 */
function getPrimaryImageUrl(table: VpsTable): string | undefined {
    if (table.imgUrl) return table.imgUrl;
    if (table.tableFiles?.length) {
        const tf = table.tableFiles.find(f => f.imgUrl);
        if (tf?.imgUrl) return tf.imgUrl;
    }
    if (table.b2sFiles?.length) {
        const bf = table.b2sFiles.find(f => f.imgUrl);
        if (bf?.imgUrl) return bf.imgUrl;
    }
    return undefined;
}

/**
 * Downloads an image to local disk. Returns local path or undefined on failure.
 * Skips download if the file already exists (idempotent re-runs).
 */
async function downloadImage(url: string, destDir: string, filename: string): Promise<string | undefined> {
    try {
        const dir = path.join(process.cwd(), 'data', 'catalogue-images', destDir);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        const ext = path.extname(url.split('?')[0] || '') || '.jpg';
        const safeName = filename.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
        const filePath = path.join(dir, `${safeName}${ext}`);
        const relPath = `data/catalogue-images/${destDir}/${safeName}${ext}`;

        // Skip if already downloaded
        if (fs.existsSync(filePath)) return relPath;

        const resp = await fetch(url);
        if (!resp.ok) return undefined;

        const buffer = Buffer.from(await resp.arrayBuffer());
        fs.writeFileSync(filePath, buffer);
        return relPath;
    } catch {
        return undefined;
    }
}

/**
 * Background task: downloads images for all VPS games with concurrency limiting.
 * Updates global_games rows with local_image_path / wheel_image_path as they complete.
 * Silent — errors are logged but don't throw.
 */
async function downloadImagesInBackground(tables: VpsTable[]): Promise<void> {
    const CONCURRENCY = 10;
    let processed = 0;
    let successes = 0;

    const tasks = tables.map(table => async () => {
        try {
            const updates: { local_image_path?: string; wheel_image_path?: string } = {};

            const primaryImgUrl = getPrimaryImageUrl(table);
            if (primaryImgUrl) {
                const localPath = await downloadImage(primaryImgUrl, 'vps', table.id);
                if (localPath) updates.local_image_path = localPath;
            }

            const wheelUrl = getWheelArtUrl(table);
            if (wheelUrl) {
                const localPath = await downloadImage(wheelUrl, 'vps/wheels', table.id);
                if (localPath) updates.wheel_image_path = localPath;
            }

            if (Object.keys(updates).length > 0) {
                await GlobalGameService.updateBySourceId('vps', table.id, updates);
                successes++;
            }
        } catch (err) {
            logError(`Image download failed for VPS game "${table.name}":`, err);
        } finally {
            processed++;
            if (processed % 200 === 0) {
                logInfo(`VPS image downloads: ${processed}/${tables.length} processed (${successes} successful)`);
            }
        }
    });

    // Run tasks with a concurrency pool
    const running: Set<Promise<void>> = new Set();
    for (const task of tasks) {
        const p = task().then(() => { running.delete(p); });
        running.add(p);
        if (running.size >= CONCURRENCY) {
            await Promise.race(running);
        }
    }
    await Promise.all(running);

    logInfo(`VPS image downloads: complete — ${processed} processed, ${successes} successful.`);
}

/**
 * v2.165.0 (ADR 0027) — the game's tables by name, from VPS `tableFiles[]`,
 * into `global_game_tables`. Keyed by the VPS table id, which is what the
 * Castcade companion reports as `vps_table` and what a runner names as a
 * Sanctioned tournament's required table. Rows for table ids VPS no longer
 * lists under this game are removed, so a merged or deleted entry does not
 * linger in the picker.
 */
async function syncTableFiles(globalGameId: string, table: VpsTable): Promise<void> {
    const files = (table.tableFiles ?? []).filter(tf => tf.id);
    const db = await getDatabase();
    const keep = files.map(tf => tf.id);
    if (keep.length === 0) {
        await db.run('DELETE FROM global_game_tables WHERE global_game_id = ?', globalGameId);
        return;
    }
    await db.run(
        `DELETE FROM global_game_tables WHERE global_game_id = ? AND vps_table_id NOT IN (${keep.map(() => '?').join(',')})`,
        globalGameId, ...keep,
    );
    const gameUpdatedAt = table.updatedAt ? new Date(table.updatedAt).toISOString() : null;
    for (const tf of files) {
        // A51.1: the file's own date when VPS gives one (the chooser shows it).
        const fileTime = tf.updatedAt ?? tf.createdAt;
        const updatedAt = fileTime ? new Date(fileTime).toISOString() : gameUpdatedAt;
        const imageUrl = typeof tf.imgUrl === 'string' && /^https:\/\//i.test(tf.imgUrl.trim()) ? tf.imgUrl.trim() : null;
        const comment = typeof tf.comment === 'string' && tf.comment.trim() ? tf.comment.trim() : null;
        const downloads = (tf.urls ?? [])
            .filter(u => u && typeof u.url === 'string' && !u.broken && /^https?:\/\//i.test(u.url.trim()))
            .map(u => u.url.trim());
        const authors = (tf.authors ?? []).filter(a => typeof a === 'string');
        // VPS has no per-file title; the picker shows "authors version edition"
        // the way the VPS site does, so the row carries a built name.
        const name = [
            authors.length > 0 ? authors.join(', ') : null,
            tf.version ? `v${tf.version}` : null,
            tf.edition ?? null,
        ].filter(Boolean).join(' ') || null;
        const format = tf.tableFormat ? (VPS_FORMAT_MAP[tf.tableFormat] || tf.tableFormat.toLowerCase()) : null;
        await db.run(
            `INSERT INTO global_game_tables (vps_table_id, global_game_id, vps_game_id, name, authors, version, table_format, features, updated_at,
                                            image_url, comment, download_urls)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(vps_table_id) DO UPDATE SET
                global_game_id = excluded.global_game_id, vps_game_id = excluded.vps_game_id,
                name = excluded.name, authors = excluded.authors, version = excluded.version,
                table_format = excluded.table_format, features = excluded.features, updated_at = excluded.updated_at,
                -- a new picture drops the local copy of the old one
                local_image_path = CASE WHEN excluded.image_url IS global_game_tables.image_url
                                        THEN global_game_tables.local_image_path ELSE NULL END,
                image_url = excluded.image_url, comment = excluded.comment, download_urls = excluded.download_urls`,
            tf.id, globalGameId, table.id, name, JSON.stringify(authors), tf.version ?? null, format,
            JSON.stringify((tf.features ?? []).filter(f => typeof f === 'string')), updatedAt,
            imageUrl, comment, downloads.length > 0 ? JSON.stringify(downloads) : null,
        );
    }
}

/**
 * v2.193.0 (W12) - the game's PinMAME ROM ids, from VPS `romFiles[].version`,
 * into `global_game_roms` (source 'vps'). `version` is the ROM id
 * (`mm_109c`), NOT `id` (the VPS file id) - the same field the Castcade
 * companion's `fetch-vps.mjs` builds its seed from, so the served map and the
 * companion's own agree. Stored lowercased and trimmed. ROMs VPS no longer
 * lists under this game are removed (source 'vps' only - a later corpus or
 * consensus source keeps its rows). Idempotent across re-syncs.
 */
async function syncRomFiles(globalGameId: string, table: VpsTable): Promise<void> {
    const keep = [...new Set(
        (table.romFiles ?? [])
            .map(rf => normalizeRom(typeof rf?.version === 'string' ? rf.version : null))
            .filter((r): r is string => r !== null),
    )];
    const db = await getDatabase();
    if (keep.length === 0) {
        await db.run(`DELETE FROM global_game_roms WHERE global_game_id = ? AND source = 'vps'`, globalGameId);
        return;
    }
    await db.run(
        `DELETE FROM global_game_roms WHERE global_game_id = ? AND source = 'vps' AND rom NOT IN (${keep.map(() => '?').join(',')})`,
        globalGameId, ...keep,
    );
    for (const rom of keep) {
        await db.run(
            `INSERT OR IGNORE INTO global_game_roms (global_game_id, rom, source) VALUES (?, ?, 'vps')`,
            globalGameId, rom,
        );
    }
}

export class VpsImportService {
    /** Exposed for tests and for a one-off backfill; the import calls it per game. */
    static syncTableFiles = syncTableFiles;
    /** v2.193.0 (W12) - same exposure as `syncTableFiles`. */
    static syncRomFiles = syncRomFiles;

    /**
     * Fetches the VPS database JSON and imports games into the global catalogue.
     */
    static async importFromVps(): Promise<{
        imported: number;
        updated: number;
        skipped: number;
        total: number;
    }> {
        const syncLogId = await SyncLogService.start('vps');
        const errors: string[] = [];
        let renamed = 0;
        const waitingNames: string[] = [];

        try {
            logInfo('VPS Import: fetching database...');
            const resp = await fetch('https://virtualpinballspreadsheet.github.io/vps-db/db/vpsdb.json');
            if (!resp.ok) throw new Error(`VPS API returned ${resp.status}`);
            const tables: VpsTable[] = await resp.json();
            logInfo(`VPS Import: received ${tables.length} entries`);

            // Two filters with different intents:
            //   playable    — has a downloadable table file and isn't flagged broken.
            //                 Used for the legacy game_library, which feeds room
            //                 picks. Broken tables shouldn't show up there.
            //   cataloguable — every VPS entry with a name. Used for the global
            //                 catalogue (identity + metadata + images). Broken
            //                 tables still have real images, manufacturer, year,
            //                 and may have user-submitted scores; excluding them
            //                 leaves orphan thin rows on /scoreboard with no art.
            const playable = tables.filter(t => t.name && !t.broken && t.tableFiles && t.tableFiles.length > 0);
            const cataloguable = tables.filter(t => t.name);
            logInfo(`VPS Import: ${playable.length} playable, ${cataloguable.length} catalogue entries`);

            // Global catalogue import with rich metadata
            let inserted = 0;
            let updated = 0;
            let skipped = 0;

            // Process games without image downloads first (fast path, ~10-20s for 2500 games)
            // Image downloads happen in a separate background pass after metadata is imported.
            for (const table of cataloguable) {
                try {
                    const { platforms, features: platformFeatures } = extractPlatformsAndFeatures(table);
                    const input: GlobalGameInput = {
                        name: table.name,
                        manufacturer: table.manufacturer,
                        year: table.year,
                        type: 'pinball',
                        subtype: table.type || undefined, // SS, EM, PM, OG
                        platforms,
                        themes: table.theme || [],
                        designers: table.designers || [],
                        players: table.players,
                        vps_id: table.id,
                        ipdb_url: table.ipdbUrl,
                        external_url: `https://virtualpinballspreadsheet.github.io/games?game=${table.id}`,
                        image_url: getPrimaryImageUrl(table),
                        table_authors: extractAuthors(table),
                        table_download_urls: extractDownloadUrls(table),
                        tutorial_urls: extractTutorials(table),
                        rules_urls: extractRulesUrls(table),
                        // VPS's own feature tags plus the availability facts
                        // folded out of the table formats (`bam`, `vr`, `vpxs`).
                        features: [...new Set([...extractFeatures(table), ...platformFeatures])],
                        imported_from: 'vps',
                        source_updated_at: table.updatedAt
                            ? new Date(table.updatedAt).toISOString()
                            : undefined,
                    };

                    const result = await GlobalGameService.upsert(input);
                    if (result.action === 'inserted') inserted++;
                    else if (result.action === 'updated') updated++;
                    else skipped++;
                    // C23.5.1: VPS's name wins on the game VPS anchors.
                    if (result.action !== 'inserted') {
                        const named = await CatalogueNameService.applyVpsName(await getDatabase(), result.id, table.id, table.name);
                        if (named === 'renamed') renamed++;
                        else if (named === 'waiting') waitingNames.push(table.name);
                    }
                    // v2.165.0 — the per-game table list for the Sanctioned
                    // required-table picker. Best-effort: a failure here must
                    // not fail the game's import.
                    await syncTableFiles(result.id, table).catch(err => {
                        logWarn(`VPS Import: table files for "${table.name}" not stored: ${err}`);
                    });
                    // v2.193.0 (W12) - the ROM -> game map behind
                    // GET /api/witness/roms. Best-effort, same as above.
                    await syncRomFiles(result.id, table).catch(err => {
                        logWarn(`VPS Import: ROM ids for "${table.name}" not stored: ${err}`);
                    });
                } catch (err) {
                    const msg = `Failed to import VPS game "${table.name}": ${err}`;
                    logError(msg);
                    errors.push(msg);
                    skipped++;
                }
            }

            if (renamed > 0) logInfo(`VPS Import: ${renamed} game(s) took the name VPS gives them.`);
            if (waitingNames.length > 0) {
                logWarn(`VPS Import: ${waitingNames.length} game(s) keep their old name until a room says which game it is playing: ${waitingNames.join(', ')}`);
            }
            logInfo(`VPS Import: metadata pass complete. Starting background image downloads...`);

            // Background image download pass — parallelized with concurrency limit.
            // This runs after the main import returns so the API responds quickly.
            void trackBackground(downloadImagesInBackground(cataloguable));

            logInfo(`VPS Import: global catalogue — inserted ${inserted}, updated ${updated}, skipped ${skipped}`);

            await SyncLogService.complete(syncLogId, {
                status: errors.length > 0 ? 'partial' : 'success',
                records_imported: inserted,
                records_updated: updated,
                records_skipped: skipped,
                errors: errors.length > 0 ? errors : undefined,
            });

            return {
                imported: inserted,
                updated,
                skipped,
                total: tables.length,
            };
        } catch (err) {
            logError('VPS Import failed:', err);
            await SyncLogService.complete(syncLogId, {
                status: 'error',
                errors: [String(err)],
            });
            throw err;
        }
    }
}
