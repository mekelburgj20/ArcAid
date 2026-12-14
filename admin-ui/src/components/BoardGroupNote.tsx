import { Link } from 'react-router-dom';
import { boardGroupLabel, boardGroupSlice, type BoardGroup } from '../lib/boardGroups';
import { STANDINGS_PROFILE_PATH } from '../lib/boardView';
import { isShownOn, useStandingsProfile } from '../hooks/useStandingsProfile';

const LINK = 'text-neon-cyan underline underline-offset-2';

/**
 * B32.5 - the line under the filters of a country, state or birth-decade board:
 * who is on it, and how the viewer gets on it when they are not. With `placeShown`
 * the page has a "Your place" that says the second part (the Standings).
 */
export default function BoardGroupNote({ group, placeShown = false }: { group: BoardGroup; placeShown?: boolean }) {
  const { signedIn, profile } = useStandingsProfile();
  const board = boardGroupSlice(group);
  const label = boardGroupLabel(group);
  const mine = profile?.boards.includes(board);

  return (
    <p className="mt-3 text-sm text-muted" data-testid="board-group-note">
      {mine && isShownOn(profile!, board) ? (
        <>{label}: you and the other players who chose to be on this board.</>
      ) : mine && !placeShown ? (
        <>You are not on this board: your switch for it is off. <Link to={STANDINGS_PROFILE_PATH} className={LINK}>Turn it on</Link></>
      ) : (
        <>
          {label}: the players who chose to be on this board.
          {(!signedIn || profile?.boards.length === 0) && (
            <> <Link to={STANDINGS_PROFILE_PATH} className={LINK}>{signedIn ? 'Set your own country, state or decade' : 'Log in to set your own'}</Link></>
          )}
        </>
      )}
    </p>
  );
}

/** Below this many players a place says little, so the board says how many it is a place among (plan section 14). */
const SMALL_BOARD = 5;

export function SmallBoardLabel({ group, players }: { group: BoardGroup | null; players: number }) {
  if (!group || players === 0 || players >= SMALL_BOARD) return null;
  return (
    <p className="mb-3 text-sm text-muted" data-testid="small-board">
      {players === 1 ? '1 of 1: only one player here so far.' : `Only ${players} players here so far.`}
    </p>
  );
}
