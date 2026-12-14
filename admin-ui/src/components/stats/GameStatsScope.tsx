import { useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import BoardCategoryTabs from '../BoardCategoryTabs';
import LoadFailedNotice from '../LoadFailedNotice';
import Button from '../parts/Button';
import EmptyState from '../parts/EmptyState';
import { SkeletonRows, SkeletonTiles } from '../parts/Skeleton';
import { useRetryingLoad } from '../../hooks/useRetryingLoad';
import { roomFetch } from '../../lib/roomFetch';
import type { StatsScope } from '../../lib/statsScope';
import { ScoreLadder, TopPlayers, YouPanel, type ScoreLadderRung, type ViewerGameStats } from './GameStatsParts';

/** One kind of table's board, as `GameStatsScopeService` sends it. */
interface ScopeBoard {
  category: string;
  score_count: number;
  players: number;
  top: Array<{ rank: number; name: string; best: number; mine: boolean; room?: string }>;
  ladder: ScoreLadderRung[];
  me: ViewerGameStats | null;
}

type ScopeAnswer =
  | { linked: false }
  | { linked: true; globalGameId: string; boards: ScopeBoard[]; rooms?: Array<{ id: string; slug: string; name: string }> };

const WORDS = {
  'my-rooms': {
    title: 'In your rooms',
    ladderFrom: "from each player's best across your rooms",
    login: 'Log in to see your rank, best score and trend across your rooms.',
    none: 'You have no score on this game in any of your rooms yet. Post one and your rank shows here.',
  },
  global: {
    title: 'On the Global Scoreboard',
    ladderFrom: "from each player's best on the Global Scoreboard",
    login: 'Log in to see your rank, best score and trend on the Global Scoreboard.',
    none: 'You have no shared score on this game yet. Post one and share it, and your rank shows here.',
  },
} as const;

/**
 * The Stats tab counting more than this room (B40.2 Global, B40.3 My rooms).
 * The caller gives it a `key` of scope, room, game and viewer, so another choice
 * starts from nothing: it can never show the last choice's numbers, and an
 * answer still on its way is dropped with it.
 */
export default function GameStatsScope({ scope, roomId, gameName, signedIn, version, onLogin, onSubmit }: {
  scope: Exclude<StatsScope, 'room'>;
  roomId: string;
  gameName: string;
  signedIn: boolean;
  /** Goes up when the page heard of a new score: read again, keeping what is on screen. */
  version: number;
  onLogin: () => void;
  onSubmit: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const [answer, setAnswer] = useState<ScopeAnswer | null>(null);
  const needsLogin = scope === 'my-rooms' && !signedIn;
  const words = WORDS[scope];

  const { load, phase } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/stats/game/${encodeURIComponent(gameName)}/scope/${scope}`),
    async res => {
      const body = await res.json() as ScopeAnswer;
      if (body.linked !== false && !Array.isArray(body.boards)) throw new Error('shape');
      setAnswer(body);
    },
    scope,
  );
  useEffect(() => { if (!needsLogin) load(); }, [needsLogin, load, version]);

  const page = (note: ReactNode, body: ReactNode) => (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-sm text-muted uppercase tracking-wider">{words.title}</h2>
        {note && <div className="text-muted text-sm mt-2 space-y-1">{note}</div>}
      </div>
      {body}
    </div>
  );

  if (needsLogin) {
    return page(null, (
      <EmptyState
        title="Log in to see your rooms"
        action={<Button onClick={onLogin}>Log in</Button>}
      >
        This counts the scores on this game in every room you have joined, together.
      </EmptyState>
    ));
  }

  if (!answer) {
    if (phase === 'retrying') return page(null, <LoadFailedNotice what="these stats" onRetry={load} testId="stats-scope-failed" />);
    if (phase === 'ready') {
      return page(null, (
        <EmptyState title="These stats could not be opened" action={<Button variant="secondary" onClick={load}>Try again</Button>}>
          The server refused to show them. If you were logged in, log out and in again.
        </EmptyState>
      ));
    }
    return page(null, <><SkeletonTiles count={4} label="Loading stats" /><SkeletonRows count={5} label="Loading Top Players" /></>);
  }

  if (!answer.linked) {
    return page(null, (
      <EmptyState title="Only this room's scores can be counted">
        This game is not linked to a game in Arcaid's catalogue, so its scores here cannot be matched with scores from anywhere else.
      </EmptyState>
    ));
  }

  const { boards, rooms, globalGameId } = answer;
  if (rooms?.length === 0) {
    return page(null, (
      <EmptyState title="You have not joined a room yet">
        Join a room and the scores its players post on this game are counted here.
      </EmptyState>
    ));
  }

  const note = scope === 'global' ? (
    <p>
      Shared scores only, from every room. A score synced from iScored is never on the Global Scoreboard, and neither is
      one its player kept private. <Link to={`/games/${globalGameId}`} className="text-neon-cyan hover:underline">Open the full board</Link>
    </p>
  ) : (
    <>
      <p className="break-words">
        Counting {rooms!.length === 1 ? 'your one room' : `your ${rooms!.length} rooms`}: {rooms!.map(r => r.name).join(', ')}.
        {!rooms!.some(r => r.id === roomId) && ' You have not joined the room you are looking at, so its scores are not counted.'}
      </p>
      <p>A name with no Arcaid account is a separate player in each room. The room under a name is where that best was set.</p>
    </>
  );

  if (boards.length === 0) {
    return page(note, (
      <EmptyState title="No scores to count yet" action={<Button onClick={onSubmit}>Submit Score</Button>}>
        {scope === 'global' ? 'Nobody has shared a score on this game yet.' : 'Nobody in your rooms has a score on this game yet.'}
      </EmptyState>
    ));
  }

  // The board the URL asks for when this scope has it, else the biggest.
  const board = boards.find(b => b.category === params.get('board')) ?? boards[0];
  const choose = (category: string) => setParams(prev => {
    const next = new URLSearchParams(prev);
    next.set('board', category);
    return next;
  }, { replace: true });

  return page(note, (
    <>
      <BoardCategoryTabs categories={boards} active={board.category} onSelect={choose} />
      <YouPanel
        signedIn={signedIn}
        mine={board.me}
        onLogin={onLogin}
        onSubmit={onSubmit}
        loginText={words.login}
        noneText={boards.some(b => b.me) ? 'You have no score on this board yet. Post one and your rank shows here.' : words.none}
      />
      <ScoreLadder ladder={board.ladder} from={words.ladderFrom} />
      <TopPlayers
        rows={board.top.map((p, i) => ({ key: `${i}`, ...p }))}
        note={board.players > board.top.length ? `The first ${board.top.length} of ${board.players.toLocaleString()} players.` : undefined}
      />
    </>
  ));
}
