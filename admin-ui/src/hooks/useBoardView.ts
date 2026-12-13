import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { DEFAULT_VIEW, readBoardView, withBoardView, type BoardSlice, type BoardView, type BoardWindow } from '../lib/boardView';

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
