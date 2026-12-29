import { withFormerName } from '../utils/catalogueNameSql.js';
import crypto from 'crypto';
import type { Database } from 'sqlite';
import { getDatabase } from '../database/database.js';
import { normalizeGameName, trimCatalogueName } from '../utils/catalogueUtils.js';
import { catalogueMatchTokens } from '../utils/platformRules.js';
import { foldCataloguePlatforms } from '../utils/scoreProvenance.js';
import { nameRankSqlCase, nameRankSqlParams } from '../utils/searchRank.js';
import { isReadmeEraWizardRow, isRetiredWizardExternalUrl, readmeEraFeatureCarry } from '../utils/wizardLegacy.js';
import { MANUAL_SOURCE } from '../utils/catalogueSource.js';
import { ARTWORK_NOT_EDITED_SQL, editedFields, releaseFields, type ReleasableField } from '../utils/catalogueEdits.js';
import { modeForCatalogueType } from '../utils/catalogueType.js';
import { settleRoomRatings } from '../utils/ratingTarget.js';
import { featureTokensFor } from '../utils/availabilityFacts.js';
import { addLinks, labelLinks, parseLinks, replaceLinks, type CatalogueLink } from '../utils/catalogueLinks.js';
import { CatalogueRecordService, recordKeysOf, type SourceRecordKey } from './CatalogueRecordService.js';
import { CatalogueReviewService, startsProvisional } from './CatalogueReviewService.js';

/**
 * Fold an inbound catalogue payload so `platforms` is an ENGINE list and
 * availability facts land in `features` (ADR 0016 catalogue phase §5).
 *
 * Applied at the ONE place every importer converges on, plus the admin PUT, so
 * migration 129's work cannot be undone by the next sync (hazard H-F) and a
 * stale client posting legacy ids upgrades rather than pollutes.
 *
 * Unrecognised tokens are KEPT on the engine axis. That is the VPS importer's
 * historical behaviour — an unmapped `tableFormat` becomes a verbatim
 * lower-cased platform id — and dropping it here would silently delete the only
 * record that a game exists in some format the taxonomy has not learnt yet.
 * (Migration 129 does drop them, deliberately and with logging; the asymmetry
 * is documented there. A one-time clean is a different act from permanently
 * refusing to record something.)
 *
 * Idempotent, because the fold is: re-folding an already-folded payload returns
 * the same engines and adds no features.
 */
function foldCatalogueInput<T extends { platforms?: string[]; features?: string[] }>(input: T): T {
    if (!input.platforms) return input;
    const fold = foldCataloguePlatforms(input.platforms);
    const platforms = [...fold.engines, ...fold.dropped];
    const features = [...new Set([
        ...(input.features ?? []).map(f => String(f).trim().toLowerCase()).filter(Boolean),
        ...fold.features,
    ])];
    return { ...input, platforms, features };
}
import { logInfo, logWarn, logError, logDebug } from '../utils/logger.js';

/**
 * Extracts the numeric IPDB machine ID from an IPDB URL.
 * Accepts both "http://" and "https://" schemes.
 * Returns null if the URL is missing or unparseable.
 */
export function extractIpdbMachineId(url: string | null | undefined): string | null {
    if (!url) return null;
    const match = url.match(/ipdb\.org\/machine\.cgi\?id=(\d+)/i);
    return match ? match[1]! : null;
}

/**
 * True when a manufacturer value is virtual-only or "Original", or is
 * missing entirely — the curated dedup discriminator from the 2026-07-02
 * prod dup review. A row with one of these manufacturers is a DIFFERENT
 * game from a real-manufacturer row that happens to share an IPDB link;
 * the link is a thematic reference, not an identity claim. Exported as the
 * single source of truth so the dedup guard, upsert's IPDB routing, and any
 * future audit/strip tooling all agree on the same predicate.
 */
/**
 * Manufacturer spellings that are the SAME company, for identity comparison.
 *
 * Deliberately narrow: misspellings and punctuation variants only, never two
 * companies that merely relate to each other. A wrong entry here silently
 * merges two different machines, so each one needs a reason.
 *
 *   zacarria — a typo in the VPXS Wizard README, so it arrives on every wizard
 *              sync and cannot be fixed at the source. Without this, the wizard
 *              row for Zaccaria's Time Machine re-forks from the correctly
 *              spelled row every time the importer runs. Harmless if upstream
 *              ever fixes it: the correct spelling maps to itself.
 *
 * Applied to identity comparison only. It never rewrites a stored value — the
 * row keeps whatever its source said.
 */
const MFG_SPELLING_ALIASES: Record<string, string> = {
    zacarria: 'zaccaria',
    zacaria: 'zaccaria',
};

/** Canonical form of a manufacturer for comparison. Never for storage. */
export function canonicalManufacturer(manufacturer: string | null | undefined): string {
    const m = (manufacturer || '').trim().toLowerCase();
    return MFG_SPELLING_ALIASES[m] ?? m;
}

export function isVirtualOnlyManufacturer(manufacturer: string | null | undefined): boolean {
    const mfg = (manufacturer || '').trim().toLowerCase();
    if (!mfg) return true;
    return mfg === 'zen studios' || mfg === 'original';
}

/**
 * A community (fan-made) table: VPS's maker "Original". Every such row on
 * production is a VPX / VP9 / Future Pinball table (1,294 of 1,294 on
 * 2026-11-30). A row that also holds an OPDB or AtGames id is a mix of
 * identities an admin has to untangle, so it is NOT treated as purely
 * home-made: refusing it would only fork another duplicate.
 */
export function isHomebrewRow(
    row: { manufacturer?: string | null; opdb_id?: string | null; atgames_id?: number | string | null },
): boolean {
    return (row.manufacturer || '').trim().toLowerCase() === 'original' && !row.opdb_id && !row.atgames_id;
}

/**
 * Whether a row names a maker, for the original-work guard in the dedup walk.
 * A maker the Steam import filled in (`fillDigitalMaker`) does not count: that
 * row is the digital table itself, not a machine, and AtGames often adds the
 * same table before its store says whose it is. Counting it would make that
 * AtGames table a second game.
 */
function claimsMaker(row: { manufacturer?: string | null; field_sources?: string | null }): boolean {
    if (!(row.manufacturer || '').trim()) return false;
    try {
        return (JSON.parse(row.field_sources || '{}') as Record<string, unknown> | null)?.manufacturer !== 'steam-pinball';
    } catch {
        return true;
    }
}

/** True when the row names a maker and it is not `onlyMaker` (`only_maker`). */
export function namesOtherMaker(row: { manufacturer?: string | null }, onlyMaker: string | null | undefined): boolean {
    const only = canonicalManufacturer(onlyMaker);
    const own = canonicalManufacturer(row.manufacturer);
    return !!only && !!own && own !== only;
}

/**
 * Translates a `source=...` admin filter into a SQL WHERE clause + params.
 * Mutates the passed arrays. The clause matches the row-level evidence
 * approach the FE display now uses (deriveSources): a row counts as "in
 * VPS" if it has vps_id, "in Wizard" if it has the wizard_auto/_manual
 * feature, etc., independently of where it was first imported. Shared by
 * `search` (with-query path) and `getAll` (no-query path) so both filter
 * the same way.
 */
function applySourceFilter(
    source: string | undefined,
    conditions: string[],
    params: unknown[],
): void {
    if (!source) return;
    switch (source) {
        case 'opdb':
            conditions.push('opdb_id IS NOT NULL');
            break;
        case 'vps':
            conditions.push('vps_id IS NOT NULL');
            break;
        case 'igdb':
            conditions.push('igdb_id IS NOT NULL');
            break;
        case 'wizard':
            conditions.push(`(features LIKE '%"wizard_auto"%' OR features LIKE '%"wizard_manual"%' OR imported_from = 'wizard')`);
            break;
        case 'atgames':
            // Evidence, not provenance — same rule the FE badge uses. The
            // default branch below (`imported_from = 'atgames'`) would return
            // only the rows this importer CREATED: on the first real run that
            // was 71 of 279, so filtering the catalogue by AtGames hid 208
            // rows that are demonstrably on the platform.
            conditions.push(`(atgames_id IS NOT NULL OR imported_from = 'atgames')`);
            break;
        case 'manual':
            // v2.13.0: tighten so the filter matches the FE display logic
            // (deriveSources). A row with NULL imported_from but a populated
            // vps_id / opdb_id / igdb_id / wizard feature shows VPS/OPDB/etc.
            // in the source column — it's not "manual," it's just untagged.
            // True manual rows have no external evidence.
            conditions.push(`
                (imported_from = 'manual' OR imported_from IS NULL)
                AND vps_id IS NULL
                AND opdb_id IS NULL
                AND igdb_id IS NULL
                AND atgames_id IS NULL
                AND features NOT LIKE '%"wizard_auto"%'
                AND features NOT LIKE '%"wizard_manual"%'
            `);
            break;
        default:
            conditions.push('imported_from = ?');
            params.push(source);
    }
}

export interface GlobalGame {
    id: string;
    name: string;
    /** C23.3.3: set while the game waits in the review queue; NULL = settled. */
    provisional_since?: string | null;
    display_name: string | null;
    manufacturer: string | null;
    year: number | null;
    type: string;
    subtype: string | null;
    platforms: string;
    themes: string;
    designers: string;
    players: number | null;
    image_url: string | null;
    local_image_path: string | null;
    wheel_image_path: string | null;
    opdb_id: string | null;
    vps_id: string | null;
    igdb_id: number | null;
    /** Search-only synonyms of unknown provenance (community acronyms and the
     *  like). NOT usable for identity — see `dedup_aliases`. */
    aliases: string | null;
    /** JSON array of alternate spellings this row answers to for DEDUP.
     *  Written only by `merge`, so every entry means "an admin decided these
     *  two rows are the same game". Read by `findByAlias`. */
    dedup_aliases: string | null;
    /** RetroAchievements game id (RA on-demand import). Joins the step-1
     *  external-id set below. Partial-UNIQUE indexed; migration 133. */
    ra_id: number | null;
    /** AtGames game id, from their public catalogue feed. Joins the step-1
     *  external-id set below. Partial-UNIQUE indexed; migration 148. */
    atgames_id: number | null;
    /** Publishing studio of the digital table ('Zen Studios', 'Magic Pixel',
     *  'FarSight Studios', 'AtGames Originals'), from the AtGames store or, for
     *  Zaccaria Pinball, Steam (`fillDigitalMaker`). Distinct from
     *  `manufacturer` — FarSight publishes Gottlieb machines, Magic Pixel
     *  publishes Zaccaria, Zen publishes Williams. Migration 148. */
    studio: string | null;
    /** Classifier verdict at import time — a HINT for admin surfaces and the
     *  "not score-eligible" review flow, never an enforcement gate. */
    score_eligibility: string | null;
    /** How many RA boards the game had at import time (verdict evidence). */
    ra_leaderboard_count: number | null;
    /** Who triggered the RA import — players can, so a junk add needs an
     *  attributable actor. Nullable; every non-RA row has none. */
    ra_imported_by: string | null;
    ipdb_url: string | null;
    /** v2.x (catalogue-dedup-hardening): thematic IPDB reference for a
     *  virtual-only-manufacturer row (e.g. a Zen Studios or "Original" fan
     *  table referencing the real machine it's based on). Distinct from
     *  `ipdb_url`, which is reserved for identity-bearing links between
     *  real-manufacturer rows. See `isVirtualOnlyManufacturer`. */
    based_on_ipdb_url: string | null;
    external_url: string | null;
    table_authors: string;
    table_download_urls: string | null;
    tutorial_urls: string | null;
    rules_urls: string | null;
    description: string | null;
    source_rating: number | null;
    features: string;
    status: string;
    submitted_by: string | null;
    reviewed_by: string | null;
    global_leaderboard: number;
    imported_from: string | null;
    imported_at: string | null;
    source_updated_at: string | null;
    /** v2.12.0: JSON array of additional source names whose data has been
     *  folded onto this row via merge or cross-source upsert. */
    merged_from_sources: string | null;
    /** v2.25.0: per-field source stamp JSON ('{}' = legacy/unknown). */
    field_sources?: string | null;
    created_at: string;
}

