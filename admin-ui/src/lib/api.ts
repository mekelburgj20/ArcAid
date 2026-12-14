const BASE = '/api';

let authToken: string | null = localStorage.getItem('arcaid_token');

export function setToken(token: string | null) {
  authToken = token;
  if (token) {
    localStorage.setItem('arcaid_token', token);
  } else {
    localStorage.removeItem('arcaid_token');
  }
}

export function getToken(): string | null {
  return authToken;
}

export function isAuthenticated(): boolean {
  return !!authToken;
}

/** Reads the `role` claim from the current admin JWT without verifying its
 * signature — for FE routing/gating only (the server re-verifies every call).
 * Returns null if there's no token or it can't be decoded. */
export function getTokenRole(): string | null {
  if (!authToken) return null;
  try {
    const parts = authToken.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.role === 'string' ? payload.role : null;
  } catch {
    return null;
  }
}

/** Reads the `discordId` claim from the current admin JWT without verifying
 * its signature — feature/admin-users-card Task B, so the guild admin
 * typeahead can exclude the viewer from their own suggestion list. Same
 * decode-only caveat as `getTokenRole`. Returns null if there's no token,
 * it can't be decoded, or the admin authenticated via local username/password
 * (no `discordId` claim in that case). */
export function getTokenDiscordId(): string | null {
  if (!authToken) return null;
  try {
    const parts = authToken.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.discordId === 'string' ? payload.discordId : null;
  } catch {
    return null;
  }
}

export function getAnonUserId(): string {
  let id = localStorage.getItem('arcaid_anon_id');
  if (!id) {
    id = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('arcaid_anon_id', id);
  }
  return id;
}

/** Extract the room slug from the current URL path, if any. */
export function getSlugFromPath(): string | null {
  const path = window.location.pathname;
  // Match /:slug/admin/* pattern
  const match = path.match(/^\/([^/]+)\/admin(\/|$)/);
  return match ? match[1] : null;
}

async function tryRefreshAdminToken(): Promise<string | null> {
  const refreshToken = localStorage.getItem('arcaid_admin_refresh_token');
  if (!refreshToken) return null;
  try {
    const res = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    setToken(data.token);
    localStorage.setItem('arcaid_admin_refresh_token', data.refreshToken);
    return data.token;
  } catch {
    return null;
  }
}

/**
 * The message for a failed response whose body is not JSON (a proxy error
 * page, a timeout). It names the status, which is the only clue left; the old
 * bare "Request failed" gave the admin nothing to report.
 */
