/**
 * C23.2 (ADR 0053 decision 4): every catalogue row records its source.
 *
 * `global_games.imported_from` names the import that owns the row: the one
 * whose link lists it may replace (`GlobalGameService.upsert`'s `ownsLinks`),
 * the one Old Wizard Rows and the source filter look for. A row a person made
 * (a room's proposal, a CSV import, a pin of a name the catalogue lacked) is
 * `manual`.
 *
 * 282 approved rows had none on 2026-12-02 (catalogue health report): rows
 * from before the importers stamped (the README-era Wizard import, AtGames and
 * Steam Pinball before C9) and the room-made ones. Migration 237 fills them
 * through `inferImportedFrom`; every writer stamps from then on.
 */

import { wizardFolderSlugs } from './wizardLegacy.js';

/** The labels the importers stamp (each importer's `imported_from`). */
export const CATALOGUE_IMPORT_SOURCES = [
    'vps', 'opdb', 'igdb', 'wizard', 'atgames', 'steam-pinball', 'fx-vr', 'fx-classic-vr', 'ra',
    // C20.2.1: a game a room admin added from the arcade list (`ArcadeListService`).
    'mame',
] as const;

/** A row a person made, not an import. */
export const MANUAL_SOURCE = 'manual';

const IMPORT_SOURCES = new Set<string>(CATALOGUE_IMPORT_SOURCES);

/** The ids a row can carry, strongest first (VPS anchors pinball, ADR 0053). */
const ID_ORDER: Array<[keyof SourceEvidence, string]> = [
    ['vps_id', 'vps'],
    ['opdb_id', 'opdb'],
    ['atgames_id', 'atgames'],
    ['igdb_id', 'igdb'],
    ['ra_id', 'ra'],
];

export interface SourceEvidence {
    field_sources?: string | null;
    vps_id?: string | null;
    opdb_id?: string | null;
    atgames_id?: string | number | null;
    igdb_id?: string | number | null;
    ra_id?: string | number | null;
    external_url?: string | null;
    image_url?: string | null;
    table_download_urls?: string | null;
}

export type SourceReason = 'creator' | 'only_source' | 'id' | 'wizard_link' | 'manual';

/**
 * The source a row with no `imported_from` most likely came from, from what
 * the row itself records, strongest evidence first:
 *
 * 1. `creator`: the label `field_sources` gives `name`. An insert stamps
 *    `name` and `type` with the creating source (v2.25.0 on), so an importer
 *    label there is the import that made the row.
 * 2. `only_source`: exactly one importer label anywhere in `field_sources`
 *    (an unstamped insert labels `name` "manual": Steam Pinball's rows before
 *    C9 read `{name: manual, platforms: steam-pinball, ...}`).
 * 3. `id`: the strongest source id it carries (VPS, OPDB, AtGames, IGDB, RA).
 * 4. `wizard_link`: a link into the Wizard repo or the catalog site.
 * 5. `manual`: nothing names an import.
 *
 * Pure; never throws (a malformed `field_sources` is no evidence).
 */
export function inferImportedFrom(row: SourceEvidence): { source: string; reason: SourceReason } {
    let stamps: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(row.field_sources || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stamps = parsed as Record<string, unknown>;
    } catch { /* no evidence */ }

    const creator = stamps['name'];
    if (typeof creator === 'string' && IMPORT_SOURCES.has(creator)) return { source: creator, reason: 'creator' };

    const named = [...new Set(Object.values(stamps).filter((v): v is string => typeof v === 'string' && IMPORT_SOURCES.has(v)))];
    if (named.length === 1) return { source: named[0]!, reason: 'only_source' };

    for (const [column, source] of ID_ORDER) {
        const v = row[column];
        if (v !== null && v !== undefined && String(v).trim() !== '') return { source, reason: 'id' };
    }

    if (wizardFolderSlugs(row).length > 0) return { source: 'wizard', reason: 'wizard_link' };

    return { source: MANUAL_SOURCE, reason: 'manual' };
}
