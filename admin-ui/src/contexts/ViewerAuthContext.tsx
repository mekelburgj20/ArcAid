import { createContext, useContext } from 'react';

// The viewer's login as the app sees it. The provider that owns it (the stored
// session, refresh, login and logout) is `ViewerAuthProvider.tsx` (X8).

export interface DiscordUser {
  discordId: string;
  username: string;
  avatar: string | null;
}

export interface ViewerAuth {
  /** Admin token (for password-protected rooms) */
  token: string | null;
  /** Discord player session */
  discordUser: DiscordUser | null;
  playerToken: string | null;
  /**
   * Initiate Discord OAuth login from a public page.
   *
   * `returnSlug` is the room slug to return to (for room pages), or
   * `__global__` for non-room pages like /scoreboard. Pass `returnPath`
   * to override the default return URL after the OAuth round trip.
   */
  loginWithDiscord: (returnSlug: string, returnPath?: string) => void;
  /**
   * v2.35.0 — Google OAuth login, mirroring loginWithDiscord's return-path
   * and `state` conventions exactly (same localStorage key, same
   * `player:<slug>` state prefix so GoogleCallback/DiscordCallback share the
   * same return-routing logic).
   */
  loginWithGoogle: (returnSlug: string, returnPath?: string) => void;
  /** Log out the player session */
  logoutPlayer: () => void;
  /**
   * Patch the cached viewer avatar in place (2026-08-18).
   *
   * The nav renders `discordUser.avatar`, which comes from the JWT claim
   * captured at login and cached in localStorage — NOT from user_profiles. So
   * changing the avatar-source preference in Account Settings updated the
   * database and left every other surface showing the old picture until the
   * token happened to refresh, up to 24h later. Account Settings calls this so
   * the change is visible immediately; login now mints the effective avatar
   * too, so the two agree from the next sign-in onward.
   */
  setViewerAvatar: (avatar: string | null) => void;
}

export const ViewerAuthContext = createContext<ViewerAuth>({
  token: null,
  discordUser: null,
  playerToken: null,
  loginWithDiscord: () => {},
  loginWithGoogle: () => {},
  logoutPlayer: () => {},
  setViewerAvatar: () => {},
});

export function useViewerAuth() {
  return useContext(ViewerAuthContext);
}

/** Build headers object for fetch calls in password-protected rooms. */
export function useViewerHeaders(): Record<string, string> {
  const { token } = useViewerAuth();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Build headers for player-authenticated API calls (Discord login). */
export function usePlayerHeaders(): Record<string, string> {
  const { playerToken } = useViewerAuth();
  return playerToken ? { Authorization: `Bearer ${playerToken}` } : {};
}
