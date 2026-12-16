import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from 'react';
import { PLAYER_REFUSED_EVENT } from '../lib/playerRefused';
import { dropAnyPhoto } from '../lib/sharePhoto';
import { forgetResume } from '../lib/submissionResume';
import { safeReturnPath } from '../lib/returnPath';

interface DiscordUser {
  discordId: string;
  username: string;
  avatar: string | null;
}

interface ViewerAuth {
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

const PLAYER_TOKEN_KEY = 'arcaid_player_token';
const PLAYER_USER_KEY = 'arcaid_player_user';
const PLAYER_REFRESH_KEY = 'arcaid_player_refresh_token';

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

/** The page to come back to: the one asked for when it is a page of this site, else the room's lobby. */
function returnPathFor(returnSlug: string, returnPath?: string): string {
  const lobby = returnSlug === '__global__' ? '/' : `/${returnSlug}/lobby`;
  return safeReturnPath(returnPath) ?? lobby;
}

function isTokenExpired(token: string): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload?.exp) return true;
  return (payload.exp as number) * 1000 < Date.now();
}

async function tryRefreshPlayerToken(): Promise<{ token: string; refreshToken: string; user: DiscordUser } | null> {
  const refreshToken = localStorage.getItem(PLAYER_REFRESH_KEY);
  if (!refreshToken) return null;
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const payload = decodeJwtPayload(data.token);
    if (!payload) return null;
    const user: DiscordUser = {
      discordId: payload.discordId as string,
      username: payload.username as string,
      avatar: (payload.avatar as string) || null,
    };
    localStorage.setItem(PLAYER_TOKEN_KEY, data.token);
    localStorage.setItem(PLAYER_REFRESH_KEY, data.refreshToken);
    localStorage.setItem(PLAYER_USER_KEY, JSON.stringify(user));
    return { token: data.token, refreshToken: data.refreshToken, user };
  } catch {
    return null;
  }
}

