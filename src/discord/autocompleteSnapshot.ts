import type { Database } from 'sqlite';
import { getDatabase } from '../database/database.js';
import { parsePlatformsList, type QualificationVariant } from '../utils/platformRules.js';
import { rankName } from '../utils/searchRank.js';

/**
 * E2: the rows the catalogue autocompletes (`/pick-game`, `/nominate-picker
 * queue`, `/activate-game`, `/view-stats`) filter on every keystroke, kept for
 * 60 seconds. Discord drops a suggestion list that takes over 3 seconds, and
 * reading and parsing ~4,200 rows per keystroke could.
 *
 * Two kinds of entry, and nothing else may go in here:
 *   - the approved catalogue, which is the same for every room (one copy);
 *   - one room's own game tags, keyed by that room's id.
 * Never anything that depends on who is typing. What must be right at once is
 * read live by the caller: the tournament and its rules, which games are
 * active, queued or recently played. A new catalogue game or room tag shows
 * within a minute; the command itself always checks live.
 */
const TTL_MS = 60_000;
/** One catalogue entry plus the rooms typing in the same minute. */
export const MAX_SNAPSHOTS = 100;

export interface CatalogueVariant extends QualificationVariant {
    id: string;
    name: string;
}

/** Every approved catalogue game of one name (case-insensitive). */
export interface CatalogueName {
    name: string;
    variants: CatalogueVariant[];
}

interface Entry { expiresAt: number; value: Promise<unknown> }

/** Keyed on the database handle, so a reopened database never serves the old one's rows. */
const byDatabase = new WeakMap<Database, Map<string, Entry>>();

/**
 * The stored promise is the in-flight load too, so keystrokes that overlap
 * share one read. A failed load is dropped, so the next keystroke tries again.
 */
async function snapshot<T>(key: string, load: (db: Database) => Promise<T>): Promise<T> {
    const db = await getDatabase();
    const entries = byDatabase.get(db) ?? new Map<string, Entry>();
    byDatabase.set(db, entries);

    const hit = entries.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;

    const entry: Entry = { expiresAt: Date.now() + TTL_MS, value: load(db) };
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > MAX_SNAPSHOTS) entries.delete(entries.keys().next().value!);
    entry.value.catch(() => { if (entries.get(key) === entry) entries.delete(key); });
    return entry.value as Promise<T>;
}

/** How many snapshots are held for the open database. */
export async function snapshotCount(): Promise<number> {
    return byDatabase.get(await getDatabase())?.size ?? 0;
}

/**
 * The approved catalogue by name. One entry per VARIANT inside a name, never a
 * per-column MIN() (v2.144.1): a `GROUP BY LOWER(name)` could pair one
 * variant's platforms with another's features (the Walking Dead miss).
 * Shared between callers: read it, never change it.
 */
export function catalogueSnapshot(): Promise<readonly CatalogueName[]> {
    return snapshot('catalogue', async db => {
        const rows = await db.all(`
            SELECT id, name, type AS mode, platforms, features
            FROM global_games WHERE status = 'approved'
            ORDER BY name, year, id
        `);
        const grouped = new Map<string, CatalogueName>();
        for (const r of rows) {
            const key = r.name.toLowerCase();
            const entry: CatalogueName = grouped.get(key) ?? { name: r.name, variants: [] };
            entry.variants.push({
                id: r.id,
                name: r.name,
                mode: r.mode,
                platforms: parsePlatformsList(r.platforms || '[]'),
                features: parsePlatformsList(r.features || '[]'),
            });
            grouped.set(key, entry);
        }
        return [...grouped.values()];
    });
}

/** One room's tags by lower-cased game name. */
export function roomTagSnapshot(roomId: string): Promise<ReadonlyMap<string, string[]>> {
    return snapshot(`tags:${roomId}`, async () => {
        const { RoomGameTagsService } = await import('../services/RoomGameTagsService.js');
        return RoomGameTagsService.getTagMapByGameNameForRoom(roomId);
    });
}

/** The names that contain what is typed, nearest exact match first (search-relevance, 2026-08-13). */
export function matchTyped(names: readonly CatalogueName[], query: string): CatalogueName[] {
    const typed = query.toLowerCase();
    return names
        .filter(n => n.name.toLowerCase().includes(typed))
        .sort((a, b) => {
            const diff = rankName(a.name, query) - rankName(b.name, query);
            return diff !== 0 ? diff : a.name.localeCompare(b.name);
        });
}
