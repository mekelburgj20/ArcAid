/**
 * Whose scores a room game page's Stats tab counts (B40): this room's, every
 * room the viewer is in, or the Global Scoreboard's. The choice lives in the
 * URL (`?stats=`, and `?board=` for the kind of table), so a link is a link to
 * what was on screen. This room is the default and leaves the URL plain.
 */

export type StatsScope = 'room' | 'my-rooms' | 'global';

export const STATS_SCOPES: Array<{ id: StatsScope; label: string }> = [
  { id: 'room', label: 'This room' },
  { id: 'my-rooms', label: 'My rooms' },
  { id: 'global', label: 'Global' },
];

export function readStatsScope(params: URLSearchParams): StatsScope {
  const raw = params.get('stats');
  return raw === 'my-rooms' || raw === 'global' ? raw : 'room';
}

export function withStatsScope(params: URLSearchParams, scope: StatsScope): URLSearchParams {
  const next = new URLSearchParams(params);
  if (scope === 'room') {
    next.delete('stats');
    next.delete('board');
  } else next.set('stats', scope);
  return next;
}