export interface GlobalGameInput {
    name: string;
    display_name?: string | null;
    manufacturer?: string | null;
    year?: number | null;
    type?: string;
    subtype?: string | null;
    platforms?: string[];
    themes?: string[];
    designers?: string[];
    players?: number | null;
    image_url?: string | null;
    local_image_path?: string | null;
    wheel_image_path?: string | null;
    opdb_id?: string | null;
    vps_id?: string | null;
    igdb_id?: number | null;
    ra_id?: number | null;
    atgames_id?: number | null;
    /**
     * C23.3.2 (ADR 0053 decision 2): this source's own key for the game when it
     * has no id column (Steam: `steamRecordKey(appId, table)`). Filed in
     * `catalogue_records` beside the id columns above; it does not match yet.
     */
    source_record?: SourceRecordKey | null;
    /**
     * C20.2.1: `source_record` is the game's whole identity at its source (a
     * MAME parent set), so a row already holding ANOTHER record of that source
     * is another game, whatever its name, maker and year say.
     */
    record_is_identity?: boolean;
    studio?: string | null;
    /**
     * Alternate name to run the step-4 normalized-name walk against, when the
     * source's own name carries decoration the catalogue doesn't use.
     *
     * AtGames sells "Williams™ Pinball: FunHouse™" and "Africa (Natural
     * History)"; the catalogue holds "Funhouse" and "Africa". `normalizeGameName`
     * strips edition suffixes and manufacturer parentheticals but knows nothing
     * about a brand prefix or a series label, so those names matched nothing and
     * inserted duplicates — 82 of them on the first production sync.
     *
     * The row is still STORED under `name`. This only widens what step 4 looks
     * up, so it can never change the row's identity, only which existing row it
     * recognises.
     */
    dedup_name?: string | null;
    /**
     * True when this input is an ORIGINAL digital table rather than a
     * recreation of a physical machine. Such a row must never merge onto a
     * real-manufacturer row.
     *
     * Two production incidents, both caught by the owner: AtGames' own
     * "Teenage Mutant Ninja Turtles" (an AtGames original) landed on the Data
     * East 1991 machine, and "Space Invaders (Pinball)" would have landed on
     * Bally's 1980 machine. AtGames also marks this distinction in its own
     * naming — "(Pinball)" separates its pinball TABLE from its emulated
     * arcade ROM of the same licence, which are different games on different
     * engines.
     */
    original_work?: boolean;
    /**
     * True when this input is a table sold by a publisher (the Steam importer).
     * It may land on a real machine (Zen's Williams ports do), but never on a
     * fan-made table that shares its name (`isHomebrewRow`): Zen's "Knight
     * Rider" is not the VPX "Knight Rider" (Original, 2021).
     */
    commercial_release?: boolean;
    /**
     * The maker, from a store that can only mean this one (Zaccaria Pinball).
     * It is never stored and never widens a match; it only refuses a
     * same-named row that names ANOTHER maker (`namesOtherMaker`): Magic
     * Pixel's Zaccaria "Supersonic" is not Bally's. Do not send a store's
     * "Williams" or "Gottlieb": those packs hold Bally and Alvin G. machines.
     */
    only_maker?: string | null;
    score_eligibility?: string | null;
    ra_leaderboard_count?: number | null;
    ra_imported_by?: string | null;
    ipdb_url?: string | null;
    based_on_ipdb_url?: string | null;
    external_url?: string | null;
    table_authors?: string[];
    table_download_urls?: Array<{ format: string; url: string; version?: string }>;
    tutorial_urls?: Array<{ title?: string; youtubeId?: string; url?: string }>;
    rules_urls?: Array<{ url: string; version?: string }>;
    description?: string | null;
    source_rating?: number | null;
    features?: string[];
    status?: string;
    submitted_by?: string | null;
    reviewed_by?: string | null;
    global_leaderboard?: boolean;
    /**
     * The import (or `manual`, a person) that owns the row (C23.2, ADR 0053
     * decision 4): required on every write. An insert records it; an update
     * uses it to decide who may replace link lists. Labels:
     * `CATALOGUE_IMPORT_SOURCES` + `MANUAL_SOURCE` (src/utils/catalogueSource.ts).
     */
    imported_from: string;
    source_updated_at?: string | null;
    /**
     * C19 (v2.258.0) — this source's `manufacturer` / `year` only fill a blank
     * on an existing row; they never replace a value. The Wizard sets it: its
     * maker and year label one install FOLDER, and LU ships some VPS games as
     * several folders labelled differently (JP's Attack from Mars and its "LE"
     * folder, Chicago Gaming Company 2017, both on the Bally 1995 VPS game).
     * Supplied-wins let the last folder relabel the game every night. The
     * values still drive the dedup walk and an INSERT.
     */
    maker_year_fill_only?: boolean;
    /**
     * True when this source only fills blanks on a row that already exists
     * (OPDB). Platforms, features and links still add up, never replace; every
     * single value in `FILL_ONLY_FIELDS`, the source's own id included, is
     * kept if the row has one. VPS runs earlier the same night and owns those
     * values, so anything else swaps them back and forth every night. The
     * caller's values still drive the dedup walk and an INSERT.
     */
    fill_only?: boolean;
}

const FILL_ONLY_FIELDS = [
    'manufacturer', 'year', 'subtype', 'players', 'opdb_id', 'ipdb_url', 'based_on_ipdb_url', 'description',
] as const;

/** `input` without the single values `existing` already holds. See `fill_only`. */
function blanksOnly(input: GlobalGameInput, existing: GlobalGame): GlobalGameInput {
    const out: GlobalGameInput = { ...input };
    for (const field of FILL_ONLY_FIELDS) {
        const held = existing[field];
        if (held != null && held !== '') out[field] = null;
    }
    // Platforms that add nothing are left out, so their source stamp stays put.
    const platforms: string[] = JSON.parse(existing.platforms || '[]');
    if (input.platforms?.every(p => platforms.includes(p))) out.platforms = [];
    // Art is one picture across three columns: any of them means it has art.
    if (existing.image_url || existing.local_image_path || existing.wheel_image_path) {
        out.image_url = null;
        out.local_image_path = null;
        out.wheel_image_path = null;
    }
    return out;
}

/**
 * Report-a-problem (v2.25.0) — per-field source stamping.
 *
 * `global_games.field_sources` is a JSON object mapping report-relevant field
 * keys to the source label that last wrote them ('vps' | 'opdb' | 'igdb' |
 * 'wizard' | ... | 'manual'). Stamped at the upsert/update chokepoints going
 * forward; legacy rows carry '{}' (= unknown). Used by the admin feedback
 * queue to answer "is this field ours to fix or upstream's?" (ADR 0014).
 */
const STAMPABLE_SCALARS = ['display_name', 'manufacturer', 'year', 'subtype', 'players', 'description'] as const;
const STAMPABLE_ARRAYS = ['platforms', 'themes', 'designers'] as const;
const ARTWORK_KEYS = ['image_url', 'local_image_path', 'wheel_image_path'] as const;

/**
 * Merge new stamps into an existing field_sources JSON. `presenceBased`
 * matches GlobalGameService.update's `'key' in fields` write semantics
 * (an explicit null = deliberate clear, still a manual write); the default
 * non-null semantics match upsert's COALESCE writes (null = "didn't supply").
 */
function stampFieldSources(
    existingJson: string | null | undefined,
    input: Partial<GlobalGameInput>,
    opts: { isInsert?: boolean; sourceLabel?: string | null; presenceBased?: boolean },
): string {
    let out: Record<string, string>;
    try {
        const parsed = JSON.parse(existingJson || '{}');
        out = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        out = {};
    }
    const src = opts.sourceLabel || 'manual';
    const wrote = (key: string): boolean => opts.presenceBased
        ? key in input
        : (input as Record<string, unknown>)[key] != null;
    if (opts.isInsert) {
        out['name'] = src;
        out['type'] = src;
    } else if (opts.presenceBased) {
        for (const k of ['name', 'type'] as const) if (k in input) out[k] = src;
    }
    for (const k of STAMPABLE_SCALARS) if (wrote(k)) out[k] = src;
    for (const k of STAMPABLE_ARRAYS) {
        const v = (input as Record<string, unknown>)[k];
        if (opts.presenceBased ? k in input : Array.isArray(v) && (v as unknown[]).length > 0) out[k] = src;
    }
    if (ARTWORK_KEYS.some(k => opts.presenceBased ? k in input : (input as Record<string, unknown>)[k] != null)) {
        out['artwork'] = src;
    }
    return JSON.stringify(out);
}

/** A dedup lookup (read-only): a game's identity fields, no source needed. */
export type CandidateQuery = Omit<GlobalGameInput, 'imported_from'> & { imported_from?: string };

/**
 * C23.2 (ADR 0053 decision 4): `field_sources` for a row inserted outside
 * `upsert` (a room's pending proposal, the CSV import), so every row says who
 * wrote each field, as an `upsert` insert does.
 */
export function fieldSourcesForInsert(input: Partial<GlobalGameInput>, source: string): string {
    return stampFieldSources('{}', input, { isInsert: true, sourceLabel: source });
}

export class GlobalGameService {
    /**
     * Returns a single game by ID.
     */
    static async getById(id: string): Promise<GlobalGame | undefined> {
        const db = await getDatabase();
        return db.get('SELECT * FROM global_games WHERE id = ?', id);
    }

    /**
     * C10: the names LU's Table Manager gives this game's other folders (its
     * editions), for "also on the Wizard as ...". The `aliases` column is
     * search-only and cannot say who wrote an entry, so an alias counts only
     * when `wizard_table_slugs` holds it as a folder name of the row's VPS game.
     */
    static async attachWizardAliases<T extends { vps_id: string | null; aliases: string | null }>(
        rows: T[],
    ): Promise<Array<T & { wizard_aliases: string[] }>> {
        const wanted = rows.filter(r => r.vps_id && r.aliases && r.aliases !== '[]');
        const byVps = new Map<string, Set<string>>();
        if (wanted.length > 0) {
            const db = await getDatabase();
            const ids = [...new Set(wanted.map(r => r.vps_id as string))];
            for (let i = 0; i < ids.length; i += 500) {
                const chunk = ids.slice(i, i + 500);
                const found = await db.all<Array<{ vps_id: string; name: string | null }>>(
                    `SELECT vps_id, name FROM wizard_table_slugs WHERE name IS NOT NULL AND vps_id IN (${chunk.map(() => '?').join(',')})`,
                    ...chunk,
                );
                for (const f of found) {
                    const set = byVps.get(f.vps_id) ?? new Set<string>();
                    set.add(normalizeGameName(f.name as string));
                    byVps.set(f.vps_id, set);
                }
            }
        }
        return rows.map(r => {
            const names = r.vps_id ? byVps.get(r.vps_id) : undefined;
            let list: string[] = [];
            if (names) {
                try {
                    const parsed = JSON.parse(r.aliases || '[]');
                    if (Array.isArray(parsed)) {
                        list = parsed.filter((a): a is string => typeof a === 'string' && names.has(normalizeGameName(a)));
                    }
                } catch { /* unreadable aliases show nothing */ }
            }
            return { ...r, wizard_aliases: list };
        });
    }

    /**
     * Finds a game by external ID (opdb_id, vps_id, igdb_id, ra_id, or atgames_id).
     */
    static async findByExternalId(source: 'opdb' | 'vps' | 'igdb' | 'ra' | 'atgames', externalId: string | number): Promise<GlobalGame | undefined> {
        const db = await getDatabase();
        const col = source === 'opdb' ? 'opdb_id'
            : source === 'vps' ? 'vps_id'
            : source === 'igdb' ? 'igdb_id'
            : source === 'ra' ? 'ra_id'
            : 'atgames_id';
        return db.get(`SELECT * FROM global_games WHERE ${col} = ?`, externalId);
    }

    /**
     * Finds games by normalized name match (for dedup flagging).
     *
     * v2.4.12: dropped the SQL `LIKE '%firstword%'` prefilter. It was
     * fragile — for inputs like "Gilligan's Island" the normalizer strips
     * apostrophes so the first-word fragment becomes "gilligans", but the
     * stored name retains the apostrophe ("Gilligan's Island"), and SQL
     * LIKE can't match across that gap. Catalogue rows with apostrophes,
     * periods, commas, or accented characters were invisible to upsert's
     * step-4 dedup and fell through to INSERT → UNIQUE collisions.
     *
     * igdb-import-hardening (2026-08): the v2.4.12 note also claimed the
     * resulting full scan was "negligible for admin-triggered catalogue
     * imports." That held for a 5k-row catalogue and a few hundred incoming
     * games; it does not hold for a bulk import, where `upsert` calls this
     * once per row and turns a run of N games into N full-table `SELECT *`
     * scans. The IGDB bulk seed is the case that proved it — it never
     * finished a single run.
     *
     * `normalizeGameName` is a pure function of the name string, so the key
     * is now persisted in `global_games.normalized_name` (migration 130) and
     * indexed. Matching is unchanged — same normalizer, same equality — but
     * the candidate set arrives via an index seek instead of a scan.
     *
     * The NULL branch is the correctness guarantee, not a fallback for
     * convenience: rows written before migration 130, and any raw INSERT
     * that bypasses this service (the two room-proposal routes in rooms.ts,
     * test fixtures), can still have no stored key. Those rows are scanned
     * and normalized exactly as before, so this method's RESULT never
     * depends on the backfill having reached a given row — only its speed
     * does. After the backfill the NULL set is empty and the scan costs one
     * indexed lookup returning nothing.
     */
    static async findByNormalizedName(name: string): Promise<GlobalGame[]> {
        const db = await getDatabase();
        const normalized = normalizeGameName(name);
        if (!normalized) return [];

        const indexed = await db.all<GlobalGame[]>(
            `SELECT * FROM global_games WHERE normalized_name = ?`,
            normalized,
        );

        const unkeyed = await db.all<GlobalGame[]>(
            `SELECT * FROM global_games WHERE normalized_name IS NULL`,
        );
        if (unkeyed.length === 0) return indexed;

        return [
            ...indexed,
            ...unkeyed.filter((g: GlobalGame) => normalizeGameName(g.name) === normalized),
        ];
    }

    /**
     * Rows whose `aliases` array contains a value that normalizes to `name`.
     *
     * Catalogue sources disagree about spelling in ways `normalizeGameName`
     * cannot bridge: it strips punctuation and leading articles and folds
     * edition suffixes, but it does NOT collapse internal spaces or hyphens.
     * So AtGames' "JunkYard" never meets VPS's "Junk Yard", "TX Sector" never
     * meets "TX-Sector", and "Blackbelt" never meets "Black Belt" — each pair
     * is one physical machine that arrived as two catalogue rows
     * (owner-reported, 2026-08-16). An alias is how a row says "I am also
     * known as this", so the next import under the other spelling lands on it
     * instead of forking again.
     *
     * READS `dedup_aliases`, NOT `aliases`. A dry run against production
     * proved that distinction is load-bearing: `aliases` is a search/synonym
     * field of unknown provenance holding community acronyms, and several are
     * attached to the WRONG row — "TZ" sits on "Tropical EM+" while Twilight
     * Zone exists separately, "WCS" on "Wood's Queen 2019" while World Cup
     * Soccer exists separately, "WH2O" on "Whirlwind" while White Water exists
     * separately. Reading that column here would have routed imports onto
     * unrelated machines — the exact failure this change exists to prevent.
     *
     * `dedup_aliases` is written only by `merge` and by an admin rename
     * (`update`), so every entry carries a provenance: an admin decided that
     * name is this game.
     */
    static async findByAlias(name: string): Promise<GlobalGame[]> {
        const db = await getDatabase();
        const normalized = normalizeGameName(name);
        if (!normalized) return [];

        // No SQL JSON search: `aliases` is a JSON string column with no index,
        // and each entry needs `normalizeGameName` applied — which SQLite
        // cannot do. So the scan happens in JS.
        //
        // Two columns, not `SELECT *`. This runs once per import row whose
        // name matched nothing, which during a bulk VPS/IGDB pull is most of
        // them — thousands of times per run. Pulling the full 40-column row
        // (description included) for ~2,500 alias-carrying rows each time is
        // the difference between a few seconds and a few minutes. Hits are
        // rare, so fetch the whole row only for those.
        const candidates = await db.all<Array<{ id: string; dedup_aliases: string | null }>>(
            `SELECT id, dedup_aliases FROM global_games WHERE dedup_aliases IS NOT NULL AND dedup_aliases NOT IN ('', '[]')`,
        );

        const hitIds = candidates.filter(c => {
            let parsed: unknown;
            try {
                parsed = JSON.parse(c.dedup_aliases || '[]');
            } catch {
                return false;
            }
            if (!Array.isArray(parsed)) return false;
            return parsed.some(a => typeof a === 'string' && normalizeGameName(a) === normalized);
        }).map(c => c.id);

        if (hitIds.length === 0) return [];

        const placeholders = hitIds.map(() => '?').join(', ');
        return db.all<GlobalGame[]>(
            `SELECT * FROM global_games WHERE id IN (${placeholders})`,
            ...hitIds,
        );
    }

