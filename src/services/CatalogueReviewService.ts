import { getDatabase } from '../database/database.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { modeForCatalogueType } from '../utils/catalogueType.js';
import { NO_TITLE_MATCH, rankTitle, titleContainsSql, titleLikes, titleTokens } from '../utils/titleMatch.js';
import { CatalogueRecordService, recordKeysOf, type SourceRecordKey } from './CatalogueRecordService.js';
import { CatalogueSameNameService, type SameNameGame } from './CatalogueSameNameService.js';
import { GlobalGameService, type GlobalGame } from './GlobalGameService.js';

/**
 * C23.3.3 (ADR 0053 decision 3) - provisional games and the review queue.
 *
 * An import that cannot be placed on a game already in the catalogue makes a
 * new one. When nothing anchors it on a VPS game, and it comes from a source
 * duplicates come from (Steam, AtGames, the Wizard, FX), the new game is
 * PROVISIONAL (`global_games.provisional_since`): approved and usable at once
 * (play, scores, Global), and listed in Global Catalogue -> New games to
 * review, where the owner keeps it (a game VPS really lacks) or merges it into
 * the right game. A merge is lossless and moves the game's records, so the
 * next import of that table lands on the survivor by its record.
 *
 * Owner 2026-12-03: a real machine only OPDB lists is accepted as before and
 * never queued; so are VPS rows, people's own pinball rows (`manual`) and video
 * games from a source (RetroAchievements, IGDB, the arcade list).
 *
 * C20.2.1: the queue also holds the video and arcade games a room admin TYPED
 * IN (`AddGameService.addByHand` sets `provisional_since` itself; they never
 * pass `startsProvisional`). They are usable meanwhile, and reviewed the same
 * way: kept, or merged into the game they are. An arcade and a video game row
 * may merge (a room cannot always know which a title is filed as); neither
 * merges with pinball.
 *
 * A provisional row an import later anchors on a VPS id (the VPS sync lands on
 * it) is settled by that import (`settleIfAnchored`).
 */

/** The sources whose unanchored new pinball games wait for review. */
export const REVIEW_QUEUE_SOURCES = ['steam-pinball', 'atgames', 'wizard', 'fx-vr', 'fx-classic-vr'] as const;

/** Days a provisional game may wait before the health report flags it. */
export const REVIEW_STALE_DAYS = 7;

/** Whether an import that is about to CREATE a game makes a provisional one. */
export function startsProvisional(input: {
    type?: string | null;
    imported_from?: string | null;
    vps_id?: string | null;
    opdb_id?: string | null; igdb_id?: number | null; atgames_id?: number | null; ra_id?: number | null;
    source_record?: SourceRecordKey | null;
}): boolean {
    if ((input.type || 'pinball') !== 'pinball') return false;
    if (input.vps_id && String(input.vps_id).trim()) return false;
    const source = (input.imported_from ?? '').trim().toLowerCase();
    if (!(REVIEW_QUEUE_SOURCES as readonly string[]).includes(source)) return false;
    // A record with no stable key would have nothing to place it next time.
    return recordKeysOf(input).length > 0;
}

export class CatalogueReviewError extends Error {}

export interface ReviewCandidate {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    vps_id: string | null;
    imported_from: string | null;
    type: string;
    platforms: string[];
}

export interface ReviewItem {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    imported_from: string | null;
    provisional_since: string;
    records: Array<{ source: string; key: string; name: string | null }>;
    /** Games the name walk finds for it (VPS rows first); empty = looks new. */
    candidates: ReviewCandidate[];
    globalScores: number;
    type: string;
    platforms: string[];
    image_url: string | null;
    local_image_path: string | null;
    wheel_image_path: string | null;
    /** The room that typed it in; null for an import's game. */
    added_by_room: { name: string; slug: string } | null;
    /** Games of this name on the other side of the pinball line, which `candidates` never holds. A note (C20.2.2). */
    same_name: SameNameGame[];
}

const MAX_PER_BATCH = 100;

function platformList(json: string | null | undefined): string[] {
    try {
        const v: unknown = JSON.parse(json || '[]');
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
        return [];
    }
}

/** Pinball reviews against pinball; arcade and video games against each other. */
const comparableTypes = (type: string): string[] =>
    modeForCatalogueType(type) === 'pinball' ? [type] : ['arcade', 'video_game'];

