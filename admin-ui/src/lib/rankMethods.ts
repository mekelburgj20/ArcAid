/**
 * How a player's places or scores across several tables become one standing.
 *
 * ONE list for the Rankings page (ranking groups) and Live Event scoring (A21,
 * owner 2026-12-15: an event offers the same four methods as Rankings), so the
 * two can never describe the same method differently. The server's twin is
 * `src/utils/placementPoints.ts`.
 */

export type RankMethod = 'max_10' | 'average_rank' | 'best_game_papa' | 'best_game_linear';

/** The Rankings methods: each table is ranked on its own and each place earns points. */
export const RANK_METHODS: Record<RankMethod, { label: string; description: string }> = {
  max_10: {
    label: 'Max 10',
    description: 'Awards points to the top 10 players on each game (1st: 100, 2nd: 80, 3rd: 65, 4th: 50, 5th: 40, 6th: 30, 7th: 20, 8th: 15, 9th: 10, 10th: 5). Best N games count toward total.',
  },
  average_rank: {
    label: 'Average Rank',
    description: 'Ranks players by their average position across all game leaderboards. Lower is better. Players must meet the minimum games threshold to qualify.',
  },
  best_game_papa: {
    label: 'Best Game (PAPA)',
    description: 'Awards points based on rank (1st: 100, 2nd: 90, 3rd: 85, then each subsequent place is 1 point less). Best N games count toward total. Also called Herb format; the same points as iScored.',
  },
  best_game_linear: {
    label: 'Countdown',
    description: '1st = the top value you set (100 unless changed), 2nd one less, 3rd two less … floored at 0. Tied scores share the place. Best N games count toward total.',
  },
};

/** Rankings' own order on its select. */
export const RANK_METHOD_IDS = Object.keys(RANK_METHODS) as RankMethod[];

export function isRankMethod(value: unknown): value is RankMethod {
  return typeof value === 'string' && value in RANK_METHODS;
}

/**
 * The event-only methods that add raw scores as they are. They only compare
 * fairly when every table is the same game, so the event form offers them only
 * then (or when the event being edited already uses one).
 */
export type RawEventMethod = 'best' | 'sum' | 'average';

export const RAW_EVENT_METHODS: Record<RawEventMethod, { label: string; description: string }> = {
  best: {
    label: 'Best single table score',
    description: "Each player's single best score on any table.",
  },
  sum: {
    label: 'Sum of table scores',
    description: 'Every table score added together. A missed table counts 0.',
  },
  average: {
    label: 'Average of table scores',
    description: 'The average of their table scores, only for players with a score on every table. Everyone else is listed under the standings.',
  },
};

export const RAW_EVENT_METHOD_IDS = Object.keys(RAW_EVENT_METHODS) as RawEventMethod[];

export function isRawEventMethod(value: unknown): value is RawEventMethod {
  return typeof value === 'string' && value in RAW_EVENT_METHODS;
}

export type EventAggregateMethod = RankMethod | RawEventMethod;

/** Any stored value as an event method; null when it is none of the seven. */
export function parseEventMethod(value: unknown): EventAggregateMethod | null {
  return isRankMethod(value) || isRawEventMethod(value) ? value : null;
}

/** The method's name as the form's select shows it. */
export function eventMethodLabel(method: string): string {
  if (isRankMethod(method)) return RANK_METHODS[method].label;
  if (isRawEventMethod(method)) return RAW_EVENT_METHODS[method].label;
  return method;
}

/**
 * "Best Game (PAPA) points, best 3 tables count" — the plain-words end of the
 * event page's "Final standings — ranked by …" line.
 */
export function eventRankedByText(method: string, bestN?: number | null): string {
  const best = bestN && bestN > 0 ? `, best ${bestN} table${bestN === 1 ? '' : 's'} count` : '';
  switch (method) {
    case 'max_10': return `Max 10 points (the top 10 on each table score)${best}`;
    case 'best_game_papa': return `Best Game (PAPA) points${best}`;
    case 'best_game_linear': return `Countdown points${best}`;
    case 'average_rank': return `average place across the tables, lower is better${bestN && bestN > 0 ? ` (best ${bestN} places)` : ''}`;
    case 'sum': return 'the total of all table scores';
    case 'average': return 'the average of all table scores';
    case 'best': return 'best single table score';
    default: return eventMethodLabel(method);
  }
}

/** The standings table's last column header. */
export function eventTotalHeader(method: string): string {
  if (method === 'average_rank') return 'Avg place';
  if (isRankMethod(method)) return 'Points';
  if (method === 'sum') return 'Total';
  if (method === 'average') return 'Average';
  return 'Best';
}
