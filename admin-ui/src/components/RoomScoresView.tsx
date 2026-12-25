import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Search } from 'lucide-react';
import ScoreCardGrid from './ScoreCardGrid';
import GameQuickView from './GameQuickView';
import SubmissionSheet from './SubmissionSheet';
import { useReloadOnResumedScore } from '../hooks/useSubmissionResume';
import LoadFailedNotice from './LoadFailedNotice';
import RemoveTableDialog from './RemoveTableDialog';
import { useToast } from './Toast';
import type { GameLeaderboard, RankedEntry } from './ScoreboardComponents';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { decodeViewerClaims, isRoomAdminFor } from '../lib/viewerClaims';
import EmptyState from './parts/EmptyState';
import Button, { ButtonLink } from './parts/Button';
import RoomNoticeSlot from './RoomNoticeSlot';
import {
  ROOM_SCORES_SEARCH_PLACEHOLDER,
  ROOM_SORT_LABELS,
  roomScoresEmpty,
  roomScoresSearchEmpty,
  browseLink,
} from '../lib/scoresCopy';

type RoomSort = keyof typeof ROOM_SORT_LABELS;

/** Room Scores row shape — every score ever set in this room, best-per-player-
 *  per-game across sources (locked decision #2), served by GET
 *  /:roomId/room-scores. Extends the shared GameLeaderboard so cards render
 *  through the same ScoreCardGrid as Tournaments / Global. */
interface RoomScoreCard extends GameLeaderboard {
  globalGameId: string | null;
  lastPlayed: string;
  playerCount: number;
  totalScores: number;
  viewerEntry?: RankedEntry | null;
  /** No game in the room has this name any more (B22). */
  nameOnly?: boolean;
}

interface RoomScoresViewProps {
  roomId: string;
  slug: string;
  config: Record<string, string>;
  roomName: string;
  viewerUsername?: string;
  /** Owner-asked header compression (2026-08-08) — the shared Tournaments/
   *  Room Scores/Global tab chips, rendered by the page (`Scoreboard.tsx`) so
   *  every tab's control row shares one definition. Folded into the right
   *  side of this view's own search/sort/count row instead of sitting above
   *  it in the page's measured title zone. */
  tabSwitcher?: ReactNode;
}

const PAGE_SIZE = 48;

/** One page of GET /:roomId/room-scores, read the same way for the first page and Load more. */
async function readPage(res: Response): Promise<{ data: RoomScoreCard[]; total: number; hasMore: boolean }> {
  const payload = await res.json();
  return {
    data: Array.isArray(payload.data) ? payload.data : [],
    total: Number(payload.total) || 0,
    hasMore: Boolean(payload.hasMore),
  };
}

