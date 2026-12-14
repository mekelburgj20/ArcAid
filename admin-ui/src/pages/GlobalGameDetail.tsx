import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Trophy, Upload, Download, BookOpen, Play, ExternalLink, Flag, MessageSquare, Lightbulb, Trash2, Plus, Minus } from 'lucide-react';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { PlayerAvatar } from '../components/ScoreboardComponents';
import StarRating from '../components/StarRating';
import RatedByList, { type RatingInfo } from '../components/RatedByList';
import PlatformRatings from '../components/PlatformRatings';
import { engineOptionsFor } from '../lib/engineOptions';
import TableOwnersLine from '../components/TableOwnersLine';
import { useScrollToHash } from '../hooks/useScrollToHash';
import LoadingState from '../components/LoadingState';
import SubmissionSheet from '../components/SubmissionSheet';
import ReportProblemModal from '../components/ReportProblemModal';
import ReportContentModal from '../components/ReportContentModal';
import ConfirmModal from '../components/ConfirmModal';
import { deleteConfirmText } from '../lib/scoreDelete';
import RoomTag from '../components/RoomTag';
import UserMenu from '../components/UserMenu';
import LoginButtons from '../components/LoginButtons';
import ProvenanceTags from '../components/ProvenanceTags';
import { SourceChip } from '../components/SourceChip';
import ScoreHistoryChart from '../components/ScoreHistoryChart';
import { resolveProvenance } from '../lib/provenanceDisplay';
import { getCardCategoryLabel, getLegacyPlatformLabel, UNSPECIFIED_CATEGORY } from '../lib/scoreProvenance';
import { formatScore } from '../lib/format';
import { getPortal } from '../lib/portal';
import { toCatalogueUrl } from '../lib/catalogueImage';
import { useMyRooms } from '../hooks/useMyRooms';
import { findScopeRoom, scopeRoomById, scopeRoomOptions } from '../lib/globalBoardScope';
import { SmallBoardLabel } from '../components/BoardGroupNote';
import BoardViewControls from '../components/BoardViewControls';
import BoardViewEmpty from '../components/BoardViewEmpty';
import FollowButton from '../components/FollowButton';
import { useBoardView } from '../hooks/useBoardView';
import { useFollowing } from '../hooks/useFollowing';
import { groupOf, isNarrowed, withBoardView } from '../lib/boardView';

interface GlobalGame {
  id: string;
  name: string;
  display_name: string | null;
  manufacturer: string | null;
  year: number | null;
  type: string;
  subtype: string | null;
  platforms: string[];
  themes: string[];
  designers: string[];
  players: number | null;
  image_url: string | null;
  local_image_path: string | null;
  wheel_image_path: string | null;
  opdb_id: string | null;
  vps_id: string | null;
  igdb_id: number | null;
  ipdb_url: string | null;
  external_url: string | null;
  description: string | null;
  features: string[];
  table_authors: string[];
  table_download_urls: Array<{ format?: string; url: string; version?: string }>;
  tutorial_urls: Array<{ title?: string; youtubeId?: string; url?: string }>;
  rules_urls: Array<{ url: string; version?: string }>;
}

interface RankingEntry {
  rank: number;
  discord_user_id: string;
  iscored_username: string;
  /** v2.8.0: user-chosen global display name. Renders in place of iscored_username when set. */
  display_name?: string | null;
  score: number;
  photo_url: string | null;
  submitted_at: string;
  origin_type: string;
  origin_game_room_id: string | null;
  origin_room_name: string | null;
  origin_room_slug: string | null;
  origin_room_logo_url: string | null;
  /** Sprint 13 — admin-set short label; falls back to slug-derived when null. */
  origin_room_short_tag: string | null;
  avatar_hash: string | null;
  /** v2.74.0 (S24.1): full avatar URL (Google-linked users). */
  avatar_url?: string | null;
  score_id: string;
  /**
   * v2.5.1 — per-row platform stamp; null for legacy multi-platform rows.
   * @deprecated v2.58.0 (ADR 0016) — display comes from engine/device.
   */
  platform: string | null;
  /** v2.58.0 (ADR 0016): what produced the score; `'unknown'` when unrecorded. */
  engine?: string | null;
  /** v2.58.0 (ADR 0016): what it ran on. */
  device?: string | null;
  /** v2.155.0 — how the score reached us; drives the witnessed badge. */
  source?: string | null;
  /**
   * v2.157.0 — the board's collapse key for this row's player. Opaque; only
   * ever passed back to the per-player history endpoint.
   */
  player_key?: string;
}

/** v2.157.0 — one score in a player's per-game history (the drill-in). */
interface PlayerScore {
  id: string;
  score: number;
  submitted_at: string;
  platform: string | null;
  engine: string;
  device: string;
  source: string | null;
  origin_type: string;
  origin_game_room_id: string | null;
  origin_room_name: string | null;
  origin_room_slug: string | null;
  photo_url: string | null;
  /** Viewer owns this row (raw player_id match) — the self-delete rule. */
  is_own: boolean;
}

interface Room {
  id: string;
  slug: string;
  name: string;
  is_public: boolean;
}

interface GlobalComment {
  id: number;
  discord_user_id: string;
  display_name: string;
  type: 'comment' | 'tip';
  body: string;
  created_at: string;
  avatar_hash?: string | null;
}

/** The drill-in's heading: from a year's or month's board it lists that window only (B32.1). */
const HISTORY_LABEL = { all: 'All scores', year: 'Scores this year', month: 'Scores this month' } as const;

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return iso;
  }
}

// v2.50.0 (A2): toCatalogueUrl now comes from lib/catalogueImage.ts (shared
// with GlobalScoreboard.tsx / GlobalScoresView.tsx). This page keeps its own
// two resolvers because it treats box art and wheel art as separate slots
// rather than falling back from one to the other.
function resolveImage(game: GlobalGame): string | null {
  if (game.local_image_path) return toCatalogueUrl(game.local_image_path);
  if (game.image_url) return game.image_url;
  return null;
}

function resolveWheel(game: GlobalGame): string | null {
  if (!game.wheel_image_path) return null;
  return toCatalogueUrl(game.wheel_image_path);
}