    /**
     * Dedup resolution for TAG-ONLY callers — importers that want to add a
     * feature to a row that already exists and must never author one.
     *
     * The AtGames catalogue API supplies a name and nothing else: no
     * manufacturer, no year, no console, no external id. That is not enough
     * to pick between same-named rows, and this catalogue has plenty — 362
     * normalized names shared by 2+ rows, covering 828 rows (~19%), with
     * `star wars` at 8 and `circus` at 6. Letting the ordinary dedup walk
     * adjudicate a bare name means the populatedness tie-break picks the
     * RICHEST same-named row, which is exactly how the v2.108.1 "Aliens"
     * incident re-tagged the wrong table on every sync.
     *
     * So this refuses to choose. Exactly one candidate is a match; two or
     * more is `ambiguous` and the caller must report it rather than write.
     * Callers that legitimately author rows (VPS, OPDB, IGDB, RA — all of
     * which carry real metadata) keep using `upsert` and are unaffected.
     */
    static async resolveForTagging(input: CandidateQuery): Promise<{
        match: GlobalGame | null;
        candidates: GlobalGame[];
        ambiguous: boolean;
    }> {
        const inputType = input.type || 'pinball';

        const byName = (await this.findByNormalizedName(input.name)).filter(g => g.type === inputType);

        // Alias lookup is a FALLBACK, never an addition: if the name already
        // matched something, adding alias hits could only change which row
        // wins — and changing existing import outcomes is not what this is
        // for. Consulted only when the name matched nothing.
        const candidates = byName.length > 0
            ? byName
            : (await this.findByAlias(input.name)).filter(g => g.type === inputType);

        if (candidates.length === 1) {
            return { match: candidates[0]!, candidates, ambiguous: false };
        }
        return { match: null, candidates, ambiguous: candidates.length > 1 };
    }


    /**
     * True if input and candidate have mismatching IDs on the same source.
     * e.g. input.vps_id='abc' and candidate.vps_id='xyz' → conflict (distinct VPS games).
     * Empty fields on either side never create a conflict.
     */
    private static hasExternalIdConflict(input: CandidateQuery, candidate: GlobalGame): boolean {
        if (input.opdb_id && candidate.opdb_id && candidate.opdb_id !== input.opdb_id) return true;
        if (input.vps_id && candidate.vps_id && candidate.vps_id !== input.vps_id) return true;
        if (input.igdb_id && candidate.igdb_id && candidate.igdb_id !== input.igdb_id) return true;
        if (input.ra_id && candidate.ra_id && candidate.ra_id !== input.ra_id) return true;
        if (input.atgames_id && candidate.atgames_id && candidate.atgames_id !== input.atgames_id) return true;
        return false;
    }

    /**
     * True if manufacturer and year agree closely enough to treat input/candidate as
     * the same game. Empty manufacturer on either side is a pass. Year tolerance ±1
     * because sources sometimes disagree on release date by a year.
     */
    private static manufacturerYearAgree(input: CandidateQuery, candidate: GlobalGame): boolean {
        const inputMfg = canonicalManufacturer(input.manufacturer);
        const candidateMfg = canonicalManufacturer(candidate.manufacturer);
        if (inputMfg && candidateMfg && inputMfg !== candidateMfg) return false;

        if (input.year != null && candidate.year != null && Math.abs(input.year - candidate.year) > 1) return false;

        return true;
    }

    /**
     * Upserts a game into the catalogue.
     *
     * Dedup rules (post-Frankenstein fix, 2026-04-10):
     *   1. External ID match (same source ID = same game) — authoritative.
     *   2. Cross-type guard — if external ID matches but types differ (pinball vs
     *      video_game), refuse to merge. This shouldn't normally happen, but guards
     *      against future regressions.
     *   3. IPDB URL cross-reference (pinball only) — when VPS provides an ipdbUrl and
     *      an existing pinball row has the same ipdb_url, merge. This is how OPDB
     *      "real machine" rows correctly merge with their VPS "VPX recreation".
     *   4. Normalized name match — only when ALL of:
     *        • Exactly one candidate with the same normalized name
     *        • Same `type` (pinball/arcade/video_game)
     *        • No conflicting external IDs from the same source
     *        • Manufacturer agrees (case-insensitive; empty on either side is OK)
     *        • Year agrees within ±1 (null on either side is OK)
     *      Anything else → insert a new row. Normalized-name alone is never sufficient.
     */
    /**
     * v2.5.0: read-only dedup walker. Returns the same `existing` candidate
     * that `upsert` would resolve to (via the 4-step hierarchy), plus the full
     * set of normalized-name matches so callers (e.g. the per-room proposal
     * preview) can surface a "did you mean one of these?" list to the user.
     *
     * Mirrors `upsert`'s dedup semantics exactly — pulled out so both the
     * write path and the new read-only proposal path consult the same logic.
     * Keep in sync with `upsert`'s remaining lines.
     *
     * igdb-import-hardening (2026-08): `opts.includeNameMatches` controls
     * whether the step-4 name walk runs even when steps 1–3 already resolved
     * a row. Step 4 itself is guarded by `if (!existing)` and always was, so
     * the walk's only remaining purpose in that case is populating the
     * returned `nameMatches` — which `upsert` discards and only
     * `findCandidates` (one interactive call, rendering a "did you mean?"
     * list) actually reads. The write path therefore opts out and skips a
     * query per upsert; `findCandidates` opts in and behaves exactly as
     * before. The resolved `existing` is identical either way — this cannot
     * change which row an import merges into.
     */
    private static async resolveDedupCandidates(
        input: CandidateQuery,
        opts?: { includeNameMatches?: boolean },
    ): Promise<{
        existing: GlobalGame | undefined;
        nameMatches: GlobalGame[];
        /** Which step found `existing` (C23.3.2: how the input's records were placed). */
        matchedBy: 'id' | 'ipdb' | 'name' | null;
    }> {
        const db = await getDatabase();
        const inputType = input.type || 'pinball';

        // 0. C23.3.3 (ADR 0053 decision 3): a record the crosswalk already
        //    holds places the input on its game. Ahead of the id columns
        //    because a merge moves records, not every column: a queued game
        //    merged away, or an old row's OPDB id, still finds its survivor.
        let existing: GlobalGame | undefined;
        const recordGameId = await CatalogueRecordService.gameForKeys(recordKeysOf(input));
        if (recordGameId) {
            existing = await db.get('SELECT * FROM global_games WHERE id = ?', recordGameId) as GlobalGame | undefined;
        }

        // 1. External ID match (authoritative)
        if (!existing && input.opdb_id) existing = await this.findByExternalId('opdb', input.opdb_id);
        if (!existing && input.vps_id) existing = await this.findByExternalId('vps', input.vps_id);
        if (!existing && input.igdb_id) existing = await this.findByExternalId('igdb', input.igdb_id);
        // RA joins the external-id set as a peer, NOT a special case: a
        // re-import must land on the row it created last time, and the
        // cross-type guard below applies to it exactly as it does to the
        // others (an `ra_id` match onto a `pinball` row is refused).
        if (!existing && input.ra_id) existing = await this.findByExternalId('ra', input.ra_id);
        // AtGames joins the same set, and is the reason the AtGames importer
        // exists in its current form: its predecessor had no id at all, so
        // every sync re-derived identity from the name via step 4. Four
        // Zaccaria designs of one machine ("Locomotion" / "Locomotion 2018" /
        // "Locomotion Deluxe" / "Locomotion Retro") are distinct games with
        // distinct ids here, and only the id keeps them apart reliably —
        // `normalizeGameName` strips "Remake" as an edition suffix, so the
        // legacy "Locomotion Remake" spelling collides with plain "Locomotion".
        if (!existing && input.atgames_id) existing = await this.findByExternalId('atgames', input.atgames_id);

        // 2. Cross-type guard: pinball never lands on a video or arcade game,
        //    or the other way round. Arcade and video games pass (C20.2.2):
        //    the same source id is the same game, and the review queue merges
        //    the two kinds. So does a type a super admin set: refusing that
        //    row would add the game again under its old type on every import.
        if (existing && existing.type !== inputType
            && modeForCatalogueType(existing.type) !== modeForCatalogueType(inputType)
            && !editedFields(existing.field_sources).has('type')) {
            logWarn(
                `dedup: external ID match but type differs (existing=${existing.type}, input=${inputType}, name="${input.name}"). Refusing to merge across types.`
            );
            existing = undefined;
        }

        const matchedById = !!existing;

        // 3. IPDB URL cross-reference (pinball only)
        //    Match on the IPDB machine ID extracted from the URL — ignore http/https
        //    scheme differences that sometimes differ between VPS and OPDB.
        if (!existing && inputType === 'pinball' && input.ipdb_url) {
            const inputIpdbId = extractIpdbMachineId(input.ipdb_url);
            if (inputIpdbId) {
                const pinballRows = await db.all(
                    `SELECT * FROM global_games WHERE type = 'pinball' AND ipdb_url LIKE ?`,
                    `%id=${inputIpdbId}`
                ) as GlobalGame[];

                const ipdbMatches = pinballRows.filter(
                    g => extractIpdbMachineId(g.ipdb_url) === inputIpdbId
                );

                if (ipdbMatches.length === 1) {
                    const candidate = ipdbMatches[0]!;
                    // catalogue-dedup-hardening: a shared IPDB link is only an
                    // identity signal between two REAL-manufacturer rows. A
                    // virtual-only manufacturer (Zen Studios, Original) or a
                    // missing manufacturer on either side means the IPDB link
                    // is a thematic reference, not a claim that this row IS
                    // that physical machine — refuse the match here (mirrors
                    // the cross-type guard above) and fall through to the
                    // name-match step instead of returning early.
                    if (isVirtualOnlyManufacturer(input.manufacturer) || isVirtualOnlyManufacturer(candidate.manufacturer)) {
                        logWarn(
                            `dedup: IPDB match but virtual-only/missing manufacturer on one side ` +
                            `(input manufacturer="${input.manufacturer ?? ''}", candidate manufacturer="${candidate.manufacturer ?? ''}", name="${input.name}"). ` +
                            `Refusing to treat shared IPDB link as identity match.`
                        );
                    } else if (!this.hasExternalIdConflict(input, candidate) && this.manufacturerYearAgree(input, candidate)) {
                        existing = candidate;
                    }
                }
            }
        }

        const matchedByIpdb = !matchedById && !!existing;

        // 4. Normalized name match with strict secondary confirmation.
        //
        // v2.4.10: two-tier match to defeat thin-duplicate interference.
        // `manufacturerYearAgree` treats NULL mfg/year as "pass," which
        // makes thin duplicates (NULL mfg + NULL year backfill leftovers)
        // blend into the candidate set and prevent single-hit resolution.
        //
        // First, prefer candidates that CONCRETELY agree on both mfg AND
        // year with the input (non-null on both sides, case-insensitive mfg
        // match, year within ±1). That's the specific machine. Only if no
        // concrete match exists do we fall back to the NULL-tolerant check
        // — keeps "sole thin candidate" merges working without letting a
        // thin row shadow a real rich row.
        //
        // Skip the walk entirely when an earlier step already resolved a row
        // and the caller has no use for the match list — see the opts note on
        // this method. `existing` is unaffected; step 4 was already inert in
        // that case.
        // `dedup_name` only widens the lookup — see its doc on GlobalGameInput.
        const lookupName = (input.dedup_name || '').trim() || input.name;
        let nameMatches = (existing && !opts?.includeNameMatches)
            ? []
            : (await this.findByNormalizedName(lookupName)).filter(g => g.type === inputType);

        // An original digital table is not the physical machine it shares a
        // name with, and it is not somebody else's fan-made table of that name
        // either. It may only land on a row that claims NO maker at all — the
        // thin, name-only rows a tag-import leaves behind.
        //
        // The first version of this guard used `isVirtualOnlyManufacturer`,
        // which treats 'Original' as virtual-only. That let AtGames' own
        // Teenage Mutant Ninja Turtles skip past both real machines and land on
        // "Teenage Mutant Ninja Turtles (Stern / Data East remix)" (Original,
        // 2024), a VPX community table — the same mis-attachment one row over.
        // 'Original' is a real answer to "who made this"; blank is not.
        if (input.original_work) {
            const dropped = nameMatches.filter(claimsMaker);
            if (dropped.length > 0) {
                logInfo(
                    `dedup: "${input.name}" is an original work — refusing ${dropped.length} ` +
                    `candidate(s) that claim a maker (${dropped.map(g => `"${g.name}" (${g.manufacturer})`).join(', ')})`
                );
                nameMatches = nameMatches.filter(g => !claimsMaker(g));
            }
        }

        // A publisher's table is never a fan-made one (see `commercial_release`).
        if (input.commercial_release) {
            nameMatches = nameMatches.filter(g => !isHomebrewRow(g));
        }

        // Another maker's machine of the same name (see `only_maker`).
        nameMatches = nameMatches.filter(g => !namesOtherMaker(g, input.only_maker));

        // Alias FALLBACK, deliberately subordinate. Consulted only when the
        // normalized name matched nothing at all — never merged into a
        // non-empty candidate set, because adding candidates there could only
        // change which row an existing import already resolves to, and this
        // change is not allowed to move any of those. With the set empty,
        // every alias hit is strictly new reach: previously this import
        // INSERTED a duplicate.
        //
        // What it buys: `normalizeGameName` collapses neither internal spaces
        // nor hyphens, so "JunkYard"/"Junk Yard", "TX Sector"/"TX-Sector" and
        // "Blackbelt"/"Black Belt" each arrived as two rows for one machine.
        // Recording the other spelling as an alias (see `merge`) stops the
        // next import re-forking them.
        if (!existing && nameMatches.length === 0) {
            const aliasMatches = (await this.findByAlias(lookupName))
                .filter(g => g.type === inputType)
                .filter(g => !input.original_work || !claimsMaker(g))
                .filter(g => !input.commercial_release || !isHomebrewRow(g))
                .filter(g => !namesOtherMaker(g, input.only_maker));
            if (aliasMatches.length > 0) {
                logInfo(
                    `dedup: name "${input.name}" matched ${aliasMatches.length} row(s) by ALIAS ` +
                    `(${aliasMatches.map(g => `"${g.name}"`).join(', ')})`
                );
                nameMatches = aliasMatches;
            }
        }
        if (!existing && input.record_is_identity && input.source_record && nameMatches.length > 0) {
            const others = await db.all<Array<{ global_game_id: string }>>(
                `SELECT global_game_id FROM catalogue_records
                  WHERE source = ? AND source_key <> ? AND global_game_id IN (${nameMatches.map(() => '?').join(', ')})`,
                input.source_record.source, input.source_record.key, ...nameMatches.map(g => g.id),
            );
            const taken = new Set(others.map(r => r.global_game_id));
            nameMatches = nameMatches.filter(g => !taken.has(g.id));
        }
        if (!existing) {
            const nonConflicting = nameMatches.filter(g => !this.hasExternalIdConflict(input, g));

            // v2.108.1 — exact-literal-name precedence. `normalizeGameName`
            // strips leading articles, so "The Aliens" and "Aliens" collide on
            // the same normalized key, and the populatedness tie-breaks below
            // then funnel a name-only import onto the WRONG row whenever the
            // article-less cousin carries more metadata. Prod incident
            // 2026-08-14: every "Sync AtGames" click re-tagged the VPX
            // "Aliens (Original, 2020)" with the Zaccaria "The Aliens" row's
            // AtGames platforms — the community sheet was accurate the whole
            // time. When the incoming name matches one or more candidates'
            // LITERAL names exactly (case-insensitive, trimmed), the walk is
            // restricted to those candidates: an article-stripped cousin can
            // no longer outrank an exact hit. With no literal match (e.g.
            // input "Addams Family" against "The Addams Family"), the walk is
            // unchanged — article-stripping keeps doing its job.
            const inputLiteral = (input.name || '').trim().toLowerCase();
            const literal = nameMatches.filter(g => (g.name || '').trim().toLowerCase() === inputLiteral);
            const concreteBase = literal.length > 0 ? literal : nameMatches;
            const looseBase = literal.length > 0
                ? nonConflicting.filter(g => literal.includes(g))
                : nonConflicting;

            const inputMfg = canonicalManufacturer(input.manufacturer);
            const inputYear = input.year ?? null;
            // v2.4.11: exact year match (not ±1 tolerance). The loose
            // tolerance let "Breaking Bad (Original, 2021)" and "Breaking
            // Bad (Original, 2022)" both count as concrete matches for a
            // 2022 input, forcing a fall-through to INSERT on what was
            // really one of the two rich rows.
            //
            // v2.4.15: concrete match runs against the FULL nameMatches set,
            // not just `nonConflicting`. The Frankenstein-prevention guard
            // (hasExternalIdConflict) is too strict when canonical identity
            // already agrees — a pinball machine has a single (name, mfg,
            // year) identity by physical reality, so a divergent vps_id /
            // opdb_id / igdb_id just means the source re-indexed its own
            // database (VPS does this occasionally). Accept the merge; the
            // COALESCE-based UPDATE replaces the stale external ID with the
            // new authoritative one.
            //
            // C23.8 (ADR 0053 decision 1): except a VPS id. Two VPS games are
            // two games even when name, maker and year agree (VPS lists 8 such
            // pairs: Evel Knievel, Bally 1977; Titan, Gottlieb 1982); this
            // step used to fold the second onto the first, and every sync
            // then swapped the row's `vps_id` between the two.
            const concrete = concreteBase.filter(g => {
                if (input.vps_id && g.vps_id && g.vps_id !== input.vps_id) return false;
                const cMfg = canonicalManufacturer(g.manufacturer);
                const cYear = g.year ?? null;
                if (!inputMfg || !cMfg || !inputYear || !cYear) return false;
                if (inputMfg !== cMfg) return false;
                if (cYear !== inputYear) return false;
                return true;
            });

            if (concrete.length === 1) {
                existing = concrete[0]!;
            } else if (concrete.length > 1) {
                // v2.4.11: same (mfg, year) matched by >1 row usually means
                // two source-import variants with slightly different `name`
                // strings that both normalize to the same key (e.g. VPS
                // "Transformers (Pro)" and Wizard "Transformers Pro" for
                // Stern 2011). Pick the richest one — most external IDs
                // first, oldest created_at as tiebreak — and UPDATE into it.
                // The other variant stays; admin can merge via the catalogue
                // UI if desired. Better than failing the whole import.
                concrete.sort((a, b) => {
                    const aScore = (a.opdb_id ? 1 : 0) + (a.vps_id ? 1 : 0) + (a.igdb_id ? 1 : 0);
                    const bScore = (b.opdb_id ? 1 : 0) + (b.vps_id ? 1 : 0) + (b.igdb_id ? 1 : 0);
                    if (aScore !== bScore) return bScore - aScore;
                    return (a.created_at ?? '').localeCompare(b.created_at ?? '');
                });
                existing = concrete[0]!;
            } else {
                // No concrete (mfg, year) match — fall back to NULL-tolerant
                // agreement so a single thin-but-solo candidate can still merge.
                const loose = looseBase.filter(g => this.manufacturerYearAgree(input, g));
                if (loose.length === 1) {
                    existing = loose[0]!;
                } else if (loose.length > 1) {
                    // v2.4.13: when multiple loose-matches exist (e.g.
                    // Wizard input has NULL mfg/year and the catalogue has
                    // a rich row + a thin backfill residue that both pass
                    // NULL-tolerant agreement), prefer the richest. Keeps
                    // the import from falling through to INSERT when a
                    // usable counterpart exists. SpongeBob's Bikini Bottom
                    // Pinball was the canary — no parens in the Wizard
                    // name so parseNameParts returns no mfg/year, and both
                    // rich (Original, 2021) and thin (NULL, NULL) rows
                    // loose-matched.
                    loose.sort((a, b) => {
                        const aScore = (a.opdb_id ? 1 : 0) + (a.vps_id ? 1 : 0) + (a.igdb_id ? 1 : 0)
                            + (a.manufacturer ? 1 : 0) + (a.year ? 1 : 0);
                        const bScore = (b.opdb_id ? 1 : 0) + (b.vps_id ? 1 : 0) + (b.igdb_id ? 1 : 0)
                            + (b.manufacturer ? 1 : 0) + (b.year ? 1 : 0);
                        if (aScore !== bScore) return bScore - aScore;
                        return (a.created_at ?? '').localeCompare(b.created_at ?? '');
                    });
                    existing = loose[0]!;
                }
            }
        }

        const matchedBy = !existing ? null : matchedById ? 'id' : matchedByIpdb ? 'ipdb' : 'name';
        return { existing, nameMatches, matchedBy };
    }

