import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Search } from 'lucide-react';
import ScoreCardGrid from './ScoreCardGrid';
import GameQuickView from './GameQuickView';
import SubmissionSheet from './SubmissionSheet';
import { useReloadOnResumedScore } from '../hooks/useSubmissionResume';
import LoadFailedNotice from './LoadFailedNotice';
import type { GameLeaderboard } from './ScoreboardComponents';
import { catalogueImageFor } from '../lib/catalogueImage';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import RoomNoticeSlot from './RoomNoticeSlot';
import {
  GLOBAL_SEE_FULL_LABEL,
  GLOBAL_SEARCH_PLACEHOLDER,
  globalEmpty,
  globalSearchEmpty,
} from '../lib/scoresCopy';

/**
 * Bounded convenience lens onto the Global Scoreboard (locked decision #3):
 * games WITH global scores only, reusing GET /api/global/scoreboard with
 * hasScores=1. Full cross-room browsing / filtering stays on the standalone
 * /scoreboard page — this view only links out to it.
 */

interface GlobalTopScore {
  iscored_username: string;
  display_name?: string | null;
  score: number;
  avatar_hash: string | null;
  /** v2.74.0 (S24.1): full avatar URL (Google-linked users). */
  avatar_url?: string | null;
  discord_user_id: string;
}

interface GlobalTopGame {
  global_game_id: string;
  name: string;
  display_name: string | null;
  image_url: string | null;
  local_image_path: string | null;
  wheel_image_path: string | null;
  top_scores: GlobalTopScore[];
}

interface GlobalScoresViewProps {
  roomId: string;
  slug: string;
  config: Record<string, string>;
  roomName: string;
  viewerUsername?: string;
  /** Owner-asked header compression (2026-08-08) — see RoomScoresView's copy
   *  of this doc comment; same mechanism. */
  tabSwitcher?: ReactNode;
}

const PAGE_SIZE = 30;

/** One page of GET /api/global/scoreboard, read the same way for the first page and Load more. */
async function readPage(res: Response): Promise<{ data: GlobalTopGame[]; total: number; hasMore: boolean }> {
  const payload = await res.json();
  return {
    data: Array.isArray(payload.data) ? payload.data : [],
    total: Number(payload.total) || 0,
    hasMore: Boolean(payload.hasMore),
  };
}

// v2.50.0 (A2): the local image-path resolution that used to be copied here
// now lives in lib/catalogueImage.ts, shared with GlobalScoreboard.tsx and
// GlobalGameDetail.tsx.
const imageFor = catalogueImageFor;

/** Map a Global Scoreboard row onto the shared GameLeaderboard shape so
 *  ScoreCardGrid renders it identically to Tournaments / Room Scores cards. */
function globalRowToLeaderboard(g: GlobalTopGame): GameLeaderboard {
  return {
    gameId: g.global_game_id,
    gameName: g.name,
    displayName: g.display_name,
    tournamentName: '',
    tournamentType: 'global',
    imageUrl: imageFor(g),
    gameStatus: 'GLOBAL',
    catalogueStyleId: null,
    logoStyleId: null,
    bgStyleId: null,
    styleHeaderDisabled: false,
    bgHasBg: null,
    logoHasHeader: null,
    catHasBg: null,
    catHasHeader: null,
    externalUrl: null,
    notes: null,
    rankings: (g.top_scores || []).map((s, i) => ({
      rank: i + 1,
      discord_user_id: s.discord_user_id || '',
      iscored_username: s.iscored_username,
      display_name: s.display_name ?? null,
      score: s.score,
      avatar_hash: s.avatar_hash ?? null,
      avatar_url: s.avatar_url ?? null,
    })),
    globalGameId: g.global_game_id,
  };
}

