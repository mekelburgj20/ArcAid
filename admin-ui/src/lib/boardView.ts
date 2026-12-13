/**
 * Who and when a Global board shows (B32.1): the page's half of
 * `src/utils/globalBoardSlice.ts`, with the same parameter names and values the
 * API takes. The choice lives in the URL, so a link to a board is a link to what
 * was on screen, and an unknown value reads as the default there too.
 */

import { CARD_CATEGORY_ORDER } from './scoreProvenance';

export type BoardWindow = 'all' | 'year' | 'month';
export type BoardSlice = 'everyone' | 'friends';
export interface BoardView { window: BoardWindow; slice: BoardSlice }

export const SLICE_CHOICES: ReadonlyArray<[BoardSlice, string]> = [['everyone', 'Everyone'], ['friends', 'Friends']];
export const WINDOW_CHOICES: ReadonlyArray<[BoardWindow, string]> = [['all', 'All time'], ['year', 'This year'], ['month', 'This month']];

export const DEFAULT_VIEW: BoardView = { window: 'all', slice: 'everyone' };

export function readBoardView(params: URLSearchParams): BoardView {
  const window = params.get('window');
  return {
    window: window === 'year' || window === 'month' ? window : 'all',
    slice: params.get('slice') === 'friends' ? 'friends' : 'everyone',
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