    /**
     * v2.5.0: public read-only dedup preview. Used by the per-room proposal
     * flow to show a user "did this game already exist?" before they commit
     * a write. Returns the same `existing` candidate `upsert` would resolve
     * to (the "exact" match) plus all *other* same-type name-normalized
     * matches as `possible` for the user to review.
     *
     * No writes. Safe to call from public-facing proposal preview routes.
     */
    static async findCandidates(input: CandidateQuery): Promise<{
        exact: GlobalGame | null;
        possible: GlobalGame[];
    }> {
        const { existing, nameMatches } = await this.resolveDedupCandidates(input, {
            includeNameMatches: true,
        });
        const exact = existing ?? null;
        const possible = exact
            ? nameMatches.filter(g => g.id !== exact.id)
            : nameMatches;
        return { exact, possible };
    }

    static async upsert(input: GlobalGameInput): Promise<{ id: string; action: 'inserted' | 'updated' | 'skipped' }> {
        // C23.7: a name is stored trimmed (VPS spells a few with a trailing
        // space), and the dedup walk and the record label see that form too.
        input = { ...input, name: trimCatalogueName(input.name), display_name: trimCatalogueName(input.display_name) };
        const result = await GlobalGameService.upsertRow(input);
        // C23.3.2 (ADR 0053 decision 2): every record the input carries is
        // filed on the row it reached. A new row was made from them (`id`);
        // otherwise the dedup step that found the row says how.
        if (result.action !== 'skipped') {
            const placedBy = result.action === 'inserted' || result.matchedBy === 'id' ? 'id'
                : result.matchedBy === 'ipdb' ? 'ipdb' : 'name';
            await CatalogueRecordService.recordUpsert(input, result.id, placedBy);
        }
        // C23.3.3: a VPS id landing on a provisional game anchors it.
        if (result.action === 'updated') await CatalogueReviewService.settleIfAnchored(result.id, input);
        return { id: result.id, action: result.action };
    }

