import { AlertTriangle, BadgeCheck } from 'lucide-react';
import ChipDetail from './ChipDetail';

/**
 * The Arcaid Witness verdict for one witness-sourced score (v2.145.0, P8).
 * Optional throughout: absent on every non-witness row, and on any board
 * rendered from a result frozen before v2.145.0.
 *
 * v2.190.0 (W22) — moved here from `pages/EventDetail.tsx` so the game page and
 * the scoreboard cards render the SAME badge and copy the event page does.
 */
export interface WitnessVerdict {
    status: 'verified' | 'flagged' | 'unwitnessed';
    /**
     * Which tier verified it (v2.148.0, ADR 0021): a joined table `session`, or
     * the cabinet's round-start `checkin` attestation. Optional so a board
     * rendered by an older client/server pair still reads as a session verdict.
     */
    method?: 'session' | 'checkin' | null;
    launchTs: number | null;
    exitTs: number | null;
    durationSec: number | null;
    table: string | null;
    /** `retro` = reconstructed after the fact. Same trust, shown for honesty. */
    via?: 'live' | 'retro' | null;
    checkinTs?: number | null;
    /**
     * `'exit'` (v2.158.0) — a no-ROM table's single score reading, taken when
     * the player left. It can verify (table opened inside the round) or stay
     * unwitnessed (table opened before it), never flag.
     */
    sample?: 'exit' | null;
    /** v2.160.0 — ball-1 restarts in the joined game, and whether the score was a ball-sum floor. */
    restarts?: number | null;
    partial?: boolean | null;
}

/** The copy for a score an event under 'prevent' leaves out (v2.169.0, W20). */
export const NOT_COUNTED_LABEL = 'Not counted: started before the round opened';
export const NOT_COUNTED_TITLE = 'The Arcaid Witness saw this game start before the round opened';
export const FLAGGED_TITLE = 'Witness: this table was launched before the round opened';

/** Trailing notes for a verified-session tooltip: restarts and a partial score. */
function witnessNotes(witness: WitnessVerdict): string {
    const notes: string[] = [];
    if (witness.restarts != null && witness.restarts > 0) {
        notes.push(`${witness.restarts} ball-1 restart${witness.restarts === 1 ? '' : 's'} in this game`);
    }
    if (witness.partial) notes.push('score is a floor — the launcher lost one ball\'s points');
    return notes.length ? ` · ${notes.join(' · ')}` : '';
}

/** `4m 12s` / `47s` — how long the witness saw the table open. */
function playDuration(sec: number): string {
    const clamped = Math.max(0, Math.floor(sec));
    const m = Math.floor(clamped / 60);
    return m > 0 ? `${m}m ${clamped % 60}s` : `${clamped}s`;
}

/**
 * The Arcaid Witness badge for one score (v2.145.0, P8; tiers v2.148.0).
 *
 * A BADGE — under 'prevent' the RANKING already left a flagged score out
 * upstream (ADR 0031); this only shows what the witness saw. `unwitnessed` is
 * the neutral default (most players have no paired device) and renders
 * NOTHING (A42, v2.239.0): the grey "unwitnessed" word read as an accusation
 * on every AtGames-pulled score (owner 2026-11-09). Only ✓ and ⚠ say
 * anything; no mark means nothing to say, as on the scoreboard cards.
 *
 * A check-in verdict shows NO duration on purpose: the cabinet attested it was
 * free before this score, which dates the play but does not measure it.
 */
export function WitnessBadge({ witness }: { witness?: WitnessVerdict | null }) {
    if (!witness) return null;
    if (witness.status === 'verified') {
        if (witness.method === 'checkin') {
            return (
                <ChipDetail
                    className="ml-1 text-neon-green"
                    heading="Checked in"
                    detail="The cabinet checked in after this round opened and before this score — so the table was played inside the round window"
                    label="Arcaid Witness"
                >✓ <span className="text-xs">checked in</span></ChipDetail>
            );
        }
        if (witness.sample === 'exit') {
            return (
                <ChipDetail
                    className="ml-1 text-neon-green"
                    heading="Witnessed"
                    detail="Witnessed: this table has no ROM, so the cabinet read the score once when the player left — and the table was opened inside the round window"
                    label="Arcaid Witness"
                >✓</ChipDetail>
            );
        }
        const played = witness.durationSec != null ? ` · ${playDuration(witness.durationSec)} of play` : '';
        return (
            <ChipDetail
                className="ml-1 text-neon-green"
                heading="Witnessed"
                detail={`Witnessed: launched inside the round window${played}${witnessNotes(witness)}`}
                label="Arcaid Witness"
            >✓</ChipDetail>
        );
    }
    if (witness.status === 'flagged') {
        return (
            <ChipDetail
                className="ml-1 text-neon-amber"
                heading="Flagged by the Witness"
                detail={FLAGGED_TITLE}
                label="Arcaid Witness"
            >⚠</ChipDetail>
        );
    }
    return null;
}

/**
 * A card row's icon marks (B43, B45) — a press opens the reason, like the game
 * page's chips. The icon keeps its size, so no card moves; the area a finger can
 * hit is the `before:` box, 28 px high and as wide as the gaps beside the icon
 * allow, which keeps it off the player's name (a link) and off the rows above and
 * below. `pointer-events-auto` because some styles switch pointer events off
 * around their rows.
 */
const ROW_MARK = "pointer-events-auto relative inline-flex items-center rounded-sm before:absolute before:top-1/2 before:-left-1 before:-right-2 before:h-7 before:-translate-y-1/2 before:content-['']";

/**
 * v2.190.0 (W22) — the scoreboard CARD's mark: a compact warning on a `flagged`
 * score and nothing else. Cards are tight, so a verified or unwitnessed score
 * shows nothing here (the game page carries the full badge). Sized like the
 * cards' verified checkmark it sits beside. `onDark`: the card under the mark
 * is dark whatever the page's theme is, so a light theme's dark ink is no good.
 */
export function WitnessFlagMark({ witness, size = 12, onDark = false }: { witness?: WitnessVerdict | null; size?: number; onDark?: boolean }) {
    if (witness?.status !== 'flagged') return null;
    return (
        <ChipDetail
            className={`${ROW_MARK} ${onDark ? 'text-[var(--sb-on-dark-warn)]' : 'text-neon-amber'}`}
            testId="witness-flag-mark"
            ariaLabel="Witness flagged: started before the round opened"
            heading="Flagged by the Witness"
            detail={FLAGGED_TITLE}
            label="Arcaid Witness"
        >
            <AlertTriangle size={size} aria-hidden="true" />
        </ChipDetail>
    );
}

/** The tick on a score an admin checked by hand, on the cards and the game page (B45). */
export function VerifiedMark({ size = 12, on, onDark = false }: {
    size?: number;
    /** As on `WitnessFlagMark`. */
    onDark?: boolean;
    /** The day it was verified, where the page has it. */
    on?: string;
}) {
    return (
        <ChipDetail
            className={`${ROW_MARK} ${onDark ? 'text-[var(--sb-on-dark-ok)]' : 'text-neon-green'}`}
            testId="verified-mark"
            ariaLabel="Verified score"
            heading="Verified score"
            detail={`Verified by an admin${on ? ` on ${on}` : ''}`}
            label="Checked by hand"
        >
            <BadgeCheck size={size} aria-hidden="true" />
        </ChipDetail>
    );
}
