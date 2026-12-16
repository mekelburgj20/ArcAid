import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { GlobalGameService, GlobalGameInput } from './GlobalGameService.js';
import { SyncLogService } from './SyncLogService.js';
import { GlobalGameSlugService } from './GlobalGameSlugService.js';
import { CatalogueRecordService } from './CatalogueRecordService.js';
import { getDatabase } from '../database/database.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';
import { isWizardFileFeature } from '../utils/wizardLegacy.js';
import { linkSource, parseLinks, storeLinks } from '../utils/catalogueLinks.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import { normalizeGameName } from '../utils/catalogueUtils.js';

/**
 * Legends Unchained publishes the Table Manager's catalogue as ONE JSON file on
 * a dedicated `manifest` branch ("Catalog data as of release vX.Y.Z"). It is
 * what vpxtablemanager.com/catalog renders and what the cabinet's Table
 * Manager installs from, so it is the authoritative "which tables can a VPXS
 * cabinet install" list.
 *
 * v2.195.0: this replaced the README scrape. On 2026-10-28 the README's
 * "Wizard Tables" / "Manual Install Tables" sections were removed upstream
 * (the README now just links to the catalog site), so `parseAllSections` found
 * zero rows and every sync failed with "No tables found in README". The
 * manifest is also a far better source: every entry carries the VPS game id
 * (`vpsdbId`), so a Wizard row is a STEP-1 external-id match in
 * `GlobalGameService.upsert` instead of a name walk — the dedup can no longer
 * fork a "Lost In Space Comic Book Edition" off the VPS "Lost in Space" row.
 */
const MANIFEST_URL = 'https://raw.githubusercontent.com/LegendsUnchained/vpx-standalone-alp4k/refs/heads/manifest/manifest.json';
/**
 * Every stable release also carries a 285-byte `release-meta.json`
 * (`version`, `tableCount`, `manifestChecksum` = the MD5 of manifest.json,
 * `newCount`, `updatedCount`). GitHub's `releases/latest/download/<asset>`
 * redirects to the current stable's copy, so this URL never changes. The
 * nightly run reads it BEFORE the 1.4 MB manifest and skips the sync when the
 * checksum matches the last successful run's (v2.202.0, C11).
 */
const RELEASE_META_URL = 'https://github.com/LegendsUnchained/vpx-standalone-alp4k/releases/latest/download/release-meta.json';

interface ReleaseMeta {
    version?: unknown;
    tableCount?: unknown;
    manifestChecksum?: unknown;
    newCount?: unknown;
    updatedCount?: unknown;
}

const GITHUB_BASE = 'https://github.com/LegendsUnchained/vpx-standalone-alp4k';
/**
 * The `manifest` branch also publishes `boxart/<slug>.webp` — each table's
 * `launcher.png` re-encoded (~145 KB against ~1.2 MB, same picture, every
 * manifest slug covered on 2026-10-30). It is what vpxstats.legendsunchained.com
 * serves too. v2.201.0 (C12): the importer reads art from here, not from
 * `tables/<slug>/launcher.png` on `main`.
 */
const MANIFEST_RAW_BASE = 'https://raw.githubusercontent.com/LegendsUnchained/vpx-standalone-alp4k/manifest';
/** Per-table page on the Table Manager catalog site — the link each table's own README carries. */
const CATALOG_BASE = 'https://vpxtablemanager.com/catalog/#table=';

/** The manifest fields this importer reads. Everything else is ignored. */
export interface WizardManifestEntry {
    name?: unknown;
    manufacturer?: unknown;
    year?: unknown;
    fps?: unknown;
    /** VPS GAME id — `global_games.vps_id`. */
    vpsdbId?: unknown;
    players?: unknown;
    /** VPS machine type: SS / EM / "" */
    type?: unknown;
    /** `enabled: false` in table.yml hides a table from the wizard. */
    enabled?: unknown;
    romVpsId?: unknown;
    romFileUrl?: unknown;
    romBundled?: unknown;
    backglassVpsId?: unknown;
    backglassFileUrl?: unknown;
    backglassBundled?: unknown;
    pupVpsId?: unknown;
    pupFileUrl?: unknown;
    pupRequired?: unknown;
    pupBundled?: unknown;
    /** Discovery dates stamped from the publisher's table-history ledger (C11). */
    firstAvailableAt?: unknown;
    updatedAt?: unknown;
    /** Resolved from `tutorialVPSId` in table.yml. */
    tutorialYouTubeID?: unknown;
    tutorialTitle?: unknown;
}