    private static async upsertRow(input: GlobalGameInput): Promise<{
        id: string; action: 'inserted' | 'updated' | 'skipped'; matchedBy: 'id' | 'ipdb' | 'name' | null;
    }> {
        const db = await getDatabase();

        // catalogue-dedup-hardening: normalize the input BEFORE the dedup walk
        // so this one chokepoint covers every importer/entry point. A
        // virtual-only-manufacturer (or missing-manufacturer) row's ipdb_url
        // is a thematic reference to the real machine it's based on, not an
        // identity claim — route it to based_on_ipdb_url and clear ipdb_url
        // so it never enters the IPDB identity cross-reference (step 3 of
        // resolveDedupCandidates) or gets persisted as this row's own
        // identity link. Reassigns the local `input` (does not mutate the
        // caller's object).
        // v2.21.1: drop unparseable IPDB values at the door — VPS ships a
        // literal "Not Available" placeholder in its ipdbUrl field, which is
        // junk, not a link (it can't participate in dedup and must not be
        // preserved as a "reference" either). Applies to both columns.
        if (input.ipdb_url && !extractIpdbMachineId(input.ipdb_url)) {
            input = { ...input, ipdb_url: null };
        }
        if (input.based_on_ipdb_url && !extractIpdbMachineId(input.based_on_ipdb_url)) {
            input = { ...input, based_on_ipdb_url: null };
        }

        if (isVirtualOnlyManufacturer(input.manufacturer) && input.ipdb_url) {
            logDebug(
                `upsert: routing thematic ipdb_url to based_on_ipdb_url (name="${input.name}", manufacturer="${input.manufacturer ?? ''}")`
            );
            input = { ...input, based_on_ipdb_url: input.ipdb_url, ipdb_url: null };
        }

        // ADR 0016 catalogue phase §5 — engines in, availability to features.
        // Here rather than in each of the seven importers: this is the single
        // point they all pass through, so they cannot drift from each other or
        // from migration 129. Importers that emit a NON-obvious shape still say
        // so at their own call site (Wizard's feature pair, AtGames' native
        // engine); the ones whose ids are already engines are identity-folded.
        input = foldCatalogueInput(input);

        const inputType = input.type || 'pinball';

        const { existing, matchedBy } = await this.resolveDedupCandidates(input);

        if (existing) {
            // The identity-collision retry below re-runs the dedup walk, so it
            // needs the caller's values, not the trimmed ones.
            const asSupplied = input;
            if (input.fill_only) input = blanksOnly(input, existing);

            // C20.2.2: what a super admin set on this game stays as they set
            // it, a blank included. `existing` is a whole row, stamps and all.
            const edited = editedFields(existing.field_sources);
            if (edited.has('platforms')) input = { ...input, platforms: [] };
            if (edited.has('artwork')) input = { ...input, image_url: null, local_image_path: null, wheel_image_path: null };

            // C19 (v2.258.0): a fill-only source (the Wizard) writes a maker
            // or year only where the row has none. Locals, not a rewritten
            // `input`: the identity-collision retry below re-runs the dedup
            // walk with the caller's values.
            const writeManufacturer = edited.has('manufacturer') || (input.maker_year_fill_only && existing.manufacturer?.trim())
                ? null : (input.manufacturer ?? null);
            const writeYear = edited.has('year') || (input.maker_year_fill_only && existing.year != null)
                ? null : (input.year ?? null);

            // Update: merge platforms, fill missing fields
            const existingPlatforms: string[] = JSON.parse(existing.platforms || '[]');
            const newPlatforms = input.platforms || [];
            const mergedPlatforms = [...new Set([...existingPlatforms, ...newPlatforms])];

            const existingThemes: string[] = JSON.parse(existing.themes || '[]');
            const newThemes = input.themes || [];
            const mergedThemes = [...new Set([...existingThemes, ...newThemes])];

            const existingDesigners: string[] = JSON.parse(existing.designers || '[]');
            const newDesigners = input.designers || [];
            const mergedDesigners = [...new Set([...existingDesigners, ...newDesigners])];

            const existingFeatures: string[] = JSON.parse(existing.features || '[]');
            const newFeatures = input.features || [];
            const mergedFeatures = [...new Set([...existingFeatures, ...newFeatures])];

            const existingAuthors: string[] = JSON.parse(existing.table_authors || '[]');
            const newAuthors = input.table_authors || [];
            const mergedAuthors = [...new Set([...existingAuthors, ...newAuthors])];

            // v2.12.0: cross-source detection. When the input is from a
            // different source than the row's recorded imported_from, we're
            // doing a cross-source upsert (e.g. Wizard data landing on a row
            // first imported from VPS). In that case, union the URL object-
            // arrays by .url instead of the previous COALESCE-overwrite, and
            // append the input's source name to merged_from_sources so the
            // admin catalogue can render "vps, wizard". Same-source re-imports
            // (the common case) keep overwrite semantics so source-side
            // updates can prune stale entries.
            const isCrossSource = !!(
                input.imported_from && existing.imported_from &&
                input.imported_from !== existing.imported_from
            );
            // C25: an importer replaces (and so prunes) only the links it listed
            // itself, and only in a list it supplies (VPS always sends all
            // three, empty or not; the Wizard never sends rules). An input
            // with no source (a room creating a game) or a fill-only one just
            // adds its links. Entries stored before they named their source:
            // `replaceLinks`.
            const ownsLinks = !isCrossSource && !!existing.imported_from;
            const mergeLinks = (json: string | null, links?: CatalogueLink[]): string | null => {
                if (!links) return json;
                return input.imported_from && !input.fill_only
                    ? replaceLinks(json, links, input.imported_from, ownsLinks)
                    : addLinks(json, labelLinks(links, input.imported_from));
            };
            const mergedDownloadJson = mergeLinks(existing.table_download_urls, input.table_download_urls);
            const mergedTutorialsJson = mergeLinks(existing.tutorial_urls, input.tutorial_urls);
            const mergedRulesJson = mergeLinks(existing.rules_urls, input.rules_urls);

            const existingMergedSources: string[] = JSON.parse(existing.merged_from_sources || '[]');
            let mergedSources = existingMergedSources;
            if (isCrossSource && input.imported_from && !existingMergedSources.includes(input.imported_from)) {
                mergedSources = [...existingMergedSources, input.imported_from];
            }

            // v2.25.0: per-field source stamp — fields this input supplies
            // (non-null, mirroring the COALESCE writes below) get attributed
            // to the input's source. `existing` may predate the column, so
            // read it fresh.
            const fsRow = await db.get<{ field_sources: string | null }>(
                'SELECT field_sources FROM global_games WHERE id = ?', existing.id,
            );
            const stampedFieldSources = stampFieldSources(fsRow?.field_sources, { ...input, manufacturer: writeManufacturer, year: writeYear }, {
                sourceLabel: input.imported_from,
            });

            const updateSql = `UPDATE global_games SET
                    display_name = COALESCE(?, display_name),
                    manufacturer = COALESCE(?, manufacturer),
                    year = COALESCE(?, year),
                    subtype = COALESCE(?, subtype),
                    platforms = ?,
                    themes = ?,
                    designers = ?,
                    players = COALESCE(?, players),
                    image_url = COALESCE(?, image_url),
                    local_image_path = COALESCE(?, local_image_path),
                    wheel_image_path = COALESCE(?, wheel_image_path),
                    opdb_id = COALESCE(?, opdb_id),
                    vps_id = COALESCE(?, vps_id),
                    igdb_id = COALESCE(?, igdb_id),
                    ra_id = COALESCE(?, ra_id),
                    atgames_id = COALESCE(?, atgames_id),
                    -- Supplied-wins, so a re-sync picks up a re-filing at the
                    -- source (AtGames moving a pack between publisher
                    -- collections). Only the AtGames importer ever supplies
                    -- this, and a null input keeps whatever is there, so no
                    -- other import path can wipe it. The trade is that an
                    -- admin correction is reverted by the next sync — fix the
                    -- attribution upstream, not in the row.
                    studio = COALESCE(?, studio),
                    -- Supplied-wins, so a re-import refreshes the verdict and
                    -- the board count from RA's current answer.
                    score_eligibility = COALESCE(?, score_eligibility),
                    ra_leaderboard_count = COALESCE(?, ra_leaderboard_count),
                    -- Reversed on purpose: the FIRST importer keeps the
                    -- credit. This is moderation provenance ("who put this
                    -- here"), and a later re-import must not overwrite it.
                    ra_imported_by = COALESCE(ra_imported_by, ?),
                    ipdb_url = COALESCE(?, ipdb_url),
                    based_on_ipdb_url = COALESCE(?, based_on_ipdb_url),
                    external_url = COALESCE(?, external_url),
                    table_authors = ?,
                    table_download_urls = ?,
                    tutorial_urls = ?,
                    rules_urls = ?,
                    description = COALESCE(?, description),
                    source_rating = COALESCE(?, source_rating),
                    features = ?,
                    source_updated_at = COALESCE(?, source_updated_at),
                    merged_from_sources = ?,
                    field_sources = ?
                WHERE id = ?`;
            const updateParams = [
                input.display_name ?? null,
                writeManufacturer,
                writeYear,
                input.subtype ?? null,
                JSON.stringify(mergedPlatforms),
                JSON.stringify(mergedThemes),
                JSON.stringify(mergedDesigners),
                input.players ?? null,
                input.image_url ?? null,
                input.local_image_path ?? null,
                input.wheel_image_path ?? null,
                input.opdb_id ?? null,
                input.vps_id ?? null,
                input.igdb_id ?? null,
                input.ra_id ?? null,
                input.atgames_id ?? null,
                input.studio ?? null,
                input.score_eligibility ?? null,
                input.ra_leaderboard_count ?? null,
                input.ra_imported_by ?? null,
                input.ipdb_url ?? null,
                input.based_on_ipdb_url ?? null,
                input.external_url ?? null,
                JSON.stringify(mergedAuthors),
                mergedDownloadJson,
                mergedTutorialsJson,
                mergedRulesJson,
                input.description ?? null,
                input.source_rating ?? null,
                JSON.stringify(mergedFeatures),
                input.source_updated_at ?? null,
                JSON.stringify(mergedSources),
                stampedFieldSources,
                existing.id,
            ];

            try {
                await db.run(updateSql, ...updateParams);
                return { id: existing.id, action: 'updated', matchedBy };
            } catch (e: unknown) {
                const err = e as { code?: string };
                if (err?.code !== 'SQLITE_CONSTRAINT') throw e;

                // v2.12.3: the would-be UPDATE shifts this row's identity
                // tuple (LOWER(name), type, LOWER(mfg), year) to one that
                // another row already owns. By the schema's UNIQUE INDEX
                // these two rows are the same machine — typically a
                // year/manufacturer correction landing across a VPS row and
                // an OPDB row that already agree on identity. Find the
                // colliding row, merge `existing` into it (the merge
                // primitive unions data and cascades FK refs), then retry
                // the upsert against the consolidated target.
                // The UPDATE never writes `name`, so the row keeps its stored
                // one (which migration 242 may have left spaced: C23.7).
                const newName = existing.name;
                const newMfg = writeManufacturer ?? existing.manufacturer ?? '';
                const newYear = writeYear ?? existing.year ?? 0;
                // C23.8: the index carries the VPS id too (migration 243).
                const newVps = input.vps_id ?? existing.vps_id ?? '';
                const colliding = await db.get(
                    `SELECT id, field_sources FROM global_games
                     WHERE LOWER(name) = LOWER(?)
                       AND type = ?
                       AND LOWER(COALESCE(manufacturer, '')) = LOWER(?)
                       AND COALESCE(year, 0) = ?
                       AND COALESCE(vps_id, '') = ?
                       AND id != ?`,
                    newName, existing.type, newMfg, newYear, newVps, existing.id,
                ) as { id: string; field_sources: string | null } | undefined;

                if (!colliding) throw e;

                // C20.2.2: a merge keeps the target's own values, so the row
                // a super admin edited is the one that stays.
                const keepExisting = edited.size > 0 && editedFields(colliding.field_sources).size === 0;
                const [targetId, sourceId] = keepExisting ? [existing.id, colliding.id] : [colliding.id, existing.id];
                logInfo(
                    `upsert: identity collision on "${newName}" (${newMfg}, ${newYear}). ` +
                    `Merging ${sourceId} -> ${targetId} and retrying.`
                );
                await GlobalGameService.merge(targetId, sourceId);
                return await GlobalGameService.upsertRow(asSupplied);
            }
        }

        // Insert new game. C23.2: a row always records its source; a caller
        // that slips one past the type (JS, a cast) gets `manual` and a WARN.
        const insertSource = input.imported_from?.trim() || MANUAL_SOURCE;
        if (!input.imported_from?.trim()) {
            logWarn(`GlobalGameService.upsert: no imported_from for new row "${input.name}"; recorded as manual (C23.2).`);
        }
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const provisional = startsProvisional(input);
        await db.run(
            `INSERT INTO global_games (
                id, name, normalized_name, display_name, manufacturer, year, type, subtype,
                platforms, themes, designers, players,
                image_url, local_image_path, wheel_image_path,
                opdb_id, vps_id, igdb_id, ra_id, atgames_id, studio,
                score_eligibility, ra_leaderboard_count, ra_imported_by,
                ipdb_url, based_on_ipdb_url, external_url,
                table_authors, table_download_urls, tutorial_urls, rules_urls,
                description, source_rating, features,
                status, submitted_by, reviewed_by, global_leaderboard,
                imported_from, imported_at, source_updated_at, field_sources,
                provisional_since
            ) VALUES (
                ?, ?, ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?
            )`,
            // migration 130: the dedup key is written with the row it belongs
            // to. The UPDATE branch above never touches `name`, so a row's key
            // can only ever be set here or by `update()` below.
            id, input.name, normalizeGameName(input.name || ''), input.display_name ?? null,
            input.manufacturer ?? null, input.year ?? null,
            input.type || 'pinball', input.subtype ?? null,
            JSON.stringify(input.platforms || []),
            JSON.stringify(input.themes || []),
            JSON.stringify(input.designers || []),
            input.players ?? null,
            input.image_url ?? null, input.local_image_path ?? null, input.wheel_image_path ?? null,
            input.opdb_id ?? null, input.vps_id ?? null, input.igdb_id ?? null,
            input.ra_id ?? null, input.atgames_id ?? null, input.studio ?? null,
            input.score_eligibility ?? null, input.ra_leaderboard_count ?? null,
            input.ra_imported_by ?? null,
            input.ipdb_url ?? null, input.based_on_ipdb_url ?? null, input.external_url ?? null,
            JSON.stringify(input.table_authors || []),
            input.table_download_urls ? JSON.stringify(labelLinks(input.table_download_urls, insertSource)) : null,
            input.tutorial_urls ? JSON.stringify(labelLinks(input.tutorial_urls, insertSource)) : null,
            input.rules_urls ? JSON.stringify(labelLinks(input.rules_urls, insertSource)) : null,
            input.description ?? null, input.source_rating ?? null,
            JSON.stringify(input.features || []),
            input.status || 'approved',
            input.submitted_by ?? null, input.reviewed_by ?? null,
            input.global_leaderboard !== false ? 1 : 0,
            insertSource, now,
            input.source_updated_at ?? null,
            stampFieldSources('{}', input, { isInsert: true, sourceLabel: insertSource }),
            // C23.3.3: an unanchored game from a queue source waits for review.
            provisional ? now : null,
        );
        if (provisional) logInfo(`upsert: "${input.name}" (${insertSource}) is a new provisional game, listed for review (C23.3.3)`);
        return { id, action: 'inserted', matchedBy: null };
    }

    /**
     * Fills `manufacturer` on a row that has none, and does nothing otherwise.
     *
     * Exists so an importer can contribute a manufacturer WITHOUT putting it in
     * the upsert input. `manufacturerYearAgree` compares the input's
     * manufacturer against each candidate's, so supplying one changes which row
     * an import resolves to: an AtGames table sent as "Zaccaria" would stop
     * loose-matching the VPX recreation carrying "Original" and INSERT beside
     * it instead. Routing the value here keeps dedup behaviour byte-identical
     * to what it was before the field was known, and still lands the fact.
     *
     * Returns true when it wrote. Stamps `field_sources` with the caller's
     * source label rather than 'manual' — an importer did this, not an admin.
     */
    static async fillMissingManufacturer(
        id: string,
        manufacturer: string,
        sourceLabel: string,
    ): Promise<boolean> {
        if (!manufacturer.trim()) return false;
        const db = await getDatabase();
        const row = await db.get<{ manufacturer: string | null; field_sources: string | null }>(
            'SELECT manufacturer, field_sources FROM global_games WHERE id = ?', id,
        );
        // A maker a super admin cleared stays cleared (C20.2.2).
        if (!row || (row.manufacturer || '').trim() || editedFields(row.field_sources).has('manufacturer')) return false;

        try {
            const result = await db.run(
                `UPDATE global_games SET manufacturer = ?, field_sources = ?
                  WHERE id = ? AND (manufacturer IS NULL OR TRIM(manufacturer) = '')`,
                manufacturer,
                stampFieldSources(row.field_sources, { manufacturer }, { sourceLabel }),
                id,
            );
            return (result.changes ?? 0) > 0;
        } catch (e: unknown) {
            // `idx_global_games_identity` covers (name, type, manufacturer,
            // year), so filling a manufacturer moves the row onto a tuple
            // another row may already own. That means the two rows are the
            // same machine and want merging — a judgement call for the admin
            // catalogue UI, not something a backfill should force. Leave the
            // manufacturer null and say so.
            if ((e as { code?: string })?.code !== 'SQLITE_CONSTRAINT') throw e;
            logWarn(
                `fillMissingManufacturer: "${manufacturer}" on ${id} collides with an existing ` +
                `(name, type, manufacturer, year) row — left unset, merge the pair manually.`,
            );
            return false;
        }
    }

    /**
     * Fills the maker and studio of a digital table whose store says who made
     * it (Steam's Zaccaria Pinball: Zaccaria, Magic Pixel), each only where the
     * row has none. Out of the upsert input for `fillMissingManufacturer`'s
     * reason.
     *
     * Leaves alone a row another studio publishes. The maker is also skipped on
     * a row with a VPS, OPDB or IPDB identity: that is somebody's real machine,
     * and its maker is for those sources to say.
     */
    static async fillDigitalMaker(
        id: string,
        credit: { manufacturer: string; studio: string },
        sourceLabel: string,
    ): Promise<void> {
        const db = await getDatabase();
        const row = await db.get<{ studio: string | null; vps_id: string | null; opdb_id: string | null; ipdb_url: string | null }>(
            'SELECT studio, vps_id, opdb_id, ipdb_url FROM global_games WHERE id = ?', id,
        );
        if (!row) return;
        const studio = (row.studio || '').trim();
        if (studio && studio !== credit.studio) return;
        if (!studio) {
            await db.run(
                `UPDATE global_games SET studio = ? WHERE id = ? AND (studio IS NULL OR TRIM(studio) = '')`,
                credit.studio, id,
            );
        }
        if (!row.vps_id && !row.opdb_id && !row.ipdb_url) {
            await this.fillMissingManufacturer(id, credit.manufacturer, sourceLabel);
        }
    }

