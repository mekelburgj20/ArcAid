import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Dialog } from './parts/Dialog';
import { ButtonLink } from './parts/Button';
import { Select } from './parts/Field';
import { ListRows, ListRow } from './parts/ListRow';
import { SkeletonRows } from './parts/Skeleton';
import LoadFailedNotice from './LoadFailedNotice';
import { isShownOn, useStandingsProfile } from '../hooks/useStandingsProfile';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { boardGroupLabel, readBoardGroup, type BoardGroup, type BoardGroupSlice } from '../lib/boardGroups';
import { STANDINGS_PROFILE_PATH } from '../lib/boardView';
import { COUNTRIES } from '../lib/places';

const KINDS: ReadonlyArray<[BoardGroup['kind'], string]> = [['country', 'Countries'], ['state', 'States and provinces'], ['born', 'Birth decades']];
const OWN = { country: 'Your country', state: 'Your state', born: 'Your birth decade' } as const;

/** One board in the list of all of them: a state says its country, as "Victoria" alone says little. */
function optionText(group: BoardGroup): string {
  const label = boardGroupLabel(group);
  return group.kind === 'state' && !label.endsWith(')') ? `${label} (${COUNTRIES[group.country]})` : label;
}

function Boards({ current, onChoose }: { current: BoardGroupSlice | null; onChoose: (board: BoardGroupSlice) => void }) {
  const { signedIn, profile, failed, retry } = useStandingsProfile();
  const [inUse, setInUse] = useState<BoardGroupSlice[] | null>(null);
  const { load, phase } = useRetryingLoad(
    () => fetch('/api/global/board-groups'),
    async res => {
      const body = await res.json();
      if (!Array.isArray(body?.boards)) throw new Error('shape');
      setInUse(body.boards);
    },
    'boards',
  );
  useEffect(() => { load(); }, [load]);

  const own = profile?.boards ?? [];
  const missing = profile && [!profile.country && 'country', profile.country && !profile.state && 'state', profile.birth_decade === null && 'birth decade'].filter(Boolean) as string[];
  const others = (inUse ?? []).filter(b => !own.includes(b))
    .flatMap(board => { const group = readBoardGroup(board); return group ? [{ board, group, text: optionText(group) }] : []; })
    .sort((a, b) => a.text.localeCompare(b.text));

  return (
    <div className="flex flex-col gap-6">
      <section aria-label="Your boards">
        {signedIn && !profile ? (
          failed ? <LoadFailedNotice what="your boards" onRetry={retry} className="py-4" /> : <SkeletonRows count={2} label="Loading your boards" />
        ) : own.length === 0 ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-primary">
              {signedIn
                ? 'You have not set a country, a state or a birth decade yet. Set any of them to get boards of your own. All of it is optional, and you are on no board until you switch it on.'
                : 'Log in and set your country, state or birth decade to get boards of your own. All of it is optional.'}
            </p>
            <ButtonLink to={STANDINGS_PROFILE_PATH} size="sm">{signedIn ? 'Set up my Standings profile' : 'Log in to set it up'}</ButtonLink>
          </div>
        ) : (
          <>
            <ListRows label="Your boards">
              {own.map(board => {
                const group = readBoardGroup(board);
                return group && (
                  <ListRow
                    key={board}
                    name={boardGroupLabel(group)}
                    caption={`${OWN[group.kind]} · ${isShownOn(profile!, board) ? "you're on it" : "you're not on it"}`}
                    onClick={() => onChoose(board)}
                  />
                );
              })}
            </ListRows>
            <p className="mt-3 text-sm text-muted">
              {missing && missing.length > 0 && `No ${missing.join(' or ')} set yet. `}
              <Link to={STANDINGS_PROFILE_PATH} className="text-neon-cyan underline underline-offset-2">Change your Standings profile</Link>
            </p>
          </>
        )}
      </section>

      {inUse === null ? (
        phase === 'retrying' && <LoadFailedNotice what="the other boards" onRetry={load} className="py-4" />
      ) : others.length === 0 ? (
        <p className="text-sm text-muted">No other board has anyone on it yet.</p>
      ) : (
        <Select
          id="other-boards"
          label="Other boards"
          hint="Every board with at least one player on it."
          value={others.some(o => o.board === current) ? current! : ''}
          onChange={e => { if (e.target.value) onChoose(e.target.value as BoardGroupSlice); }}
        >
          <option value="">Choose a board</option>
          {KINDS.map(([kind, heading]) => {
            const list = others.filter(o => o.group.kind === kind);
            return list.length > 0 && (
              <optgroup key={kind} label={heading}>
                {list.map(o => <option key={o.board} value={o.board}>{o.text}</option>)}
              </optgroup>
            );
          })}
        </Select>
      )}
    </div>
  );
}

/**
 * B32.5 - the country, state and birth-decade boards: the viewer's own first, then
 * every other one with somebody on it. A dialog (a sheet on a phone), so the
 * filter row stays three chips long however many boards there are.
 */
export default function MoreBoardsDialog({ open, current, onChoose, onClose }: {
  open: boolean;
  current: BoardGroupSlice | null;
  onChoose: (board: BoardGroupSlice) => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={next => { if (!next) onClose(); }}
      sheet
      label="Whose scores"
      title="Country, state and birth decade"
      description="Boards of the players who chose to be on them."
    >
      {open && <Boards current={current} onChoose={board => { onChoose(board); onClose(); }} />}
    </Dialog>
  );
}