export interface WizardTable {
    /** Repo folder under `tables/`, e.g. `vpx-cactuscanyon`. */
    slug: string;
    /** Base name with the "(Manufacturer Year)" parenthetical removed. */
    name: string;
    manufacturer?: string;
    year?: number;
    /** VPS game id, when the entry carries one. */
    vpsId: string | null;
    subtype?: string;
    players?: number;
    fps: number | null;
    hasBackglass: boolean;
    requiresRom: boolean;
    hasPuppack: boolean;
    /** When the table first shipped in a Table Manager release (ISO, from the
     *  publisher's table-history ledger — survives renames and re-adds). */
    firstAvailableAt: string | null;
    /** When its functional files last changed upstream (art recompression excluded). */
    updatedAt: string | null;
    /** VPS tutorial video the table's author linked (`tutorialVPSId` → YouTube id). */
    tutorial?: { title?: string; youtubeId: string; url: string };
}

/**
 * Reconcile the `vpxs` / `vpxs_manual` pair against the current catalogue state.
 *
 * Running this after every Wizard import means section changes update on the
 * next sync without a data-cleanup migration. Reconciling rather than
 * union-merging is the whole point: `GlobalGameService.upsert` only ever ADDS,
 * so a game that left the auto section would keep claiming `vpxs` forever.
 *
 * ADR 0016 catalogue phase §5 — the pair now lives in `features`, not
 * `platforms`. "Installs automatically" versus "install it yourself" is an
 * availability fact about a table; on the score axis both are the `vpx` engine
 * (ADR 0016 §"VPX Standalone is the VPX engine"). So this reconciles the two
 * FEATURE tokens and, additionally, strips any stale `vpxs*` still sitting in
 * `platforms` — rows written before migration 129, or by an older importer
 * build, converge on the next sync instead of needing a second migration.
 *
 * As of v2.195.0 the manifest has NO manual-install section (every listed
 * table installs through the Table Manager), so every touched row resolves to
 * `{ auto: true, manual: false }` and a stale `vpxs_manual` is stripped from
 * it. Rows the manifest no longer lists are deliberately NOT touched — the
 * old README's ~700-row manual list has no successor upstream, so there is
 * nothing to reconcile them against.
 *
 * C14 (v2.257.0): when the caller passes `fileFeatures` (the manifest import
 * does, for every row it touched), the manifest is the ONLY source of the
 * Wizard FILE facts on that row (`isWizardFileFeature`: `fps_*`,
 * `has_backglass` / `has_puppack` / `requires_rom`, `wizard_auto` /
 * `wizard_manual`; never `has_dmd`): every stored one is dropped and the
 * manifest's are written back. Before this the upsert only ever ADDED them, so
 * an fps change upstream, or a README-era row merged onto a manifest row (the
 * owner's Getaway merge, 2026-10-30), left stale `fps_N` / `wizard_manual`
 * beside the real ones forever.
 *
 * Everything else on both columns (`vpx`, `fp`, the AtGames cabinet variants)
 * is left alone.
 */
const WIZARD_FEATURES = ['vpxs', 'vpxs_manual'];

export async function reconcileWizardPlatformTags(
    flagsById: Map<string, { auto: boolean; manual: boolean; fileFeatures?: string[] }>,
): Promise<void> {
    if (flagsById.size === 0) return;
    const { getDatabase } = await import('../database/database.js');
    const db = await getDatabase();

    const parseArray = (raw: string | null | undefined): string[] => {
        try {
            const parsed = JSON.parse(raw || '[]');
            return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
        } catch {
            return [];
        }
    };

    for (const [id, flags] of flagsById) {
        const row = await db.get(
            `SELECT platforms, features FROM global_games WHERE id = ?`,
            id,
        ) as { platforms: string | null; features: string | null } | undefined;
        if (!row) continue;

        // Platforms: drop any stale wizard id. The engine (`vpx`) is added by
        // the upsert above and is not a wizard tag, so it survives.
        const platforms = parseArray(row.platforms)
            .filter(p => !WIZARD_FEATURES.includes(p.trim().toLowerCase()));

        // Features: reconcile the pair, preserve the rest in place. With the
        // manifest's file facts in hand, those are replaced too.
        const features = parseArray(row.features)
            .filter(fv => !WIZARD_FEATURES.includes(fv.trim().toLowerCase()))
            .filter(fv => !flags.fileFeatures || !isWizardFileFeature(fv));
        if (flags.fileFeatures) features.push(...flags.fileFeatures.filter(fv => !WIZARD_FEATURES.includes(fv)));
        if (flags.auto) features.push('vpxs');
        if (flags.manual) features.push('vpxs_manual');

        await db.run(
            `UPDATE global_games SET platforms = ?, features = ? WHERE id = ?`,
            JSON.stringify([...new Set(platforms)]), JSON.stringify([...new Set(features)]), id,
        );
    }
}

