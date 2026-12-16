/**
 * Who and when a Global board shows (B32.1): the page's half of
 * `src/utils/globalBoardSlice.ts`, with the same parameter names and values the
 * API takes. The choice lives in the URL, so a link to a board is a link to what
 * was on screen, and an unknown value reads as the default there too.
 */

import { boardGroupSlice, readBoardGroup, type BoardGroup, type BoardGroupSlice } from './boardGroups';
import { CARD_CATEGORY_ORDER } from './scoreProvenance';

export type BoardWindow = 'all' | 'year' | 'month';
/** Everyone, the viewer's friends, or the players of one country, state or birth decade (B32.5). */
export type BoardSlice = 'everyone' | 'friends' | BoardGroupSlice;
export interface BoardView { window: BoardWindow; slice: BoardSlice }

export const SLICE_CHOICES: ReadonlyArray<[BoardSlice, string]> = [['everyone', 'Everyone'], ['friends', 'Friends']];
/** Where a player sets their country, state and birth decade. */
export const STANDINGS_PROFILE_PATH = '/account/settings#standings-profile';
export const WINDOW_CHOICES: ReadonlyArray<[BoardWindow, string]> = [['all', 'All time'], ['year', 'This year'], ['month', 'This month']];

export const DEFAULT_VIEW: BoardView = { window: 'all', slice: 'everyone' };

/** The group a board is of, or null for Everyone and Friends. */
export function groupOf(view: BoardView): BoardGroup | null {
  return readBoardGroup(view.slice);
}

/** A decade too young for a board of its own comes back as the youngest group, as the server answers it. */
function readSlice(raw: string | null): BoardSlice {
  if (raw === 'friends') return 'friends';
  const group = readBoardGroup(raw);
  return group ? boardGroupSlice(group) : 'everyone';
}

export function readBoardView(params: URLSearchParams): BoardView {
  const window = params.get('window');
  return {
    window: window === 'year' || window === 'month' ? window : 'all',
    slice: readSlice(params.get('slice')),
  };
}

/** `params` with the view's two parameters set; a default is left out, so a plain board keeps a plain URL. */
export function withBoardView(params: URLSearchParams | string, view: BoardView): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete('slice');
  next.delete('window');
  if (view.slice !== 'everyone') next.set('slice', view.slice);
  if (view.window !== 'all') next.set('window', view.window);
  return next;
}

/** The Standings' own two choices (B32.2), beside the board view: which scores count, and which type of table. */
export type StandingsScores = 'all' | 'witness';
export const SCORES_CHOICES: ReadonlyArray<[StandingsScores, string]> = [['all', 'All scores'], ['witness', 'Witness only']];

export interface StandingsView extends BoardView {
  scores: StandingsScores;
  /** A `CARD_CATEGORY_ORDER` id, or `all`. */
  category: string;
}

export function readStandingsView(params: URLSearchParams): StandingsView {
  const category = params.get('category');
  return {
    ...readBoardView(params),
    scores: params.get('view') === 'witness' ? 'witness' : 'all',
    category: category && CARD_CATEGORY_ORDER.includes(category) ? category : 'all',
  };
}

export function withStandingsView(params: URLSearchParams | string, view: StandingsView): URLSearchParams {
  const next = withBoardView(params, view);
  next.delete('view');
  next.delete('category');
  if (view.scores !== 'all') next.set('view', view.scores);
  if (view.category !== 'all') next.set('category', view.category);
  return next;
}

export function isNarrowed(view: BoardView): boolean {
  return view.window !== 'all' || view.slice !== 'everyone';
}

/**
 * The detail-page link for one card — v2.63.0.
 *
 * `?category=` is what makes a card and the board it opens the same thing: two
 * cards of a game share a page, and without the param the page would have to
 * guess which of them was clicked (it defaults to the biggest board, which is
 * wrong for every other card).
 *
 * A zero-score card links BARE, even when it carries a prospective band. That
 * band names a board that does not exist yet, so deep-linking it would ask the
 * page to preselect a tab it cannot render.
 *
 * B32.1: the who / when the card was shown under goes along, so the page opens
 * on the same board.
 */
export function cardDetailHref(globalGameId: string, category?: string | null, view: BoardView = DEFAULT_VIEW): string {
  const query = withBoardView(category ? `category=${encodeURIComponent(category)}` : '', view).toString();
  return `/games/${globalGameId}${query ? `?${query}` : ''}`;
}