    /**
     * Sets `image_url` on a row that has NO art at all (no local file, no
     * wheel, no remote URL), and does nothing otherwise.
     *
     * For an importer whose art is a fallback, not an authority: AtGames'
     * box art. In the upsert input it would be supplied-wins and replace the
     * VPS / Steam art on every row AtGames dedups onto; here it only ever
     * fills an empty row (the AtGames-only tables, which had no art at all).
     */
    static async fillMissingArt(id: string, imageUrl: string, sourceLabel: string): Promise<boolean> {
        if (!imageUrl.trim()) return false;
        const db = await getDatabase();
        const result = await db.run(
            `UPDATE global_games
                SET image_url = ?,
                    field_sources = json_set(COALESCE(field_sources, '{}'), '$.artwork', ?)
              WHERE id = ? AND image_url IS NULL AND local_image_path IS NULL AND wheel_image_path IS NULL
                AND ${ARTWORK_NOT_EDITED_SQL}`,
            imageUrl, sourceLabel, id,
        );
        return (result.changes ?? 0) > 0;
    }

    /**
     * Searches the catalogue by name or search alias (partial, case-insensitive).
     */
    static async search(query: string, options?: {
        type?: string;
        platforms?: string[];
        /** C2.3: availability filters (`vpxs`, `atgames`, `vr`, `bam`, or a raw
         *  feature token such as `atgames_4k`). AND-combined; the tokens one
         *  fact stands for are OR-combined (`featureTokensFor`). */
        features?: string[];
        status?: string;
        /** v2.12.2: align with `getAll` so admin search-with-source-filter
         *  doesn't silently drop the source filter. */
        source?: string;
        limit?: number;
        cursor?: string;
    }): Promise<{ data: GlobalGame[]; nextCursor?: string; hasMore: boolean }> {
        const db = await getDatabase();
        const limit = options?.limit || 20;
        const conditions: string[] = ['1=1'];
        const params: any[] = [];

        if (query) {
            // C10: a name OR a search alias (the Wizard's edition names, e.g.
            // "Baby Driver" for the Getaway row). `aliases` is a JSON array text,
            // so this is a substring test; alias-only hits rank last (tier 4).
            // C23.5.1: and a name it used to have (`dedup_aliases`).
            conditions.push('(name LIKE ? COLLATE NOCASE OR aliases LIKE ? COLLATE NOCASE OR dedup_aliases LIKE ? COLLATE NOCASE)');
            params.push(`%${query}%`, `%${query}%`, `%${query}%`);
        }
        if (options?.type) {
            conditions.push('type = ?');
            params.push(options.type);
        }
        if (options?.status) {
            conditions.push('status = ?');
            params.push(options.status);
        }
        for (const requested of options?.features ?? []) {
            const tokens = featureTokensFor(requested);
            // A name that stands for nothing must not widen the result.
            if (tokens.length === 0) { conditions.push('0'); continue; }
            conditions.push(`(${tokens.map(() => 'features LIKE ?').join(' OR ')})`);
            for (const t of tokens) params.push(`%"${t}"%`);
        }
        applySourceFilter(options?.source, conditions, params);
        // v2.4.x: the public catalogue browse should only surface rows with
        // at least one usable image source. The v2.4.0 backfill inserted
        // thin library-derived rows that otherwise render as empty cards on
        // the All Games tab — we'd rather omit them than show them blank.
        // Admin catalogue editing uses a different service method and isn't
        // affected by this filter.
        if (options?.status === 'approved') {
            conditions.push(
                '(local_image_path IS NOT NULL OR wheel_image_path IS NOT NULL OR image_url IS NOT NULL)',
            );
        }
        if (options?.cursor) {
            conditions.push('id > ?');
            params.push(options.cursor);
        }

        // Search-relevance work package (2026-08-13): nearest-exact-match
        // first when the caller supplied search text; untouched `ORDER BY id`
        // otherwise (empty query → existing default order, per contract).
        let orderClause = 'id';
        const orderParams: any[] = [];
        if (query) {
            orderClause = `${nameRankSqlCase('name')}, name COLLATE NOCASE`;
            orderParams.push(...nameRankSqlParams(query));
        }

        params.push(...orderParams, limit + 1);

        const rows: GlobalGame[] = await db.all(
            `SELECT * FROM global_games WHERE ${conditions.join(' AND ')} ORDER BY ${orderClause} LIMIT ?`,
            ...params
        );

        // Platform filtering (post-query since platforms is JSON).
        //
        // ADR 0016 catalogue phase §4 / hazard H-D: this used a raw
        // `includes(p)` while `GlobalLeaderboardService.buildCatalogueFilters`
        // alias-folded, so the SAME chip returned different games depending on
        // which surface asked. Both now resolve through `catalogueMatchTokens`,
        // which additionally answers a request in either vocabulary — a legacy
        // id from a stale client and the engine id from a current one both find
        // the row, whichever era it was written in.
        let filtered = rows;
        if (options?.platforms?.length) {
            const tokens = new Set<string>();
            for (const p of options.platforms) {
                for (const t of catalogueMatchTokens(p)) tokens.add(t);
            }
            filtered = rows.filter(g => {
                const gamePlatforms: string[] = JSON.parse(g.platforms || '[]');
                return gamePlatforms.some(p => tokens.has(String(p).trim().toLowerCase()));
            });
        }

        const hasMore = filtered.length > limit;
        const data = filtered.slice(0, limit);
        return {
            data,
            nextCursor: hasMore ? data[data.length - 1]?.id : undefined,
            hasMore,
        };
    }

    /**
     * Returns paginated games (admin view).
     */
    static async getAll(options?: {
        status?: string;
        type?: string;
        source?: string;
        limit?: number;
        offset?: number;
    }): Promise<{ data: GlobalGame[]; total: number; hasMore: boolean }> {
        const db = await getDatabase();
        const conditions: string[] = ['1=1'];
        const params: any[] = [];

        if (options?.status) {
            conditions.push('status = ?');
            params.push(options.status);
        }
        if (options?.type) {
            conditions.push('type = ?');
            params.push(options.type);
        }
        // Filter by "is this game in source X" rather than "where was it first imported from".
        // A game can exist in multiple sources (e.g. a VPS entry enriched with an OPDB ID),
        // so we filter by the presence of that source's external ID / marker.
        applySourceFilter(options?.source, conditions, params);

        const whereClause = conditions.join(' AND ');
        const limit = Math.min(Math.max(options?.limit ?? 200, 1), 1000);
        const offset = Math.max(options?.offset ?? 0, 0);

        const countRow = await db.get(
            `SELECT COUNT(*) as c FROM global_games WHERE ${whereClause}`,
            ...params
        );
        const total = countRow?.c ?? 0;

        const data = await db.all(
            `SELECT * FROM global_games WHERE ${whereClause} ORDER BY name COLLATE NOCASE LIMIT ? OFFSET ?`,
            ...params, limit, offset
        );

        return { data, total, hasMore: offset + data.length < total };
    }

    /**
     * Returns count of games by status.
     */
    static async getCounts(): Promise<{ total: number; approved: number; pending: number; rejected: number }> {
        const db = await getDatabase();
        const row = await db.get(`
            SELECT
                COUNT(*) as total,
                COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) as approved,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) as pending,
                COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) as rejected
            FROM global_games
        `);
        return row || { total: 0, approved: 0, pending: 0, rejected: 0 };
    }

    /**
     * Updates a game's status (approve/reject).
     */
    static async updateStatus(id: string, status: string, reviewedBy?: string): Promise<boolean> {
        const db = await getDatabase();
        const result = await db.run(
            `UPDATE global_games SET status = ?, reviewed_by = COALESCE(?, reviewed_by) WHERE id = ?`,
            status, reviewedBy ?? null, id
        );
        return (result.changes ?? 0) > 0;
    }

    /**
     * Updates a game's fields. A changed field is stamped `source`
     * (`manual` unless said; the edit page's `super_admin` is the one imports
     * respect, `utils/catalogueEdits.ts`). `release` takes that stamp off a
     * field this call does not change, so imports may write it again.
     */
    static async update(
        id: string,
        fields: Partial<GlobalGameInput>,
        opts: { source?: string; release?: readonly ReleasableField[] } = {},
    ): Promise<boolean> {
        const db = await getDatabase();
        // Fold the admin PUT the same way an import is folded, so an edit form
        // rendering legacy ids (or a stale tab) upgrades the row instead of
        // reverting it. Only when `platforms` is actually part of the payload —
        // `update` is a PARTIAL, so an absent field must stay absent or the
        // `f in fields` writers below would overwrite a column nobody touched.
        //
        // Features specifically: the fold can produce them from platforms, but
        // this payload may not carry `features` at all, and writing only the
        // derived ones would wipe the row's cabinet variants. So they are
        // union-merged onto whatever the row (or the payload) already has, and
        // the key is only introduced when the fold actually derived something.
        if ('platforms' in fields) {
            const fold = foldCataloguePlatforms(fields.platforms ?? []);
            const next: Partial<GlobalGameInput> = {
                ...fields,
                platforms: [...fold.engines, ...fold.dropped],
            };
            if (fold.features.length > 0) {
                let base = fields.features;
                if (!base) {
                    const row = await db.get('SELECT features FROM global_games WHERE id = ?', id);
                    try {
                        const parsed = JSON.parse(row?.features || '[]');
                        base = Array.isArray(parsed) ? parsed.filter((v: unknown) => typeof v === 'string') : [];
                    } catch { base = []; }
                }
                next.features = [...new Set([
                    ...base.map(v => String(v).trim().toLowerCase()).filter(Boolean),
                    ...fold.features,
                ])];
            }
            fields = next;
        }
        // C23.7: a rename is stored trimmed, like an import. Only the keys the
        // partial carries (`'k' in fields` decides what is written).
        if (typeof fields.name === 'string') fields = { ...fields, name: trimCatalogueName(fields.name) };
        if (typeof fields.display_name === 'string') fields = { ...fields, display_name: trimCatalogueName(fields.display_name) };
        const sets: string[] = [];
        const params: any[] = [];

        const stringFields = ['name', 'display_name', 'manufacturer', 'type', 'subtype',
            'image_url', 'local_image_path', 'wheel_image_path',
            'opdb_id', 'vps_id', 'ipdb_url', 'external_url', 'studio',
            'description', 'status', 'submitted_by', 'reviewed_by',
            'imported_from', 'source_updated_at'] as const;

        for (const f of stringFields) {
            if (f in fields) {
                sets.push(`${f} = ?`);
                params.push((fields as any)[f] ?? null);
            }
        }
        // migration 130: an admin rename moves the row's dedup key with it.
        // Without this the index would keep pointing the row at its old name
        // and step-4 dedup would match the renamed row on a name it no longer
        // has. Only written when `name` is actually part of this partial.
        if ('name' in fields) {
            sets.push('normalized_name = ?');
            params.push(normalizeGameName(fields.name || ''));
        }
        if ('year' in fields) { sets.push('year = ?'); params.push(fields.year ?? null); }
        if ('igdb_id' in fields) { sets.push('igdb_id = ?'); params.push(fields.igdb_id ?? null); }
        if ('atgames_id' in fields) { sets.push('atgames_id = ?'); params.push(fields.atgames_id ?? null); }
        if ('players' in fields) { sets.push('players = ?'); params.push(fields.players ?? null); }
        if ('source_rating' in fields) { sets.push('source_rating = ?'); params.push(fields.source_rating ?? null); }
        if ('global_leaderboard' in fields) { sets.push('global_leaderboard = ?'); params.push(fields.global_leaderboard ? 1 : 0); }

        const jsonFields = ['platforms', 'themes', 'designers', 'features', 'table_authors'] as const;
        for (const f of jsonFields) {
            if (f in fields) {
                sets.push(`${f} = ?`);
                params.push(JSON.stringify((fields as any)[f] || []));
            }
        }
        const jsonObjFields = ['table_download_urls', 'tutorial_urls', 'rules_urls'] as const;
        for (const f of jsonObjFields) {
            if (f in fields) {
                sets.push(`${f} = ?`);
                params.push((fields as any)[f] ? JSON.stringify((fields as any)[f]) : null);
            }
        }

        if (sets.length === 0 && !opts.release?.length) return false;

        // v2.25.0: admin/manual edits stamp 'manual' — but only on fields whose
        // value actually CHANGES. A full-object PUT (standard edit-form shape)
        // must not wipe upstream attribution on fields the admin never touched;
        // an explicit clear (null over a value) IS a change, still stamped.
        const current = await db.get<Record<string, unknown> & { field_sources: string | null }>(
            `SELECT field_sources, name, type, display_name, manufacturer, year, subtype, players,
                    description, platforms, themes, designers,
                    image_url, local_image_path, wheel_image_path, dedup_aliases
               FROM global_games WHERE id = ?`,
            id,
        );
        // A rename keeps the OLD name as a dedup alias, for the reason `merge`
        // records one: an importer that matches by name (no external id on the
        // row) would otherwise find nothing under the old spelling and INSERT
        // the game straight back as a duplicate. A row matched by external id
        // needs no alias (the upsert UPDATE never writes `name`), and gets one
        // anyway: the alias lookup is only a fallback for a name that matched
        // nothing. An alias equal to the row's new name is dropped.
        if (current && 'name' in fields) {
            const oldName = typeof current.name === 'string' ? current.name : '';
            const newName = fields.name || '';
            // C23.5.1: compared as spelled, not normalized: rooms still say
            // "Star Trek (Bally, 1979)" after it becomes "Star Trek".
            if (oldName && newName && oldName !== newName) {
                sets.push('dedup_aliases = ?');
                params.push(withFormerName(current.dedup_aliases as string | null, oldName, newName));
            }
        }
        const changed: Partial<GlobalGameInput> = {};
        if (current) {
            const scalarKeys = ['name', 'type', 'display_name', 'manufacturer', 'year', 'subtype', 'players', 'description',
                'image_url', 'local_image_path', 'wheel_image_path'] as const;
            for (const k of scalarKeys) {
                if (k in fields && ((fields as Record<string, unknown>)[k] ?? null) !== (current[k] ?? null)) {
                    (changed as Record<string, unknown>)[k] = (fields as Record<string, unknown>)[k] ?? null;
                }
            }
            const arrayKeys = ['platforms', 'themes', 'designers'] as const;
            for (const k of arrayKeys) {
                if (k in fields && JSON.stringify((fields as Record<string, unknown>)[k] || []) !== (current[k] || '[]')) {
                    (changed as Record<string, unknown>)[k] = (fields as Record<string, unknown>)[k];
                }
            }
        }
        sets.push('field_sources = ?');
        params.push(stampFieldSources(
            releaseFields(current?.field_sources, opts.release ?? []), changed,
            { presenceBased: true, sourceLabel: opts.source ?? null },
        ));
        params.push(id);

        const result = await db.run(
            `UPDATE global_games SET ${sets.join(', ')} WHERE id = ?`,
            ...params
        );
        return (result.changes ?? 0) > 0;
    }

