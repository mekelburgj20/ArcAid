import { getDatabase } from '../database/database.js';
import { evaluateMidnight, midnightTitleOf, type MidnightResult } from '../utils/midnightRule.js';
import type { WitnessEvidence } from '../utils/sanctionedRules.js';

/** A play, as far as the midnight rule reads it. */
export type MidnightPlay = {
    rom?: string | null;
    evidence?: WitnessEvidence | null;
    /** Epoch seconds on the DEVICE'S own clock, as it sent them (never corrected). */
    startedTs: number | null;
    endedTs: number | null;
};

/**
 * W123 — feeds the pure rule (`src/utils/midnightRule.ts`) the game a score
 * resolved to. The ingest calls it for every outcome, desktop and cabinet.
 */
export class MidnightService {
    /**
     * The rule's answer for this play where it went, or null when the play is
     * not of a Midnight Madness title.
     *
     * The title comes from the catalogue game the score resolved to: the
     * board's game (`gameId`: its linked catalogue row, and the game's own
     * name, which is what a name match resolved through), the Global row's
     * name (`gameName`), and what the device identified (`identity`, the match
     * keys `VpxScoreIngestService` already resolves; asked only when the
     * others name none of the six). The ROM family is the fallback.
     */
    static async resultFor(play: MidnightPlay, where: {
        gameId?: string | null;
        gameName?: string | null;
        identity?: () => Promise<Iterable<string>>;
    }): Promise<MidnightResult | null> {
        const names: Array<string | null> = [where.gameName ?? null];
        if (where.gameId) {
            const db = await getDatabase();
            const row = await db.get<{ game: string; catalogue: string | null; display: string | null }>(
                `SELECT g.name AS game, gg.name AS catalogue, gg.display_name AS display
                   FROM games g LEFT JOIN global_games gg ON gg.id = g.global_game_id
                  WHERE g.id = ?`,
                where.gameId,
            );
            if (row) names.unshift(row.catalogue, row.display, row.game);
        }
        const title = midnightTitleOf(names, null)
            ?? midnightTitleOf(where.identity ? await where.identity() : [], play.rom);
        return evaluateMidnight({
            title,
            startedTs: play.startedTs,
            endedTs: play.endedTs,
            utcOffset: play.evidence?.utcOffset ?? null,
            midnight: play.evidence?.midnight ?? null,
        });
    }
}