export default function GlobalGameDetail() {
  const { globalGameId } = useParams<{ globalGameId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const fromSlug = searchParams.get('from');
  const { discordUser, playerToken, loginWithDiscord, loginWithGoogle, logoutPlayer } = useViewerAuth();
  /** B32.1 — whose scores and from when; a card on the Global Scoreboard passes its own along. */
  const { view, wantsSignIn, setSlice, setWindow } = useBoardView();
  /** Held for the page: its rows (each with a Follow button) come and go. */
  const following = useFollowing();
  const followsNoOne = following.ready && following.ids.size === 0;
  const [game, setGame] = useState<GlobalGame | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [scope, setScope] = useState<string>('global');
  const [rankings, setRankings] = useState<RankingEntry[]>([]);
  const [rankingsLoading, setRankingsLoading] = useState(false);
  /**
   * v2.63.0 (ADR 0016) — every board this game has, biggest first, and the one
   * currently shown. Both come STRAIGHT from the server response rather than
   * being derived here: the server owns the resolution rule (requested board if
   * it exists, else the biggest), so echoing its answer is what keeps a bogus
   * `?category=` from leaving the tab strip and the table disagreeing.
   */
  const [categories, setCategories] = useState<Array<{ category: string; score_count: number }>>([]);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  // Pagination: 20 per page, server-side slicing via offset/limit.
  const PAGE_SIZE = 20;
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [showSubmit, setShowSubmit] = useState(false);
  // The score whose report dialog is open (same ReportContentModal flow as the room game page).
  const [reportScore, setReportScore] = useState<{ id: string; label: string } | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  // The "Score deleted." banner (a score report's own outcome is shown in its dialog).
  const [reportMessage, setReportMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  // s20: confirm-before-delete for self-delete score, replacing native confirm().
  const [pendingDeleteScoreId, setPendingDeleteScoreId] = useState<string | null>(null);
  // v2.156.0 (ADR 0024) — the pending row's `source`, so the confirm can say
  // that deleting a cabinet-posted score also stops it being posted again.
  const [pendingDeleteSource, setPendingDeleteSource] = useState<string | null>(null);
  /**
   * v2.157.0 — the per-player history drill-in. The board shows each player's
   * BEST only; clicking a row expands every score the collapse folded away.
   * One player at a time, keyed on the row's `player_key`. The same fetched
   * rows feed both the list and the chart (`chartOpen`, toggled by clicking a
   * score), so opening the chart never costs a second request.
   */
  const [expanded, setExpanded] = useState<{ playerKey: string; board: string } | null>(null);
  const [playerScores, setPlayerScores] = useState<PlayerScore[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [chartOpen, setChartOpen] = useState(false);
  // v2.0.1: when navigated with ?from=<slug>, treat the Submit as a room-scoped
  // freeplay submission rather than a direct global submission.
  const [fromRoom, setFromRoom] = useState<{ id: string; slug: string; name: string; discordEnabled: boolean } | null>(null);
  // B38 — the viewer's own rooms (unlisted and approval rooms included) are
  // board filters too; `GET /api/rooms` holds listed rooms only.
  const { rooms: myRooms } = useMyRooms();

  // Rating state
  const [ratingInfo, setRatingInfo] = useState<RatingInfo | null>(null);
  // A14.2 - land a `#ratings` link on the rating block once it has mounted
  // (it renders only after the ratings fetch AND the game load resolve).
  useScrollToHash(!!ratingInfo && !loading && !!game);

  // Comments state
  const [tips, setTips] = useState<GlobalComment[]>([]);
  const [comments, setComments] = useState<GlobalComment[]>([]);
  const [commentTab, setCommentTab] = useState<'tips' | 'comments'>('tips');
  const [commentBody, setCommentBody] = useState('');
  const [commentDisplayName, setCommentDisplayName] = useState(() => localStorage.getItem('arcaid-player-name') || '');
  const [commentSubmitting, setCommentSubmitting] = useState(false);

  // Fetch game detail
  useEffect(() => {
    if (!globalGameId) return;
    setLoading(true);
    setNotFound(false);
    fetch(`/api/global/games/${globalGameId}`)
      .then(r => {
        if (r.status === 404) { setNotFound(true); return null; }
        return r.ok ? r.json() : null;
      })
      .then((data: GlobalGame | null) => {
        if (data) setGame(data);
      })
      .catch(() => setNotFound(true))
      .finally(() => setLoading(false));
  }, [globalGameId]);

  // Fetch room list for the scope filter
  useEffect(() => {
    fetch('/api/rooms')
      .then(r => r.ok ? r.json() : [])
      .then((data: Room[]) => setRooms((data || []).filter(r => r.is_public)))
      .catch(() => {});
  }, []);

  // v2.0.1 — when opened with ?from=<slug>, fetch the room so Submit can
  // resolve to a freeplay target scoped to that room.
  useEffect(() => {
    if (!fromSlug) { setFromRoom(null); return; }
    let cancelled = false;
    (async () => {
      try {
        const p = await getPortal(fromSlug);
        const roomId = p.roomId;
        const cfgRes = await fetch(`/api/rooms/${roomId}/scoreboard-config`);
        const cfg = cfgRes.ok ? await cfgRes.json() as Record<string, string> : {};
        if (cancelled) return;
        setFromRoom({
            id: roomId,
            slug: p.slug || fromSlug,
            name: p.name,
            discordEnabled: cfg.DISCORD_ENABLED !== 'false',
        });
      } catch { /* ignore — fall back to global */ }
    })();
    return () => { cancelled = true; };
  }, [fromSlug]);

  // B38 (v2.304.3) — every room the board can be filtered to: the viewer's
  // rooms, the room they came from, the listed rooms (lib/globalBoardScope.ts).
  const scopeRooms = useMemo(() => scopeRoomOptions({
    myRooms,
    fromRoom: fromRoom ? { id: fromRoom.id, slug: fromRoom.slug, name: fromRoom.name } : null,
    listedRooms: rooms,
  }), [myRooms, fromRoom, rooms]);

  // Sprint 12 — sync scope with ?room=<slug> for shareable room-filtered views.
  // B38 (v2.304.3): with no ?room= the board is All rooms, whatever ?from=
  // says. Every link here from a room page is a "Global" link (the game
  // page's "Global scoreboard", the room's Global tab, the quick view), and
  // the old from-room default showed one room's scores under the label "All
  // rooms (global)" whenever the room was unlisted. `?room=global` (written
  // by older versions of this page) still means All rooms.
  useEffect(() => {
    const slug = searchParams.get('room');
    if (!slug || slug.toLowerCase() === 'global') {
      if (scope !== 'global') setScope('global');
      return;
    }
    const match = findScopeRoom(scopeRooms, slug);
    if (match && scope !== match.id) setScope(match.id);
  }, [searchParams, scopeRooms]);

  const setScopeFromSlug = (slug: string | null) => {
    const next = new URLSearchParams(searchParams);
    // null = "All rooms (global)", the page's default: no parameter needed.
    if (slug) next.set('room', slug);
    else next.delete('room');
    setSearchParams(next, { replace: true });
  };
  const selectScopeFromRoomId = (roomId: string) => {
    const room = scopeRoomById(scopeRooms, roomId);
    if (room) setScopeFromSlug(room.slug);
  };

  /**
   * v2.63.0 — the requested board, straight off the URL. A scoreboard card
   * deep-links its own category here, so the page opens on the board the player
   * actually clicked rather than on the game's biggest one.
   *
   * Kept as a URL param, not component state, for the same reason `?room=`
   * is: it makes the view shareable, and it means a tab click and an inbound
   * deep link travel the identical code path.
   */
  const categoryParam = searchParams.get('category');

  // Reset to page 0 whenever scope, category, view or game changes; the page-aware
  // fetch effect below will re-run because `page` flips back to 0.
  useEffect(() => { setPage(0); }, [globalGameId, scope, categoryParam, view]);

  // v2.157.0 — a different board means a different set of rows, so an open
  // drill-in only counts while the board it was opened on is still the one on
  // screen. Derived at render (no reset effect): switching board, scope or
  // page simply reads as "nothing expanded".
  const boardKey = `${globalGameId}|${scope}|${categoryParam ?? ''}|${view.slice}|${view.window}|${page}`;
  const expandedKey = expanded && expanded.board === boardKey ? expanded.playerKey : null;
  const setExpandedKey = (playerKey: string | null) =>
    setExpanded(playerKey ? { playerKey, board: boardKey } : null);

  // Fetch leaderboard whenever game, scope, category, view or page changes.
  //
  // The response's `categories` / `category` are stored verbatim. Nothing here
  // writes back to the URL off the response — doing so would make the fetch its
  // own trigger, which is the infinite-loop shape this page has been bitten by
  // before. A bogus `?category=` therefore stays in the URL while the server's
  // fallback board renders; the tab strip reflects what is SHOWN.
  //
  // The viewer's token goes along for the boards that depend on who is asking:
  // Friends (B32.1), and one room's, which an approval room shows to its
  // members only. `quiet` keeps the rows on screen until the new
  // answer lands; a slow answer to an older choice is dropped.
  const boardToken = view.slice === 'friends' || scope !== 'global' ? playerToken : null;
  const readRef = useRef(0);
  const loadBoard = useCallback((atPage: number, quiet = false) => {
    if (!globalGameId) return;
    const read = ++readRef.current;
    if (!quiet) setRankingsLoading(true);
    const params = withBoardView(
      `scope=${encodeURIComponent(scope)}&limit=${PAGE_SIZE}&offset=${atPage * PAGE_SIZE}${
        categoryParam ? `&category=${encodeURIComponent(categoryParam)}` : ''}`,
      view,
    );
    const url = `/api/global/scoreboard/${globalGameId}?${params}`;
    (boardToken ? fetch(url, { headers: { Authorization: `Bearer ${boardToken}` } }) : fetch(url))
      .then(r => r.ok ? r.json() : quiet ? null : { data: [], total: 0 })
      .then(payload => {
        if (!payload || read !== readRef.current) return;
        const rows: RankingEntry[] = payload.data || [];
        const count = typeof payload.total === 'number' ? payload.total : rows.length;
        // The last row of the last page went away (an unfollow): step back a page.
        if (rows.length === 0 && count > 0 && atPage > 0) { setPage(0); return; }
        setRankings(rows);
        setTotal(count);
        setCategories(Array.isArray(payload.categories) ? payload.categories : []);
        setActiveCategory(payload.category ?? null);
      })
      .catch(() => {
        if (quiet || read !== readRef.current) return;
        setRankings([]); setTotal(0); setCategories([]); setActiveCategory(null);
      })
      .finally(() => { if (read === readRef.current) setRankingsLoading(false); });
  }, [globalGameId, scope, categoryParam, view, boardToken]);
  useEffect(() => { loadBoard(page); }, [loadBoard, page]);

  // B32.1 — a Follow press changes who is on a Friends board.
  const followVersion = following.version;
  const seenFollowVersion = useRef(followVersion);
  useEffect(() => {
    if (seenFollowVersion.current === followVersion) return;
    seenFollowVersion.current = followVersion;
    if (view.slice === 'friends') loadBoard(page, true);
  }, [followVersion, view.slice, loadBoard, page]);

  /** Switch boards. Same URL-param path an inbound deep link takes. */
  const selectCategory = (category: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('category', category);
    setSearchParams(next, { replace: true });
  };

  // Fetch rating
  useEffect(() => {
    if (!globalGameId) return;
    const headers: HeadersInit = {};
    if (playerToken) headers['Authorization'] = `Bearer ${playerToken}`;
    fetch(`/api/global/games/${globalGameId}/rating`, { headers })
      .then(r => r.ok ? r.json() : null)
      .then(data => { if (data) setRatingInfo(data); })
      .catch(() => {});
  }, [globalGameId, playerToken]);

  // Fetch comments and tips
  const loadComments = (id: string) => {
    fetch(`/api/global/games/${id}/comments?type=tip`)
      .then(r => r.ok ? r.json() : []).then(setTips).catch(() => {});
    fetch(`/api/global/games/${id}/comments?type=comment`)
      .then(r => r.ok ? r.json() : []).then(setComments).catch(() => {});
  };

  useEffect(() => {
    if (globalGameId) loadComments(globalGameId);
  }, [globalGameId]);

  const handleRateGame = async (rating: number, platform = '') => {
    if (!playerToken || !globalGameId) return;
    try {
      const res = await fetch(`/api/global/games/${globalGameId}/rating`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
        body: JSON.stringify({ rating, platform }),
      });
      if (res.ok) {
        const info = await res.json();
        setRatingInfo(info);
      }
    } catch { /* silent */ }
  };

  const handlePostComment = async (type: 'comment' | 'tip') => {
    if (!playerToken || !globalGameId || !commentBody.trim() || !commentDisplayName.trim()) return;
    setCommentSubmitting(true);
    try {
      const name = commentDisplayName.trim();
      localStorage.setItem('arcaid-player-name', name);
      const res = await fetch(`/api/global/games/${globalGameId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
        body: JSON.stringify({ type, body: commentBody.trim(), display_name: name }),
      });
      if (res.ok) {
        setCommentBody('');
        loadComments(globalGameId);
      }
    } catch { /* silent */ }
    setCommentSubmitting(false);
  };

  const handleDeleteComment = async (commentId: number) => {
    if (!playerToken || !globalGameId) return;
    try {
      await fetch(`/api/global/games/${globalGameId}/comments/${commentId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      loadComments(globalGameId);
    } catch { /* silent */ }
  };

  const displayName = useMemo(() => game ? (game.display_name || game.name) : '', [game]);
  const imageSrc = useMemo(() => game ? resolveImage(game) : null, [game]);
  const wheelSrc = useMemo(() => game ? resolveWheel(game) : null, [game]);
  // C3 - the engines offered on the per-platform rating rows.
  const ratingEngines = useMemo(() => game ? engineOptionsFor(game.platforms) : [], [game]);

  // Back to the board as it was: the room it was opened from, its filters and
  // (B32.1) its who / when.
  const loginReturnPath = () => `/games/${globalGameId}${searchParams.toString() ? `?${searchParams}` : ''}`;
  const handleLogin = () => { loginWithDiscord('__global__', loginReturnPath()); };
  const handleGoogleLogin = () => { loginWithGoogle('__global__', loginReturnPath()); };

  const handleSubmitClick = () => {
    // v2.0.1 — when navigated from a room (?from=<slug>), let SubmissionSheet
    // render its own login-required state (v2.79.0: every submission needs
    // login regardless of the room's setting, so the sheet gates on mount).
    // Direct global submissions short-circuit here instead, same as before.
    if (!fromRoom && !playerToken) {
      handleLogin();
      return;
    }
    setShowSubmit(true);
  };

  const handleReport = (scoreId: string, label: string) => {
    if (!playerToken) { handleLogin(); return; }
    setReportScore({ id: scoreId, label });
  };

  /** Fetch one player's history. Sends the viewer token so own rows are marked. */
  const loadPlayerScores = (playerKey: string) => {
    if (!globalGameId) return;
    setHistoryLoading(true);
    const headers: HeadersInit = {};
    if (playerToken) headers['Authorization'] = `Bearer ${playerToken}`;
    fetch(
      `/api/global/scoreboard/${globalGameId}/players/${encodeURIComponent(playerKey)}/scores?${withBoardView(`scope=${encodeURIComponent(scope)}`, view)}`,
      { headers },
    )
      .then(r => r.ok ? r.json() : { scores: [] })
      .then(payload => setPlayerScores(Array.isArray(payload?.scores) ? payload.scores : []))
      .catch(() => setPlayerScores([]))
      .finally(() => setHistoryLoading(false));
  };

  /** Row click: expand this player's history, or collapse it on a second click. */
  const togglePlayerHistory = (playerKey: string | undefined) => {
    if (!playerKey) return;
    if (expandedKey === playerKey) {
      setExpandedKey(null);
      setPlayerScores([]);
      setChartOpen(false);
      return;
    }
    setExpandedKey(playerKey);
    setChartOpen(false);
    setPlayerScores([]);
    loadPlayerScores(playerKey);
  };

  /**
   * Score click: show / hide the chart. Opens the row first when it is closed
   * (the chart lives inside the expanded area and shares its data).
   */
  const toggleChart = (playerKey: string | undefined) => {
    if (!playerKey) return;
    if (expandedKey !== playerKey) {
      setExpandedKey(playerKey);
      setPlayerScores([]);
      setChartOpen(true);
      loadPlayerScores(playerKey);
      return;
    }
    setChartOpen(open => !open);
  };

  const handleDeleteScore = (scoreId: string, source?: string | null) => {
    if (!playerToken) return;
    setPendingDeleteScoreId(scoreId);
    setPendingDeleteSource(source ?? null);
  };

  const performDeleteScore = async (scoreId: string) => {
    try {
      const res = await fetch(`/api/me/global-scores/${scoreId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (res.ok) {
        setReportMessage({ text: 'Score deleted.', type: 'success' });
        setTimeout(() => setReportMessage(null), 3000);
        refreshRankings();
        // Deleting a history row (or the best) changes both the history and
        // the board; the player's key is stable, so refetch it in place.
        if (expandedKey) loadPlayerScores(expandedKey);
      }
    } catch { /* silent */ }
  };

  const refreshRankings = () => {
    if (!globalGameId) return;
    // After a delete or submit, jump back to page 0 so the user lands on the
    // freshest top-of-leaderboard view; the page-driven effect will refetch.
    if (page !== 0) { setPage(0); return; }
    loadBoard(0);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-deep text-primary flex items-center justify-center">
        <LoadingState message="Loading game..." />
      </div>
    );
  }

  // v2.13.12 — back link respects the tab the user came from. ?tab=room /
  // ?tab=global return to those tabs; legacy ?tab=all-games maps to Room Scores;
  // absent falls back to the room's default (Tournaments).
  const fromTab = searchParams.get('tab');
  const backToRoomHref = fromSlug
    ? (fromTab === 'room' || fromTab === 'global'
        ? `/${fromSlug}?tab=${fromTab}`
        : fromTab === 'all-games' ? `/${fromSlug}?tab=room` : `/${fromSlug}`)
    : '/scoreboard';

  if (notFound || !game) {
    return (
      <div className="min-h-screen bg-deep text-primary flex flex-col items-center justify-center gap-4 p-6">
        <div className="text-muted">Game not found.</div>
        <Link to={backToRoomHref} className="text-neon-cyan hover:underline">
          ← {fromSlug ? `Back to ${fromSlug}` : 'Back to global scoreboard'}
        </Link>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-deep text-primary">
      {/* Header */}
      <div className="border-b border-border bg-surface/80 backdrop-blur-sm sticky top-0 z-20">
        <div
          className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between gap-3"
          style={{ paddingTop: 'max(1rem, env(safe-area-inset-top))' }}
        >
          <Link
            to={backToRoomHref}
            className="flex items-center gap-2 text-xs text-muted hover:text-neon-cyan no-underline"
          >
            <ArrowLeft className="w-4 h-4" />
            {fromSlug ? `Back to ${fromSlug}` : 'Global Scoreboard'}
          </Link>
          <div className="flex items-center gap-3">
            {fromSlug && (
              <Link to={backToRoomHref} className="text-xs text-muted hover:text-neon-cyan no-underline hidden sm:inline">
                Leaderboard
              </Link>
            )}
            <Link to="/" className="text-xs text-muted hover:text-neon-cyan no-underline hidden sm:inline">
              Rooms
            </Link>
            {localStorage.getItem('arcaid_token') && (
              <Link to="/admin" className="text-xs text-muted hover:text-neon-amber no-underline hidden sm:inline">
                Admin
              </Link>
            )}
            {discordUser ? (
              /* v2.2.6: shared UserMenu — surfaces My Rooms / Friends / Log out here too. */
              <UserMenu user={discordUser} onLogout={logoutPlayer} />
            ) : (
              /* v2.2.7: shared Discord-brand Login button. v2.35.0: + Google. */
              <LoginButtons onDiscordLogin={handleLogin} onGoogleLogin={handleGoogleLogin} />
            )}
          </div>
        </div>
      </div>

      {/* Hero: image + title block */}
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8">
        <div className="grid grid-cols-1 md:grid-cols-[280px_1fr] gap-6 mb-8">
          <div className="relative rounded-lg border border-border bg-surface overflow-hidden aspect-square md:aspect-auto md:h-[280px]">
            {imageSrc ? (
              <img src={imageSrc} alt={displayName} className="absolute inset-0 w-full h-full object-cover" />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center text-muted text-sm">No image</div>
            )}
            {wheelSrc && (
              <img
                src={wheelSrc}
                alt="Wheel"
                className="absolute top-2 right-2 w-16 h-16 rounded-full border border-border bg-black/60 object-contain p-1"
              />
            )}
          </div>
          <div className="flex flex-col justify-between">
            <div>
              <h1 className="font-display text-3xl font-bold mb-1">{displayName}</h1>
              <div className="text-sm text-muted mb-3 flex items-center gap-3 flex-wrap">
                <span>
                  {game.manufacturer || 'Unknown manufacturer'}
                  {game.year ? ` · ${game.year}` : ''}
                  {game.subtype ? ` · ${game.subtype.toUpperCase()}` : ''}
                  {game.players ? ` · ${game.players}P` : ''}
                </span>
                {reportScore && (
        <ReportContentModal
          title="Report this score"
          targetLabel={reportScore.label}
          endpoint={`/global/scores/${reportScore.id}/report`}
          onClose={() => setReportScore(null)}
        />
      )}

      {/* v2.25.0 report-a-problem */}
                <button
                  onClick={() => setReportOpen(true)}
                  className="inline-flex items-center gap-1 text-xs text-faint hover:text-muted transition-colors cursor-pointer"
                  title="Report wrong name, manufacturer, year, platforms or artwork"
                >
                  <Flag size={12} /> Report a problem
                </button>
              </div>
              {/* Star rating. A14.2 - `#ratings` is where every rating badge
                  off this page links to (useScrollToHash scrolls here). */}
              <div id="ratings" className="scroll-mt-24">
              {ratingInfo && (
                <div className="flex items-center gap-2 mb-3">
                  <StarRating
                    rating={ratingInfo.user_rating || Math.round(ratingInfo.avg_rating)}
                    onRate={playerToken ? (n => handleRateGame(n)) : undefined}
                    size="md"
                  />
                  <span className="text-sm text-muted">
                    {ratingInfo.avg_rating > 0
                      ? `${ratingInfo.avg_rating.toFixed(1)} (${ratingInfo.rating_count} ${ratingInfo.rating_count === 1 ? 'rating' : 'ratings'})`
                      : playerToken ? 'Be the first to rate!' : 'No ratings yet'}
                  </span>
                </div>
              )}
              {/* C2 - named ratings + the public owner count. */}
              {ratingInfo && <RatedByList raters={ratingInfo.raters} loggedIn={!!playerToken} raterCount={ratingInfo.rating_count} />}
              {/* C3 - the platform axis; the Global page is always the unified store. */}
              {ratingInfo && (
                <PlatformRatings
                  info={ratingInfo}
                  engines={ratingEngines}
                  loggedIn={!!playerToken}
                  onRate={playerToken ? ((platform, n) => handleRateGame(n, platform)) : undefined}
                />
              )}
              </div>
              <TableOwnersLine globalGameId={game.id} playerToken={playerToken} />
              {game.description && (
                <p className="text-sm text-muted mb-4 line-clamp-4">{game.description}</p>
              )}
              {game.platforms.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {/* Was printing the RAW catalogue id ("pinball_fx_classic").
                      Labelled in engine/device vocabulary now, so this page
                      agrees with every other surface — and deduped on the
                      LABEL, since a game listed on both `vpx` and `vpxs` is one
                      engine and rendered "Visual Pinball X" twice before. */}
                  {[...new Set(game.platforms.map(p => getLegacyPlatformLabel(p, false)))].map(label => (
                    <span key={label} className="px-2 py-0.5 text-xs rounded bg-neon-cyan/10 border border-neon-cyan/30 text-neon-cyan">
                      {label}
                    </span>
                  ))}
                </div>
              )}
              {game.themes.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {game.themes.map(t => (
                    <span key={t} className="px-2 py-0.5 text-xs rounded bg-surface border border-border text-muted">
                      {t}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 mt-4">
              <button
                onClick={handleSubmitClick}
                className="flex items-center gap-2 px-4 py-2 rounded border border-neon-cyan/40 text-neon-cyan hover:bg-neon-cyan/10"
              >
                <Upload className="w-4 h-4" />
                Submit Your Score
              </button>
            </div>
          </div>
        </div>

        {/* Leaderboard */}
        <div className="mb-8">
          <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
            <h2 className="font-display text-lg font-semibold flex items-center gap-2">
              <Trophy className="w-4 h-4 text-neon-cyan" /> Leaderboard
            </h2>
            <select
              aria-label="Show scores from"
              value={scope}
              onChange={e => {
                if (e.target.value === 'global') setScopeFromSlug(null);
                else selectScopeFromRoomId(e.target.value);
              }}
              className="px-3 py-1.5 rounded border border-border bg-surface text-primary text-sm"
            >
              <option value="global">All rooms (global)</option>
              {scopeRooms.yours.length > 0 && (
                <optgroup label="Your rooms">
                  {scopeRooms.yours.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                </optgroup>
              )}
              {scopeRooms.others.length > 0 && (
                scopeRooms.yours.length > 0 ? (
                  <optgroup label="Other rooms">
                    {scopeRooms.others.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </optgroup>
                ) : scopeRooms.others.map(r => <option key={r.id} value={r.id}>{r.name}</option>)
              )}
            </select>
          </div>

          {/* B32.1 — who and when, above the board's tabs because the tabs
              themselves are only the boards with a score in view. */}
          <BoardViewControls
            look="page"
            className="mb-3"
            view={view}
            onSlice={setSlice}
            onWindow={setWindow}
            signIn={wantsSignIn ? { onDiscord: handleLogin, onGoogle: handleGoogleLogin } : null}
          />

          {/* v2.63.0 (ADR 0016) — one board per fidelity category.

              Cards for different categories share this page, but their SCORES
              must not share a table: a VPX run and a Pinball FX run are not the
              same contest, and the combined list this page used to show was
              that claim made in the most visible place on the site.

              There is deliberately NO "All" tab. On the room GameDetail an
              "All" engine view is defensible — the rows there carry per-row
              engine tags, so the mixing is visible. Here the rows are a RANKED
              board with ranks 1..n, and a rank across mixed engines means
              nothing at all. */}
          {categories.length > 1 ? (
            <div className="flex flex-wrap gap-1.5 mb-3">
              {categories.map(({ category, score_count }) => {
                const label = getCardCategoryLabel(category) ?? category;
                const isActive = category === activeCategory;
                const isUnspecified = category === UNSPECIFIED_CATEGORY;
                return (
                  <button
                    key={category}
                    type="button"
                    onClick={() => selectCategory(category)}
                    aria-pressed={isActive}
                    /* The unspecified bucket is a real board, not a footnote —
                       it is the majority of production scores — but its title
                       says why it has no fidelity band rather than implying
                       one. */
                    title={isUnspecified
                      ? "These scores don't say which game engine produced them, so they can't be compared with the rest."
                      : `${label} scores — ${score_count} on this board.`}
                    className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
                  >
                    <span className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                      isActive
                        ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
                        : 'border-border text-muted hover:text-primary hover:border-border/80'
                    }`}>
                      {label}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : activeCategory ? (
            /* Exactly one board. No selector to offer, but the board still
               gets named — otherwise a single-category game would be the only
               place on the site where a leaderboard doesn't say what it ranks. */
            <div className="mb-3 text-xs text-muted" data-testid="single-category-label">
              {getCardCategoryLabel(activeCategory) ?? activeCategory} scores
            </div>
          ) : null}

          {reportMessage && (
            <div className={`mb-3 text-sm ${reportMessage.type === 'success' ? 'text-green-400' : 'text-red-400'}`}>
              {reportMessage.text}
            </div>
          )}

          {!rankingsLoading && <SmallBoardLabel group={groupOf(view)} players={total} />}
          {rankingsLoading ? (
            <LoadingState message="Loading scores..." />
          ) : rankings.length === 0 && isNarrowed(view) ? (
            <BoardViewEmpty
              view={view}
              where="on this table"
              followsNoOne={followsNoOne}
              filtered={scope !== 'global'}
              onEveryone={() => setSlice('everyone')}
              onAllTime={() => setWindow('all')}
              onFollowHere
            />
          ) : rankings.length === 0 ? (
            <div className="text-center py-10 text-muted border border-border rounded-lg">
              No scores yet. Be the first to submit!
            </div>
          ) : (
            <div className="rounded-lg border border-border bg-surface overflow-hidden">
              <table className="w-full text-sm">
                <thead className="bg-deep border-b border-border">
                  <tr className="text-left text-xs text-muted uppercase tracking-wide">
                    <th className="px-2 sm:px-3 py-2 w-8 sm:w-12">#</th>
                    <th className="px-2 sm:px-3 py-2">Player</th>
                    <th className="px-2 sm:px-3 py-2 text-right">Score</th>
                    {/* v2.58.0 (ADR 0016): one column, two facts — the engine
                        that produced the score and the device it ran on. */}
                    <th className="px-2 sm:px-3 py-2 hidden sm:table-cell">Engine / Device</th>
                    <th className="px-2 sm:px-3 py-2 hidden sm:table-cell">Room</th>
                    <th className="px-2 sm:px-3 py-2 hidden md:table-cell">Date</th>
                    <th className="px-2 sm:px-3 py-2 w-10"></th>
                  </tr>
                </thead>
                <tbody>
                  {rankings.map(entry => {
                    const isExpanded = !!entry.player_key && expandedKey === entry.player_key;
                    const playerLabel = entry.display_name || entry.iscored_username;
                    return (
                    <Fragment key={entry.score_id}>
                    {/* v2.157.0 — the row is the drill-in trigger, as on the
                        room GameDetail board: click to expand this player's
                        history, click again to collapse. The explicit +/-
                        button in the last cell carries the keyboard/AT
                        semantics; buttons and links inside the row stop
                        propagation so they never toggle it. */}
                    <tr
                      className={`border-b border-border/50 last:border-0 hover:bg-deep/30 ${entry.player_key ? 'cursor-pointer' : ''} ${isExpanded ? 'bg-deep/30' : ''}`}
                      onClick={() => togglePlayerHistory(entry.player_key)}
                    >
                      <td className="px-2 sm:px-3 py-2 font-mono text-muted">{entry.rank}</td>
                      <td className="px-2 sm:px-3 py-2">
                        <div className="flex items-center gap-2">
                          <PlayerAvatar
                            username={entry.display_name || entry.iscored_username}
                            discordUserId={entry.discord_user_id}
                            avatarHash={entry.avatar_hash}
                            avatarUrl={entry.avatar_url}
                            size={24}
                          />
                          {/* B32.1 — Follow sits by the name, and under it where the column is narrow. */}
                          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                            <span className="min-w-0 [overflow-wrap:anywhere]">{playerLabel}</span>
                            <FollowButton userId={entry.discord_user_id} playerKey={entry.player_key} name={playerLabel} quiet />
                          </span>
                        </div>
                      </td>
                      <td className="px-2 sm:px-3 py-2 text-right font-mono font-semibold text-neon-cyan">
                        {/* v2.157.0 — the score opens this player's score-over-
                            time chart (inside the expanded area). */}
                        <button
                          type="button"
                          onClick={e => { e.stopPropagation(); toggleChart(entry.player_key); }}
                          disabled={!entry.player_key}
                          aria-expanded={isExpanded && chartOpen}
                          className="font-mono font-semibold text-neon-cyan hover:underline cursor-pointer disabled:cursor-default disabled:no-underline"
                          title={`${entry.score.toLocaleString()} — show ${playerLabel}'s score history chart`}
                          aria-label={`${entry.score.toLocaleString()} — show ${playerLabel}'s score history chart`}
                        >
                          {formatScore(entry.score)}
                        </button>
                      </td>
                      <td className="px-2 sm:px-3 py-2 text-xs hidden sm:table-cell">
                        {/* The em-dash fallback only fires for a payload with
                            no provenance keys at all (a pre-P3 cached blob).
                            A recorded-but-unknown engine renders "Unspecified"
                            — that is a fact about the score, not a blank. */}
                        {resolveProvenance(entry)
                          ? <ProvenanceTags entry={entry} />
                          : <span className="text-faint">—</span>}
                      </td>
                      <td className="px-2 sm:px-3 py-2 text-xs text-muted hidden sm:table-cell" onClick={e => e.stopPropagation()}>
                        {entry.origin_type === 'global' ? (
                          <span>Global</span>
                        ) : entry.origin_room_slug ? (
                          <RoomTag
                            shortTag={entry.origin_room_short_tag || entry.origin_room_slug}
                            size={16}
                            logoUrl={entry.origin_room_logo_url}
                            href={`?${withBoardView(`room=${encodeURIComponent(entry.origin_room_slug)}`, view)}`}
                            title={entry.origin_room_name || entry.origin_room_slug}
                          />
                        ) : (
                          <span>—</span>
                        )}
                      </td>
                      <td className="px-2 sm:px-3 py-2 text-xs text-muted hidden md:table-cell">
                        {formatDate(entry.submitted_at)}
                      </td>
                      <td className="px-2 sm:px-3 py-2 text-right whitespace-nowrap" onClick={e => e.stopPropagation()}>
                        {/* m4: explicit flex + gap so the padded (p-4 -m-2,
                            44px-ish) hit areas of the proof link and the two
                            icon buttons no longer overlap each other.
                            v2.157.0: below `sm` the (up to four) actions sit in
                            a two-column grid — in one line they made the board
                            wider than a 390px phone and the table's overflow
                            clip cut off the flag and the expand toggle. */}
                        <div className="grid grid-cols-[auto_auto] gap-3 justify-items-center sm:inline-flex sm:items-center sm:justify-end">
                          {entry.photo_url && (
                            <a
                              href={entry.photo_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-muted hover:text-neon-cyan text-xs inline-block"
                              title="View proof"
                            >
                              proof
                            </a>
                          )}
                          {discordUser?.discordId === entry.discord_user_id && (
                            <button
                              onClick={() => handleDeleteScore(entry.score_id, entry.source)}
                              className="p-4 -m-2 text-muted hover:text-red-400"
                              title="Delete this score"
                              aria-label="Delete this score"
                            >
                              <Trash2 className="w-3.5 h-3.5 inline" />
                            </button>
                          )}
                          <button
                            onClick={() => handleReport(entry.score_id, `${entry.score.toLocaleString()} — ${playerLabel}`)}
                            className="p-4 -m-2 text-muted hover:text-red-400"
                            title="Report this score"
                            aria-label="Report this score"
                          >
                            <Flag className="w-3.5 h-3.5 inline" />
                          </button>
                          {entry.player_key && (
                            <button
                              type="button"
                              onClick={() => togglePlayerHistory(entry.player_key)}
                              aria-expanded={isExpanded}
                              className="p-4 -m-2 text-muted hover:text-neon-cyan"
                              title={isExpanded ? `Hide ${playerLabel}'s scores` : `Show all of ${playerLabel}'s scores`}
                              aria-label={isExpanded ? `Hide ${playerLabel}'s scores` : `Show all of ${playerLabel}'s scores`}
                            >
                              {isExpanded
                                ? <Minus className="w-3.5 h-3.5 inline text-neon-cyan" />
                                : <Plus className="w-3.5 h-3.5 inline" />}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="border-b border-border/50 bg-deep/50" data-testid="player-history">
                        <td colSpan={7} className="px-3 py-3">
                          {historyLoading ? (
                            <p className="text-faint text-xs py-2">Loading history...</p>
                          ) : playerScores.length === 0 ? (
                            <p className="text-faint text-xs py-2">No scores to show.</p>
                          ) : (
                            <div className="space-y-3">
                              {chartOpen && (
                                <ScoreHistoryChart
                                  scores={playerScores}
                                  label={`${playerLabel}'s scores on ${displayName} over time`}
                                />
                              )}
                              <div>
                                <p className="text-faint text-[10px] uppercase tracking-wider mb-1">
                                  {HISTORY_LABEL[view.window]} · {playerScores.length}
                                </p>
                                <ul className="divide-y divide-border/30">
                                  {playerScores.map(h => (
                                    <li key={h.id} className="flex items-start sm:items-center justify-between gap-2 py-1.5 text-sm">
                                      {/* Left cell WRAPS so chips flow under the
                                          score at phone width; right cell never
                                          shrinks (same shape as the room page's
                                          history rows). */}
                                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                                        <button
                                          type="button"
                                          onClick={() => setChartOpen(open => !open)}
                                          aria-expanded={chartOpen}
                                          className="font-mono text-primary whitespace-nowrap tabular-nums hover:text-neon-cyan hover:underline cursor-pointer"
                                          title={`${h.score.toLocaleString()} — ${chartOpen ? 'hide' : 'show'} the score history chart`}
                                          aria-label={`${h.score.toLocaleString()} — ${chartOpen ? 'hide' : 'show'} the score history chart`}
                                        >
                                          {formatScore(h.score)}
                                        </button>
                                        {/* Engine/device only: the witnessed
                                            badge comes from the shared
                                            SourceChip beside it, so a cabinet
                                            row shows ONE AW, not two. */}
                                        <ProvenanceTags entry={{ engine: h.engine, device: h.device }} />
                                        <SourceChip source={h.source} />
                                        <span className="text-xs text-muted">
                                          {h.origin_type === 'global' || !h.origin_room_name
                                            ? 'Global'
                                            : h.origin_room_name}
                                        </span>
                                        {h.photo_url && (
                                          <a
                                            href={h.photo_url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="text-[10px] text-neon-cyan/70 hover:text-neon-cyan no-underline"
                                            title="View proof"
                                          >
                                            proof
                                          </a>
                                        )}
                                      </div>
                                      <div className="flex items-center gap-3 flex-shrink-0">
                                        <span className="text-faint text-xs whitespace-nowrap">{formatDate(h.submitted_at)}</span>
                                        {h.is_own && playerToken && (
                                          <button
                                            type="button"
                                            onClick={() => handleDeleteScore(h.id, h.source)}
                                            className="p-4 -m-2 text-muted hover:text-red-400"
                                            title="Delete this score"
                                            aria-label={`Delete this score (${h.score.toLocaleString()})`}
                                          >
                                            <Trash2 className="w-3.5 h-3.5 inline" />
                                          </button>
                                        )}
                                      </div>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                    </Fragment>
                    );
                  })}
                </tbody>
              </table>
              {total > PAGE_SIZE && (
                <div className="flex items-center justify-between px-3 py-2 border-t border-border bg-deep/40 text-xs text-muted">
                  <span>
                    Showing {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, total)} of {total}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setPage(p => Math.max(0, p - 1))}
                      disabled={page === 0}
                      className="px-2 py-1 rounded border border-border bg-surface hover:border-neon-cyan disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      ← Prev
                    </button>
                    <span>Page {page + 1} of {Math.max(1, Math.ceil(total / PAGE_SIZE))}</span>
                    <button
                      type="button"
                      onClick={() => setPage(p => p + 1)}
                      disabled={(page + 1) * PAGE_SIZE >= total}
                      className="px-2 py-1 rounded border border-border bg-surface hover:border-neon-cyan disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      Next →
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* External references + designers + authors */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-8">
          {game.designers.length > 0 && (
            <div className="rounded-lg border border-border bg-surface p-4">
              <div className="text-xs text-muted mb-2 uppercase tracking-wide">Designers</div>
              <div className="text-sm">{game.designers.join(', ')}</div>
            </div>
          )}
          {game.table_authors.length > 0 && (
            <div className="rounded-lg border border-border bg-surface p-4">
              <div className="text-xs text-muted mb-2 uppercase tracking-wide">Table Authors</div>
              <div className="text-sm">{game.table_authors.join(', ')}</div>
            </div>
          )}
          {(game.ipdb_url || game.external_url || game.opdb_id || game.vps_id || game.igdb_id) && (
            <div className="rounded-lg border border-border bg-surface p-4">
              <div className="text-xs text-muted mb-2 uppercase tracking-wide">References</div>
              <div className="flex flex-col gap-1 text-sm">
                {game.external_url && (
                  <a href={game.external_url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-neon-cyan hover:underline">
                    <ExternalLink className="w-3 h-3" /> Source page
                  </a>
                )}
                {game.ipdb_url && (
                  <a href={game.ipdb_url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-neon-cyan hover:underline">
                    <ExternalLink className="w-3 h-3" /> IPDB
                  </a>
                )}
                {game.opdb_id && <div className="text-muted text-xs">OPDB: {game.opdb_id}</div>}
                {game.vps_id && <div className="text-muted text-xs">VPS: {game.vps_id}</div>}
                {game.igdb_id && <div className="text-muted text-xs">IGDB: {game.igdb_id}</div>}
              </div>
            </div>
          )}
        </div>

        {/* Downloads */}
        {game.table_download_urls.length > 0 && (
          <div className="mb-8">
            <h2 className="font-display text-lg font-semibold mb-3 flex items-center gap-2">
              <Download className="w-4 h-4" /> Downloads
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {game.table_download_urls.map((dl, i) => (
                <a
                  key={i}
                  href={dl.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded border border-border bg-surface hover:border-neon-cyan text-sm no-underline"
                >
                  <span className="truncate">
                    {dl.format || 'Download'}
                    {dl.version ? ` · v${dl.version}` : ''}
                  </span>
                  <ExternalLink className="w-3 h-3 flex-shrink-0 text-muted" />
                </a>
              ))}
            </div>
          </div>
        )}

        {/* Tutorials */}
        {game.tutorial_urls.length > 0 && (
          <div className="mb-8">
            <h2 className="font-display text-lg font-semibold mb-3 flex items-center gap-2">
              <Play className="w-4 h-4" /> Tutorials
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {game.tutorial_urls.slice(0, 4).map((t, i) => {
                if (t.youtubeId) {
                  return (
                    <a
                      key={i}
                      href={`https://www.youtube.com/watch?v=${t.youtubeId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="rounded-lg border border-border bg-surface overflow-hidden no-underline block group"
                    >
                      <div className="aspect-video relative bg-black">
                        <img
                          src={`https://img.youtube.com/vi/${t.youtubeId}/hqdefault.jpg`}
                          alt={t.title || 'Tutorial'}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover opacity-80 group-hover:opacity-100 transition-opacity"
                        />
                        <div className="absolute inset-0 flex items-center justify-center">
                          <div className="w-14 h-10 bg-red-600 rounded-lg flex items-center justify-center group-hover:bg-red-500 transition-colors">
                            <Play className="w-5 h-5 text-white fill-white" />
                          </div>
                        </div>
                      </div>
                      {t.title && <div className="p-2 text-sm truncate text-primary">{t.title}</div>}
                    </a>
                  );
                }
                if (t.url) {
                  return (
                    <a
                      key={i}
                      href={t.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-2 px-3 py-2 rounded border border-border bg-surface hover:border-neon-cyan text-sm no-underline"
                    >
                      <Play className="w-4 h-4 text-muted" />
                      <span className="truncate">{t.title || t.url}</span>
                    </a>
                  );
                }
                return null;
              })}
            </div>
          </div>
        )}

        {/* Rules */}
        {game.rules_urls.length > 0 && (
          <div className="mb-8">
            <h2 className="font-display text-lg font-semibold mb-3 flex items-center gap-2">
              <BookOpen className="w-4 h-4" /> Rules
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {game.rules_urls.map((r, i) => (
                <a
                  key={i}
                  href={r.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded border border-border bg-surface hover:border-neon-cyan text-sm no-underline"
                >
                  <span className="truncate">
                    {r.version ? `Rules v${r.version}` : 'Rules sheet'}
                  </span>
                  <ExternalLink className="w-3 h-3 flex-shrink-0 text-muted" />
                </a>
              ))}
            </div>
          </div>
        )}

        {/* Tips & Comments */}
        <div className="mb-8">
          <div className="flex items-center gap-4 mb-3 border-b border-border">
            <button
              onClick={() => setCommentTab('tips')}
              className={`flex items-center gap-1.5 px-1 pb-2 text-sm font-semibold border-b-2 transition-colors ${
                commentTab === 'tips' ? 'border-lead ink-lead' : 'border-transparent text-muted hover:text-primary'
              }`}
            >
              <Lightbulb className="w-4 h-4" />
              Pro Tips {tips.length > 0 && `(${tips.length})`}
            </button>
            <button
              onClick={() => setCommentTab('comments')}
              className={`flex items-center gap-1.5 px-1 pb-2 text-sm font-semibold border-b-2 transition-colors ${
                commentTab === 'comments' ? 'border-lead ink-lead' : 'border-transparent text-muted hover:text-primary'
              }`}
            >
              <MessageSquare className="w-4 h-4" />
              Comments {comments.length > 0 && `(${comments.length})`}
            </button>
          </div>

          {/* Comment form (logged-in Discord users only) */}
          {playerToken ? (
            <div className="rounded-lg border border-border bg-surface p-4 mb-4">
              <div className="flex gap-3 mb-2">
                <input
                  type="text"
                  placeholder="Display name"
                  value={commentDisplayName}
                  onChange={e => setCommentDisplayName(e.target.value)}
                  maxLength={50}
                  className="flex-1 px-3 py-1.5 rounded border border-border bg-deep text-primary text-sm"
                />
              </div>
              <textarea
                placeholder={commentTab === 'tips' ? 'Share a pro tip or strategy...' : 'Leave a comment...'}
                value={commentBody}
                onChange={e => setCommentBody(e.target.value)}
                maxLength={500}
                rows={2}
                className="w-full px-3 py-2 rounded border border-border bg-deep text-primary text-sm resize-none mb-2"
              />
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted">{commentBody.length}/500</span>
                <button
                  onClick={() => handlePostComment(commentTab === 'tips' ? 'tip' : 'comment')}
                  disabled={commentSubmitting || !commentBody.trim() || !commentDisplayName.trim()}
                  className="px-4 py-1.5 rounded border border-neon-cyan/40 text-xs text-neon-cyan hover:bg-neon-cyan/10 disabled:opacity-50"
                >
                  {commentSubmitting ? 'Posting...' : commentTab === 'tips' ? 'Post Tip' : 'Post Comment'}
                </button>
              </div>
            </div>
          ) : (
            <div className="text-xs text-muted mb-4">
              <button onClick={handleLogin} className="text-neon-cyan hover:underline">Log in with Discord</button> to leave {commentTab === 'tips' ? 'tips' : 'comments'}.
            </div>
          )}

          {/* Comment list */}
          {(commentTab === 'tips' ? tips : comments).length === 0 ? (
            <div className="text-center py-8 text-muted text-sm border border-border rounded-lg">
              No {commentTab === 'tips' ? 'tips' : 'comments'} yet. Be the first!
            </div>
          ) : (
            <div className="space-y-3">
              {(commentTab === 'tips' ? tips : comments).map(c => (
                <div key={c.id} className="rounded-lg border border-border bg-surface p-3">
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <div className="flex items-center gap-2">
                      <PlayerAvatar
                        username={c.display_name}
                        discordUserId={c.discord_user_id}
                        avatarHash={c.avatar_hash}
                        size={20}
                      />
                      <span className="text-sm font-semibold">{c.display_name}</span>
                      <span className="text-xs text-muted">{formatDate(c.created_at)}</span>
                    </div>
                    {discordUser?.discordId === c.discord_user_id && (
                      <button
                        onClick={() => handleDeleteComment(c.id)}
                        className="text-muted hover:text-red-400"
                        title="Delete"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <p className="text-sm whitespace-pre-wrap break-words">{c.body}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Submit modal — v2.0.1: room-context freeplay when ?from=<slug>, else global. */}
      {showSubmit && game && (
        <SubmissionSheet
          target={fromRoom
            ? {
                kind: 'freeplay',
                roomId: fromRoom.id,
                globalGameId: game.id,
                gameName: game.display_name || game.name,
              }
            : {
                kind: 'global',
                globalGameId: game.id,
                gameName: game.display_name || game.name,
              }
          }
          roomSlug={fromSlug || undefined}
          discordEnabled={fromRoom?.discordEnabled}
          onClose={() => setShowSubmit(false)}
          onSubmitted={() => {
            setShowSubmit(false);
            refreshRankings();
          }}
        />
      )}

      {pendingDeleteScoreId && (
        <ConfirmModal
          title="Delete score"
          message={deleteConfirmText(
            'Delete this score? If you have other scores for this game, your next best will show instead.',
            { source: pendingDeleteSource },
          )}
          confirmLabel="Delete"
          onConfirm={() => {
            const scoreId = pendingDeleteScoreId;
            setPendingDeleteScoreId(null);
            performDeleteScore(scoreId);
          }}
          onCancel={() => setPendingDeleteScoreId(null)}
        />
      )}

      {/* v2.25.0 report-a-problem */}
      {reportOpen && game && (
        <ReportProblemModal
          globalGameId={game.id}
          gameName={displayName}
          playerToken={playerToken}
          onClose={() => setReportOpen(false)}
        />
      )}
    </div>
  );
}
