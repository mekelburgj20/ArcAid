import type { WitnessVerdict } from '../WitnessBadge';

/** One score on an event round's board. */
export interface EventScoreRow {
    rank: number;
    identity_key: string;
    discord_user_id?: string;
    iscored_username: string;
    display_name: string | null;
    avatar_hash?: string | null;
    avatar_url?: string | null;
    score: number;
    created_at: string | null;
    elapsed_sec: number | null;
    flagged: boolean;
    participant: boolean;
    witness?: WitnessVerdict | null;
}

/**
 * B36 — the look of the round's score card, in the card's own field names
 * (`GameLeaderboard`); the server's copy is `EventRoundArt`
 * (`EventRoundArtService`). Absent on a Throwdown.
 */
export interface EventRoundArt {
    displayName?: string | null;
    imageUrl?: string | null;
    catalogueStyleId?: string | null;
    logoStyleId?: string | null;
    bgStyleId?: string | null;
    styleHeaderDisabled?: boolean;
    bgZoom?: number | null;
    bgPosX?: number | null;
    bgPosY?: number | null;
    bgHasBg?: number | null;
    logoHasHeader?: number | null;
    catHasBg?: number | null;
    catHasHeader?: number | null;
}

export interface EventRoundBoard {
    roundNo: number;
    gameId: string;
    gameName: string;
    status: string;
    scheduledStartAt: string;
    scheduledEndAt: string;
    scores: EventScoreRow[];
    /**
     * v2.169.0 (W20) — prevent mode: per player, a game the Witness saw start
     * before the round opened, left out of `scores`. Absent on older servers.
     */
    notCounted?: Array<Omit<EventScoreRow, 'rank'>>;
    art?: EventRoundArt | null;
}

/** The score card's own image rule (`resolveImages` in ArcadeCard, Banner and Showcase). */
export function roundCardImages(art: EventRoundArt | null | undefined): { bgImage: string | null; headerImage: string | null } {
    if (!art) return { bgImage: null, headerImage: null };
    const bgId = (art.bgStyleId && art.bgHasBg !== 0) ? art.bgStyleId
        : (art.catalogueStyleId && art.catHasBg !== 0) ? art.catalogueStyleId : null;
    const logoId = (art.logoStyleId && art.logoHasHeader !== 0) ? art.logoStyleId
        : (art.catalogueStyleId && art.catHasHeader !== 0) ? art.catalogueStyleId : null;
    return {
        bgImage: bgId ? `/api/styles/images/backgrounds/${bgId}.png` : art.imageUrl || null,
        headerImage: logoId && !art.styleHeaderDisabled ? `/api/styles/images/headers/${logoId}.png` : null,
    };
}