/**
 * C10: the Wizard's own names for a catalogue game, written into
 * `global_games.aliases` (a JSON array of strings: the search-only column the
 * catalogue and admin searches and the room Game Library read; NOT
 * `dedup_aliases`, which is identity).
 *
 * LU ships some editions of a table as their own folder on the SAME VPS game
 * ("Getaway: Baby Driver Edition" is `vpx-getawaypup`), so they fold onto one
 * catalogue row and nothing is findable by the edition's name. `names` is every
 * listed folder's base name for the row; the ones that are not the row's own
 * name or display name become aliases. One row stays one row.
 *
 * Aliases are MERGED: another source's alias is never touched. `aliases` cannot
 * tell who wrote an entry, so what the Wizard wrote is read from
 * `wizard_table_slugs.name` (what the manifest called each folder at the last
 * sync). A name that was there for this VPS game and is no longer listed is
 * removed from the row's aliases; anything else stays. `previousNames` must be
 * read BEFORE the slug map is rewritten.
 */
export async function reconcileWizardAliases(
    namesByRow: ReadonlyMap<string, ReadonlySet<string>>,
    previousNamesByRow: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<{ rowsChanged: number }> {
    const db = await getDatabase();
    let rowsChanged = 0;
    for (const [id, listed] of namesByRow) {
        const row = await db.get<{ name: string; display_name: string | null; aliases: string | null }>(
            'SELECT name, display_name, aliases FROM global_games WHERE id = ?', id,
        );
        if (!row) continue;
        let stored: string[] = [];
        try {
            const parsed = JSON.parse(row.aliases || '[]');
            if (Array.isArray(parsed)) stored = parsed.filter((a): a is string => typeof a === 'string' && a.trim() !== '');
        } catch { /* an unreadable column is rebuilt from what the Wizard names */ }

        const own = new Set([row.name, row.display_name].filter((n): n is string => !!n).map(normalizeGameName));
        const listedKeys = new Set([...listed].map(normalizeGameName));
        const gone = new Set([...(previousNamesByRow.get(id) ?? [])]
            .map(normalizeGameName).filter(k => !listedKeys.has(k)));

        const next = stored.filter(a => !gone.has(normalizeGameName(a)));
        const have = new Set(next.map(normalizeGameName));
        for (const name of listed) {
            const key = normalizeGameName(name);
            if (!key || own.has(key) || have.has(key)) continue;
            next.push(name);
            have.add(key);
        }
        if (next.length === stored.length && next.every((a, i) => a === stored[i])) continue;
        await db.run('UPDATE global_games SET aliases = ? WHERE id = ?', JSON.stringify(next), id);
        rowsChanged++;
    }
    return { rowsChanged };
}

/**
 * C25: takes the Wizard's links off the VPS games it no longer lists. VPS used
 * to do this by replacing the whole list every night; it now leaves other
 * sources' links alone. The Wizard's own games keep theirs: that link is how an
 * old row is paired with its folder (`wizardFolderSlugs`).
 */
async function dropUnlistedWizardLinks(listedIds: ReadonlySet<string>): Promise<void> {
    const db = await getDatabase();
    const rows = await db.all<Array<{ id: string; table_download_urls: string | null; tutorial_urls: string | null }>>(
        `SELECT id, table_download_urls, tutorial_urls FROM global_games
          WHERE imported_from = 'vps' AND (table_download_urls LIKE '%"wizard"%' OR tutorial_urls LIKE '%"wizard"%')`,
    );
    const others = (json: string | null) => storeLinks(parseLinks(json).filter(x => linkSource(x) !== 'wizard'));
    for (const row of rows.filter(r => !listedIds.has(r.id))) {
        await db.run(
            'UPDATE global_games SET table_download_urls = ?, tutorial_urls = ? WHERE id = ?',
            others(row.table_download_urls), others(row.tutorial_urls), row.id,
        );
    }
}

/**
 * Builds feature tags from table metadata. `has_dmd` (a column of the old
 * README table) has no equivalent in the manifest and is no longer emitted.
 */
function buildFeatures(table: WizardTable): string[] {
    const features: string[] = ['wizard_auto'];
    if (table.hasBackglass) features.push('has_backglass');
    if (table.requiresRom) features.push('requires_rom');
    if (table.hasPuppack) features.push('has_puppack');
    if (table.fps !== null) features.push(`fps_${table.fps}`);
    return features;
}

/**
 * The launcher art the Table Manager shows for a table. `launcher.png` is a
 * REQUIRED file of every table folder (the repo's own validation enforces it),
 * so there is nothing to look up — the URL is a function of the slug.
 */
function wizardImageUrl(slug: string): string {
    return `${MANIFEST_RAW_BASE}/boxart/${slug}.webp`;
}

/**
 * The row's `external_url` — the table's page on the Table Manager catalog
 * site (v2.201.0, C12; it was the repo folder before). Also the key the
 * background image pass updates by (`updateBySourceUrl`).
 */
function wizardSourceUrl(slug: string): string {
    return `${CATALOG_BASE}${slug}`;
}

/** The table's folder in the repo — kept as the `wizard` download entry. */
function wizardRepoUrl(slug: string): string {
    return `${GITHUB_BASE}/tree/main/tables/${slug}`;
}

/**
 * Reads the current stable release's `release-meta.json`. Never throws: a
 * probe failure means "do the full sync", logged at WARN.
 */
async function fetchReleaseMeta(): Promise<ReleaseMeta | null> {
    try {
        const resp = await fetch(RELEASE_META_URL);
        if (!resp.ok) {
            logWarn(`Wizard Import: release-meta probe returned ${resp.status}; doing the full sync`);
            return null;
        }
        const body: unknown = await resp.json();
        return body && typeof body === 'object' ? (body as ReleaseMeta) : null;
    } catch (err) {
        logWarn(`Wizard Import: release-meta probe failed (${err}); doing the full sync`);
        return null;
    }
}

/**
 * One line for the sync log: how many tables are NEW on the Wizard since the
 * previous completed run, and how many changed upstream in that time, from the
 * discovery dates the manifest carries. Pure — tested directly.
 */
export function describeWizardChanges(tables: WizardTable[], sinceIso: string | null, version?: string): string {
    const rel = version ? `Table Manager ${version}, ` : '';
    const since = sinceIso ? Date.parse(sinceIso) : NaN;
    if (Number.isNaN(since)) {
        return `${rel}${tables.length} tables on the Wizard (first run — no "new since" baseline yet)`;
    }
    const after = (iso: string | null) => iso !== null && Date.parse(iso) > since;
    const fresh = tables.filter(t => after(t.firstAvailableAt));
    const changed = tables.filter(t => !after(t.firstAvailableAt) && after(t.updatedAt));
    const day = new Date(since).toISOString().slice(0, 10);
    const names = fresh.slice(0, 5).map(t => t.name).join(', ') + (fresh.length > 5 ? ', …' : '');
    const newPart = fresh.length === 0
        ? `no tables new on the Wizard since ${day}`
        : `${fresh.length} table${fresh.length === 1 ? '' : 's'} new on the Wizard since ${day} (${names})`;
    const changedPart = changed.length > 0 ? `; ${changed.length} updated upstream` : '';
    return `${rel}${newPart}${changedPart}`;
}

/**
 * Downloads a wizard image to local disk. Skips if already present. Returns the
 * relative DB path, or undefined on HTTP failure.
 */
async function downloadWizardImage(url: string, slug: string): Promise<string | undefined> {
    try {
        const dir = path.join(process.cwd(), 'data', 'catalogue-images', 'wizard');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        const ext = path.extname(url.split('?')[0] || '') || '.png';
        const safe = slug.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
        const filePath = path.join(dir, `${safe}${ext}`);
        const relPath = `data/catalogue-images/wizard/${safe}${ext}`;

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
 * v2.201.0 moved the art from launcher.png to the manifest branch's WebP, so
 * the PNG a folder downloaded before is dead weight (~1.2 MB) once the row
 * points at the WebP. But the art pass repoints only the row holding the
 * folder's catalog link: a README-era entry for the same folder is a separate
 * row still pointing at the PNG, and deleting it left 43 entries with a
 * broken picture (C24, v2.304.1). So the PNG goes only when no row names it.
 * Called after the caller has repointed its row. Never throws. Exported for tests.
 */
export async function removeStalePngIfUnused(slug: string, root: string = process.cwd()): Promise<void> {
    try {
        const safe = slug.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
        const stalePng = path.join(root, 'data', 'catalogue-images', 'wizard', `${safe}.png`);
        if (!fs.existsSync(stalePng)) return;
        const relPng = `data/catalogue-images/wizard/${safe}.png`;
        const db = await getDatabase();
        const user = await db.get(
            `SELECT 1 FROM global_games WHERE local_image_path = ? OR wheel_image_path = ? LIMIT 1`,
            relPng, relPng,
        );
        if (user) return;
        fs.unlinkSync(stalePng);
    } catch (err) {
        logWarn(`Wizard image cleanup: could not check/remove the old PNG for "${slug}": ${err}`);
    }
}

/**
 * Background image download pass for wizard tables. Mirrors the VPS importer's
 * pattern — runs after the metadata import returns so API responses stay fast.
 */
async function downloadWizardImagesInBackground(tables: WizardTable[]): Promise<void> {
    const CONCURRENCY = 8;
    let processed = 0;
    let successes = 0;

    const tasks = tables.map(t => async () => {
        try {
            const url = wizardImageUrl(t.slug);
            const localPath = await downloadWizardImage(url, t.slug);
            if (!localPath) return;
            await GlobalGameService.updateBySourceUrl(
                wizardSourceUrl(t.slug),
                { image_url: url, local_image_path: localPath }
            );
            if (!localPath.endsWith('.png')) await removeStalePngIfUnused(t.slug);
            successes++;
        } catch (err) {
            logError(`Wizard image download failed for "${t.name}":`, err);
        } finally {
            processed++;
            if (processed % 100 === 0) {
                logInfo(`Wizard image downloads: ${processed}/${tables.length} processed (${successes} successful)`);
            }
        }
    });

    const running: Set<Promise<void>> = new Set();
    for (const task of tasks) {
        const p = task().then(() => { running.delete(p); });
        running.add(p);
        if (running.size >= CONCURRENCY) {
            await Promise.race(running);
        }
    }
    await Promise.all(running);

    logInfo(`Wizard image downloads: complete — ${processed} processed, ${successes} successful.`);
}

/**
 * Strips a community team-attribution prefix from a manufacturer string when
 * the underlying value is just "Original" or "MOD". The upstream data writes
 * things like "VPW Original" or "VPDB MOD" to credit the team that built the
 * digital recreation, but VPS stores the same machine with manufacturer=
 * "Original" / "MOD". The mismatch was preventing dedup from collapsing vpx +
 * vpxs_manual variants of the same game.
 *
 * Restricts to short all-caps initialisms (2-5 chars) followed by Original or
 * MOD so real manufacturer names like "Williams" or "Stern" are untouched.
 */
function stripTeamPrefix(mfg: string | undefined): string | undefined {
    if (!mfg) return mfg;
    const m = mfg.trim().match(/^[A-Z]{2,5}\s+(Original|MOD)$/i);
    return m ? m[1] : mfg;
}

/**
 * Parses manufacturer and year from a name like "Table Name (Manufacturer Year)".
 * The manifest carries `manufacturer` / `year` as their own fields, so this is
 * only the fallback for an entry that lacks them.
 */
function parseNameParts(name: string): { baseName: string; manufacturer?: string; year?: number } {
    const match = name.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
    if (!match?.[1] || !match[2]) return { baseName: name };

    const baseName = match[1].trim();
    const parens = match[2];

    // Try to extract year (4 digits)
    const yearMatch = parens.match(/(\d{4})/);
    const year = yearMatch?.[1] ? parseInt(yearMatch[1], 10) : undefined;

    // Everything else is manufacturer
    const rawMfg = parens.replace(/\d{4}/, '').replace(/,\s*$/, '').replace(/^\s*,/, '').trim() || undefined;
    const manufacturer = stripTeamPrefix(rawMfg);

    return { baseName, manufacturer, year };
}

const nonEmptyString = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
const truthy = (v: unknown): boolean => v === true || nonEmptyString(v) !== undefined;
/** An ISO-8601 timestamp the manifest stamped, or null — never a guess. */
const isoOrNull = (v: unknown): string | null => {
    const s = nonEmptyString(v);
    return s && !Number.isNaN(Date.parse(s)) ? s : null;
};
const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,20}$/;
const tutorialOf = (e: WizardManifestEntry): WizardTable['tutorial'] => {
    const id = nonEmptyString(e.tutorialYouTubeID);
    if (!id || !YOUTUBE_ID.test(id)) return undefined;
    const title = nonEmptyString(e.tutorialTitle);
    return { ...(title ? { title } : {}), youtubeId: id, url: `https://www.youtube.com/watch?v=${id}` };
};

/**
 * Turns the manifest object (`{ "<slug>": { ...entry } }`) into the importer's
 * flat table list. Pure, so a test can feed it a fixture.
 *
 *  - an entry with no string `name` is skipped (and counted by the caller);
 *  - `enabled: false` is skipped — the Table Manager hides it, so a tournament
 *    must not be able to require it either;
 *  - `manufacturer` / `year` prefer the entry's own fields and fall back to the
 *    "(Manufacturer Year)" parenthetical of the name; the team-prefix strip
 *    applies either way.
 */
export function parseWizardManifest(raw: unknown): { tables: WizardTable[]; skippedNoName: number; disabled: number } {
    const tables: WizardTable[] = [];
    let skippedNoName = 0;
    let disabled = 0;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { tables, skippedNoName, disabled };
    }
    for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') { skippedNoName++; continue; }
        const e = value as WizardManifestEntry;
        const fullName = nonEmptyString(e.name);
        if (!fullName) { skippedNoName++; continue; }
        if (e.enabled === false) { disabled++; continue; }

        const parsed = parseNameParts(fullName);
        const manufacturer = stripTeamPrefix(nonEmptyString(e.manufacturer)) ?? parsed.manufacturer;
        const year = typeof e.year === 'number' && Number.isInteger(e.year) ? e.year : parsed.year;
        const fps = typeof e.fps === 'number' && Number.isFinite(e.fps) ? Math.round(e.fps) : null;
        const players = typeof e.players === 'number' && Number.isInteger(e.players) && e.players > 0 ? e.players : undefined;

        tables.push({
            slug,
            name: parsed.baseName,
            manufacturer,
            year,
            vpsId: nonEmptyString(e.vpsdbId) ?? null,
            subtype: nonEmptyString(e.type),
            players,
            fps,
            hasBackglass: truthy(e.backglassVpsId) || truthy(e.backglassFileUrl) || e.backglassBundled === true,
            requiresRom: truthy(e.romVpsId) || truthy(e.romFileUrl) || e.romBundled === true,
            hasPuppack: truthy(e.pupVpsId) || truthy(e.pupFileUrl) || e.pupRequired === true || e.pupBundled === true,
            firstAvailableAt: isoOrNull(e.firstAvailableAt),
            updatedAt: isoOrNull(e.updatedAt),
            tutorial: tutorialOf(e),
        });
    }
    return { tables, skippedNoName, disabled };
}

