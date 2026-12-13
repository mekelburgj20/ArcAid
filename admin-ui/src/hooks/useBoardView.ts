import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import {
  DEFAULT_VIEW, readBoardView, readStandingsView, withBoardView, withStandingsView,
  type BoardSlice, type BoardView, type BoardWindow, type StandingsScores, type StandingsView,
} from '../lib/boardView';

/**
 * The who / when choice of a Global board page (B32.1), read from and written to
 * the URL. Friends needs a signed-in viewer: signed out, `view` is everyone's
 * board (what the server answers too) and `wantsSignIn` says Friends was asked
 * for, so the page can offer the sign-in. The URL keeps the choice, and the
 * board turns into Friends once the viewer is back signed in.
 */
export function useBoardView(): {
  view: BoardView;
  wantsSignIn: boolean;
  setSlice: (slice: BoardSlice) => void;
  setWindow: (window: BoardWindow) => void;
  showAll: () => void;
} {
  const { playerToken } = useViewerAuth();
  const [params, setParams] = useSearchParams();
  const asked = readBoardView(params);
  const wantsSignIn = asked.slice === 'friends' && !playerToken;
  const slice: BoardSlice = wantsSignIn ? 'everyone' : asked.slice;
  // One object per choice, so an effect may depend on it.
  const view = useMemo<BoardView>(() => ({ window: asked.window, slice }), [asked.window, slice]);

  const change = useCallback((patch: Partial<BoardView>) => {
    setParams(prev => withBoardView(prev, { ...readBoardView(prev), ...patch }), { replace: true });
  }, [setParams]);
  const setSlice = useCallback((next: BoardSlice) => change({ slice: next }), [change]);
  const setWindow = useCallback((next: BoardWindow) => change({ window: next }), [change]);
  const showAll = useCallback(() => change(DEFAULT_VIEW), [change]);
  return { view, wantsSignIn, setSlice, setWindow, showAll };
}

/** The same, with the Standings' two choices beside it (B32.2): which scores count and which type of table. */
export function useStandingsView(): Omit<ReturnType<typeof useBoardView>, 'view'> & {
  view: StandingsView;
  setScores: (scores: StandingsScores) => void;
  setCategory: (category: string) => void;
} {
  const { view: board, ...rest } = useBoardView();
  const [params, setParams] = useSearchParams();
  const { scores, category } = readStandingsView(params);
  const view = useMemo<StandingsView>(() => ({ ...board, scores, category }), [board, scores, category]);
  const change = useCallback((patch: Partial<StandingsView>) => {
    setParams(prev => withStandingsView(prev, { ...readStandingsView(prev), ...patch }), { replace: true });
  }, [setParams]);
  const setScores = useCallback((next: StandingsScores) => change({ scores: next }), [change]);
  const setCategory = useCallback((next: string) => change({ category: next }), [change]);
  return { ...rest, view, setScores, setCategory };
}
