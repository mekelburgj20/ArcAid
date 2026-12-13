import crypto from 'crypto';
import { getDatabase } from '../database/database.js';
import { CANONICAL_ENGINES, foldCataloguePlatforms } from '../utils/scoreProvenance.js';
import { modeForCatalogueType, type CatalogueType } from '../utils/catalogueType.js';
import { normalizeGameName, trimCatalogueName } from '../utils/catalogueUtils.js';
import { MANUAL_SOURCE } from '../utils/catalogueSource.js';
import { GlobalGameService, fieldSourcesForInsert, type GlobalGame } from './GlobalGameService.js';

/**
 * A room's proposals for the shared catalogue (C20.1): the check, the pending
 * row and the room's own list, shared by the Add Game form and the CSV import.
 *
 * A proposal is a `global_games` row with `status = 'pending'` that names its
 * room in `submitted_by_room_id`. Approve and reject flip the status; a merge
 * deletes the row. It is written here and not through `GlobalGameService.upsert`
 * because that one files a new row as `approved`.
 */

export interface GameProposalInput {
    name: string;
    type: CatalogueType;
    manufacturer?: string | null | undefined;
    year?: number | null | undefined;
    platforms?: string[] | undefined;
}

/** A game the check found, without who sent it: it may be another room's. */
export interface ProposalMatch {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    type: string;
    platforms: string;
    /** `approved` is in the catalogue; `pending` waits for approval; `rejected` was turned down. */
    status: string;
    from_this_room: boolean;
}

export interface ProposalCheck {
    exact: ProposalMatch | null;
    possible: ProposalMatch[];
}

export interface RoomProposal {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    type: string;
    platforms: string[];
    status: 'pending' | 'rejected';
    submitted_at: string | null;
}

export type ProposalSubmitResult =
    | { ok: true; id: string; name: string }
    | { ok: false; reason: 'invalid'; error: string }
    | { ok: false; reason: 'match'; error: string; exact: ProposalMatch };

/** Engine id by the name a person reads, so a name the refusal lists is also accepted. */
const ENGINE_BY_DISPLAY_NAME = new Map(
    Object.values(CANONICAL_ENGINES).map(e => [e.displayName.toLowerCase(), e.id]),
);

/**
 * Catalogue platforms for what a room sent, or a refusal that names the ones
 * Arcaid knows. An unknown one used to be stored as typed, and such a game then
 * read "Unspecified" everywhere. The refusal lists the platforms of the game's
 * own kind; any known platform is accepted (an arcade game on AtGames).
 */
export function resolveProposalPlatforms(raw: string[] | undefined, type: CatalogueType):
    { ok: true; platforms: string[]; features: string[] } | { ok: false; error: string } {
    const tokens = (raw ?? []).map(p => p.trim()).filter(Boolean);
    const unknown = tokens.filter(t => !ENGINE_BY_DISPLAY_NAME.has(t.toLowerCase())
        && foldCataloguePlatforms([t]).dropped.length > 0);
    if (unknown.length > 0) {
        const video = modeForCatalogueType(type) === 'videogame';
        const known = Object.values(CANONICAL_ENGINES)
            .filter(e => (e.category === 'video') === video)
            .map(e => e.displayName);
        return {
            ok: false,
            error: `Arcaid does not know the platform ${unknown.map(u => `"${u}"`).join(', ')}. Use one of: ${known.join(', ')}.`,
        };
    }
    const fold = foldCataloguePlatforms(tokens.map(t => ENGINE_BY_DISPLAY_NAME.get(t.toLowerCase()) ?? t));
    return { ok: true, platforms: fold.engines, features: fold.features };
}

/** Why a game the check matched cannot be proposed again. */
export function matchRefusal(match: Pick<ProposalMatch, 'status'>): string {
    if (match.status === 'pending') return 'This game is already waiting for approval.';
    if (match.status === 'rejected') return 'This game was proposed before and turned down.';
    return 'A matching game already exists in the catalogue.';
}

export class GameProposalService {
    private static toMatch(roomId: string, g: GlobalGame & { submitted_by_room_id?: string | null }): ProposalMatch {
        return {
            id: g.id, name: g.name, manufacturer: g.manufacturer ?? null, year: g.year ?? null,
            type: g.type, platforms: g.platforms || '[]', status: g.status,
            from_this_room: g.submitted_by_room_id === roomId,
        };
    }

    /** Read-only: what the catalogue, waiting proposals included, already holds. */
    static async check(roomId: string, input: GameProposalInput): Promise<ProposalCheck> {
        const { exact, possible } = await GlobalGameService.findCandidates({
            name: input.name,
            manufacturer: input.manufacturer ?? null,
            year: input.year ?? null,
            type: input.type,
        });
        return {
            exact: exact ? this.toMatch(roomId, exact) : null,
            possible: possible.map(g => this.toMatch(roomId, g)),
        };
    }

    /** Files the proposal. The check runs again here: another admin may have been quicker. */
    static async submit(roomId: string, submittedByUserId: string | null, input: GameProposalInput): Promise<ProposalSubmitResult> {
        // C23.7: a catalogue name is stored trimmed.
        const name = trimCatalogueName(input.name);
        if (!name) return { ok: false, reason: 'invalid', error: 'A game needs a name' };
        const resolved = resolveProposalPlatforms(input.platforms, input.type);
        if (!resolved.ok) return { ok: false, reason: 'invalid', error: resolved.error };

        const { exact } = await this.check(roomId, { ...input, name });
        if (exact) return { ok: false, reason: 'match', error: matchRefusal(exact), exact };

        const db = await getDatabase();
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const manufacturer = input.manufacturer ?? null;
        const year = input.year ?? null;
        // This insert bypasses `upsert`, so it writes what upsert would: the
        // folded platforms and features (ADR 0016), the stored dedup key
        // (migration 130) and the row's source (C23.2, ADR 0053 decision 4).
        await db.run(
            `INSERT INTO global_games (
                id, name, normalized_name, manufacturer, year, type, platforms, features, status,
                submitted_by_user_id, submitted_by_room_id, submitted_at, created_at,
                imported_from, imported_at, field_sources
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
            id, name, normalizeGameName(name), manufacturer, year, input.type,
            JSON.stringify(resolved.platforms), JSON.stringify(resolved.features),
            submittedByUserId, roomId, now, now, MANUAL_SOURCE, now,
            fieldSourcesForInsert({ name, type: input.type, manufacturer, year, platforms: resolved.platforms }, MANUAL_SOURCE),
        );
        return { ok: true, id, name };
    }

    /**
     * The room's proposals that are not in the catalogue: waiting first, then
     * turned down, newest first. An approved one is in the library itself, and
     * a merged one is gone (its row was folded into the game it duplicated).
     */
    static async listForRoom(roomId: string): Promise<RoomProposal[]> {
        const db = await getDatabase();
        const rows = await db.all<Array<Omit<RoomProposal, 'platforms'> & { platforms: string | null }>>(
            `SELECT id, name, manufacturer, year, type, platforms, status, submitted_at
               FROM global_games
              WHERE submitted_by_room_id = ? AND status IN ('pending', 'rejected')
              ORDER BY status = 'rejected', submitted_at DESC, name COLLATE NOCASE
              LIMIT 500`,
            roomId,
        );
        return rows.map(r => ({ ...r, platforms: JSON.parse(r.platforms || '[]') as string[] }));
    }
}
