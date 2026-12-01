import type { GameLeaderboard } from '../ScoreboardComponents';
import { eventPagePath } from '../../lib/tournamentLinks';

/**
 * B35 (owner 2026-11-30) — where a card's "Live event" link leads: the event's
 * own page, for an ACTIVE event round only. Before this the one door was the
 * LIVE banner, which stays hidden for 7 days once closed.
 *
 * `witnessFlagMode` is the board payload's event marker: the server sends it
 * on event rounds and on no other card (`eventOverlayExtras`, W22). Like
 * `tournamentChipLink`, the public board and the admin Leaderboard pass this
 * to the surface and the kiosk does not, so a wall display has no extra link.
 */
export function eventPageLink(slug: string) {
  return (
    lb: Pick<GameLeaderboard, 'tournamentId' | 'gameStatus' | 'witnessFlagMode' | 'eventSlug'>,
  ): string | undefined => {
    if (!slug || !lb.tournamentId || !lb.witnessFlagMode || lb.gameStatus !== 'ACTIVE') return undefined;
    return eventPagePath(slug, lb.eventSlug || lb.tournamentId);
  };
}
