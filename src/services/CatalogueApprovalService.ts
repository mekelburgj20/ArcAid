import { getDatabase } from '../database/database.js';
import { logError, logInfo } from '../utils/logger.js';
import { isProviderUserId } from '../utils/identityProvider.js';
import { isCatalogueType } from '../utils/catalogueType.js';
import { parsePlatformsList } from '../utils/platformRules.js';
import { titleContainsSql, titleLikes, titleTokens } from '../utils/titleMatch.js';
import { CatalogueSameNameService, type SameNameGame } from './CatalogueSameNameService.js';
import { resolveUserLabels } from './PlayerProfileResolver.js';

/**
 * Super Admin -> Approvals (C20.2.2): the games waiting for approval, a page
 * at a time, and approving one or many.
 *
 * Two kinds wait here: what a room sent (pinball tables and CSV rows, see
 * `GameProposalService`) and IGDB's bulk import, which can be thousands of
 * rows and never wrote `submitted_at`. So a page is ordered by
 * `COALESCE(submitted_at, created_at)`, newest first, with the id as the tie
 * break (a bulk import writes many rows in one second), and rooms' own games
 * come before the bulk.
 */

/** Games one approve call takes; also the most a page holds. */
export const APPROVE_MAX = 200;

export class CatalogueApprovalError extends Error {}

export interface PendingGame {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    type: string;
    platforms: string[];
    imported_from: string | null;
    image_url: string | null;
    local_image_path: string | null;
    wheel_image_path: string | null;
    waiting_since: string;
    room: { name: string; slug: string } | null;
    /** Who sent it, resolved to a name; never an id. Null when nobody or not known. */
    sent_by: string | null;
    same_name: SameNameGame[];
}

export interface PendingPage { data: PendingGame[]; total: number; nextCursor: string | null }

export interface ApproveResult {
    approved: Array<{ id: string; name: string }>;
    failed: Array<{ id: string; name: string | null; error: string }>;
}

const SINCE = 'COALESCE(gg.submitted_at, gg.created_at)';
const FROM_ROOM = '(gg.submitted_by_room_id IS NOT NULL)';

/** `<1|0 from a room>|<waiting since>|<id>`: the last row of a page. */
function readCursor(cursor: string | null | undefined): [number, string, string] | null {
    const m = /^([01])\|([^|]*)\|(.+)$/.exec(cursor ?? '');
    return m ? [Number(m[1]), m[2]!, m[3]!] : null;
}

export class CatalogueApprovalService {
    static async list(opts: { limit?: number; cursor?: string | null; q?: string; type?: string; from?: string } = {}): Promise<PendingPage> {
        const db = await getDatabase();
        const limit = Math.min(Math.max(Math.trunc(opts.limit || 50), 1), APPROVE_MAX);
        const where = [`gg.status = 'pending'`];
        const params: unknown[] = [];
        if (isCatalogueType(opts.type)) { where.push('gg.type = ?'); params.push(opts.type); }
        if (opts.from === 'rooms') where.push(FROM_ROOM);
        if (opts.from === 'imports') where.push(`NOT ${FROM_ROOM}`);
        const q = (opts.q ?? '').trim().slice(0, 200);
        if (titleTokens(q).length > 0) { where.push(titleContainsSql('gg.name')); params.push(...titleLikes(q)); }

        const total = (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM global_games gg WHERE ${where.join(' AND ')}`, ...params))?.n ?? 0;

        const at = readCursor(opts.cursor);
        const rows = await db.all<Array<Omit<PendingGame, 'platforms' | 'room' | 'sent_by' | 'same_name'> & {
            platforms: string | null; from_room: number; sent_by_id: string | null; room_name: string | null; room_slug: string | null;
        }>>(
            `SELECT gg.id, gg.name, gg.manufacturer, gg.year, gg.type, gg.platforms, gg.imported_from,
                    gg.image_url, gg.local_image_path, gg.wheel_image_path,
                    ${SINCE} AS waiting_since, ${FROM_ROOM} AS from_room,
                    gg.submitted_by_user_id AS sent_by_id, r.name AS room_name, r.slug AS room_slug
               FROM global_games gg
               LEFT JOIN game_rooms r ON r.id = gg.submitted_by_room_id
              WHERE ${where.join(' AND ')}
                ${at ? `AND (${FROM_ROOM}, ${SINCE}, gg.id) < (?, ?, ?)` : ''}
              ORDER BY ${FROM_ROOM} DESC, ${SINCE} DESC, gg.id DESC
              LIMIT ?`,
            ...params, ...(at ?? []), limit + 1,
        );
        const page = rows.slice(0, limit);
        const [names, sameNames] = await Promise.all([
            resolveUserLabels(page.flatMap(r => r.sent_by_id ? [r.sent_by_id] : [])),
            CatalogueSameNameService.forGames(page),
        ]);
        const last = page[page.length - 1];
        return {
            total,
            nextCursor: rows.length > limit && last ? `${last.from_room}|${last.waiting_since}|${last.id}` : null,
            data: page.map(({ platforms, sent_by_id, room_name, room_slug, from_room: _from, ...r }, i) => ({
                ...r,
                platforms: parsePlatformsList(platforms || '[]'),
                room: room_name && room_slug ? { name: room_name, slug: room_slug } : null,
                // A room password login has a name and no profile; an id nothing
                // resolves stays off the page.
                sent_by: sent_by_id ? names[sent_by_id] ?? (isProviderUserId(sent_by_id) ? null : sent_by_id) : null,
                same_name: sameNames[i]!,
            })),
        };
    }

    /**
     * Approves each game still waiting. One that is gone or already decided
     * is reported by name and does not stop the rest; a malformed list is
     * refused before anything is written.
     */
    static async approve(ids: unknown, reviewer: string): Promise<ApproveResult> {
        if (!Array.isArray(ids) || ids.length === 0) throw new CatalogueApprovalError('Pick at least one game to approve');
        if (ids.some(id => typeof id !== 'string' || !id)) throw new CatalogueApprovalError('Each game needs an id');
        const wanted = [...new Set(ids as string[])];
        if (wanted.length > APPROVE_MAX) throw new CatalogueApprovalError(`At most ${APPROVE_MAX} games at once`);

        const db = await getDatabase();
        const rows = await db.all<Array<{ id: string; name: string }>>(
            `SELECT id, name FROM global_games WHERE id IN (${wanted.map(() => '?').join(', ')})`, ...wanted,
        );
        const names = new Map(rows.map(r => [r.id, r.name]));
        const result: ApproveResult = { approved: [], failed: [] };
        for (const id of wanted) {
            const name = names.get(id) ?? null;
            if (name === null) { result.failed.push({ id, name, error: 'Not there any more (merged or deleted).' }); continue; }
            try {
                const res = await db.run(
                    `UPDATE global_games SET status = 'approved', reviewed_by = ? WHERE id = ? AND status = 'pending'`,
                    reviewer, id,
                );
                if ((res.changes ?? 0) === 1) { result.approved.push({ id, name }); continue; }
                const now = await db.get<{ status: string }>('SELECT status FROM global_games WHERE id = ?', id);
                result.failed.push({ id, name, error: now?.status === 'approved' ? 'Already approved.' : now?.status === 'rejected' ? 'Turned down in the meantime.' : 'Not waiting any more.' });
            } catch (error) {
                logError(`Catalogue approve ${id} failed:`, error);
                result.failed.push({ id, name, error: 'Could not be saved. Try again.' });
            }
        }
        logInfo(`Catalogue approvals: ${result.approved.length} approved, ${result.failed.length} not`);
        return result;
    }
}