export default function RoomScoresView({ roomId, slug, config, roomName, viewerUsername, tabSwitcher }: RoomScoresViewProps) {
  const [rows, setRows] = useState<RoomScoreCard[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  // The query (`query` below) the rows answer. A query that has not answered,
  // or answered with a refusal, draws none of another query's rows.
  const [rowsFor, setRowsFor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<RoomSort>('recent');

  const [submissionTarget, setSubmissionTarget] = useState<{ gameName: string } | null>(null);
  // v2.13.12-style quick-view modal, owned here (not by ScoreCardGrid — see F1).
  const [quickViewLb, setQuickViewLb] = useState<GameLeaderboard | null>(null);

  // B22: the name-only card whose scores an admin is removing.
  const [removeTarget, setRemoveTarget] = useState<GameLeaderboard | null>(null);

  const { playerToken } = useViewerAuth();
  const { toast } = useToast();

  // Debounce search
  useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const requestPage = (pageOffset: number) => {
    const params = new URLSearchParams({ sort, limit: String(PAGE_SIZE), offset: String(pageOffset) });
    if (search) params.set('search', search);
    // Optional Bearer — server best-effort resolves viewerEntry per card and
    // never 401s on a bad/absent token (edge case 11). Headers are built
    // inline from the stable playerToken string: usePlayerHeaders() returns a
    // NEW object each render, and having it in the first-page effect's deps
    // refired that effect every render (v2.18.0 infinite-fetch-loop bug —
    // the 429 storm that took the tab down on launch day). The effect below
    // depends on `query`, a string, for the same reason.
    const headers: Record<string, string> = playerToken ? { Authorization: `Bearer ${playerToken}` } : {};
    return fetch(`/api/rooms/${roomId}/room-scores?${params}`, { headers });
  };

  // Everything the first page depends on. The token is in it so signing in or
  // out reloads the list (it decides each card's viewerEntry).
  const query = `${roomId}|${sort}|${search}|${playerToken ?? ''}`;
  // Bumped whenever the first page is replaced, so a Load more answer still on
  // its way for the old list is dropped instead of appended to the new one.
  const listGeneration = useRef(0);

  // G32: the first page tries again by itself when it fails for now (a 429, a
  // deploy restart, no connection), and the empty text waits for an answer.
  // `load` is also the reload after a score post or delete: a failed reload
  // keeps the cards on screen and retries quietly.
  const { load, phase } = useRetryingLoad(
    () => requestPage(0),
    async res => {
      const page = await readPage(res);
      listGeneration.current += 1;
      setRows(page.data);
      setTotal(page.total);
      setHasMore(page.hasMore);
      setOffset(0);
      setRowsFor(query);
    },
    query,
  );

  // First page — replaces rows on room/sort/search/sign-in change.
  useEffect(() => {
    if (!roomId) return;
    listGeneration.current += 1;
    load();
  }, [roomId, query, load]);
  // B52: a score sent from a form that came back after a login.
  useReloadOnResumedScore(load);

  // The next page, appended. A failure keeps the cards and the Load more
  // button (pressing it again asks again) and leaves `offset` where it was.
  const loadMore = async () => {
    if (loadingMore || !hasMore) return;
    const generation = listGeneration.current;
    const nextOffset = offset + PAGE_SIZE;
    setLoadingMore(true);
    try {
      const res = await requestPage(nextOffset);
      if (!res.ok) return;
      const page = await readPage(res);
      if (generation !== listGeneration.current) return;
      setRows(prev => [...prev, ...page.data]);
      setTotal(page.total);
      setHasMore(page.hasMore);
      setOffset(nextOffset);
    } catch {
      // No connection or a broken body: the button is still there.
    } finally {
      setLoadingMore(false);
    }
  };

  const answered = phase === 'ready' && rowsFor === query;

  const claims = useMemo(() => decodeViewerClaims(playerToken), [playerToken]);
  const isRoomAdmin = isRoomAdminFor(claims, roomId);
  const { href: browseHref, label: browseLabel } = browseLink({ isRoomAdmin, slug });

  const empty = roomScoresEmpty({ roomName });
  // G22 — the shared EmptyState: what goes here, and the next step as buttons.
  const browseButton = browseLabel.replace(/\s*→$/, '');
  const emptyState = (
    <div className="py-12">
      {search ? (
        <EmptyState
          title={roomScoresSearchEmpty(search)}
          action={(
            <span className="flex flex-wrap justify-center gap-2">
              <Button onClick={() => setSearchInput('')}>Clear search</Button>
              <ButtonLink to={browseHref} variant="secondary">{browseButton}</ButtonLink>
            </span>
          )}
        >
          Try part of the name, or clear the search to see every game.
        </EmptyState>
      ) : (
        <EmptyState title={empty.title} action={<ButtonLink to={browseHref}>{browseButton}</ButtonLink>}>
          {empty.body}
        </EmptyState>
      )}
    </div>
  );

  return (
    <div className="px-4 sm:px-6 pb-6">
      {/* One control row (owner-asked header compression, 2026-08-08; revised
          for true chip centering per owner feedback). 3-column grid — left
          (search), center (shared tab chips, centered against the FULL row
          width via two equal 1fr side tracks, not just leftover flex space),
          right (sort chips + running total + browse link). Collapses to one
          stacked column below `sm`; the right group keeps its own
          `flex-wrap` so a narrow right track never forces horizontal
          scroll. */}
      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] items-center gap-3 mb-4">
        <div className="relative min-w-0 max-w-sm">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            type="text"
            placeholder={ROOM_SCORES_SEARCH_PLACEHOLDER}
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            className="w-full pl-10 pr-3 py-2 rounded-lg border border-border/50 bg-surface text-primary placeholder:text-muted focus:outline-none focus:border-neon-cyan/40 text-sm"
            aria-label={ROOM_SCORES_SEARCH_PLACEHOLDER}
          />
        </div>

        <div className="min-w-0 flex justify-center">
          {tabSwitcher}
        </div>

        <div className="min-w-0 flex flex-wrap items-center gap-3 justify-start sm:justify-end">
          {/* Sort chips (ROOM_SORT_LABELS — server-side sort param). */}
          <div className="flex items-center gap-1.5">
            {(Object.keys(ROOM_SORT_LABELS) as RoomSort[]).map(key => (
              <button
                key={key}
                onClick={() => setSort(key)}
                className={`sb-hit px-3 py-1 rounded-full text-xs border transition-colors cursor-pointer whitespace-nowrap active:opacity-70 ${
                  sort === key
                    ? 'border-neon-cyan/60 text-neon-cyan bg-neon-cyan/10'
                    : 'border-border/50 text-muted hover:text-primary'
                }`}
                aria-pressed={sort === key}
              >
                {ROOM_SORT_LABELS[key]}
              </button>
            ))}
          </div>

          {/* Running total (F3 pagination fix) + persistent muted browse link (F5 (b)). */}
          <div className="flex items-center gap-3 text-xs text-faint whitespace-nowrap">
            {answered && total > 0 && <span>{total.toLocaleString()} game{total === 1 ? '' : 's'}</span>}
            <Link to={browseHref} className="sb-hit text-muted hover:text-primary active:opacity-70 transition-colors no-underline">
              {browseLabel}
            </Link>
          </div>
        </div>
      </div>

      <RoomNoticeSlot />

      {phase === 'retrying' ? (
        // No answer yet and a try failed: say so, never "No scores here yet".
        <LoadFailedNotice what="the scores" onRetry={load} testId="room-scores-load-failed" />
      ) : (
        <ScoreCardGrid
          cards={answered ? rows : []}
          slug={slug}
          roomId={roomId}
          config={config}
          roomName={roomName}
          viewerUsername={viewerUsername}
          loading={phase === 'loading'}
          hasMore={answered && hasMore}
          loadingMore={loadingMore}
          onLoadMore={loadMore}
          emptyState={emptyState}
          linkFor={lb => `/${slug}/games/${encodeURIComponent(lb.gameName)}?tab=room`}
          onSubmit={lb => setSubmissionTarget({ gameName: lb.gameName })}
          onTitleClick={lb => setQuickViewLb(lb)}
          // v2.109.0 (score-gesture-photos) — a click that opens the popup
          // (once a row is expanded, or immediately for a single-score row)
          // opens the same popup the title opens.
          onOpenQuickView={lb => setQuickViewLb(lb)}
        />
      )}

      {quickViewLb && (
        <GameQuickView
          lb={quickViewLb}
          slug={slug}
          fromTab="room"
          // v2.108.0 (F4) — per-row delete inside the popup. The Global tab
          // deliberately does NOT pass roomId (global rows delete through
          // /api/me/global-scores instead).
          roomId={roomId}
          onScoreDeleted={load}
          onRemoveTable={isRoomAdmin && (quickViewLb as RoomScoreCard).nameOnly ? () => {
            setRemoveTarget(quickViewLb);
            setQuickViewLb(null);
          } : undefined}
          onClose={() => setQuickViewLb(null)}
        />
      )}

      {removeTarget && playerToken && (
        <RemoveTableDialog
          roomId={roomId}
          gameName={removeTarget.gameName}
          title={removeTarget.displayName || removeTarget.gameName}
          playerToken={playerToken}
          onClose={() => setRemoveTarget(null)}
          onRemoved={message => {
            toast(message, 'success');
            setRemoveTarget(null);
            load();
          }}
        />
      )}

      {/* Preserves existing Played-Here submit semantics (kind:'tournament' by
          gameName) — do NOT "fix" to freeplay; see F3.
          `gameStatus` is deliberately NOT threaded through here (owner field
          report 2026-08-11): its only consumer in SubmissionSheet is the
          cooldown caption, which is Tournaments-tab context ("won't count
          toward the active tournament"). On Room Scores every submission is a
          room-leaderboard post by definition — including games that rotated
          out of past tournaments (COMPLETED status) — so the caption was pure
          noise here. Tournaments tab / GameDetail still pass gameStatus and
          keep the caption; don't change those. */}
      {submissionTarget && roomId && (
        <SubmissionSheet
          target={{
            kind: 'tournament',
            roomId,
            gameName: submissionTarget.gameName,
            requirePhoto: config.REQUIRE_SCORE_PHOTO === 'true',
          }}
          roomSlug={slug}
          discordEnabled={config.DISCORD_ENABLED !== 'false'}
          onClose={() => setSubmissionTarget(null)}
          onSubmitted={() => {
            setSubmissionTarget(null);
            load();
          }}
        />
      )}
    </div>
  );
}
