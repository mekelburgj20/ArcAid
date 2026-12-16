import { LeaderboardService, type LiveCard } from './LeaderboardService.js';
import { GameRoomSettingsService } from './GameRoomSettingsService.js';
import { RoomAccessService } from './RoomAccessService.js';
import { TournamentEntryService } from './TournamentEntryService.js';
import { checkEventSubmission, checkAttemptLimitSubmission, checkSanctionedTypedSubmission } from './EventSubmissionGate.js';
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
 * A Sanctioned table takes no typed score (owner 2026-12-14, W146; ADR 0027
 * decision 4 amended): it is listed with the reason, like a Limited-attempts one.
 *
 * Advice for a screen only. The submit routes decide again when the score
 * arrives; nothing here lets one in.
 */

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

        const tables = await Promise.all(cards.map(async (card): Promise<SubmitTable> => {
            const reason = await this.refusalFor(roomId, userId, card);
            return { ...card, takesTyped: reason === null, reason };
        }));
        return {
            requirePhoto: requirePhoto === 'true',
            blocked: access.ok ? null : access.message ?? 'Join this room first to submit here.',
            tables,
        };
    }

    private static async refusalFor(
        roomId: string, userId: string, card: LiveCard,
    ): Promise<string | null> {
        const gate = await checkEventSubmission({ roomId, gameName: card.gameName, userId });
        if (!gate.ok) return gate.message ?? 'This table is not taking scores right now.';
        // One table name on two open cards: a live event round takes the score by name.
        if (gate.event && gate.event.gameId !== card.gameId) {
            return 'While the event round on this table is live, a score for it goes to the event.';
        }
        const attempts = await checkAttemptLimitSubmission(card.tournamentId);
        if (!attempts.ok) return attempts.message;
        const sanctioned = await checkSanctionedTypedSubmission(card.tournamentId);
        if (!sanctioned.ok) return sanctioned.message;
        const roster = await TournamentEntryService.checkRosterSubmission(card.tournamentId, userId);
        return roster.ok ? null : roster.message;
    }
}
