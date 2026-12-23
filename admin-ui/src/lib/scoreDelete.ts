/**
 * Per-row score deletion — the shared ownership gate and the fetch call,
 * v2.108.0 (F2).
 *
 * Backs `DELETE /api/rooms/:roomId/score-history/:historyId`, whose server-side
 * tiers are: super_admin → any row; room_admin → any row in a room they
 * administer; player → only rows where `submitted_by_user_id` matches their own
 * Discord id. `canDeleteRow` mirrors those tiers so the UI doesn't offer a
 * button that will 403 — it is NOT the enforcement point.
 */

import type { ViewerClaims } from './viewerClaims';
import { isRoomAdminFor } from './viewerClaims';
import { isWitnessedScore } from './provenanceDisplay';

/** The subset of a ranked/history row this gate reads. */
export interface DeletableRowLike {
  /** `score_history.id`. Absent means the producer didn't ship one — not deletable. */
  history_id?: number | null;
  id?: number | null;
  /**
   * RAW `score_history.submitted_by_user_id`. NEVER `discord_user_id`: that one
   * is a resolved DISPLAY identity (an `iscored:*` synthetic resolves through
   * `user_mappings`), so an alias holder would inherit delete rights over rows
   * they never submitted.
   */
  submitted_by_user_id?: string | null;
  /**
   * `tournament` | `sync` | `community` — deletable since v2.108.0 — plus the
   * AUTO-POSTED `vpx` | `atgames` since v2.156.0 (ADR 0024).
   */
  source?: string | null;
}

/** Every `score_history.source` the per-row delete endpoint accepts. */
const DELETABLE_SOURCES = new Set(['tournament', 'sync', 'community', 'vpx', 'atgames']);

/** The one extra sentence a delete confirmation shows for an auto-posted row. */
export const AUTO_POSTED_DELETE_NOTE =
  'Deleting it also stops the cabinet from posting this same score again.';

/**
 * The full confirmation text for deleting `row`: the caller's own question,
 * plus `AUTO_POSTED_DELETE_NOTE` when a paired cabinet or an AtGames pull
 * wrote the score (`isWitnessedScore` — the ONE definition of "nobody typed
 * this"). One helper so every surface says the same thing.
 */
export function deleteConfirmText(base: string, row: { source?: string | null }): string {
  return isWitnessedScore(row) ? `${base} ${AUTO_POSTED_DELETE_NOTE}` : base;
}

/** The `score_history.id` this row deletes, or null when it ships none. */
export function rowHistoryId(row: DeletableRowLike): number | null {
  return row.history_id ?? row.id ?? null;
}

/**
 * True when `row` is the viewer's OWN submission. The only ownership test in
 * the app — raw column against the token's Discord id, both non-empty.
 */
export function isOwnScoreRow(row: DeletableRowLike, claims: ViewerClaims | null): boolean {
  if (!claims?.discordId) return false;
  return !!row.submitted_by_user_id && row.submitted_by_user_id === claims.discordId;
}

/**
 * Whether the viewer may delete `row` in `roomId`.
 *
 * v2.108.0: `source` is no longer a gate — the community cascade
 * (`ScoreHistoryService.deleteCommunityScoreTwin`) shipped, so
 * tournament/sync/community rows are all deletable. v2.156.0 (ADR 0024) adds
 * the auto-posted `vpx`/`atgames` rows under exactly the same tiers, now that
 * the server tombstones the play so a replay cannot re-create it. A row with
 * an UNKNOWN source is still refused: the server's allowlist would reject it
 * anyway.
 */
export function canDeleteRow(
  row: DeletableRowLike,
  claims: ViewerClaims | null,
  roomId: string | undefined,
): boolean {
  if (!claims || !roomId) return false;
  if (rowHistoryId(row) == null) return false;
  const source = row.source;
  if (source != null && !DELETABLE_SOURCES.has(source)) return false;
  if (isRoomAdminFor(claims, roomId)) return true;
  return isOwnScoreRow(row, claims);
}

/**
 * B1 (ADR 0054) - what to delete when a score is one play counting in several
 * tournaments: `row` (this tournament only, the default, so a delete that did
 * not choose never takes more than the row clicked) or `play` (every row).
 */
export type DeleteScope = 'row' | 'play';

/**
 * DELETE one score_history row (or, with `scope: 'play'`, every row of its
 * play). Resolves to `{ ok: true, deletedIds }` (every row the server removed;
 * drop them all from the page) or an error message the caller can toast —
 * never throws for an HTTP failure.
 */
export async function deleteScoreHistory(
  roomId: string,
  historyId: number,
  playerToken: string | null,
  scope: DeleteScope = 'row',
): Promise<{ ok: true; deletedIds: number[] } | { ok: false; error: string }> {
  if (!playerToken) return { ok: false, error: 'You must be signed in to delete a score' };
  try {
    const res = await fetch(`/api/rooms/${roomId}/score-history/${historyId}${scope === 'play' ? '?scope=play' : ''}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${playerToken}` },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({} as { error?: string }));
      return { ok: false, error: body.error || 'Failed to delete score' };
    }
    const body = await res.json().catch(() => ({} as { deletedIds?: number[] }));
    const deletedIds = Array.isArray(body.deletedIds) && body.deletedIds.length > 0 ? body.deletedIds : [historyId];
    return { ok: true, deletedIds };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to delete score' };
  }
}

/** B1 - the other tournaments a score's play also counts in (`GET .../same-play`). */
export interface SamePlay {
  historyId: number;
  tournamentName: string | null;
  others: Array<{ historyId: number; tournamentName: string | null }>;
}

export async function fetchSamePlay(roomId: string, historyId: number, playerToken: string | null): Promise<SamePlay | null> {
  if (!playerToken) return null;
  try {
    const res = await fetch(`/api/rooms/${roomId}/score-history/${historyId}/same-play`, {
      headers: { Authorization: `Bearer ${playerToken}` },
    });
    if (!res.ok) return null;
    return await res.json() as SamePlay;
  } catch {
    return null;
  }
}

/**
 * B1 (ADR 0054) - did a delete of `gone` leave rows of a listed play behind
 * (a "this tournament only" delete of one play counting in several)?
 */
export function playLeftRows(history: Array<{ id: number; play_ids?: number[] }>, gone: Set<number>): boolean {
  return history.some(h => {
    const ids = h.play_ids && h.play_ids.length > 0 ? h.play_ids : [h.id];
    return ids.some(id => gone.has(id)) && ids.some(id => !gone.has(id));
  });
}
