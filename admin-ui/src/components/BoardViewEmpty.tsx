import EmptyState from './parts/EmptyState';
import Button, { ButtonLink } from './parts/Button';
import { boardGroupLabel } from '../lib/boardGroups';
import { groupOf, type BoardView } from '../lib/boardView';

const WHEN = { all: '', year: ' this year', month: ' this month' } as const;

/**
 * What a narrowed Global board says when it has nothing (B32.1), each for its
 * own reason: the viewer follows no one yet (and how to), nobody they follow has
 * a score in view, nobody on a country, state or decade board has one (B32.5), or
 * nobody at all has one in the window yet.
 */
export default function BoardViewEmpty({ view, where, followsNoOne, filtered = false, onEveryone, onAllTime, onFollowHere = false }: {
  view: BoardView;
  /** What the board covers: `'here'` (the list of tables) or `'on this table'`. */
  where: string;
  /** Known to follow nobody. False while the list is still being read. */
  followsNoOne: boolean;
  /** Other filters (a room, a type, a search) are on too, and may be why. */
  filtered?: boolean;
  onEveryone: () => void;
  onAllTime: () => void;
  /** This page's own rows carry the Follow buttons. */
  onFollowHere?: boolean;
}) {
  const others = filtered ? ' Your other filters are on too.' : '';
  if (view.slice === 'friends' && followsNoOne) {
    return (
      <EmptyState
        title="You're not following anyone yet"
        action={(
          <span className="flex flex-wrap justify-center gap-2">
            <Button size="sm" onClick={onEveryone}>Show everyone</Button>
            <ButtonLink to="/friends" variant="secondary" size="sm">Add by username</ButtonLink>
          </span>
        )}
      >
        {onFollowHere
          ? 'Show everyone, then press Follow beside a player. Their scores and yours make up this board.'
          : "Open a table and press Follow beside a player. Their scores and yours make up this board."}
      </EmptyState>
    );
  }
  if (view.slice === 'friends') {
    return (
      <EmptyState
        title={`Nobody you follow has a score ${where}${WHEN[view.window]}`}
        action={view.window === 'all'
          ? <Button size="sm" onClick={onEveryone}>Show everyone</Button>
          : <Button size="sm" onClick={onAllTime}>Show all time</Button>}
      >
        {`You have none either, so first place is open.${others}`}
      </EmptyState>
    );
  }
  const group = groupOf(view);
  if (group) {
    return (
      <EmptyState
        title={`${boardGroupLabel(group)}: no scores ${where}${WHEN[view.window]} yet`}
        action={view.window === 'all'
          ? <Button size="sm" onClick={onEveryone}>Show everyone</Button>
          : <Button size="sm" onClick={onAllTime}>Show all time</Button>}
      >
        {`Only players who chose to be on this board are counted.${others}`}
      </EmptyState>
    );
  }
  return (
    <EmptyState
      title={`No scores${where === 'here' ? '' : ` ${where}`}${WHEN[view.window]} yet`}
      action={<Button size="sm" onClick={onAllTime}>Show all time</Button>}
    >
      {`The next one takes first place.${others}`}
    </EmptyState>
  );
}