function candidateOf(g: GlobalGame): ReviewCandidate {
    return {
        id: g.id, name: g.name, manufacturer: g.manufacturer ?? null, year: g.year ?? null,
        vps_id: g.vps_id ?? null, imported_from: g.imported_from ?? null,
        type: g.type, platforms: platformList(g.platforms),
    };
}

export class CatalogueReviewService {
    /** Every provisional game, oldest first, with its records and the games its name finds. */
    static async list(): Promise<{ items: ReviewItem[] }> {
        const db = await getDatabase();
        const rows = await db.all<Array<{
            id: string; name: string; manufacturer: string | null; year: number | null; type: string;
            imported_from: string | null; provisional_since: string; platforms: string | null;
            image_url: string | null; local_image_path: string | null; wheel_image_path: string | null;
            room_name: string | null; room_slug: string | null;
        }>>(
            `SELECT g.id, g.name, g.manufacturer, g.year, g.type, g.imported_from, g.provisional_since, g.platforms,
                    g.image_url, g.local_image_path, g.wheel_image_path, r.name AS room_name, r.slug AS room_slug
               FROM global_games g
               LEFT JOIN game_rooms r ON r.id = g.submitted_by_room_id
              WHERE g.provisional_since IS NOT NULL AND g.status = 'approved'
              ORDER BY g.provisional_since, g.name`,
        );
        const items: ReviewItem[] = [];
        const sameNames = await CatalogueSameNameService.forGames(rows);
        for (const [i, r] of rows.entries()) {
            const records = (await CatalogueRecordService.forGame(r.id))
                .map(x => ({ source: x.source, key: x.source_key, name: x.name }));
            // No ids or source key in the query, so the walk is by name alone
            // (the row's own records would otherwise find the row itself).
            const found: Array<GlobalGame | null> = [];
            for (const type of [r.type, ...comparableTypes(r.type).filter(t => t !== r.type)]) {
                const { exact, possible } = await GlobalGameService.findCandidates({
                    name: r.name, type, manufacturer: r.manufacturer, year: r.year,
                });
                found.push(exact, ...possible);
            }
            const seen = new Set<string>([r.id]);
            const candidates: ReviewCandidate[] = [];
            for (const g of found) {
                if (!g || seen.has(g.id) || g.status !== 'approved' || g.provisional_since) continue;
                seen.add(g.id);
                candidates.push(candidateOf(g));
            }
            candidates.sort((a, b) => Number(!a.vps_id) - Number(!b.vps_id));
            const scores = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM global_scores WHERE global_game_id = ?`, r.id);
            items.push({
                id: r.id, name: r.name, manufacturer: r.manufacturer, year: r.year,
                imported_from: r.imported_from, provisional_since: r.provisional_since,
                records, candidates: candidates.slice(0, 5), globalScores: scores?.n ?? 0,
                type: r.type, platforms: platformList(r.platforms),
                image_url: r.image_url, local_image_path: r.local_image_path, wheel_image_path: r.wheel_image_path,
                added_by_room: r.room_name && r.room_slug ? { name: r.room_name, slug: r.room_slug } : null,
                same_name: sameNames[i]!.filter(g => modeForCatalogueType(g.type) !== modeForCatalogueType(r.type)),
            });
        }
        return { items };
    }

    /**
     * Approved games a reviewed game may merge into, by name: "Find another
     * game" on its card. Only its own kind (`comparableTypes`), never another
     * game that is itself waiting for review.
     */
    static async searchTargets(q: string, forType: string, limit = 15): Promise<ReviewCandidate[]> {
        const tokens = titleTokens(q ?? '');
        if (tokens.join('').length < 2) return [];
        const types = comparableTypes(forType);
        const db = await getDatabase();
        const rows = await db.all<GlobalGame[]>(
            `SELECT * FROM global_games
              WHERE status = 'approved' AND provisional_since IS NULL AND type IN (${types.map(() => '?').join(', ')})
                AND ${titleContainsSql('name')}
              ORDER BY LENGTH(name) LIMIT 500`,
            ...types, ...titleLikes(q),
        );
        return rows
            .map(g => ({ g, rank: rankTitle(titleTokens(g.name), tokens) }))
            .filter(r => r.rank < NO_TITLE_MATCH)
            .sort((a, b) => a.rank - b.rank || Number(!a.g.vps_id) - Number(!b.g.vps_id) || a.g.name.localeCompare(b.g.name))
            .slice(0, limit)
            .map(r => candidateOf(r.g));
    }

    /** The owner confirms each game is new (no other row is this game): no longer provisional. */
    static async keep(ids: unknown): Promise<{ kept: number }> {
        if (!Array.isArray(ids) || ids.length === 0) throw new CatalogueReviewError('Pick at least one game to keep');
        if (ids.length > MAX_PER_BATCH) throw new CatalogueReviewError(`At most ${MAX_PER_BATCH} games at once`);
        if (ids.some(id => typeof id !== 'string' || !id)) throw new CatalogueReviewError('Each game needs an id');
        const db = await getDatabase();
        let kept = 0;
        for (const id of ids as string[]) {
            const res = await db.run(
                `UPDATE global_games SET provisional_since = NULL WHERE id = ? AND provisional_since IS NOT NULL`, id,
            );
            kept += res.changes ?? 0;
        }
        logInfo(`Catalogue review: ${kept} provisional game(s) kept as new`);
        return { kept };
    }

    /**
     * Merges each provisional game into the game the owner picked, one
     * `GlobalGameService.merge` per pair (scores, ratings, room links and its
     * records move; its name becomes an alias). A malformed batch is refused
     * before anything runs; one failed pair leaves the others merged.
     */
    static async merge(pairs: unknown): Promise<{
        merged: Array<{ sourceId: string; targetId: string; scoresMoved: number }>;
        failed: Array<{ sourceId: string; targetId: string; error: string }>;
    }> {
        if (!Array.isArray(pairs) || pairs.length === 0) throw new CatalogueReviewError('Pick at least one game to merge');
        if (pairs.length > MAX_PER_BATCH) throw new CatalogueReviewError(`At most ${MAX_PER_BATCH} games at once`);
        const sources = new Set<string>();
        for (const p of pairs as Array<{ sourceId?: unknown; targetId?: unknown }>) {
            if (!p || typeof p.sourceId !== 'string' || typeof p.targetId !== 'string' || !p.sourceId || !p.targetId) {
                throw new CatalogueReviewError('Each pair needs a sourceId and a targetId');
            }
            if (p.sourceId === p.targetId) throw new CatalogueReviewError('A game cannot merge into itself');
            if (sources.has(p.sourceId)) throw new CatalogueReviewError('A game is listed twice');
            sources.add(p.sourceId);
        }
        const typed = pairs as Array<{ sourceId: string; targetId: string }>;
        if (typed.some(p => sources.has(p.targetId))) {
            throw new CatalogueReviewError('A survivor is itself being merged away in this batch');
        }

        const db = await getDatabase();
        const result = { merged: [] as Array<{ sourceId: string; targetId: string; scoresMoved: number }>,
            failed: [] as Array<{ sourceId: string; targetId: string; error: string }> };
        for (const { sourceId, targetId } of typed) {
            try {
                const source = await db.get<GlobalGame>(`SELECT * FROM global_games WHERE id = ?`, sourceId);
                if (!source) throw new Error('The game is gone (already merged?)');
                if (!source.provisional_since) throw new Error('Not a game waiting for review');
                const target = await db.get<GlobalGame>(`SELECT * FROM global_games WHERE id = ?`, targetId);
                if (!target) throw new Error('The game to keep was not found');
                if (target.status !== 'approved') throw new Error('The game to keep is not approved');
                if (!comparableTypes(source.type).includes(target.type)) throw new Error(`The game to keep is a ${target.type} game, this one a ${source.type} one`);
                const { scoresMoved } = await GlobalGameService.merge(targetId, sourceId);
                result.merged.push({ sourceId, targetId, scoresMoved });
            } catch (err) {
                const error = err instanceof Error ? err.message : String(err);
                logWarn(`Catalogue review merge ${sourceId} -> ${targetId} refused: ${error}`);
                result.failed.push({ sourceId, targetId, error });
            }
        }
        logInfo(`Catalogue review: ${result.merged.length} merged, ${result.failed.length} failed`);
        return result;
    }

    /**
     * An import carrying a VPS id that landed on a provisional game anchors it
     * on VPS: it is settled (ADR 0053 decision 1, re-anchoring).
     */
    static async settleIfAnchored(gameId: string, input: { vps_id?: string | null }): Promise<void> {
        if (!input.vps_id || !String(input.vps_id).trim()) return;
        const db = await getDatabase();
        const res = await db.run(
            `UPDATE global_games SET provisional_since = NULL WHERE id = ? AND provisional_since IS NOT NULL`, gameId,
        );
        if ((res.changes ?? 0) > 0) logInfo(`Catalogue review: game ${gameId} settled by VPS id ${input.vps_id}`);
    }
}