export default function GlobalScoresView({ roomId, slug, config, roomName, viewerUsername, tabSwitcher }: GlobalScoresViewProps) {
  const [rows, setRows] = useState<GlobalTopGame[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  // The search the rows answer. A search that has not answered, or answered
  // with a refusal, draws none of another search's rows.
  const [rowsFor, setRowsFor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');

  const [submissionTarget, setSubmissionTarget] = useState<{ gameName: string; globalGameId: string } | null>(null);
  const [quickViewLb, setQuickViewLb] = useState<GameLeaderboard | null>(null);

  // Debounce search
  useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const requestPage = (offset: number) => {
    const params = new URLSearchParams({
      scope: 'global',
      hasScores: '1',
      sort: 'most_scores',
      limit: String(PAGE_SIZE),
      offset: String(offset),
    });
    if (search) params.set('search', search);
    return fetch(`/api/global/scoreboard?${params}`);
  };

  // Bumped whenever the first page is replaced, so a Load more answer still on
  // its way for the old list is dropped instead of appended to the new one.
  const listGeneration = useRef(0);

  // G32: the first page tries again by itself when it fails for now (a 429, a
  // deploy restart, no connection), and the empty text waits for an answer.
  // `load` is also the reload after a score post: a failed reload keeps the
  // cards on screen and retries quietly. The search is the only parameter.
  const { load, phase } = useRetryingLoad(
    () => requestPage(0),
    async res => {
      const page = await readPage(res);
      listGeneration.current += 1;
      setRows(page.data);
      setTotal(page.total);
      setHasMore(page.hasMore);
      setRowsFor(search);
    },
    search,
  );

  useEffect(() => {
    listGeneration.current += 1;
    load();
  }, [search, load]);
  // B52: a score sent from a form that came back after a login.
  useReloadOnResumedScore(load);

  // The next page, appended. A failure keeps the cards and the Load more
  // button (pressing it again asks again).
  const loadMore = async () => {
    if (loadingMore || !hasMore) return;
    const generation = listGeneration.current;
    setLoadingMore(true);
    try {
      const res = await requestPage(rows.length);
      if (!res.ok) return;
      const page = await readPage(res);
      if (generation !== listGeneration.current) return;
      setRows(prev => [...prev, ...page.data]);
      setTotal(page.total);
      setHasMore(page.hasMore);
    } catch {
      // No connection or a broken body: the button is still there.
    } finally {
      setLoadingMore(false);
    }
  };

  const answered = phase === 'ready' && rowsFor === search;
  const cards = answered ? rows.map(globalRowToLeaderboard) : [];

  const emptyState = (
    <div className="text-center py-16">
      {search ? (
        <>
          <p className="text-muted text-sm">{globalSearchEmpty(search)}</p>
          <button onClick={() => setSearchInput('')} className="mt-2 text-xs text-neon-cyan hover:text-neon-cyan/80 cursor-pointer">
            Clear search
          </button>
        </>
      ) : (
        <>
          <p className="text-primary font-display text-sm mb-1">{globalEmpty().title}</p>
          <p className="text-muted text-sm">{globalEmpty().body}</p>
        </>
      )}
      <Link to="/scoreboard" className="inline-block mt-3 text-xs text-neon-cyan hover:text-neon-cyan/80 no-underline">
        Open the Global Scoreboard →
      </Link>
    </div>
  );

  return (
    <div className="px-4 sm:px-6 pb-6">
      {/* One control row (owner-asked header compression, 2026-08-08; revised
          for true chip centering per owner feedback). 3-column grid — left
          (search), center (shared tab chips, centered against the FULL row
          width, not just leftover flex space), right (running total + the
          cross-link — locked decision #3, bounded lens, full browsing lives
          on /scoreboard). The old full-width banner row is gone — same link,
          folded onto this row. Collapses to one stacked column below `sm`. */}
      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] items-center gap-3 mb-4">
        <div className="relative min-w-0 max-w-sm">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            type="text"
            placeholder={GLOBAL_SEARCH_PLACEHOLDER}
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            className="w-full pl-10 pr-3 py-2 rounded-lg border border-border/50 bg-surface text-primary placeholder:text-muted focus:outline-none focus:border-neon-cyan/40 text-sm"
            aria-label={GLOBAL_SEARCH_PLACEHOLDER}
          />
        </div>

        <div className="min-w-0 flex justify-center">
          {tabSwitcher}
        </div>

        <div className="min-w-0 flex flex-wrap items-center gap-3 justify-start sm:justify-end">
          {answered && total > 0 && (
            <span className="text-[11px] text-faint whitespace-nowrap">
              Showing {rows.length.toLocaleString()} of {total.toLocaleString()} games with global scores
            </span>
          )}
          <Link to="/scoreboard" className="text-xs text-neon-cyan hover:text-neon-cyan/80 no-underline whitespace-nowrap">
            {GLOBAL_SEE_FULL_LABEL}
          </Link>
        </div>
      </div>

      <RoomNoticeSlot />

      {phase === 'retrying' ? (
        // No answer yet and a try failed: say so, never "No global scores yet".
        <LoadFailedNotice what="the scores" onRetry={load} testId="global-scores-load-failed" />
      ) : (
        <ScoreCardGrid
          cards={cards}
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
          linkFor={lb => `/games/${lb.globalGameId}?from=${encodeURIComponent(slug || '')}&tab=global`}
          onSubmit={lb => setSubmissionTarget({ gameName: lb.gameName, globalGameId: lb.globalGameId! })}
          onTitleClick={lb => setQuickViewLb(lb)}
        />
      )}

      {quickViewLb && (
        <GameQuickView lb={quickViewLb} slug={slug} fromTab="global" onClose={() => setQuickViewLb(null)} />
      )}

      {/* Locked decision #5 — submitting from a Global card keeps the freeplay path. */}
      {submissionTarget && roomId && (
        <SubmissionSheet
          target={{ kind: 'freeplay', roomId, gameName: submissionTarget.gameName, globalGameId: submissionTarget.globalGameId }}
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
