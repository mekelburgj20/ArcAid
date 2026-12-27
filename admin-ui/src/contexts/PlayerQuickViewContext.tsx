import { createContext, useContext } from 'react';

/**
 * v2.13.16 — public-side player quick-view modal context.
 *
 * Wrap children in `<PlayerQuickViewProvider>` (typically inside PublicLayout)
 * so any descendant can call `usePlayerQuickView().open({ slug, entry, fromTab })`
 * to pop a lightweight player preview. Same UX pattern as GameQuickView:
 * left-click on a player name shows the modal; modifier-click on the
 * underlying PlayerNameLink falls through to the full /:slug/players/:id page.
 *
 * Modal contents mirror the full PlayerDetail page at a glance — header with
 * avatar + name, stats grid (Games/Wins/Win%/Avg Finish/Top 5%/Streak),
 * Best Game, recent scores list — plus footer links to the full player
 * page (carrying ?from + ?tab for the back link) and the room's All Players
 * page.
 *
 * G23c (v2.271.0): the modal is the Arcaid dialog (`components/parts/Dialog`),
 * a bottom sheet on a phone. The player's name is the title (and the dialog's
 * name); Follow and Compare sit at the end of the body, the two page links are
 * the actions. Escape, a press outside, the × and the sheet's drag close it.
 */
export interface PlayerEntryLike {
  iscored_username: string;
  display_name?: string | null;
  discord_user_id?: string | null;
  avatar_hash?: string | null;
  /** v2.74.0 (S24.1): full avatar URL (Google-linked users). */
  avatar_url?: string | null;
  /** A55: the server's own answer; without it the id decides (`isUnlinkedAtGames`). */
  atgames_unlinked?: boolean;
}

export interface OpenArgs {
  slug: string;
  entry: PlayerEntryLike;
  /** The tab the user came from (e.g., 'tournaments' / 'all-games'), so the
   *  modal's "View full player page" link threads it through to PlayerDetail's
   *  back-link. */
  fromTab?: string | null;
}

export interface ContextValue {
  open: (args: OpenArgs) => void;
}

export const PlayerQuickViewCtx = createContext<ContextValue | null>(null);

/** Hook for triggering the player quick-view modal from any descendant of
 *  PlayerQuickViewProvider. Returns `null` when no provider is mounted — the
 *  quick-view is an optional public-page enhancement, and player-name links are
 *  reused on admin pages (Settings preview, admin Leaderboard) that deliberately
 *  don't mount the provider. Consumers must treat a null result as "no
 *  quick-view" and fall back to plain navigation rather than crashing the page. */
export function usePlayerQuickView(): ContextValue | null {
  return useContext(PlayerQuickViewCtx);
}