    /**
     * Updates specific fields on a game identified by source + external ID.
     * Used by background image downloaders to set local_image_path / wheel_image_path
     * after the initial metadata import has returned.
     */
    static async updateBySourceId(
        source: 'opdb' | 'vps' | 'igdb',
        externalId: string | number,
        fields: { local_image_path?: string; wheel_image_path?: string }
    ): Promise<boolean> {
        const db = await getDatabase();
        const col = source === 'opdb' ? 'opdb_id' : source === 'vps' ? 'vps_id' : 'igdb_id';
        const sets: string[] = [];
        const params: any[] = [];

        if (fields.local_image_path !== undefined) {
            sets.push('local_image_path = ?');
            params.push(fields.local_image_path);
        }
        if (fields.wheel_image_path !== undefined) {
            sets.push('wheel_image_path = ?');
            params.push(fields.wheel_image_path);
        }
        if (sets.length === 0) return false;

        // v2.25.0: the background image pass knows its source — stamp artwork.
        sets.push(`field_sources = json_set(COALESCE(field_sources, '{}'), '$.artwork', ?)`);
        params.push(source);

        params.push(externalId);
        const result = await db.run(
            `UPDATE global_games SET ${sets.join(', ')} WHERE ${col} = ? AND ${ARTWORK_NOT_EDITED_SQL}`,
            ...params
        );
        return (result.changes ?? 0) > 0;
    }

    /**
     * Updates image fields on a game identified by its external_url. Used by the
     * Wizard importer's background art pass, keyed on the URL the metadata pass
     * just wrote (the catalog site's per-table page since v2.201.0; the repo
     * folder before that).
     */
    static async updateBySourceUrl(
        externalUrl: string,
        fields: { image_url?: string; local_image_path?: string; wheel_image_path?: string }
    ): Promise<boolean> {
        const db = await getDatabase();
        const sets: string[] = [];
        const params: any[] = [];

        if (fields.image_url !== undefined) {
            sets.push('image_url = COALESCE(image_url, ?)');
            params.push(fields.image_url);
        }
        if (fields.local_image_path !== undefined) {
            sets.push('local_image_path = ?');
            params.push(fields.local_image_path);
        }
        if (fields.wheel_image_path !== undefined) {
            sets.push('wheel_image_path = ?');
            params.push(fields.wheel_image_path);
        }
        if (sets.length === 0) return false;

        // v2.25.0: only the Wizard importer keys by external_url — stamp
        // artwork, but ONLY when this call actually writes it: the local/wheel
        // paths always overwrite, while image_url is COALESCE-kept (existing
        // wins), so an image_url-only call stamps only when the row had none.
        if (fields.local_image_path !== undefined || fields.wheel_image_path !== undefined) {
            sets.push(`field_sources = json_set(COALESCE(field_sources, '{}'), '$.artwork', 'wizard')`);
        } else if (fields.image_url !== undefined) {
            sets.push(`field_sources = CASE WHEN image_url IS NULL
                THEN json_set(COALESCE(field_sources, '{}'), '$.artwork', 'wizard')
                ELSE field_sources END`);
        }

        params.push(externalUrl);
        const result = await db.run(
            `UPDATE global_games SET ${sets.join(', ')} WHERE external_url = ? AND ${ARTWORK_NOT_EDITED_SQL}`,
            ...params
        );
        return (result.changes ?? 0) > 0;
    }