function nonJsonFailure(res: Response): string {
  return `Request failed (HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''})`;
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(options?.headers as Record<string, string> || {}),
  };

  headers['x-user-id'] = getAnonUserId();

  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  if (options?.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${BASE}${path}`, { ...options, headers });

  if (res.status === 401) {
    const newToken = await tryRefreshAdminToken();
    if (newToken) {
      headers['Authorization'] = `Bearer ${newToken}`;
      const retryRes = await fetch(`${BASE}${path}`, { ...options, headers });
      if (!retryRes.ok) {
        const error = await retryRes.json().catch(() => ({ error: nonJsonFailure(retryRes) }));
        throw new ApiError(error.error || `HTTP ${retryRes.status}`, retryRes.status, error);
      }
      return retryRes.json();
    }
    setToken(null);
    localStorage.removeItem('arcaid_admin_refresh_token');
    const slug = getSlugFromPath();
    if (slug) {
      window.location.href = `/${slug}/login`;
    } else {
      // Expired session outside a room context = a super admin on /admin/*.
      // Their login form lives at the obscure /superadmin (2026-08-19).
      window.location.href = '/superadmin';
    }
    throw new Error('Session expired');
  }

  if (!res.ok) {
    const error = await res.json().catch(() => ({ error: nonJsonFailure(res) }));
    throw new ApiError(error.error || `HTTP ${res.status}`, res.status, error);
  }
  return res.json();
}

/**
 * An HTTP failure that keeps the server's PARSED BODY, not just its message.
 *
 * `request` used to flatten every non-OK response to `new Error(error.error)`,
 * which discarded structured fields the caller needed — the tournament-delete
 * blocker list worked around it with a raw fetch, and a Throwdown rematch needs
 * the `existingCode` a 409 carries so it can send the player to the challenge
 * that already exists instead of showing them an error.
 *
 * Purely additive: `message` is unchanged, so every existing `catch` that reads
 * `err.message` behaves exactly as before.
 */
export class ApiError extends Error {
    // Written longhand rather than as constructor parameter properties —
    // admin-ui compiles with `erasableSyntaxOnly`, which forbids those.
    status: number;
    body: Record<string, unknown>;

    constructor(message: string, status: number, body: Record<string, unknown>) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.body = body;
    }
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body: unknown) => request<T>(path, {
    method: 'POST',
    body: JSON.stringify(body),
  }),
  put: <T>(path: string, body: unknown) => request<T>(path, {
    method: 'PUT',
    body: JSON.stringify(body),
  }),
  patch: <T>(path: string, body: unknown) => request<T>(path, {
    method: 'PATCH',
    body: JSON.stringify(body),
  }),
  delete: <T>(path: string, body?: unknown) => request<T>(path, {
    method: 'DELETE',
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }),
  /**
   * Trigger a binary file download for an authenticated endpoint.
   * api.get expects res.json(); for binary payloads we fetch the blob with the
   * admin Bearer + x-user-id header and synthesize a temporary anchor click.
   */
  download: async (path: string, filename?: string) => {
    const headers: Record<string, string> = {};
    headers['x-user-id'] = getAnonUserId();
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const res = await fetch(`${BASE}${path}`, { headers });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: 'Download failed' }));
      throw new Error(error.error || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    if (filename) a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
  /** Upload multipart form data (for file uploads). `PUT` for a picture that comes with an edit. */
  upload: <T>(path: string, formData: FormData, method: 'POST' | 'PUT' = 'POST') => {
    const headers: Record<string, string> = {};
    headers['x-user-id'] = getAnonUserId();
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    // Do NOT set Content-Type — browser sets it with boundary for multipart
    return fetch(`${BASE}${path}`, { method, body: formData, headers })
      .then(async res => {
        if (res.status === 401) {
          setToken(null);
          const slug = getSlugFromPath();
          window.location.href = slug ? `/${slug}/login` : '/superadmin';
          throw new Error('Session expired');
        }
        if (!res.ok) {
          const error = await res.json().catch(() => ({ error: 'Upload failed' }));
          throw new ApiError(error.error || `HTTP ${res.status}`, res.status, error);
        }
        return res.json() as Promise<T>;
      });
  },
};

/**
 * Submit-moment ranking (S5). Computed best-effort by the BE after an insert
 * and attached to the JSON of the four submit paths: /submit-score,
 * /freeplay-score, /global/scores, and /submission-drafts/:state/commit.
 *
 * These submits are issued via raw fetch inside SubmissionSheet.tsx (they need
 * FormData + the player Bearer token, which api.upload can't supply — it
 * injects the admin token), so this type is the single shared home for the
 * rank shape rather than a function return. Any field may be null:
 * the helper returns an all-null object on failure, and gap/previousBest are
 * null when the submitter is rank #1 or it's their first-ever submission.
 */
export interface SubmitRank {
  // rank/totalPlayers (not just the gaps) are null when the BE's best-effort
  // computation failed — it returns an all-null object rather than throwing.
  // The success card treats a null rank as "no rank" and shows plain success.
  rank: number | null;
  totalPlayers: number | null;
  previousBest: number | null;
  gapToNext: number | null;
  gapToFirst: number | null;
}

/** Shape of the JSON returned by the score-submit endpoints (S5). */
export interface SubmitScoreResponse {
  displayName?: string;
  suffixed?: boolean;
  requested?: string;
  rank?: SubmitRank | null;
}