function loadStoredSession(): { playerToken: string | null; discordUser: DiscordUser | null } {
  const token = localStorage.getItem(PLAYER_TOKEN_KEY);
  const userStr = localStorage.getItem(PLAYER_USER_KEY);
  if (!token || isTokenExpired(token)) {
    if (!localStorage.getItem(PLAYER_REFRESH_KEY)) {
      localStorage.removeItem(PLAYER_TOKEN_KEY);
      localStorage.removeItem(PLAYER_USER_KEY);
    }
    return { playerToken: null, discordUser: null };
  }
  let discordUser: DiscordUser | null = null;
  try { discordUser = userStr ? JSON.parse(userStr) : null; } catch {}
  return { playerToken: token, discordUser };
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

export function ViewerAuthProvider({ children }: { children: ReactNode }) {
  const stored = loadStoredSession();
  const [playerToken, setPlayerToken] = useState<string | null>(stored.playerToken);
  const [discordUser, setDiscordUser] = useState<DiscordUser | null>(stored.discordUser);

  // Listen for player login events (set by DiscordCallback)
  useEffect(() => {
    const handler = () => {
      const session = loadStoredSession();
      setPlayerToken(session.playerToken);
      setDiscordUser(session.discordUser);
    };
    // The server refused this page's token. When another tab signed in or out
    // since, this one follows; the refresh below handles the token we still hold.
    const onRefused = (e: Event) => {
      if (localStorage.getItem(PLAYER_TOKEN_KEY) !== (e as CustomEvent<string>).detail) handler();
    };
    window.addEventListener('arcaid_player_login', handler);
    window.addEventListener(PLAYER_REFUSED_EVENT, onRefused);
    return () => {
      window.removeEventListener('arcaid_player_login', handler);
      window.removeEventListener(PLAYER_REFUSED_EVENT, onRefused);
    };
  }, []);

  // Auto-refresh: on mount if expired, then every 60s before expiry
  useEffect(() => {
    let refusedAt = 0;
    const refresh = async () => {
      const result = await tryRefreshPlayerToken();
      if (result) {
        setPlayerToken(result.token);
        setDiscordUser(result.user);
      } else if (localStorage.getItem(PLAYER_REFRESH_KEY)) {
        localStorage.removeItem(PLAYER_TOKEN_KEY);
        localStorage.removeItem(PLAYER_USER_KEY);
        localStorage.removeItem(PLAYER_REFRESH_KEY);
        setPlayerToken(null);
        setDiscordUser(null);
      }
    };
    const checkAndRefresh = () => {
      const token = localStorage.getItem(PLAYER_TOKEN_KEY);
      if (!token) {
        if (localStorage.getItem(PLAYER_REFRESH_KEY)) refresh();
        return;
      }
      const payload = decodeJwtPayload(token);
      if (!payload?.exp) return;
      const expiresIn = (payload.exp as number) * 1000 - Date.now();
      if (expiresIn < 5 * 60 * 1000) refresh();
    };
    // A token refused before its time (D24: its account was deleted) ends like an
    // expired one. Once a minute at most: several reads are refused together, and a
    // refresh token works only once.
    const onRefused = (e: Event) => {
      if (localStorage.getItem(PLAYER_TOKEN_KEY) !== (e as CustomEvent<string>).detail) return;
      if (Date.now() - refusedAt < 60_000) return;
      refusedAt = Date.now();
      refresh();
    };
    checkAndRefresh();
    const interval = setInterval(checkAndRefresh, 60_000);
    window.addEventListener(PLAYER_REFUSED_EVENT, onRefused);
    return () => {
      clearInterval(interval);
      window.removeEventListener(PLAYER_REFUSED_EVENT, onRefused);
    };
  }, []);

  const loginWithDiscord = useCallback(async (returnSlug: string, returnPath?: string) => {
    // Store return path so DiscordCallback knows where to send the user back.
    // Default for room pages: /:slug/lobby. Global pages pass returnPath explicitly.
    // (Previously /:slug/picks — users now expect to land on the social hub, not
    // the game-picking surface, after a fresh login.)
    const path = returnPathFor(returnSlug, returnPath);
    localStorage.setItem('arcaid_player_return', path);

    try {
      const res = await fetch('/api/auth/discord');
      const { clientId } = await res.json();
      if (!clientId) return;

      const redirectUri = `${window.location.origin}/auth/discord/callback`;
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'identify',
        state: `player:${returnSlug}`,
        // Discord re-shows the authorization screen on EVERY sign-in unless
        // asked not to — a player reported being prompted to authorize each
        // time they logged in (2026-08-17). `prompt=none` skips it once the
        // user has already granted these scopes; first-time users still see it.
        // Deliberately NOT set on the account-LINK flow in AccountSettings,
        // where that screen is how you choose which Discord account to link.
        prompt: 'none',
      });
      window.location.href = `https://discord.com/api/oauth2/authorize?${params}`;
    } catch {
      // silently fail
    }
  }, []);

  const loginWithGoogle = useCallback(async (returnSlug: string, returnPath?: string) => {
    const path = returnPathFor(returnSlug, returnPath);
    localStorage.setItem('arcaid_player_return', path);

    try {
      const res = await fetch('/api/auth/google');
      const { clientId } = await res.json();
      if (!clientId) return;

      const redirectUri = `${window.location.origin}/auth/google/callback`;
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state: `player:${returnSlug}`,
      });
      window.location.href = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
    } catch {
      // silently fail
    }
  }, []);

  const setViewerAvatar = useCallback((avatar: string | null) => {
    setDiscordUser(prev => {
      if (!prev) return prev;
      const next = { ...prev, avatar };
      // Mirror into localStorage so a reload keeps the new picture rather than
      // reverting to the value captured at login.
      try { localStorage.setItem(PLAYER_USER_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  }, []);

  const logoutPlayer = useCallback(() => {
    // B19, B52: a score photo waiting for its game, and a score form kept for a
    // login, go with the player who brought them.
    void forgetResume();
    void dropAnyPhoto();
    localStorage.removeItem(PLAYER_TOKEN_KEY);
    localStorage.removeItem(PLAYER_USER_KEY);
    localStorage.removeItem(PLAYER_REFRESH_KEY);
    setPlayerToken(null);
    setDiscordUser(null);
  }, []);

  return (
    <ViewerAuthContext.Provider value={{ token: null, discordUser, playerToken, loginWithDiscord, loginWithGoogle, logoutPlayer, setViewerAvatar }}>
      {children}
    </ViewerAuthContext.Provider>
  );
}