    /**
     * Merges source game into target game. Cascades all FK references across
     * related tables, unions the source's content (themes, designers, table
     * authors, features, download/tutorial/rules URLs) into the target, fills
     * scalar content gaps on the target (description, images, source_rating),
     * then deletes the source row.
     *
     * Identity fields (name, display_name, manufacturer, year, subtype,
     * players) are NEVER pulled from source — the target keeps its identity.
     * External IDs (opdb_id, vps_id, igdb_id, ipdb_url) are filled when the
     * target is missing one and the source has it.
     *
     * Object-array merges (table_download_urls, tutorial_urls, rules_urls)
     * dedup by what they point at, so re-running the merge is idempotent and you don't
     * accumulate duplicate links.
     *
     * `handle`: a migration passes its own connection. `getDatabase()` waits for
     * the migrations to finish, so asking for it from inside one never returns.
     */
    static async merge(targetId: string, sourceId: string, handle?: Database): Promise<{ scoresMoved: number }> {
        const db = handle ?? await getDatabase();
        let scoresMoved = 0;

        await db.exec('BEGIN TRANSACTION');
        try {
            // --- FK cascades ---

            // global_scores: move to target.
            const scoreResult = await db.run(
                `UPDATE global_scores SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            scoresMoved = scoreResult.changes ?? 0;

            // global_leaderboard_cache: drop both entries (rebuilds on next
            // read). The TARGET's too (C14): the cache has no watermark, so
            // the moved scores stayed off the survivor's board until its next
            // new score.
            await db.run(
                `DELETE FROM global_leaderboard_cache WHERE global_game_id IN (?, ?)`,
                sourceId, targetId
            );

            // game_room_game_library / games: simple FK updates.
            await db.run(
                `UPDATE game_room_game_library SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            await db.run(
                `UPDATE games SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );

            // global_game_ratings is unique per player and platform. Where a
            // player rated both games the NEWER opinion stands (as in
            // `moveRoomRatings`): the target's older one goes first, OR IGNORE
            // then moves what does not collide, and the DELETE clears the rest.
            await db.run(
                `DELETE FROM global_game_ratings
                  WHERE global_game_id = ?
                    AND EXISTS (SELECT 1 FROM global_game_ratings s
                                 WHERE s.global_game_id = ? AND s.discord_user_id = global_game_ratings.discord_user_id
                                   AND s.platform = global_game_ratings.platform AND s.updated_at > global_game_ratings.updated_at)`,
                targetId, sourceId
            );
            await db.run(
                `UPDATE OR IGNORE global_game_ratings SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            await db.run(
                `DELETE FROM global_game_ratings WHERE global_game_id = ?`,
                sourceId
            );
            // C23.4.2: where a room's own ratings went follows the game.
            await db.run(
                `UPDATE game_ratings SET moved_to = ? WHERE moved_to = ?`,
                targetId, sourceId
            );

            // global_game_comments has no UNIQUE constraint — plain move.
            await db.run(
                `UPDATE global_game_comments SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );

            // room_game_tags has PRIMARY KEY (game_room_id, global_game_id, tag).
            // Same pattern as ratings — OR IGNORE then sweep.
            await db.run(
                `UPDATE OR IGNORE room_game_tags SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            await db.run(
                `DELETE FROM room_game_tags WHERE global_game_id = ?`,
                sourceId
            );

            // v2.193.0 (W12) - global_game_roms has PRIMARY KEY
            // (global_game_id, rom) and no FK. The source's ROMs now name the
            // target; same OR IGNORE then sweep.
            await db.run(
                `UPDATE OR IGNORE global_game_roms SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            await db.run(
                `DELETE FROM global_game_roms WHERE global_game_id = ?`,
                sourceId
            );

            // C14 (v2.257.0): players' own rows. `player_tables` (My Tables)
            // and `global_game_pins` are declared ON DELETE CASCADE, so before
            // this they were DELETED with the source row instead of moving.
            // Both are unique per player per game: OR IGNORE moves what does
            // not collide, the sweep drops the duplicates (the player already
            // has the target).
            await db.run(
                `UPDATE OR IGNORE player_tables SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            await db.run(`DELETE FROM player_tables WHERE global_game_id = ?`, sourceId);
            // A game is owned generically ('') OR on a set of engines, never
            // both (`PlayerTablesService.setOwnership`): a generic row that met
            // the player's engine rows on the target goes.
            await db.run(
                `DELETE FROM player_tables
                  WHERE global_game_id = ? AND platform = ''
                    AND user_id IN (SELECT user_id FROM player_tables WHERE global_game_id = ? AND platform <> '')`,
                targetId, targetId
            );
            await db.run(
                `UPDATE OR IGNORE global_game_pins SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            await db.run(`DELETE FROM global_game_pins WHERE global_game_id = ?`, sourceId);
            // No FK on these two: they kept pointing at a deleted id.
            // `global_game_tables` is keyed on the VPS table id, so a plain
            // move cannot collide.
            await db.run(
                `UPDATE game_feedback SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            await db.run(
                `UPDATE global_game_tables SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            // C23.3.2: the absorbed row's source records are records of the
            // survivor now (keyed on the record, so a plain move cannot collide).
            await db.run(
                `UPDATE catalogue_records SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );
            // C23.4.4: every score records its catalogue game; no FK, so a
            // merge that left it would strand the absorbed row's scores.
            await db.run(
                `UPDATE score_history SET global_game_id = ? WHERE global_game_id = ?`,
                targetId, sourceId
            );

            // --- Data union onto target ---

            const source = await db.get('SELECT * FROM global_games WHERE id = ?', sourceId) as GlobalGame;
            if (source) {
                const target = await db.get('SELECT * FROM global_games WHERE id = ?', targetId) as GlobalGame;
                if (target) {
                    const updates: string[] = [];
                    const updateParams: any[] = [];

                    // External IDs — fill gaps only.
                    if (!target.opdb_id && source.opdb_id) { updates.push('opdb_id = ?'); updateParams.push(source.opdb_id); }
                    if (!target.vps_id && source.vps_id) { updates.push('vps_id = ?'); updateParams.push(source.vps_id); }
                    if (!target.igdb_id && source.igdb_id) { updates.push('igdb_id = ?'); updateParams.push(source.igdb_id); }
                    if (!target.ipdb_url && source.ipdb_url) { updates.push('ipdb_url = ?'); updateParams.push(source.ipdb_url); }
                    // C14: a link into the Wizard repo's deleted `external/`
                    // folder is dead; it is never carried onto the survivor.
                    if (!target.external_url && source.external_url && !isRetiredWizardExternalUrl(source.external_url)) {
                        updates.push('external_url = ?'); updateParams.push(source.external_url);
                    }

                    // `atgames_id` must survive the merge or the next AtGames
                    // sync re-INSERTS the row it just absorbed: the id would no
                    // longer resolve to anything, dropping that import back to
                    // name matching — the failure this arc removes.
                    //
                    // It carries a partial UNIQUE index, and the target UPDATE
                    // below runs while the source row still exists, so the id
                    // has to be released from the source FIRST. The other
                    // external ids need no such step (none of them is UNIQUE).
                    if (!target.atgames_id && source.atgames_id) {
                        await db.run('UPDATE global_games SET atgames_id = NULL WHERE id = ?', sourceId);
                        updates.push('atgames_id = ?');
                        updateParams.push(source.atgames_id);
                    }
                    if (!target.studio && source.studio) { updates.push('studio = ?'); updateParams.push(source.studio); }

                    // String arrays — union.
                    const unionStrings = (a: string | null | undefined, b: string | null | undefined): string => {
                        const ax: string[] = JSON.parse(a || '[]');
                        const bx: string[] = JSON.parse(b || '[]');
                        return JSON.stringify([...new Set([...ax, ...bx])]);
                    };
                    // C20.2.2: platforms and a picture a super admin set on the
                    // survivor (or took off it) stay as they are.
                    const kept = editedFields(target.field_sources);
                    if (!kept.has('platforms')) {
                        updates.push('platforms = ?'); updateParams.push(unionStrings(target.platforms, source.platforms));
                    }
                    updates.push('themes = ?');       updateParams.push(unionStrings(target.themes, source.themes));
                    updates.push('designers = ?');    updateParams.push(unionStrings(target.designers, source.designers));
                    updates.push('table_authors = ?'); updateParams.push(unionStrings(target.table_authors, source.table_authors));
                    // C14: a README-era Wizard row's file facts (install
                    // method, fps, what ships with it) described a README file
                    // nobody distributes any more; they stay behind, except
                    // that tournament eligibility is kept (`readmeEraFeatureCarry`).
                    if (isReadmeEraWizardRow(source)) {
                        const parse = (raw: string | null | undefined): string[] => {
                            try {
                                const parsed: unknown = JSON.parse(raw || '[]');
                                return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
                            } catch {
                                return [];
                            }
                        };
                        const targetFeatures = parse(target.features);
                        const carried = readmeEraFeatureCarry(parse(source.features), targetFeatures);
                        updates.push('features = ?');
                        updateParams.push(JSON.stringify([...new Set([...targetFeatures, ...carried])]));
                    } else {
                        updates.push('features = ?');     updateParams.push(unionStrings(target.features, source.features));
                    }

                    // The source's NAME becomes an alias on the survivor.
                    //
                    // Without this a merge is undone by the next import: the
                    // source row's spelling no longer exists anywhere, so an
                    // importer using it matches nothing and INSERTS the
                    // duplicate straight back. That is precisely what would
                    // have happened to the Zaccaria/AtGames repair — 84 rows
                    // recreated on the next Steam sync — and to
                    // "JunkYard"/"Junk Yard" on the next AtGames sync.
                    //
                    // Only recorded when it differs from the survivor's own
                    // name AND from its existing aliases, both compared on the
                    // NORMALIZED form: an alias that normalizes to the name is
                    // dead weight, since `findByAlias` is only consulted after
                    // the name walk has already come up empty.
                    const existingAliases: string[] = (() => {
                        try {
                            const parsed = JSON.parse(target.dedup_aliases || '[]');
                            return Array.isArray(parsed) ? parsed.filter(a => typeof a === 'string') : [];
                        } catch {
                            return [];
                        }
                    })();
                    const targetKey = normalizeGameName(target.name);
                    const sourceKey = normalizeGameName(source.name);
                    const alreadyKnown = sourceKey === targetKey
                        || existingAliases.some(a => normalizeGameName(a) === sourceKey);
                    if (source.name && sourceKey && !alreadyKnown) {
                        updates.push('dedup_aliases = ?');
                        updateParams.push(JSON.stringify([...existingAliases, source.name]));
                    }

                    // v2.12.0: when source has an external_url that target
                    // doesn't already have (different URL, and not already in
                    // target's table_download_urls), fold it into target's
                    // table_download_urls as a labeled entry. Without this,
                    // a vpx + vpxs_manual merge dropped the wizard GitHub
                    // link entirely because target's external_url was the
                    // VPS database URL.
                    const labelForSource = (s: GlobalGame): string => s.imported_from || 'merged';
                    const sourceDownloads: Array<{ format?: string; url: string; version?: string }> =
                        (source.table_download_urls ? JSON.parse(source.table_download_urls) as Array<{ format?: string; url: string; version?: string }> : [])
                            // C14: dead `external/` repo links stay behind.
                            .filter(d => !isRetiredWizardExternalUrl(d?.url));
                    if (
                        source.external_url &&
                        target.external_url &&
                        source.external_url !== target.external_url &&
                        !isRetiredWizardExternalUrl(source.external_url) &&
                        !sourceDownloads.some(d => d.url === source.external_url)
                    ) {
                        sourceDownloads.push({ format: labelForSource(source), url: source.external_url });
                    }

                    // Object arrays: append source items the target does not
                    // list yet. Idempotent: re-merging the same pair doesn't
                    // accumulate duplicates.
                    updates.push('table_download_urls = ?'); updateParams.push(addLinks(target.table_download_urls, sourceDownloads));
                    updates.push('tutorial_urls = ?');       updateParams.push(addLinks(target.tutorial_urls, parseLinks(source.tutorial_urls)));
                    updates.push('rules_urls = ?');          updateParams.push(addLinks(target.rules_urls, parseLinks(source.rules_urls)));

                    // v2.12.0: track absorbed sources. Carry forward target's
                    // existing merged_from_sources, plus source's own
                    // merged_from_sources (it may itself have absorbed others
                    // before this merge), plus source's imported_from when it
                    // differs from target's. Excludes target's imported_from
                    // (that's the base).
                    const targetMergedSources: string[] = JSON.parse(target.merged_from_sources || '[]');
                    const sourceMergedSources: string[] = JSON.parse(source.merged_from_sources || '[]');
                    const mergedSourcesSet = new Set([...targetMergedSources, ...sourceMergedSources]);
                    if (source.imported_from && source.imported_from !== target.imported_from) {
                        mergedSourcesSet.add(source.imported_from);
                    }
                    updates.push('merged_from_sources = ?');
                    updateParams.push(JSON.stringify([...mergedSourcesSet]));

                    // Scalar content — fill gaps only. Identity fields (name,
                    // display_name, manufacturer, year, subtype, players)
                    // intentionally excluded; target keeps its identity.
                    if (!target.description && source.description) { updates.push('description = ?'); updateParams.push(source.description); }
                    if (!kept.has('artwork') && !target.image_url && source.image_url && !isRetiredWizardExternalUrl(source.image_url)) { updates.push('image_url = ?'); updateParams.push(source.image_url); }
                    if (!kept.has('artwork') && !target.local_image_path && source.local_image_path) { updates.push('local_image_path = ?'); updateParams.push(source.local_image_path); }
                    if (!kept.has('artwork') && !target.wheel_image_path && source.wheel_image_path) { updates.push('wheel_image_path = ?'); updateParams.push(source.wheel_image_path); }
                    if (target.source_rating == null && source.source_rating != null) { updates.push('source_rating = ?'); updateParams.push(source.source_rating); }
                    if (!target.source_updated_at && source.source_updated_at) { updates.push('source_updated_at = ?'); updateParams.push(source.source_updated_at); }

                    if (updates.length > 0) {
                        updateParams.push(targetId);
                        await db.run(
                            `UPDATE global_games SET ${updates.join(', ')} WHERE id = ?`,
                            ...updateParams
                        );
                    }
                }
            }

            // Delete the source row.
            await db.run('DELETE FROM global_games WHERE id = ?', sourceId);

            await db.exec('COMMIT');
            logInfo(`Merged game ${sourceId} into ${targetId}. Scores moved: ${scoresMoved}`);
        } catch (err) {
            await db.exec('ROLLBACK');
            logError('Game merge failed:', err);
            throw err;
        }
        // C23.4.2: a name two rows held may be one game now; ratings rooms kept for it move there.
        await settleRoomRatings(db)
            .catch(err => logWarn('Game merge: moving room ratings failed (they move when next read):', err));

        return { scoresMoved };
    }

    /**
     * Deletes a game from the catalogue (hard delete).
     *
     * `onlyIf` (C23.6): a SQL condition on the `global_games` row, tested by
     * the DELETE itself; when it does not hold nothing is touched and the
     * answer is false. `beforeCommit` runs in the same transaction, only when
     * the row went; if it throws, the row stays.
     */
    static async delete(id: string, opts: { onlyIf?: string; beforeCommit?: () => Promise<void> } = {}): Promise<boolean> {
        const db = await getDatabase();
        // FK enforcement (S3): global_game_ratings/comments cascade, but
        // global_scores.global_game_id is NOT NULL + NO ACTION (can't unlink) and
        // global_leaderboard_cache has no declared FK — remove both before the
        // parent. Hard delete is destructive by design; use merge() to preserve
        // scores. One transaction.
        await db.exec('BEGIN');
        try {
            let gone = false;
            if (opts.onlyIf) {
                gone = ((await db.run(`DELETE FROM global_games WHERE id = ? AND (${opts.onlyIf})`, id)).changes ?? 0) > 0;
                if (!gone) { await db.exec('COMMIT'); return false; }
            }
            await db.run('DELETE FROM global_scores WHERE global_game_id = ?', id);
            await db.run('DELETE FROM global_leaderboard_cache WHERE global_game_id = ?', id);
            // v2.193.0 (W12) - no FK; the ROM map would otherwise keep naming a gone game.
            await db.run('DELETE FROM global_game_roms WHERE global_game_id = ?', id);
            // C23.3.2: no FK either; the source's next import files its record again.
            await db.run('DELETE FROM catalogue_records WHERE global_game_id = ?', id);
            // v2.296.6 - a pseudo-FK. Every pick carries this link now; unlinked,
            // the game resolves by name again instead of pointing at nothing.
            await db.run('UPDATE games SET global_game_id = NULL WHERE global_game_id = ?', id);
            // C23.4.4: a pseudo-FK too; the scores stay, unplaced.
            await db.run('UPDATE score_history SET global_game_id = NULL WHERE global_game_id = ?', id);
            // C23.4.2: ratings a room gave it are the room's own again.
            await db.run(
                'UPDATE game_ratings SET moved_to = NULL, replaced_rating = NULL, replaced_at = NULL WHERE moved_to = ?', id,
            );
            const result = await db.run('DELETE FROM global_games WHERE id = ?', id);
            gone = gone || (result.changes ?? 0) > 0;
            if (gone) await opts.beforeCommit?.();
            await db.exec('COMMIT');
            return gone;
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
    }

    /**
     * v2.13.0: bulk-merge IPDB-shared duplicate pinball rows.
     *
     * Same IPDB ID across two rows means the same physical machine. The
     * tool merges only the safe cases: same IPDB + same year + compatible
     * manufacturers (same after stripping company-name suffixes like
     * "Electronics", "& Co", "Industries", "do Brasil", and collapsing
     * spaces/punctuation). Skips groups with year disagreements,
     * incompatible manufacturers, or community/digital markers (a row
     * tagged manufacturer="Original" or containing "Zen Studios" / "JP's"
     * is almost certainly a fan recreation that shouldn't merge with the
     * physical machine).
     *
     * Picks the richest row (most external IDs, oldest created_at as
     * tiebreak) as merge target so iScored sync hooks survive. Each merge
     * runs through the existing merge primitive — data unioned, FK refs
     * cascaded.
     */
    static async mergeIpdbDuplicates(opts?: { dryRun?: boolean }): Promise<{
        totalDupGroups: number;
        merged: number;
        skipped: number;
        log: Array<{
            ipdb: string;
            action: 'merged' | 'skipped';
            reason?: string;
            targetId?: string;
            sourceIds?: string[];
            rows: Array<{ id: string; name: string; manufacturer: string | null; year: number | null; imported_from: string | null }>;
        }>;
    }> {
        const db = await getDatabase();
        const dryRun = opts?.dryRun ?? false;

        const allRows = await db.all<Array<{
            id: string;
            name: string;
            manufacturer: string | null;
            year: number | null;
            ipdb_url: string;
            vps_id: string | null;
            opdb_id: string | null;
            igdb_id: number | null;
            imported_from: string | null;
            created_at: string | null;
        }>>(
            `SELECT id, name, manufacturer, year, ipdb_url, vps_id, opdb_id, igdb_id, imported_from, created_at
             FROM global_games WHERE ipdb_url IS NOT NULL AND type = 'pinball'`
        );

        const groups = new Map<string, typeof allRows>();
        for (const r of allRows) {
            const m = (r.ipdb_url || '').match(/id=(\d+)/i);
            if (!m) continue;
            const k = m[1]!;
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k)!.push(r);
        }

        const dups = [...groups.entries()].filter(([, gs]) => gs.length > 1);

        const log: Awaited<ReturnType<typeof GlobalGameService.mergeIpdbDuplicates>>['log'] = [];
        let merged = 0;
        let skipped = 0;

        const summarize = (r: typeof allRows[number]) => ({
            id: r.id,
            name: r.name,
            manufacturer: r.manufacturer,
            year: r.year,
            imported_from: r.imported_from,
        });

        for (const [ipdb, gs] of dups) {
            const rowSummaries = gs.map(summarize);

            // Problematic: any row tagged as a fan/digital recreation.
            const isProblematicRow = (r: typeof allRows[number]): boolean => {
                const mfg = (r.manufacturer || '').toLowerCase();
                const name = (r.name || '').toLowerCase();
                if (mfg === 'original') return true;
                if (mfg.includes('zen studios')) return true;
                // v2.21.3: a "JP's …" name is only a fan-table marker when the
                // manufacturer is ALSO virtual-only/missing. JPSalas's faithful
                // recreations of real machines carry the real manufacturer +
                // year (e.g. "JP's The Lord of the Rings (Stern, 2003)") and
                // are the same machine — the 2026-07-13 prod bulk-merge run
                // skipped 7 such groups that should merge. Fan originals like
                // "JP's Cyclone (Original, 2022)" still trip the mfg checks
                // above.
                if (name.startsWith("jp's") && isVirtualOnlyManufacturer(r.manufacturer)) return true;
                return false;
            };
            if (gs.some(isProblematicRow)) {
                log.push({ ipdb, action: 'skipped', reason: 'community-or-digital', rows: rowSummaries });
                skipped++;
                continue;
            }

            // Year must match exactly across all rows in the group.
            const years = new Set(gs.map(r => r.year));
            if (years.size > 1) {
                log.push({ ipdb, action: 'skipped', reason: 'year-disagreement', rows: rowSummaries });
                skipped++;
                continue;
            }

            // Manufacturer compatibility via normalize-and-compare. Strips
            // common company suffixes/punctuation/whitespace; equal forms
            // are treated as the same company.
            const norm = (m: string | null): string => {
                if (!m) return '';
                let n = m.toLowerCase().trim();
                n = n.replace(/[',.\-&\/’]/g, '');
                n = n.replace(/\s+/g, '');
                // Iterate: strip suffix, repeat in case of compound suffixes.
                const SUFFIX_RE = /(electronics|industries|incorporated|inc|company|corporation|corp|llc|ltd|games?|dobrasil|brasil|gmbh|ag)$/;
                let prev = '';
                while (prev !== n) {
                    prev = n;
                    n = n.replace(SUFFIX_RE, '');
                }
                // v2.21.3: curated corporate-alias map — the same physical-
                // machine maker under a renamed/rebranded/parent-group label.
                // Keyed and valued in NORMALIZED form (post-suffix-strip).
                // Sourced from the 2026-07-13 prod bulk-merge skip list; each
                // pair was human-verified as one company (renames: Bell→Nuova
                // Bell, Allied Leisure→Fascination; trade names: Segasa=Sonic,
                // Cirsa group=Unidesa; spelling variants: MAC, Alvin G,
                // Jocmatic/Joctronic, International Concepts).
                const MFG_ALIASES: Record<string, string> = {
                    'segasa': 'sonic',
                    'nuovabell': 'bell',
                    'alvingco': 'alving',
                    'maguinasmacpinball': 'mac',
                    'macpinball': 'mac',
                    'internationalconcepts': 'international',
                    'fascination': 'alliedleisure',
                    'fascinationint': 'alliedleisure',
                    'fascinationinternational': 'alliedleisure',
                    'unidesa': 'cirsa',
                    'joctronic': 'jocmatic',
                    'spinballsal': 'spinball',
                };
                return MFG_ALIASES[n] ?? n;
            };
            const normalizedMfgs = new Set(gs.map(r => norm(r.manufacturer)));
            if (normalizedMfgs.size > 1 || (normalizedMfgs.size === 1 && [...normalizedMfgs][0] === '')) {
                log.push({ ipdb, action: 'skipped', reason: 'manufacturer-incompatible', rows: rowSummaries });
                skipped++;
                continue;
            }

            // Pick richest row as target.
            const richness = (r: typeof allRows[number]) =>
                (r.vps_id ? 1 : 0) + (r.opdb_id ? 1 : 0) + (r.igdb_id ? 1 : 0);
            const sorted = [...gs].sort((a, b) => {
                const dr = richness(b) - richness(a);
                if (dr !== 0) return dr;
                return (a.created_at || '').localeCompare(b.created_at || '');
            });
            const target = sorted[0]!;
            const sources = sorted.slice(1);

            if (dryRun) {
                log.push({
                    ipdb, action: 'merged',
                    targetId: target.id, sourceIds: sources.map(s => s.id),
                    rows: rowSummaries,
                });
                merged++;
                continue;
            }

            let mergeFailed: string | null = null;
            for (const src of sources) {
                try {
                    await GlobalGameService.merge(target.id, src.id);
                } catch (e: unknown) {
                    const err = e as { message?: string };
                    mergeFailed = err?.message || 'unknown';
                    break;
                }
            }
            if (mergeFailed) {
                log.push({
                    ipdb, action: 'skipped', reason: `merge-failed: ${mergeFailed}`,
                    targetId: target.id, sourceIds: sources.map(s => s.id),
                    rows: rowSummaries,
                });
                skipped++;
            } else {
                log.push({
                    ipdb, action: 'merged',
                    targetId: target.id, sourceIds: sources.map(s => s.id),
                    rows: rowSummaries,
                });
                merged++;
            }
        }

        return {
            totalDupGroups: dups.length,
            merged,
            skipped,
            log,
        };
    }
}
