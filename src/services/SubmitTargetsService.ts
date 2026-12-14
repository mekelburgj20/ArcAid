import { LeaderboardService, type LiveCard } from './LeaderboardService.js';
import { GameRoomSettingsService } from './GameRoomSettingsService.js';
import { RoomAccessService } from './RoomAccessService.js';
import { TournamentEntryService } from './TournamentEntryService.js';
import { checkEventSubmission, checkAttemptLimitSubmission } from './EventSubmissionGate.js';
import { normalizeIntegrityMode } from '../utils/sanctionedRules.js';
import { getDatabase } from '../database/database.js';
import type { TokenPayload } from '../api/auth.js';

/**
 * B19 - where a typed score can go in one room: the choices on `/share`.
 *
 * The list is the room board's own open cards (`LeaderboardService.getLiveCards`:
 * the shared open-card rule, the board's order, so a paused table is listed and
 * a finished one is not). Each card is asked the questions the submit routes
 * ask, through the same gate functions, and a card that would be refused comes
 * back with the refusal's own words instead of a dead end.
 *
 * Advice for a screen only. The submit routes decide again when the score
 * arrives; nothing here lets one in.
 */

export const SANCTIONED_WITNESS_ONLY_MESSAGE =
    'This tournament is Sanctioned, so its scores come from Arcaid Witness only.';

export interface SubmitTable extends LiveCard {
    takesTyped: boolean;
    /** Why a typed score is refused, in words for the player; null when it is taken. */
    reason: string | null;
}

export interface SubmitTargets {
    requirePhoto: boolean;
    /** The room refuses this player's scores altogether (not a member); null when it takes them. */
    blocked: string | null;
    tables: SubmitTable[];
}

export class SubmitTargetsService {
    static async listForRoom(roomId: string, userId: string, token: TokenPayload | null): Promise<SubmitTargets> {
        const [cards, requirePhoto, access] = await Promise.all([
            LeaderboardService.getLiveCards(roomId),
            GameRoomSettingsService.get(roomId, 'REQUIRE_SCORE_PHOTO'),
            RoomAccessService.checkMayWrite(roomId, userId, token),
        ]);
        const sanctioned = await this.sanctionedTournaments(cards);

        const tables = await Promise.all(cards.map(async (card): Promise<SubmitTable> => {
            const reason = await this.refusalFor(roomId, userId, card, sanctioned);
            return { ...card, takesTyped: reason === null, reason };
        }));
        return {
            requirePhoto: requirePhoto === 'true',
            blocked: access.ok ? null : access.message ?? 'Join this room first to submit here.',
            tables,
        };
    }

    private static async refusalFor(
        roomId: string, userId: string, card: LiveCard, sanctioned: Set<string>,
    ): Promise<string | null> {
        const gate = await checkEventSubmission({ roomId, gameName: card.gameName, userId });
        if (!gate.ok) return gate.message ?? 'This table is not taking scores right now.';
        // One table name on two open cards: a live event round takes the score by name.
        if (gate.event && gate.event.gameId !== card.gameId) {
            return 'While the event round on this table is live, a score for it goes to the event.';
        }
        const attempts = await checkAttemptLimitSubmission(card.tournamentId);
        if (!attempts.ok) return attempts.message;
        if (card.tournamentId && sanctioned.has(card.tournamentId)) return SANCTIONED_WITNESS_ONLY_MESSAGE;
        const roster = await TournamentEntryService.checkRosterSubmission(card.tournamentId, userId);
        return roster.ok ? null : roster.message;
    }

    private static async sanctionedTournaments(cards: LiveCard[]): Promise<Set<string>> {
        const ids = [...new Set(cards.map(c => c.tournamentId).filter((id): id is string => !!id))];
        if (ids.length === 0) return new Set();
        const db = await getDatabase();
        const rows = await db.all<Array<{ id: string; integrity_mode: string | null }>>(
            `SELECT id, integrity_mode FROM tournaments WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids,
        );
        return new Set(rows.filter(r => normalizeIntegrityMode(r.integrity_mode) === 'sanctioned').map(r => r.id));
    }
}
