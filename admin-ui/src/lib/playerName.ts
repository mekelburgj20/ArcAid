/**
 * The user-facing player name (moved from `components/ScoreboardComponents.tsx`, X8).
 */
import { looksLikeUserId } from './looksLikeUserId';

/**
 * Resolves the user-facing player name. Use everywhere a player name renders.
 * Matching/keying logic should still use `iscored_username` (stable identifier);
 * only display strings should call this.
 */
export function playerName(e: { iscored_username: string; display_name?: string | null }): string {
  if (e.display_name) return e.display_name;
  return looksLikeUserId(e.iscored_username) ? 'A player' : e.iscored_username;
}