export class WizardImportService {
    /** Exposed for tests. */
    static readonly MANIFEST_URL = MANIFEST_URL;
    static readonly RELEASE_META_URL = RELEASE_META_URL;

    /**
     * Fetches the Legends Unchained Table Manager manifest and imports every
     * enabled table into the global catalogue.
     */
    static async importFromWizard(options: { skipIfUnchanged?: boolean } = {}): Promise<{
        imported: number;
        updated: number;
        skipped: number;
        total: number;
        wizardCount: number;
        manualCount: number;
        /** True when the release-meta probe matched the last success and nothing was fetched. */
        unchanged?: boolean;
    }> {
        const syncLogId = await SyncLogService.start('wizard');
        const errors: string[] = [];

        try {
            // The previous completed run: the baseline for "new on the Wizard
            // since" and the checksum the release-meta probe compares against.
            const previous = (await SyncLogService.getBySource('wizard', 20))
                .find(l => l.id !== syncLogId && l.completed_at && (l.status === 'success' || l.status === 'partial'));

            let meta: ReleaseMeta | null = null;
            if (options.skipIfUnchanged) {
                meta = await fetchReleaseMeta();
                const checksum = nonEmptyString(meta?.manifestChecksum);
                // W110 — an EMPTY slug map is never "unchanged": the first
                // nightly after migration 218 must fetch the manifest and
                // fill it, or cabinet slugs would resolve nothing until LU
                // next shipped a release.
                if (checksum && previous?.source_version && checksum === previous.source_version
                    && await GlobalGameSlugService.count() > 0) {
                    const version = nonEmptyString(meta?.version);
                    const summary = `Unchanged since Table Manager ${version ?? 'release'} — release-meta probe, manifest not fetched`;
                    logInfo(`Wizard Import: ${summary}`);
                    await SyncLogService.complete(syncLogId, {
                        status: 'success',
                        records_fetched: typeof meta?.tableCount === 'number' ? meta.tableCount : undefined,
                        summary,
                        source_version: checksum,
                    });
                    return { imported: 0, updated: 0, skipped: 0, total: 0, wizardCount: 0, manualCount: 0, unchanged: true };
                }
            }

            logInfo('Wizard Import: fetching Table Manager manifest from GitHub...');
            const resp = await fetch(MANIFEST_URL);
            if (!resp.ok) throw new Error(`GitHub returned ${resp.status}`);
            const text = await resp.text();
            // The same bytes the release asset carries, so this MD5 is what
            // release-meta.json's `manifestChecksum` will say next time.
            const manifestMd5 = createHash('md5').update(text, 'utf8').digest('hex');
            const raw: unknown = JSON.parse(text);

            const { tables, skippedNoName, disabled } = parseWizardManifest(raw);
            logInfo(
                `Wizard Import: manifest lists ${tables.length} enabled table(s)` +
                (disabled > 0 ? `, ${disabled} disabled` : '') +
                (skippedNoName > 0 ? `, ${skippedNoName} unnamed` : ''),
            );

            if (tables.length === 0) {
                throw new Error('No tables found in manifest — format may have changed');
            }

            const withoutVps = tables.filter(t => !t.vpsId);
            if (withoutVps.length > 0) {
                logWarn(`Wizard Import: ${withoutVps.length} table(s) carry no VPS id and match by name only: ${withoutVps.map(t => t.slug).join(', ')}`);
            }

            // ADR 0016 catalogue phase §5: the ENGINE is `vpx` — a standalone
            // build is a port of a VPX table with identical physics, so the
            // scores are comparable and the install method is not a property
            // of a score. "Installs through the Table Manager" is the `vpxs`
            // availability feature. (The upsert folds `vpxs` to exactly this
            // anyway; emitting it directly keeps the importer's intent
            // readable, and the reconcile pass below is what handles REMOVAL,
            // which a union merge can never do.)
            let inserted = 0;
            let updated = 0;
            let skipped = 0;
            const touchedIds = new Map<string, { auto: boolean; manual: boolean; fileFeatures: string[] }>();
            // C10: every listed folder name per catalogue row (VPS-keyed folders only).
            const namesByRow = new Map<string, Set<string>>();
            const vpsByRow = new Map<string, string>();

            for (const table of tables) {
                try {
                    // One VPS game can ship as several folders (stock + mod): each
                    // write names them all, because it replaces the Wizard's links.
                    const folders = table.vpsId ? tables.filter(t => t.vpsId === table.vpsId) : [table];
                    const sourceUrl = wizardSourceUrl(table.slug);
                    const input: GlobalGameInput = {
                        name: table.name,
                        manufacturer: table.manufacturer,
                        year: table.year,
                        type: 'pinball',
                        subtype: table.subtype,
                        players: table.players,
                        platforms: ['vpx'],
                        features: [...buildFeatures(table), 'vpxs'],
                        vps_id: table.vpsId,
                        image_url: wizardImageUrl(table.slug),
                        external_url: sourceUrl,
                        // v2.12.0: also emit the GitHub tree URL as a structured
                        // download entry so the wizard's source link survives a
                        // merge onto a row that already has its own
                        // `external_url` (e.g. the VPS database link) — and,
                        // since v2.199.0 (C9), a later cross-source sync too.
                        table_download_urls: folders.map(t => ({ format: 'wizard', url: wizardRepoUrl(t.slug) })),
                        // C11: the author-linked VPS tutorial. Sent when there is
                        // none too, so one the author took off goes (C25).
                        tutorial_urls: folders.flatMap(t => t.tutorial ?? [])
                            .filter((t, i, all) => all.findIndex(o => o.youtubeId === t.youtubeId) === i),
                        imported_from: 'wizard',
                        // C19: the maker and year label this FOLDER ("Attack
                        // from Mars LE, JP's" says Chicago Gaming Company 2017
                        // on the Bally 1995 VPS game), so they only fill blanks.
                        maker_year_fill_only: true,
                    };

                    const result = await GlobalGameService.upsert(input);
                    if (result.action === 'inserted') inserted++;
                    else if (result.action === 'updated') updated++;
                    else skipped++;
                    if (table.vpsId) {
                        const names = namesByRow.get(result.id) ?? new Set<string>();
                        for (const f of folders) names.add(f.name);
                        namesByRow.set(result.id, names);
                        vpsByRow.set(result.id, table.vpsId);
                    }
                    // One VPS game can ship as several folders (stock + mod):
                    // the row carries the union of their file facts.
                    const prior = touchedIds.get(result.id)?.fileFeatures ?? [];
                    touchedIds.set(result.id, {
                        auto: true,
                        manual: false,
                        fileFeatures: [...new Set([...prior, ...buildFeatures(table)])],
                    });
                } catch (err) {
                    const msg = `Failed to import Wizard table "${table.name}" (${table.slug}): ${err}`;
                    logError(msg);
                    errors.push(msg);
                    skipped++;
                }
            }

            // W110 — the install folder -> VPS game map the witness ingest
            // resolves a cabinet play's `slug` through. Its own step: a
            // failure here is reported (partial) but never undoes the
            // catalogue pass above.
            // C10: the Wizard's variant names become search aliases. Reads the
            // slug map's PREVIOUS names first, so it must run before the map is
            // rewritten below. Its own step, like the map: a failure is
            // reported (partial) and never undoes the catalogue pass.
            try {
                const db = await getDatabase();
                const prior = await db.all<Array<{ vps_id: string; name: string | null }>>(
                    'SELECT vps_id, name FROM wizard_table_slugs WHERE name IS NOT NULL',
                );
                const previousNamesByRow = new Map<string, Set<string>>();
                for (const [rowId, vpsId] of vpsByRow) {
                    previousNamesByRow.set(rowId, new Set(prior.filter(p => p.vps_id === vpsId).map(p => p.name as string)));
                }
                const aliases = await reconcileWizardAliases(namesByRow, previousNamesByRow);
                if (aliases.rowsChanged > 0) logInfo(`Wizard Import: ${aliases.rowsChanged} game(s) got or lost Wizard edition names as search aliases`);
            } catch (err) {
                const msg = `Failed to write the Wizard edition names: ${err}`;
                logError(msg);
                errors.push(msg);
            }

            try {
                const slugs = await GlobalGameSlugService.storeFromManifest(tables);
                // C23.3.2: each folder is the Wizard's record of its VPS game's row.
                const folderRecords = await CatalogueRecordService.placeWizardFolders(await getDatabase());
                if (folderRecords.placed > 0) logInfo(`Wizard Import: ${folderRecords.placed} install folder record(s) filed`);
                logInfo(
                    `Wizard Import: slug map — ${slugs.stored} folder(s) stored` +
                    (slugs.removed > 0 ? `, ${slugs.removed} removed (no VPS id)` : ''),
                );
            } catch (err) {
                const msg = `Failed to store the Wizard slug map: ${err}`;
                logError(msg);
                errors.push(msg);
            }

            // Reconcile wizard tags: strip stale `vpxs` / `vpxs_manual` from
            // each touched row (both columns), add back `vpxs`. Other tags are
            // left alone.
            await reconcileWizardPlatformTags(touchedIds);
            // A table that failed above is still listed: try again next time.
            if (errors.length === 0) await dropUnlistedWizardLinks(new Set(touchedIds.keys()));

            logInfo(`Wizard Import: metadata pass complete. Starting background image downloads...`);

            // Background image download pass — same non-blocking pattern as VPS.
            void trackBackground(downloadWizardImagesInBackground(tables));

            logInfo(`Wizard Import: global catalogue — inserted ${inserted}, updated ${updated}, skipped ${skipped}`);

            // "N new on the Wizard since the last run" — what the admin
            // actually asked the counts for. `records_imported` is new
            // CATALOGUE rows, which a Wizard table that VPS already holds
            // never is (it is a step-1 update), so that number reads 0 or 1
            // on a night six tables shipped.
            const summary = describeWizardChanges(tables, previous?.started_at ?? null, nonEmptyString(meta?.version));
            logInfo(`Wizard Import: ${summary}`);

            await SyncLogService.complete(syncLogId, {
                status: errors.length > 0 ? 'partial' : 'success',
                records_imported: inserted,
                records_updated: updated,
                records_skipped: skipped,
                records_fetched: tables.length,
                errors: errors.length > 0 ? errors : undefined,
                summary,
                source_version: manifestMd5,
            });

            return {
                imported: inserted,
                updated,
                skipped,
                total: tables.length,
                wizardCount: tables.length,
                manualCount: 0,
            };
        } catch (err) {
            logError('Wizard Import failed:', err);
            await SyncLogService.complete(syncLogId, {
                status: 'error',
                errors: [String(err)],
            });
            throw err;
        }
    }
}
