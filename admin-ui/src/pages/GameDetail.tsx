import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import StarRating from '../components/StarRating';
import RatedByList, { type RatingInfo } from '../components/RatedByList';
import PlatformRatings from '../components/PlatformRatings';
import { engineOptionsFor } from '../lib/engineOptions';
import TableOwnersLine from '../components/TableOwnersLine';
import Sparkline from '../components/Sparkline';
import SubmissionSheet from '../components/SubmissionSheet';
import ShareButton from '../components/ShareButton';
import PlayerNameLink from '../components/PlayerNameLink';
import ProvenanceTags from '../components/ProvenanceTags';
import IntegrityChip, { MidnightChip, QuitChip, SignedChip } from '../components/IntegrityChip';
import {
  integrityChipFor, quitLabelFor, signedLabelFor,
  type IntegrityVerdictMap, type QuitMap, type QuitLabelSpec, type SignedMap, type SignedLabelSpec,
} from '../lib/integrityBadge';
import { midnightLabelFor, type MidnightLabelSpec, type MidnightMap } from '../lib/midnight';
import { getEngineCategoryLabel, getEngineDisplay } from '../lib/scoreProvenance';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { useRoom } from '../contexts/RoomContext';
import { getSocket } from '../lib/websocket';
import { useLiveRefresh } from '../hooks/useLiveRefresh';
import { useScrollToHash } from '../hooks/useScrollToHash';
import { decodeViewerClaims, isRoomAdminFor } from '../lib/viewerClaims';
import { canDeleteRow, deleteConfirmText, deleteScoreHistory } from '../lib/scoreDelete';
import { canCorrectRow, correctScoreHistory } from '../lib/scoreCorrect';
import CorrectScoreModal from '../components/CorrectScoreModal';
import EntryNotice from '../components/EntryNotice';
import { WitnessBadge, NOT_COUNTED_LABEL, NOT_COUNTED_TITLE, type WitnessVerdict } from '../components/WitnessBadge';
import { formatScore, scoreTitle, parseServerDate } from '../lib/format';
import { Search, Trophy, TrendingUp, Target, Medal, Plus, Minus, Clock, Lightbulb, MessageCircle, Trash2, ChevronDown, ChevronUp, History, Download, Play, BookOpen, ExternalLink, Flag, BadgeCheck, Share2, Pencil } from 'lucide-react';
import { SourceChip } from '../components/SourceChip';
import ReportProblemModal from '../components/ReportProblemModal';
import ReportContentModal from '../components/ReportContentModal';
import ConfirmModal from '../components/ConfirmModal';
import ScorePhotoModal from '../components/ScorePhotoModal';
import { useToast } from '../components/Toast';
import { attemptsLeft, offBoardAttempts as offBoardAttemptsFor } from '../lib/attemptsLeft';
import {
  ATTEMPT_STARTS_CHANGED_EVENT, NO_PRACTICE, PRACTICE_ON_TEXT, canPausePractice, practiceLeftText, pressAttemptPause,
  type PracticeState,
} from '../lib/attemptStarts';
import { roomFetch } from '../lib/roomFetch';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import TableRunsPanel from '../components/recap/TableRunsPanel';
import { isTransientStatus } from '../lib/loadRetry';
import LoadFailedNotice from '../components/LoadFailedNotice';
import RoomNoticeSlot from '../components/RoomNoticeSlot';

interface RankedEntry {
  rank: number;
  discord_user_id: string;
  iscored_username: string;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  score: number;
  /**
   * v2.5.0: per-row platform stamp. `null` for legacy rows the backfill
   * couldn't disambiguate (multi-platform games). `undefined` if a stale
   * cache returned a row without the field — treated the same as `null`.
   *
   * @deprecated v2.58.0 (ADR 0016) — display comes from engine/device.
   */
  platform?: string | null;
  /**
   * v2.58.0 (ADR 0016): what produced the score. `'unknown'` when nobody
   * recorded it. `undefined` only from a pre-P3 cached blob (migration 127
   * flushes those), in which case `ProvenanceTags` renders nothing.
   */
  engine?: string | null;
  /** v2.58.0 (ADR 0016): what it ran on. */
  device?: string | null;
  /**
   * v2.108.0 (B3) — the `score_history.id` backing this collapsed entry, its
   * source, and the RAW `submitted_by_user_id`. Together they let the
   * leaderboard table offer a per-row delete without first expanding the
   * player's history. `submitted_by_user_id` is the ownership claim;
   * `discord_user_id` above is a resolved DISPLAY identity and is never one.
   */
  history_id?: number | null;
  source?: string | null;
  submitted_by_user_id?: string | null;
  /**
   * v2.190.0 (W22) — the Arcaid Witness verdict of this score, on an event
   * round's rows only (derived server-side from the round board).
   */
  witness?: WitnessVerdict | null;
}

interface GameLeaderboard {
  gameId: string;
  gameName: string;
  tournamentName: string;
  imageUrl: string | null;
  rankings: RankedEntry[];
  /** Sprint 10 / v2.0.1 — surfaces cooldown banner state to SubmissionSheet. */
  gameStatus?: string;
  /** Backend includes this so we can link to the rich global catalogue page. */
  globalGameId?: string | null;
  /**
   * v2.166.0 (ADR 0027) — the tournament this board belongs to, so the page
   * can fetch its integrity verdicts and draw a chip per witnessed row.
   */
  tournamentId?: string | null;
  /**
   * 2026-10-25 — the tournament is Sanctioned or has Limited attempts, so a
   * player may not correct their own score (admins still can).
   */
  selfCorrectionLocked?: boolean;
  /**
   * v2.190.0 (W22) — event rounds only. Under 'prevent' the round's flagged
   * scores are left out of `rankings` (ranked exactly as the event standings
   * rank them) and listed here, shown struck through, never ranked.
   */
  notCounted?: Array<Omit<RankedEntry, 'rank'>>;
  witnessFlagMode?: 'prevent' | 'flag';
  /** Every score of the round's verdict by `score_history.id` — the history expand reads it. */
  witnessByHistoryId?: Record<string, WitnessVerdict>;
}

interface GameStats {
  gameName: string;
  timesPlayed: number;
  avgScore: number;
  uniquePlayers: number;
  allTimeHigh: number;
  allTimeHighPlayer: string | null;
  recentResults: Array<{
    tournament_name: string;
    winner_name: string;
    winner_score: number;
    end_date: string;
  }>;
}

interface PlayerGameStats {
  times_played: number;
  best_score: number;
  worst_score: number;
  avg_rank: number;
  wins: number;
  trend: Array<{ date: string; score: number; rank: number }>;
}

interface CommunityLeaderboardEntry {
  /** Identity-collapse key: `submitted_by_user_id` or `iscored:<name>` fallback. */
  player_key?: string;
  iscored_username: string;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  best_score: number;
  times_played: number;
  last_played: string;
}

interface CommunityHistoryEntry {
  id: number;
  iscored_username: string;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  score: number;
  created_at: string;
}

interface GameComment {
  id: number;
  user_id: string;
  display_name: string;
  type: 'comment' | 'tip';
  body: string;
  created_at: string;
}

interface ScoreHistoryEntry {
  id: number;
  iscored_username: string;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  score: number;
  source: 'tournament' | 'community' | 'sync' | 'atgames' | 'vpx';
  created_at: string;
  photo_url?: string;
  /** v2.1.0 — tournament this score was submitted during (if any). */
  tournament_id?: string | null;
  tournament_name?: string | null;
  tournament_active?: 0 | 1 | null;
  /** Discord id of the submitter; null for guest/anon rows. Used to gate
   *  player self-delete on this row. */
  submitted_by_user_id?: string | null;
  /** S23.7 — admin verification. Both null = unverified (every legacy row). */
  verified_by?: string | null;
  verified_at?: string | null;
}

interface GamePlayerRanking {
  rank: number;
  iscored_username: string;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  best_score: number;
  times_played: number;
  last_played: string;
}

/** Subset of the global catalogue entity (GET /api/global/games/:id) consumed
 *  by the "About this game" section below. Server pre-parses the JSON array
 *  columns — see src/api/routes/global.ts. */
interface CatalogueGameInfo {
  manufacturer: string | null;
  year: number | null;
  type: string;
  themes: string[];
  designers: string[];
  table_authors: string[];
  table_download_urls: Array<{ format?: string; url: string; version?: string }>;
  tutorial_urls: Array<{ title?: string; youtubeId?: string; url?: string }>;
  rules_urls: Array<{ url: string; version?: string }>;
  ipdb_url: string | null;
  /** Catalogue platforms; feeds the C3 per-platform rating rows. */
  platforms?: string[];
}

type Tab = 'leaderboard' | 'community' | 'tips' | 'player-stats';

/**
 * Community "Best Scores" board cells (desktop grid only).
 *
 * `self-stretch` keeps the per-cell bottom borders at one height, so the row
 * rule reads as an unbroken line rather than a dashed one — a rank glyph is
 * shorter than a name, and an empty header cell has no height at all. Padding
 * lives on the cell instead of a grid gap for the same reason: a column gap
 * would chop the divider into segments.
 */
const CB_HEAD = 'flex items-center self-stretch py-2 border-b border-border/50 text-[10px] text-faint uppercase tracking-wider';
const CB_CELL = 'flex items-center self-stretch min-w-0 py-3 border-b border-border/20';

/** Podium colouring for the rank glyph, shared by both layouts. */
const communityRankColor = (i: number) =>
  i === 0 ? 'text-neon-amber' : i === 1 ? 'text-neon-cyan' : i === 2 ? 'text-neon-green' : 'text-faint';

// v2.157.0: SourceChip moved to components/SourceChip.tsx so the Global game
// page shares it; re-exported here for existing importers.
export { SourceChip };

export default function GameDetail() {
  const { slug, name } = useParams<{ slug: string; name: string }>();
  // v2.13.12 — back link returns to the tab the user came from.
  // F2/F6: ?tab=room|global echo straight through; the legacy ?tab=all-games
  // (pre-3-tab-unification links/bookmarks) maps onto the new Room Scores tab;
  // absent or ?tab=tournaments falls back to the default Tournaments tab (no param).
  const [searchParams] = useSearchParams();
  const fromTab = searchParams.get('tab');
  const backToRoomHref =
    fromTab === 'room' || fromTab === 'global' ? `/${slug}?tab=${fromTab}`
    : fromTab === 'all-games' ? `/${slug}?tab=room`
    : `/${slug}`;
  // S5: QR submit deep-links here with ?highlight=<resolved player name> so the
  // just-submitted row stands out + scrolls into view. Matched case-insensitively
  // against the row's iscored_username (which equals the resolved name stored).
  const highlightName = (searchParams.get('highlight') || '').toLowerCase();
  const { playerToken, loginWithDiscord } = useViewerAuth();
  const viewerClaims = useMemo(() => decodeViewerClaims(playerToken), [playerToken]);
  const { roomId, roomName } = useRoom();
  const { toast } = useToast();
  // v2.86.0 — comments now require login; mirrors GlobalGameDetail's
  // handleLogin (returns the player to this same game page after OAuth).
  const handleLogin = useCallback(() => {
    if (slug) loginWithDiscord(slug);
  }, [slug, loginWithDiscord]);
  // v2.86.0 — same admin detection `canDeleteScoreHistory`/`canVerifyScoreHistory`
  // use, applied to comment/tip moderation: super_admin or a room_admin of
  // THIS room can delete any comment, not just their own.
  const canModerateComments = !!roomId && isRoomAdminFor(viewerClaims, roomId);
  const [reportOpen, setReportOpen] = useState(false);
  // s20: confirm-before-delete for score-history rows, replacing native confirm().
  const [pendingDeleteEntry, setPendingDeleteEntry] = useState<ScoreHistoryEntry | null>(null);
  /**
   * Admin score correction — the row being edited, reduced to what the dialog
   * needs. Deliberately NOT a `ScoreHistoryEntry`: the board rows offer the
   * same action and carry a `RankedEntry`, and the two only agree on these
   * three fields.
   */
  const [pendingCorrect, setPendingCorrect] =
    useState<{ historyId: number; score: number; label: string } | null>(null);
  // v2.108.0 (F5) — same confirm flow for a CURRENT LEADERBOARD row, which
  // deletes its backing `history_id` rather than an expanded history row.
  const [pendingDeleteRanked, setPendingDeleteRanked] = useState<RankedEntry | null>(null);
  const [stats, setStats] = useState<GameStats | null>(null);
  const [leaderboard, setLeaderboard] = useState<GameLeaderboard | null>(null);
  /**
   * v2.166.0 (ADR 0027) — integrity verdicts for this board's tournament,
   * fetched once per tournament id (public read, no auth) and rendered as a
   * chip beside each witnessed row. Badge, never gate: the rows and their
   * order come from the leaderboard alone; this only decorates them.
   */
  const [integrityTournamentId, setIntegrityTournamentId] = useState<string | null>(null);
  /** B35 — bumped by every score refresh, so the attempts counts are read again. */
  const [integrityRefresh, setIntegrityRefresh] = useState(0);
  const [integrityLoaded, setIntegrityLoaded] =
    useState<{
      tournamentId: string; mode: 'open' | 'sanctioned'; verdicts: IntegrityVerdictMap;
      /** v2.189.0 (W49) — games quit before game over, by score_history id. A badge only. */
      quits: QuitMap;
      /** W123 — the scores that were a midnight game, and how it is known. A badge only. */
      midnights: MidnightMap;
      /** W72 (v2.205.0) — scores whose launcher record was signed and verified. Additive badge. */
      signed: SignedMap;
      /** v2.167.0 (ADR 0029) — attempts per player per table; null = unlimited. */
      maxAttempts: number | null;
      /** v2.167.0 — `{ [gameId]: { [canonicalUserId]: used } }`. */
      attempts: Record<string, Record<string, number>>;
      /** v2.178.0 (W38) — players press Start attempts per table before plays count. */
      requireAttemptStart: boolean;
      /** W81 (v2.208.0) — a label per id in `attempts`; an id with none is absent (never printed raw). */
      attemptPlayers: Record<string, string>;
      /** W126 — practice games per player per table while paused: null = players cannot pause, 0 = unlimited. */
      practiceGames: number | null;
    } | null>(null);
  /** W126 — the viewer's practice state on THIS board's table (keyed on the game id, like `attemptStart`). */
  const [practiceLoaded, setPracticeLoaded] = useState<{ gameId: string; practice: PracticeState } | null>(null);
  const [changingPractice, setChangingPractice] = useState(false);
  /**
   * W38 (ADR 0033 §4) — when the viewer pressed Start attempts on THIS board's
   * table: undefined = not loaded yet, null = not pressed, else epoch seconds.
   * Keyed on the game id so a value is never shown on another board.
   */
  const [attemptStart, setAttemptStart] = useState<{ gameId: string; startedTs: number | null } | null>(null);
  const [startingAttempts, setStartingAttempts] = useState(false);
  // Keyed on the tournament id so a stale map is never drawn on another
  // board — and no state reset is needed when the id changes.
  const integrity = integrityLoaded && integrityLoaded.tournamentId === integrityTournamentId ? integrityLoaded : null;
  // v2.167.0 (ADR 0029) — attempts used on THIS board's game, keyed by the
  // canonical user id the witness writes under (= `submitted_by_user_id`).
  const boardAttempts = (integrity?.maxAttempts != null && leaderboard?.gameId)
    ? (integrity.attempts[leaderboard.gameId] ?? {})
    : null;
  const attemptsUsedFor = (userId: string | null | undefined): number | null =>
    boardAttempts && userId ? (boardAttempts[userId] ?? null) : null;
  const viewerAttemptsLeft = (integrity?.maxAttempts != null && boardAttempts && viewerClaims?.discordId)
    ? attemptsLeft(integrity.maxAttempts, boardAttempts[viewerClaims.discordId] ?? 0)
    : null;
  // W81 — players who used an attempt on THIS table but have no row on the
  // board (a power-off, a zero-point restart, over the limit): the board
  // alone would hide them. Named only through the server's labels; a player
  // the server could not name is left out rather than shown as a raw id.
  const offBoardAttempts = (() => {
    if (!boardAttempts || !integrity?.maxAttempts || !leaderboard) return [];
    const onBoard = new Set<string>();
    for (const e of [...leaderboard.rankings, ...(leaderboard.notCounted ?? [])]) {
      if (e.submitted_by_user_id) onBoard.add(e.submitted_by_user_id);
    }
    return offBoardAttemptsFor(integrity.maxAttempts, boardAttempts, integrity.attemptPlayers, onBoard);
  })();
  // G32: the per-game stats read retries by itself when it fails for now. A
  // definite refusal (404 for a game with no tournament data) is an answer
  // and clears `stats`, as before.
  const { load: loadStats, phase: statsPhase } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/stats/game/${encodeURIComponent(name ?? '')}`).then(r => {
      if (!r.ok && !isTransientStatus(r.status)) setStats(null);
      return r;
    }),
    async res => { setStats(await res.json()); },
    `${roomId}|${name}`,
  );
  const loading = statsPhase === 'loading';
  const [ratingInfo, setRatingInfo] = useState<RatingInfo | null>(null);
  // A14.2 - land a `#ratings` link on the rating block once it has mounted
  // (it renders only after the ratings fetch AND the page load resolve).
  useScrollToHash(!!ratingInfo && !loading);
  // Initial 'community' is the safe pre-data default; the leaderboard tab does
  // not exist until `stats` loads. Once stats resolves we default to
  // 'leaderboard' when tournament data exists (see tabInitialized effect below).
  const [activeTab, setActiveTab] = useState<Tab>('community');
  // Guards the one-time default-tab decision so an async stats load (or a
  // back-nav re-fetch) never yanks the user off a tab they manually selected.
  const tabInitialized = useRef(false);
  // Callback ref on the highlighted leaderboard row — scrolls it into view once
  // when it mounts (stable identity, so React only invokes it on mount/unmount).
  const highlightRowRef = useCallback((node: HTMLDivElement | null) => {
    if (node) node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  // Expandable score history per player in leaderboard
  const [expandedPlayer, setExpandedPlayer] = useState<string | null>(null);
  const [playerHistory, setPlayerHistory] = useState<ScoreHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [scoreCounts, setScoreCounts] = useState<Record<string, number>>({});

  // v2.58.0 (ADR 0016): per-ENGINE leaderboard tabs, replacing the v2.5.0
  // per-platform ones. Engine is what determines comparability, so it is the
  // only axis a leaderboard may be split on — a device tab would separate
  // scores that are genuinely comparable (PC-VPX vs AtGames-VPX).
  //
  // - selectedEngine === null → "All" view (leaderboard.rankings as-is)
  // - selectedEngine === 'X'  → filtered, fetched from ?engine=X
  //
  // The tab list and the filter now read the SAME column, which is what closes
  // the pre-P3 bug where tabs were labelled from alias-folded values and then
  // queried raw, so a tab could match zero rows.
  const [distinctEngines, setDistinctEngines] = useState<string[]>([]);

  /** What follows the room's board list: this game's board, or the Room Scores card. */
  const applyBoardList = (rid: string, gameName: string, boards: GameLeaderboard[]) => {
        const match = boards.find(b => b.gameName.toLowerCase() === gameName.toLowerCase());
        if (match) {
          setLeaderboard(match);
          // Fetch score counts for conditional expand icons
          roomFetch(`/api/rooms/${rid}/score-counts/${match.gameId}`)
            .then(r => r.ok ? r.json() : {})
            .then(setScoreCounts)
            .catch(() => {});
          // v2.58.0: pull the distinct engines separately so the "All" view can
          // render the segmented tab strip. Bulk leaderboard list endpoint
          // doesn't include this; the per-game endpoint does.
          roomFetch(`/api/rooms/${rid}/leaderboard/${match.gameId}`)
            .then(r => r.ok ? r.json() : null)
            .then((data: (Pick<GameLeaderboard, 'notCounted' | 'witnessFlagMode' | 'witnessByHistoryId'> & { distinctEngines?: string[]; rankings?: RankedEntry[]; tournamentId?: string | null }) | null) => {
              if (!data) return;
              if (Array.isArray(data.distinctEngines)) setDistinctEngines(data.distinctEngines);
              if (typeof data.tournamentId === 'string' && data.tournamentId) setIntegrityTournamentId(data.tournamentId);
              // The per-game endpoint also returns a fresher rankings array
              // that's been recomputed post-cache-flush, so prefer it.
              if (Array.isArray(data.rankings) && data.rankings.length > 0) {
                setLeaderboard(prev => prev ? { ...prev, rankings: data.rankings! } : prev);
              }
              // v2.190.0 (W22): an event round's set-aside scores + verdicts
              // ride the same read; absent (and left alone) for any other game.
              if (data.witnessFlagMode) {
                setLeaderboard(prev => prev ? {
                  ...prev,
                  notCounted: data.notCounted ?? [],
                  witnessFlagMode: data.witnessFlagMode,
                  witnessByHistoryId: data.witnessByHistoryId ?? {},
                } : prev);
              }
            })
            .catch(() => {});
          return;
        }
        // Non-active games (pinned/room-only games with no ACTIVE tournament
        // board) aren't in the active-boards list above. Fall back to the
        // Room Scores card for this game — see the doc comment above.
        roomFetch(`/api/rooms/${rid}/room-scores?search=${encodeURIComponent(gameName)}&limit=10`)
          .then(r => r.ok ? r.json() : null)
          .then((payload: { data?: GameLeaderboard[] } | null) => {
            const card = payload?.data?.find(c => c.gameName.toLowerCase() === gameName.toLowerCase());
            if (!card) return;
            setLeaderboard(card);
            // Score counts keyed by name (fallback cards have no games-table
            // id to key the id-based score-counts endpoint on).
            roomFetch(`/api/rooms/${rid}/score-counts?gameNames=${encodeURIComponent(gameName)}`)
              .then(r => r.ok ? r.json() : null)
              .then((data: { counts?: Record<string, Record<string, number>> } | null) => {
                if (data?.counts?.[gameName]) setScoreCounts(data.counts[gameName]);
              })
              .catch(() => {});
          })
          .catch(() => {});
  };

  // G32: the board rows start from the room's board list, which retries the
  // same way (quietly: the notice above the tabs belongs to the stats read,
  // and the two fail together when the room's requests are refused). The reads
  // that follow it stay best-effort and come back on the next live refresh.
  const { load: loadBoardList } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/leaderboard`).then(r => {
      // A definite refusal is an answer: go on to the Room Scores card, as before.
      if (!r.ok && !isTransientStatus(r.status) && roomId && name) applyBoardList(roomId, name, []);
      return r;
    }),
    async res => {
      const boards: GameLeaderboard[] = await res.json();
      if (!Array.isArray(boards)) throw new Error('Bad board list');
      if (roomId && name) applyBoardList(roomId, name, boards);
    },
    `${roomId}|${name}`,
  );
  const [selectedEngine, setSelectedEngine] = useState<string | null>(null);
  const [filteredRankings, setFilteredRankings] = useState<RankedEntry[] | null>(null);

  // "About this game" — catalogue metadata (Table Authors, Downloads,
  // Tutorials, References). Fetched once the leaderboard resolves the
  // room-pinned game's globalGameId. Failure/absence just hides the section.
  const [catalogueGame, setCatalogueGame] = useState<CatalogueGameInfo | null>(null);

  // Full game score history
  const [gameHistory, setGameHistory] = useState<ScoreHistoryEntry[]>([]);
  const [showGameHistory, setShowGameHistory] = useState(false);

  // Player rankings + lookup state
  const [gamePlayerRankings, setGamePlayerRankings] = useState<GamePlayerRanking[]>([]);
  const [playerName, setPlayerName] = useState(() => localStorage.getItem('arcaid-player-name') || '');
  const [playerStats, setPlayerStats] = useState<PlayerGameStats | null>(null);
  const [playerScoreHistory, setPlayerScoreHistory] = useState<ScoreHistoryEntry[]>([]);
  const [playerLoading, setPlayerLoading] = useState(false);
  const [playerError, setPlayerError] = useState('');

  // Community scores state
  const [communityBoard, setCommunityBoard] = useState<CommunityLeaderboardEntry[]>([]);
  const [communityHistory, setCommunityHistory] = useState<CommunityHistoryEntry[]>([]);
  const [submissionOpen, setSubmissionOpen] = useState(false);
  // Room config for SubmissionSheet — photo requirement comes from game-info/portal.
  const [requirePhoto, setRequirePhoto] = useState(false);
  const [discordEnabled, setDiscordEnabled] = useState(true);

  // Comments/tips state
  const [tips, setTips] = useState<GameComment[]>([]);
  const [comments, setComments] = useState<GameComment[]>([]);
  const [commentDisplayName, setCommentDisplayName] = useState(() => localStorage.getItem('arcaid-player-name') || '');
  const [commentBody, setCommentBody] = useState('');
  const [commentType, setCommentType] = useState<'comment' | 'tip'>('comment');
  const [commentSubmitting, setCommentSubmitting] = useState(false);

  // Anonymous user ID for comment ownership
  const [userId] = useState(() => {
    const stored = localStorage.getItem('arcaid-user-id');
    if (stored) return stored;
    const id = crypto.randomUUID();
    localStorage.setItem('arcaid-user-id', id);
    return id;
  });

  // v2.47.0 (S22 follow-ups Workstream 2) — Flag-a-comment modal target.
  const [flagTarget, setFlagTarget] = useState<GameComment | null>(null);
  /** S23.6 — room-scoped score report; reuses ReportContentModal's endpoint
   *  prop, the same pattern the comment/tip reports above use. */
  const [scoreFlagTarget, setScoreFlagTarget] = useState<ScoreHistoryEntry | null>(null);
  /**
   * v2.147.0 — per-score share. Opened either by a row's Share icon or by a
   * `?score=<historyId>` deep link on mount (see the effect below). `photoUrl`
   * may be null (most rows have none) — the modal still opens so the row's
   * Share button is reachable for every score, not only photographed ones.
   */
  const [photoModal, setPhotoModal] = useState<{ playerName: string; score: number; photoUrl: string | null; sharePath: string } | null>(null);

  // Load game data once room is resolved
  useEffect(() => {
    if (!name || !roomId) return;

    loadStats();

    // v2.86.0 — room-scoped ratings (migration 139): read via raw fetch
    // against the room-prefixed endpoint, not api.ts's legacy `/ratings`
    // alias (which resolved to a single install-wide default room and
    // attaches the admin token / a different anon id than ratings now key
    // on). Send the viewer's discordId as x-user-id when logged in so "your
    // rating" reflects correctly — rating POSTs now key `user_id` on
    // discordId, the same identity a vote is written under.
    {
      const ratingHeaders: Record<string, string> = {};
      if (viewerClaims?.discordId) ratingHeaders['x-user-id'] = viewerClaims.discordId;
      roomFetch(`/api/rooms/${roomId}/ratings/${encodeURIComponent(name)}`, { headers: ratingHeaders })
        .then(r => r.ok ? r.json() : null)
        .then(data => { if (data) setRatingInfo(data); })
        .catch(() => {});
    }

    loadScores(roomId, name);

    // Load community scores
    loadCommunityData(roomId, name);

    // Load comments and tips
    loadComments(roomId, name);

    // v2.0.1 — fetch room config so SubmissionSheet knows whether a photo is
    // required.
    fetch(`/api/rooms/${roomId}/scoreboard-config`)
      .then(r => r.ok ? r.json() : {})
      .then((cfg: Record<string, string>) => {
        setRequirePhoto(cfg.REQUIRE_SCORE_PHOTO === 'true');
        setDiscordEnabled(cfg.DISCORD_ENABLED !== 'false');
      })
      .catch(() => {});
  }, [name, roomId, loadStats]);

  // v2.147.0 — per-score share deep link (`?score=<score_history.id>`).
  // Silent on a miss (deleted score, stale bookmark, malformed id) — the page
  // just renders normally, same "fail open to the plain page" contract the
  // OG unfurl variant of this link follows server-side.
  const scoreParam = searchParams.get('score');
  useEffect(() => {
    if (!roomId || !slug || !name || !scoreParam) return;
    const historyId = parseInt(scoreParam, 10);
    if (!Number.isInteger(historyId) || historyId <= 0) return;
    let cancelled = false;
    roomFetch(`/api/rooms/${roomId}/score-share/${historyId}`)
      .then(r => r.ok ? r.json() : null)
      .then((data: { playerName: string; score: number; photoUrl: string | null } | null) => {
        if (cancelled || !data) return;
        setPhotoModal({
          playerName: data.playerName,
          score: data.score,
          photoUrl: data.photoUrl,
          sharePath: `/${slug}/games/${encodeURIComponent(name)}?score=${historyId}`,
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [roomId, slug, name, scoreParam]);

  // Default the active tab once the game-data load settles: 'leaderboard' when
  // tournament data exists (same `!!stats` signal that gates the tab list),
  // else keep 'community'. Guarded by tabInitialized so this runs exactly once
  // — a manual tab switch or a back-nav re-fetch won't override the user.
  useEffect(() => {
    // Wait for an answer (not just "a try failed"), or a stats read that
    // is still being retried would pin the page to Community for good.
    if (statsPhase !== 'ready' || tabInitialized.current) return;
    tabInitialized.current = true;
    setActiveTab(stats ? 'leaderboard' : 'community');
  }, [statsPhase, stats]);

  // v2.58.0: fetch engine-filtered rankings whenever the user picks a
  // non-"All" tab. "All" uses the unfiltered rankings already in `leaderboard`.
  useEffect(() => {
    if (!roomId || !leaderboard?.gameId || !selectedEngine) {
      setFilteredRankings(null);
      return;
    }
    let cancelled = false;
    roomFetch(`/api/rooms/${roomId}/leaderboard/${leaderboard.gameId}?engine=${encodeURIComponent(selectedEngine)}`)
      .then(r => r.ok ? r.json() : null)
      .then((data: { rankings?: RankedEntry[] } | null) => {
        if (cancelled) return;
        setFilteredRankings(Array.isArray(data?.rankings) ? data!.rankings! : []);
      })
      .catch(() => {
        if (!cancelled) setFilteredRankings([]);
      });
    return () => { cancelled = true; };
  }, [roomId, leaderboard?.gameId, selectedEngine]);

  // Live score refresh (v2.144.2, owner ask 2026-08-28). This is the page a
  // player keeps open while a table is being played, and it previously had NO
  // websocket subscription at all — its own delete-path comments called the
  // `leaderboard:updated` broadcast "the backstop", but nothing here ever
  // listened, so new scores (web submits AND iScored-synced ones, which both
  // emit `score:new` via LobbyFeedGenerator) only appeared on a manual
  // reload. Mirrors Scoreboard.tsx's discipline: join the room channel,
  // re-join on every (re)connect, and pass handler refs to socket.off — the
  // socket is a shared singleton, so a bare off() would kill other pages'
  // listeners.
  //
  // The handler goes through a ref so the socket effect can depend only on
  // (roomId, name) while the refresh always sees current state
  // (selectedEngine, the community tab's loaders).
  const refreshScoresRef = useRef<() => void>(() => {});
  refreshScoresRef.current = () => {
    if (!roomId || !name) return;
    loadScores(roomId, name);
    // B35: attempts used move with the scores (and on the 60 s poll).
    setIntegrityRefresh(n => n + 1);
    loadCommunityData(roomId, name);
    // The engine-filtered view is fetched by its own effect keyed on
    // (roomId, gameId, selectedEngine) — none of which change on a new
    // score — so nudge it directly, same as the delete paths do.
    if (leaderboard?.gameId && selectedEngine) {
      roomFetch(`/api/rooms/${roomId}/leaderboard/${leaderboard.gameId}?engine=${encodeURIComponent(selectedEngine)}`)
        .then(r => r.ok ? r.json() : null)
        .then((data: { rankings?: RankedEntry[] } | null) => {
          setFilteredRankings(Array.isArray(data?.rankings) ? data!.rankings! : []);
        })
        .catch(() => {});
    }
  };

  useEffect(() => {
    if (!roomId || !name) return;
    const socket = getSocket();
    socket.emit('join:room', roomId);
    // Re-join on every (re)connect — socket.io room membership is
    // per-connection and doesn't survive a reconnect (same rationale as
    // Scoreboard.tsx).
    const onConnect = () => socket.emit('join:room', roomId);
    const onScore = (data?: { gameName?: string }) => {
      // `score:new` carries the game name — skip other games' scores; a
      // payload without one (defensive) refreshes anyway.
      if (data?.gameName && data.gameName.toLowerCase() !== name.toLowerCase()) return;
      refreshScoresRef.current();
    };
    // `leaderboard:updated` payloads carry a games-table id or '' for a
    // room-wide invalidation; this page's board can also be a fallback card
    // with a pseudo-id that never appears in broadcasts. A refetch is cheap
    // and page-scoped, so refresh on every event rather than guessing.
    const onLeaderboard = () => refreshScoresRef.current();
    socket.on('connect', onConnect);
    socket.on('score:new', onScore);
    socket.on('leaderboard:updated', onLeaderboard);
    return () => {
      socket.emit('leave:room', roomId);
      socket.off('connect', onConnect);
      socket.off('score:new', onScore);
      socket.off('leaderboard:updated', onLeaderboard);
    };
  }, [roomId, name]);

  // Covers what the socket cannot: a reconnect that missed events, a phone
  // tab returning to the foreground, and a socket that died without saying
  // so. Reuses the page's own "a score changed" refresh so this can never
  // reload a different set of things than the live handlers do. See the hook.
  useLiveRefresh(() => refreshScoresRef.current(), { enabled: !!roomId && !!name });

  // "About this game" — pull the full catalogue entity once the game's
  // globalGameId resolves. Public endpoint; failures are silent (section
  // just doesn't render).
  useEffect(() => {
    const globalGameId = leaderboard?.globalGameId;
    if (!globalGameId) { setCatalogueGame(null); return; }
    let cancelled = false;
    fetch(`/api/global/games/${globalGameId}`)
      .then(r => r.ok ? r.json() : null)
      .then((data: CatalogueGameInfo | null) => { if (!cancelled) setCatalogueGame(data); })
      .catch(() => { if (!cancelled) setCatalogueGame(null); });
    return () => { cancelled = true; };
  }, [leaderboard?.globalGameId]);

  // C3 - the catalogue platforms behind the per-platform rating rows. The
  // rating payload names the catalogue row it lives on; usually that is the
  // same row "About this game" already fetched, otherwise (a rotation game
  // the leaderboard carries no globalGameId for) fetch just its platforms.
  const ratingCatalogueId = ratingInfo?.unified ? (ratingInfo.global_game_id ?? null) : null;
  const [ratingCataloguePlatforms, setRatingCataloguePlatforms] = useState<{ id: string; platforms: string[] } | null>(null);
  useEffect(() => {
    if (!ratingCatalogueId || ratingCatalogueId === leaderboard?.globalGameId) return;
    let cancelled = false;
    fetch(`/api/global/games/${ratingCatalogueId}`)
      .then(r => r.ok ? r.json() : null)
      .then((data: { platforms?: string[] } | null) => {
        if (!cancelled) setRatingCataloguePlatforms({ id: ratingCatalogueId, platforms: Array.isArray(data?.platforms) ? data.platforms : [] });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [ratingCatalogueId, leaderboard?.globalGameId]);
  const ratingEngines = useMemo(() => {
    if (!ratingCatalogueId) return [];
    // Still loading -> no offered engines yet (rows come from by_platform
    // alone), rather than flashing the full canonical list.
    const platforms = ratingCatalogueId === leaderboard?.globalGameId
      ? (catalogueGame ? (catalogueGame.platforms ?? []) : null)
      : (ratingCataloguePlatforms?.id === ratingCatalogueId ? ratingCataloguePlatforms.platforms : null);
    return platforms ? engineOptionsFor(platforms) : [];
  }, [ratingCatalogueId, leaderboard?.globalGameId, catalogueGame, ratingCataloguePlatforms]);

  // v2.166.0 (ADR 0027) — the verdict map, per tournament and again with
  // every score refresh (B35). A failure leaves the board exactly as it was.
  useEffect(() => {
    if (!roomId || !integrityTournamentId) return;
    const tournamentId = integrityTournamentId;
    let cancelled = false;
    roomFetch(`/api/rooms/${roomId}/tournaments/${tournamentId}/integrity`)
      .then(r => r.ok ? r.json() : null)
      .then((data: {
        mode?: string; verdicts?: IntegrityVerdictMap; quits?: QuitMap; midnights?: MidnightMap; signed?: SignedMap;
        maxAttempts?: number | null; attempts?: Record<string, Record<string, number>>;
        requireAttemptStart?: boolean; attemptPlayers?: Record<string, string>;
        practiceGames?: number | null;
      } | null) => {
        if (cancelled || !data) return;
        setIntegrityLoaded({
          tournamentId,
          mode: data.mode === 'sanctioned' ? 'sanctioned' : 'open',
          verdicts: data.verdicts && typeof data.verdicts === 'object' ? data.verdicts : {},
          quits: data.quits && typeof data.quits === 'object' ? data.quits : {},
          midnights: data.midnights && typeof data.midnights === 'object' ? data.midnights : {},
          signed: data.signed && typeof data.signed === 'object' ? data.signed : {},
          maxAttempts: typeof data.maxAttempts === 'number' && data.maxAttempts >= 1 ? data.maxAttempts : null,
          attempts: data.attempts && typeof data.attempts === 'object' ? data.attempts : {},
          requireAttemptStart: data.requireAttemptStart === true,
          attemptPlayers: data.attemptPlayers && typeof data.attemptPlayers === 'object' ? data.attemptPlayers : {},
          practiceGames: typeof data.practiceGames === 'number' && data.practiceGames >= 0 ? data.practiceGames : null,
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [roomId, integrityTournamentId, integrityRefresh]);

  // W38 (ADR 0033 §4) — the viewer's own Start attempts press for this table,
  // only when the tournament requires one and someone is logged in.
  const needsAttemptStart = integrity?.requireAttemptStart === true;
  // W126 — the same read carries the viewer's practice state, so it also runs
  // when the tournament offers practice games.
  const practiceOffered = integrity?.maxAttempts != null && integrity.practiceGames != null;
  const boardGameId = leaderboard?.gameId;
  useEffect(() => {
    if (!roomId || !integrityTournamentId || !(needsAttemptStart || practiceOffered) || !playerToken || !boardGameId) return;
    let cancelled = false;
    fetch(`/api/rooms/${roomId}/tournaments/${integrityTournamentId}/attempt-starts/me`, {
      headers: { Authorization: `Bearer ${playerToken}` },
    })
      .then(r => r.ok ? r.json() : null)
      .then((data: { starts?: Record<string, number>; practice?: Record<string, PracticeState> } | null) => {
        if (cancelled || !data) return;
        const ts = data.starts?.[boardGameId];
        setAttemptStart({ gameId: boardGameId, startedTs: typeof ts === 'number' ? ts : null });
        setPracticeLoaded({ gameId: boardGameId, practice: data.practice?.[boardGameId] ?? NO_PRACTICE });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [roomId, integrityTournamentId, needsAttemptStart, practiceOffered, playerToken, boardGameId]);
  const myAttemptStart = attemptStart && attemptStart.gameId === boardGameId ? attemptStart : null;
  const myPractice = practiceLoaded && practiceLoaded.gameId === boardGameId ? practiceLoaded.practice : null;

  // W126 — Pause to practice / Resume attempts on this table.
  const handlePractice = async (action: 'pause' | 'resume') => {
    if (!roomId || !integrityTournamentId || !boardGameId || !playerToken) return;
    setChangingPractice(true);
    try {
      const result = await pressAttemptPause(roomId, { tournamentId: integrityTournamentId, gameId: boardGameId }, playerToken, action);
      if (!result.ok) { toast(result.error, 'error'); return; }
      setPracticeLoaded({ gameId: boardGameId, practice: result.practice });
      toast(
        action === 'pause'
          ? 'Practice mode is on. Games you start now use no attempt and do not count. Press Resume attempts before your next real game.'
          : 'Attempts resumed. Games you start now count.',
        'success',
      );
      // The room scoreboard's cards and the "Your scores go to" strip read the same state.
      window.dispatchEvent(new Event(ATTEMPT_STARTS_CHANGED_EVENT));
    } finally {
      setChangingPractice(false);
    }
  };

  const handleStartAttempts = async () => {
    if (!roomId || !integrityTournamentId || !boardGameId || !playerToken) return;
    setStartingAttempts(true);
    try {
      const res = await fetch(
        `/api/rooms/${roomId}/tournaments/${integrityTournamentId}/games/${boardGameId}/attempt-start`,
        { method: 'POST', headers: { Authorization: `Bearer ${playerToken}` } },
      );
      const body = await res.json().catch(() => ({} as { error?: string; startedTs?: number }));
      if (!res.ok || typeof body.startedTs !== 'number') {
        toast(body.error || 'Could not start your attempts', 'error');
        return;
      }
      setAttemptStart({ gameId: boardGameId, startedTs: body.startedTs });
      toast('Attempts started — your plays on this table count from now', 'success');
    } catch {
      toast('Could not start your attempts', 'error');
    } finally {
      setStartingAttempts(false);
    }
  };

  /**
   * The tournament-board + all-time-rankings load, shared by the initial
   * page load and the live websocket refresh (v2.144.2). Active boards come
   * from the bulk leaderboard list (then the per-game endpoint for distinct
   * engines + fresher rankings); non-active games fall back to the Room
   * Scores card — whose gameId is a catalogue id or `room_<name>` pseudo-id,
   * NOT a games-table id, so the id-keyed /leaderboard/:gameId and
   * /score-counts/:gameId endpoints must never be called against it.
   */
  const loadScores = (rid: string, gameName: string) => {
    loadBoardList();

    // Load all-time player rankings for this game
    roomFetch(`/api/rooms/${rid}/stats/game/${encodeURIComponent(gameName)}/players`)
      .then(r => r.ok ? r.json() : [])
      .then(setGamePlayerRankings)
      .catch(() => {});
  };

  const loadCommunityData = (rid: string, gameName: string) => {
    roomFetch(`/api/rooms/${rid}/community-scores/${encodeURIComponent(gameName)}`)
      .then(r => r.ok ? r.json() : [])
      .then(setCommunityBoard)
      .catch(() => {});

    roomFetch(`/api/rooms/${rid}/community-scores/${encodeURIComponent(gameName)}?history=1`)
      .then(r => r.ok ? r.json() : [])
      .then(() => {
        // Load recent history separately
        roomFetch(`/api/rooms/${rid}/community-scores/recent`)
          .then(r => r.ok ? r.json() : [])
          .then((all: CommunityHistoryEntry[]) => {
            // Filter to this game
            setCommunityHistory(all.filter((e: any) => e.game_name?.toLowerCase() === gameName.toLowerCase()));
          })
          .catch(() => {});
      })
      .catch(() => {});
  };

  // v2.47.0 (S22 follow-ups Workstream 2) — comment ownership check that
  // covers both the anon localStorage id AND a logged-in Discord identity
  // (needed now that `loadComments` sends the player token: the server masks
  // `user_id` to the CALLER's identity, which for a logged-in viewer is
  // `viewerClaims.discordId`, not the anon `userId`).
  const isOwnComment = useCallback((c: GameComment) => (
    c.user_id === userId || (!!viewerClaims?.discordId && c.user_id === viewerClaims.discordId)
  ), [userId, viewerClaims]);

  const loadComments = (rid: string, gameName: string) => {
    // v2.47.0 (S22 follow-ups Workstream 2) — send the player token when
    // available, in addition to the anon x-user-id, so a logged-in viewer's
    // own-comment mask/authorization resolves off their Discord identity too
    // (the server prefers req.user?.discordId over x-user-id).
    const authHeaders: Record<string, string> = { 'x-user-id': userId };
    if (playerToken) authHeaders.Authorization = `Bearer ${playerToken}`;
    fetch(`/api/rooms/${rid}/games/${encodeURIComponent(gameName)}/comments?type=tip`, { headers: authHeaders })
      .then(r => r.ok ? r.json() : [])
      .then(setTips)
      .catch(() => {});
    fetch(`/api/rooms/${rid}/games/${encodeURIComponent(gameName)}/comments?type=comment`, { headers: authHeaders })
      .then(r => r.ok ? r.json() : [])
      .then(setComments)
      .catch(() => {});
  };

  const handleSubmitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = commentDisplayName.trim();
    const trimmedBody = commentBody.trim();
    if (!trimmedName || !trimmedBody || !roomId || !name) return;
    setCommentSubmitting(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-user-id': userId };
      if (playerToken) headers.Authorization = `Bearer ${playerToken}`;
      const res = await fetch(`/api/rooms/${roomId}/games/${encodeURIComponent(name)}/comments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ display_name: trimmedName, type: commentType, body: trimmedBody }),
      });
      if (res.ok) {
        setCommentBody('');
        localStorage.setItem('arcaid-player-name', trimmedName);
        loadComments(roomId, name);
      }
    } catch {}
    setCommentSubmitting(false);
  };

  const handleDeleteComment = async (commentId: number) => {
    if (!roomId || !name) return;
    try {
      const headers: Record<string, string> = { 'x-user-id': userId };
      if (playerToken) headers.Authorization = `Bearer ${playerToken}`;
      await fetch(`/api/rooms/${roomId}/games/${encodeURIComponent(name)}/comments/${commentId}`, {
        method: 'DELETE',
        headers,
      });
      loadComments(roomId, name);
    } catch {}
  };

  /** s20: opens the confirm modal; the actual delete runs in
   *  `performDeleteScoreHistory` once the user confirms. */
  const handleDeleteScoreHistory = (entry: ScoreHistoryEntry) => {
    if (!roomId || !playerToken) return;
    setPendingDeleteEntry(entry);
  };

  /** Delete one score_history row. Server gates: admin OR row owner. We
   *  optimistically drop the row from the expanded view, then refresh the
   *  leaderboard since the deleted score may have been this player's best. */
  const performDeleteScoreHistory = async (entry: ScoreHistoryEntry) => {
    if (!roomId) return;
    const result = await deleteScoreHistory(roomId, entry.id, playerToken);
    if (!result.ok) {
      toast(result.error, 'error');
      return;
    }
    setPlayerHistory(prev => prev.filter(h => h.id !== entry.id));
    refreshAfterScoreDelete();
  };

  /**
   * v2.108.0 (F5) — delete straight off a CURRENT LEADERBOARD row, without
   * expanding the player's history first. Acts on `history_id` (B3), which is
   * the score_history row the collapsed entry was built from.
   */
  const performDeleteRankedEntry = async (entry: RankedEntry) => {
    if (!roomId || entry.history_id == null) return;
    const result = await deleteScoreHistory(roomId, entry.history_id, playerToken);
    if (!result.ok) {
      toast(result.error, 'error');
      return;
    }
    // Optimistic: drop the row from whichever list is on screen. The refetch
    // below is authoritative — if the player had a lower score left, it
    // reappears at its new rank.
    setLeaderboard(prev => prev
      ? { ...prev, rankings: prev.rankings.filter(r => r.history_id !== entry.history_id) }
      : prev);
    setFilteredRankings(prev => prev ? prev.filter(r => r.history_id !== entry.history_id) : prev);
    setPlayerHistory(prev => prev.filter(h => h.id !== entry.history_id));
    refreshAfterScoreDelete();
  };

  /** Shared post-delete refresh for both delete paths above. */
  const refreshAfterScoreDelete = () => {
    try {
      // The leaderboard / per-player rankings may have shifted (this could
      // have been the player's best). Refetch the small ones inline so the
      // page reflects the change immediately even before the websocket
      // `leaderboard:updated` broadcast lands.
      if (leaderboard?.gameId) {
        roomFetch(`/api/rooms/${roomId}/leaderboard/${leaderboard.gameId}`)
          .then(r => r.ok ? r.json() : null)
          .then((data: { rankings?: RankedEntry[] } | null) => {
            if (data?.rankings) {
              setLeaderboard(prev => prev ? { ...prev, rankings: data.rankings! } : prev);
            }
          })
          .catch(() => {});
        // scoreCounts gates the ▼ expand icon on each leaderboard row; if the
        // deleted row dropped a player below the >1 threshold, the icon
        // should disappear.
        roomFetch(`/api/rooms/${roomId}/score-counts/${leaderboard.gameId}`)
          .then(r => r.ok ? r.json() : {})
          .then(setScoreCounts)
          .catch(() => {});
        // Engine-filtered view is fetched separately and isn't refreshed
        // by setting `leaderboard.rankings`; nudge the effect to re-run.
        if (selectedEngine) {
          roomFetch(`/api/rooms/${roomId}/leaderboard/${leaderboard.gameId}?engine=${encodeURIComponent(selectedEngine)}`)
            .then(r => r.ok ? r.json() : null)
            .then((data: { rankings?: RankedEntry[] } | null) => {
              setFilteredRankings(Array.isArray(data?.rankings) ? data!.rankings! : []);
            })
            .catch(() => {});
        }
      }
      roomFetch(`/api/rooms/${roomId}/stats/game/${encodeURIComponent(name as string)}/players`)
        .then(r => r.ok ? r.json() : [])
        .then(setGamePlayerRankings)
        .catch(() => {});
    } catch {
      /* Refresh is best-effort — the delete already succeeded, and the
         websocket `leaderboard:updated` broadcast is the backstop. */
    }
  };

  /** Whether the viewer can delete `entry`. v2.108.0 delegates to the shared
   *  `canDeleteRow` gate (admin → any row in their rooms; player → own rows
   *  only, on the RAW `submitted_by_user_id`). Community rows are deletable as
   *  of v2.108.0 — the server-side cascade into `community_scores` shipped
   *  with it. */
  const canDeleteScoreHistory = (entry: ScoreHistoryEntry): boolean =>
    canDeleteRow(entry, viewerClaims, roomId);

  /** S23.7 — verify/unverify is admin-only (verifying your own score would
   *  defeat the point), using the same admin detection the delete gate uses. */
  const canVerifyScoreHistory = (): boolean => !!roomId && isRoomAdminFor(viewerClaims, roomId);

  /** Score correction is admin-only for the same reason verify is — see
   *  `lib/scoreCorrect.ts`. Unlike delete, it is NOT offered to the owner. */
  const canCorrectScoreHistory = (entry: ScoreHistoryEntry): boolean =>
    canCorrectRow(entry, viewerClaims, roomId, leaderboard?.gameStatus, leaderboard?.selfCorrectionLocked);

  /** Applies an admin score correction and reconciles the two lists this page
   *  renders from — the expanded per-player history and the ranked board —
   *  without a refetch. The websocket `leaderboard:updated` broadcast is the
   *  backstop for every other open page. */
  const handleCorrectScore = async (historyId: number, newScore: number) => {
    if (!roomId) return;
    const res = await correctScoreHistory(roomId, historyId, newScore, playerToken);
    if (!res.ok) {
      toast(res.error, 'error');
      return;
    }
    setPlayerHistory(prev => prev.map(h => (h.id === historyId ? { ...h, score: newScore } : h)));
    // The ranked row shows the player's BEST, and a correction can change
    // which row that is (in either direction) — reuse the same authoritative
    // refetch both delete paths use rather than patching ranks by hand.
    refreshAfterScoreDelete();
    toast(
      res.result.suppressedAt !== null
        ? `Score corrected to ${newScore.toLocaleString()}. The old value is blocked from re-syncing from iScored.`
        : `Score corrected to ${newScore.toLocaleString()}.`,
      'success',
    );
  };

  /** S23.7 — toggles `verified_by`/`verified_at` on one score_history row. */
  const handleToggleVerified = async (entry: ScoreHistoryEntry) => {
    if (!roomId || !playerToken) return;
    const verifying = !entry.verified_at;
    try {
      const res = await fetch(
        `/api/rooms/${roomId}/score-history/${entry.id}/${verifying ? 'verify' : 'unverify'}`,
        { method: 'POST', headers: { Authorization: `Bearer ${playerToken}` } },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast(err.error || 'Failed to update verification', 'error');
        return;
      }
      const body = await res.json().catch(() => ({}));
      setPlayerHistory(prev => prev.map(h => h.id === entry.id
        ? { ...h, verified_at: verifying ? (body.verified_at || new Date().toISOString()) : null,
                  verified_by: verifying ? (body.verified_by || null) : null }
        : h));
      toast(verifying ? 'Score verified' : 'Verification removed', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to update verification', 'error');
    }
  };

  // v2.86.0 — ratings require Discord login; raw fetch (not api.ts) so a
  // rejected vote doesn't trigger api.ts's admin-token-refresh/redirect path,
  // which is the wrong behavior on a public player page.
  const handleRate = async (rating: number, platform = '') => {
    if (!name || !roomId || !playerToken) return;
    try {
      const res = await fetch(`/api/rooms/${roomId}/ratings/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
        body: JSON.stringify({ rating, platform }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast(err.error || 'Failed to save rating', 'error');
        return;
      }
      const info = await res.json();
      setRatingInfo(info);
    } catch {
      toast('Failed to save rating', 'error');
    }
  };

  const togglePlayerHistory = (playerUsername: string) => {
    if (expandedPlayer === playerUsername) {
      setExpandedPlayer(null);
      setPlayerHistory([]);
      return;
    }
    if (!roomId || !name) return;
    setExpandedPlayer(playerUsername);
    setHistoryLoading(true);
    roomFetch(`/api/rooms/${roomId}/score-history/${encodeURIComponent(name)}/player/${encodeURIComponent(playerUsername)}`)
      .then(r => r.ok ? r.json() : [])
      .then(setPlayerHistory)
      .catch(() => setPlayerHistory([]))
      .finally(() => setHistoryLoading(false));
  };

  const loadGameHistory = () => {
    if (!roomId || !name) return;
    setShowGameHistory(!showGameHistory);
    if (!showGameHistory && gameHistory.length === 0) {
      roomFetch(`/api/rooms/${roomId}/score-history/${encodeURIComponent(name)}`)
        .then(r => r.ok ? r.json() : [])
        .then(setGameHistory)
        .catch(() => {});
    }
  };

  const lookupPlayer = (overrideName?: string) => {
    const trimmed = (overrideName ?? playerName).trim();
    if (!trimmed || !roomId || !name) return;
    setPlayerName(trimmed);
    localStorage.setItem('arcaid-player-name', trimmed);
    setPlayerLoading(true);
    setPlayerError('');
    setPlayerStats(null);
    setPlayerScoreHistory([]);
    roomFetch(`/api/rooms/${roomId}/stats/game/${encodeURIComponent(name)}/player/${encodeURIComponent(trimmed)}`)
      .then(r => {
        if (r.status === 404) { setPlayerError('No stats found for this player on this game.'); return null; }
        if (!r.ok) { setPlayerError('Failed to load stats.'); return null; }
        return r.json();
      })
      .then(data => { if (data) setPlayerStats(data); })
      .catch(() => setPlayerError('Failed to load stats.'))
      .finally(() => setPlayerLoading(false));

    // Also load score history
    roomFetch(`/api/rooms/${roomId}/score-history/${encodeURIComponent(name)}/player/${encodeURIComponent(trimmed)}`)
      .then(r => r.ok ? r.json() : [])
      .then(setPlayerScoreHistory)
      .catch(() => {});
  };

  // v2.0.1 — Community submit migrated to SubmissionSheet. Photo upload works,
  // anon-claim flow applies, login gate enforced upfront when room requires it.

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="w-8 h-8 border-2 border-neon-cyan/30 border-t-neon-cyan rounded-full animate-spin" />
      </div>
    );
  }

  const imageUrl = leaderboard?.imageUrl;
  const hasTournamentData = !!stats;
  // Non-active/pinned games have no `stats` (StatsService.getGameStats
  // requires a tournament join) but can still have an all-time leaderboard
  // via the room-scores fallback above — surface the Leaderboard tab there too.
  const showLeaderboardTab = hasTournamentData || !!leaderboard;
  const tabs: { id: Tab; label: string }[] = showLeaderboardTab
    ? [
        { id: 'leaderboard', label: 'Leaderboard' },
        { id: 'community', label: 'Community' },
        { id: 'tips', label: 'Tips & Comments' },
        { id: 'player-stats', label: 'Player Stats' },
      ]
    : [
        { id: 'community', label: 'Community' },
        { id: 'tips', label: 'Tips & Comments' },
      ];

  return (
    <div>
      {/* Hero header with image */}
      <div
        className="relative h-40 sm:h-48 bg-raised flex items-end"
        style={imageUrl ? {
          backgroundImage: `url(${imageUrl})`,
          backgroundSize: 'cover',
          backgroundPosition: 'top center',
        } : undefined}
      >
        <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/50 to-black/20" />
        <div className="relative z-10 max-w-4xl mx-auto w-full px-4 sm:px-6 pb-4">
          <Link to={backToRoomHref} className="text-white/50 text-xs hover:text-white/70 no-underline transition-colors">
            &larr; Leaderboard
          </Link>
          <div className="flex items-center justify-between gap-3 mt-1">
            <h2 className="font-display text-2xl font-bold text-white min-w-0 break-words">{stats?.gameName || name}</h2>
            {/* S16 — Web Share (clipboard fallback) */}
            <ShareButton
              title={`${stats?.gameName || name} · Arcaid`}
              text={`Check out the leaderboard for ${stats?.gameName || name}${roomName ? ` at ${roomName}` : ''} on Arcaid!`}
              path={`/${slug}/games/${encodeURIComponent(name || '')}`}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/25 bg-white/10 text-white/80 hover:bg-white/20 text-xs font-medium transition-colors cursor-pointer shrink-0"
            />
          </div>
          {leaderboard && (
            <div className="flex items-center gap-3 flex-wrap">
              <p className="text-white/50 text-xs uppercase tracking-wider">{leaderboard.tournamentName}</p>
              {leaderboard.globalGameId && (
                <Link
                  to={`/games/${leaderboard.globalGameId}?from=${encodeURIComponent(slug || '')}${fromTab ? `&tab=${fromTab}` : ''}`}
                  className="text-neon-cyan/70 hover:text-neon-cyan text-xs uppercase tracking-wider no-underline transition-colors"
                  title="Cross-room scores, wheel art, downloads, tutorials"
                >
                  Global Scoreboard →
                </Link>
              )}
            </div>
          )}
          {/* A14.2 - `#ratings` is where every rating badge off this page
              links to (useScrollToHash scrolls here). The stars sit in the
              hero and the named list just below it, so the anchor is the
              start of the block. */}
          {ratingInfo && (
            <div id="ratings" className="flex items-center gap-2 mt-1 scroll-mt-24">
              <StarRating rating={ratingInfo.user_rating || 0} onRate={playerToken ? (n => handleRate(n)) : undefined} size="md" />
              {ratingInfo.rating_count > 0 && (
                <span className="text-sm text-white/60">{ratingInfo.avg_rating} avg ({ratingInfo.rating_count} rating{ratingInfo.rating_count !== 1 ? 's' : ''})</span>
              )}
              {/* v2.86.0 — ratings require login; read-only stars above with a
                  subtle CTA instead of the interactive onRate handler. */}
              {!playerToken && (
                <button onClick={handleLogin} className="text-xs text-white/50 hover:text-white/80 underline transition-colors">
                  Log in to rate
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-6">
        <RoomNoticeSlot />
        {/* C2 - named ratings + the public owner count. Below the hero, not in
            it: the hero is a fixed-height art scrim with white ink, and these
            rows use theme tokens. */}
        {ratingInfo && <RatedByList raters={ratingInfo.raters} loggedIn={!!playerToken} raterCount={ratingInfo.rating_count} />}
        {/* C3 - the platform axis exists only on the catalogue store; a
            room-only game keeps its single local rating. */}
        {ratingInfo?.unified && (
          <PlatformRatings
            info={ratingInfo}
            engines={ratingEngines}
            loggedIn={!!playerToken}
            onRate={playerToken ? ((platform, n) => handleRate(n, platform)) : undefined}
          />
        )}
        {leaderboard?.globalGameId && (
          <TableOwnersLine globalGameId={leaderboard.globalGameId} playerToken={playerToken} />
        )}
        {/* Stat Cards — only when tournament data exists */}
        {stats && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
            <StatCard label="Times Featured" value={stats.timesPlayed.toString()} color="text-neon-cyan" />
            <StatCard label="Unique Players" value={stats.uniquePlayers.toString()} color="text-neon-green" />
            <StatCard label="Avg Score" value={stats.avgScore.toLocaleString()} color="text-muted" />
            <StatCard label="All-Time High" value={stats.allTimeHigh.toLocaleString()} color="text-neon-amber" />
          </div>
        )}

        {/* No answer yet and a try failed: say so rather than show no stat cards. */}
        {statsPhase === 'retrying' && !stats && (
          <LoadFailedNotice what="the leaderboard" onRetry={loadStats} testId="game-load-failed" className="py-12" />
        )}

        {/* Tabs */}
        <div className="flex border-b border-border mb-6">
          {tabs.map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`flex-1 px-1 sm:px-4 py-2.5 text-xs sm:text-sm font-medium transition-colors border-b-2 -mb-px text-center ${
                activeTab === tab.id
                  ? 'ink-lead border-lead'
                  : 'text-muted border-transparent hover:text-primary'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Tab Content */}
        {activeTab === 'leaderboard' && (
          <>
            {/* v2.179.0 (W39) — invite-only: tell a player off the roster, offer a request. */}
            {leaderboard && roomId && integrityTournamentId && (
              <EntryNotice roomId={roomId} tournamentId={integrityTournamentId} playerToken={playerToken} toast={toast} />
            )}
            {/* v2.167.0 (ADR 0029) — Limited attempts banner. */}
            {leaderboard && integrity?.maxAttempts != null && (
              <div className="mb-4 rounded border border-neon-cyan/40 bg-neon-cyan/5 px-4 py-3 text-sm" data-testid="attempts-banner">
                <p className="text-primary">
                  Limited to {integrity.maxAttempts} attempt{integrity.maxAttempts === 1 ? '' : 's'} per player · scores come from Arcaid Witness
                </p>
                {viewerAttemptsLeft != null && (
                  <p className="text-muted text-xs mt-1">
                    You have {viewerAttemptsLeft} attempt{viewerAttemptsLeft === 1 ? '' : 's'} left
                  </p>
                )}
                {/* W81 — players with attempts used but no row on this board. */}
                {offBoardAttempts.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs" data-testid="attempts-off-board">
                    <span className="text-faint font-display uppercase tracking-wider">Attempts</span>
                    {offBoardAttempts.map(p => (
                      <span key={p.id} className="whitespace-nowrap" data-testid="attempts-off-board-player">
                        <span className="text-primary">{p.label}</span>{' '}
                        <span className="text-muted">{p.left} left</span>
                      </span>
                    ))}
                    <span className="text-faint">· no score on this board</span>
                  </div>
                )}
                {/* W38 (ADR 0033 §4) — the host made players press Start first. */}
                {integrity.requireAttemptStart && (
                  !playerToken ? (
                    <p className="text-muted text-xs mt-1">
                      This tournament asks you to press Start attempts on each table before your plays count. Log in to start.
                    </p>
                  ) : myAttemptStart?.startedTs != null ? (
                    <p className="text-muted text-xs mt-1" data-testid="attempts-started">
                      Attempts started {new Date(myAttemptStart.startedTs * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} — every play on this table counts from then
                    </p>
                  ) : myAttemptStart && (leaderboard.gameStatus === 'ACTIVE' || leaderboard.gameStatus === 'SCHEDULED') ? (
                    <div className="mt-2 flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={handleStartAttempts}
                        disabled={startingAttempts}
                        className="px-3 py-1.5 rounded border border-neon-cyan text-neon-cyan text-xs font-display uppercase tracking-wider hover:bg-neon-cyan/10 disabled:opacity-50"
                        data-testid="start-attempts"
                      >
                        {startingAttempts ? 'Starting…' : 'Start attempts'}
                      </button>
                      <span className="text-muted text-xs">
                        Warm up as much as you like: until you press it, your plays here go to the Global Scoreboard and use no attempt.
                      </span>
                    </div>
                  ) : null
                )}
                {/* W126 (ADR 0043) — Practice mode, when the host allows it. */}
                {integrity.practiceGames != null && (
                  <div className="mt-2" data-testid="practice-box">
                    <p className="text-muted text-xs">
                      Practice mode: you can pause your attempts on this table to practice
                      {integrity.practiceGames === 0
                        ? ' as much as you like.'
                        : ` for up to ${integrity.practiceGames} game${integrity.practiceGames === 1 ? '' : 's'}.`}
                      {' '}A game you start while paused uses no attempt and does not count; a game already running still counts.
                      {!playerToken && ' Log in to pause.'}
                    </p>
                    {playerToken && myPractice && leaderboard.gameStatus === 'ACTIVE' && (
                      myPractice.paused ? (
                        <div className="mt-2 flex flex-wrap items-center gap-3 rounded border border-neon-amber/50 bg-neon-amber/5 px-3 py-2" data-testid="practice-on">
                          <span className="text-neon-amber text-xs">
                            {PRACTICE_ON_TEXT} · {practiceLeftText(myPractice)}
                          </span>
                          <button
                            type="button"
                            onClick={() => handlePractice('resume')}
                            disabled={changingPractice}
                            className="px-3 py-1.5 rounded border border-neon-amber text-neon-amber text-xs font-display uppercase tracking-wider hover:bg-neon-amber/10 disabled:opacity-50"
                            data-testid="resume-attempts"
                          >
                            {changingPractice ? 'Resuming…' : 'Resume attempts'}
                          </button>
                        </div>
                      ) : canPausePractice({
                        practice: myPractice,
                        left: viewerAttemptsLeft ?? integrity.maxAttempts,
                        requireStart: integrity.requireAttemptStart,
                        started: myAttemptStart?.startedTs != null,
                      }) ? (
                        <div className="mt-2 flex flex-wrap items-center gap-3">
                          <button
                            type="button"
                            onClick={() => handlePractice('pause')}
                            disabled={changingPractice}
                            className="px-3 py-1.5 rounded border border-neon-magenta bg-neon-magenta/15 text-neon-magenta text-xs font-display uppercase tracking-wider hover:bg-neon-magenta/20 disabled:opacity-50"
                            data-testid="pause-attempts"
                          >
                            {changingPractice ? 'Pausing…' : 'Pause to practice'}
                          </button>
                          <span className="text-muted text-xs">{practiceLeftText(myPractice)}</span>
                        </div>
                      ) : myPractice.offered && myPractice.left === 0 ? (
                        <p className="text-muted text-xs mt-1" data-testid="practice-used-up">
                          You have used all your practice games on this table. Every game you start now counts.
                        </p>
                      ) : null
                    )}
                  </div>
                )}
              </div>
            )}
            {/* Active Leaderboard */}
            {leaderboard && (leaderboard.rankings.length > 0 || (leaderboard.notCounted?.length ?? 0) > 0) && (() => {
              // v2.58.0 (ADR 0016): pick the rendered ranking set from the
              // active ENGINE tab.
              //
              // The v2.5.0 "Platform unknown" tail section is gone. Every row
              // now carries an engine — `'unknown'` when nobody recorded it —
              // and on production that is the MAJORITY of rows (the AtGames
              // ambiguity). Demoting them below a handful of tagged rows would
              // bury most of the leaderboard under a second heading and
              // renumber it, for a distinction the "Unspecified" tab already
              // makes on demand. One list, one rank sequence.
              const baseRankings = selectedEngine ? (filteredRankings ?? []) : leaderboard.rankings;
              const tagged = baseRankings;
              const untagged: RankedEntry[] = [];
              const renderRow = (entry: RankedEntry, displayRank: number) => {
                const hasMultiple = scoreCounts[entry.iscored_username.toLowerCase()] > 1;
                const isHighlighted = !!highlightName && entry.iscored_username.toLowerCase() === highlightName;
                // v2.108.0 (F5) — own-row (or admin) delete straight off the
                // leaderboard. ALWAYS visible, not hover-gated: the whole point
                // of the owner ask is that removing a mis-entered score you
                // just posted takes no hunting.
                const canDeleteThisRow = canDeleteRow(entry, viewerClaims, roomId);
                // Admins always; the submitter too, but only while the card
                // is unlocked (`gameStatus === 'ACTIVE'`) and unverified. Both
                // tiers also need the score_history id the PATCH is keyed on.
                const canCorrectThisRow = canCorrectRow(entry, viewerClaims, roomId, leaderboard?.gameStatus, leaderboard?.selfCorrectionLocked);
                return (
                    /* v2.2.0 fix: discord_user_id is "SYSTEM" / "ANON" / "COMMUNITY"
                       for guest submissions, so two anon players collide on the
                       React key and the reconciler drops a row. rank+username is
                       always unique within a leaderboard. */
                    <div key={`${displayRank}-${entry.iscored_username.toLowerCase()}`}>
                      <div
                        ref={isHighlighted ? highlightRowRef : undefined}
                        className={`flex items-center justify-between px-5 py-3 border-b border-border/20 last:border-0 ${
                          displayRank === 1 ? 'bg-neon-amber/8' : ''
                        } ${hasMultiple ? 'cursor-pointer hover:bg-raised/50 transition-colors' : ''} ${isHighlighted ? 'ring-2 ring-inset ring-neon-cyan/60 bg-neon-cyan/5' : ''}`}
                        onClick={hasMultiple ? () => togglePlayerHistory(entry.iscored_username) : undefined}
                        role={hasMultiple ? 'button' : undefined}
                        tabIndex={hasMultiple ? 0 : undefined}
                        aria-expanded={hasMultiple ? expandedPlayer === entry.iscored_username : undefined}
                        onKeyDown={hasMultiple ? (e) => {
                          // m3: ignore keydowns that bubbled up from a focused
                          // child (e.g. the player-name Link) — only the row
                          // itself being focused should toggle on Enter/Space.
                          if (e.target !== e.currentTarget) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            togglePlayerHistory(entry.iscored_username);
                          }
                        } : undefined}
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <span className={`font-display font-bold w-8 text-center flex-shrink-0 ${
                            displayRank === 1 ? 'text-neon-amber text-lg' :
                            displayRank === 2 ? 'text-neon-cyan' :
                            displayRank === 3 ? 'text-neon-green' :
                            'text-faint'
                          }`}>
                            {displayRank}
                          </span>
                          {/* Name + provenance chips WRAP inside one cell. Pre-fix
                              (owner phone screenshot, 2026-09-06) the chips were
                              flex-shrink-0 beside a truncating name in a group that
                              had no overflow clip: on a 390px screen the name shrank
                              to nothing and the chips drew straight over the score.
                              Wrapping lets the name keep the first line and drops
                              the chips beneath it; the right group is now
                              flex-shrink-0 so nothing can overlap it. */}
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                            {/* v2.13.16: PlayerNameLink opens quick-view modal on
                                click; modifier-click falls through to full page. */}
                            <PlayerNameLink
                              slug={slug || ''}
                              entry={entry}
                              fromTab={fromTab}
                              onClick={e => e.stopPropagation()}
                              className="font-medium truncate max-w-full no-underline text-primary hover:text-neon-cyan transition-colors"
                            />
                            {/* v2.58.0 (ADR 0016): engine + device tags. Shown in
                                the "All" view; inside an engine tab every row
                                shares the engine, so only the DEVICE half still
                                distinguishes rows — ProvenanceTags is given just
                                that half there rather than repeating the engine
                                on every line. */}
                            <ProvenanceTags entry={entry} omitEngine={!!selectedEngine} />
                            {/* v2.190.0 (W22): the Arcaid Witness verdict on an
                                event round's row — the event page's own badge. */}
                            <WitnessBadge witness={entry.witness} />
                            {/* v2.166.0 (ADR 0027): what Castcade measured about
                                this score against the tournament's conditions.
                                Decorates the row; never filters or re-ranks. */}
                            <IntegrityChip chip={integrityChipFor(integrity?.verdicts, entry.history_id, integrity?.mode)} />
                            {/* v2.189.0 (W49): the player quit this game before game over. Neutral; it still counts. */}
                            <QuitChip quit={quitLabelFor(integrity?.quits, entry.history_id)} />
                            {/* W123: Midnight Madness ran, or the game was in play at the device's midnight. Still counts. */}
                            <MidnightChip midnight={midnightLabelFor(integrity?.midnights, entry.history_id)} />
                            {/* W72: the launcher signed its own record of this game and it matches. Additive. */}
                            <SignedChip signed={signedLabelFor(integrity?.signed, entry.history_id)} />
                            {/* v2.167.0 (ADR 0029): attempts used on this table. */}
                            {(() => {
                              const used = attemptsUsedFor(entry.submitted_by_user_id);
                              if (used == null || !integrity?.maxAttempts) return null;
                              return (
                                <span className="text-xs text-muted whitespace-nowrap" data-testid="attempts-used">
                                  {used} of {integrity.maxAttempts} attempts · {attemptsLeft(integrity.maxAttempts, used)} left
                                </span>
                              );
                            })()}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0 pl-2">
                          <span className={`font-display font-bold flex-shrink-0 ${
                            displayRank === 1 ? 'text-neon-amber text-lg' : 'text-primary'
                          }`}>
                            {entry.score.toLocaleString()}
                          </span>
                          {hasMultiple && (
                            expandedPlayer === entry.iscored_username
                              ? <Minus size={14} className="text-neon-cyan" />
                              : <Plus size={14} className="text-faint" />
                          )}
                          {/* v2.149.1 — correction belongs on the BOARD row,
                              not only inside the history expand where it
                              shipped. Two reasons, both found the day after:
                              a player with a single score on this game has no
                              expand at all (`hasMultiple` gates the onClick
                              above), so the pencil was unreachable for the
                              commonest case; and the trash sits right here,
                              which made the destructive action easier to reach
                              than the safe one. Visible, not hover-gated, for
                              the same reason the trash is (v2.108.0 F5). */}
                          {canCorrectThisRow && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPendingCorrect({
                                  historyId: entry.history_id!,
                                  score: entry.score,
                                  label: entry.display_name || entry.iscored_username,
                                });
                              }}
                              className="p-2 -m-1 text-muted/70 hover:text-neon-cyan transition-colors cursor-pointer"
                              title="Correct this score"
                              aria-label={`Correct this score (${entry.score.toLocaleString()})`}
                            >
                              <Pencil size={13} />
                            </button>
                          )}
                          {canDeleteThisRow && (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setPendingDeleteRanked(entry); }}
                              className="p-2 -m-1 text-red-400/70 hover:text-red-400 transition-colors cursor-pointer"
                              title="Delete this score"
                              aria-label={`Delete this score (${entry.score.toLocaleString()})`}
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                      {expandedPlayer === entry.iscored_username && (
                        <div className="bg-deep/50 border-b border-border/20 px-5 py-3">
                          {historyLoading ? (
                            <p className="text-faint text-xs py-2">Loading history...</p>
                          ) : playerHistory.length > 0 ? (
                            (() => {
                              // v2.1.0: split the history into "This tournament" +
                              // "All time" when there's an active tournament linked
                              // to any of this player's scores. Progression
                              // sparkline shows every submission in chronological
                              // order so improvement is visible at a glance.
                              const activeEntries = playerHistory.filter(h => h.tournament_active === 1);
                              const otherEntries = playerHistory.filter(h => h.tournament_active !== 1);
                              const chron = [...playerHistory].sort(
                                (a, b) => (parseServerDate(a.created_at)?.getTime() ?? 0) - (parseServerDate(b.created_at)?.getTime() ?? 0)
                              );
                              const activeTournamentName = activeEntries[0]?.tournament_name || null;
                              // v-trophy-case: percentile within the game's full (unfiltered)
                              // rankings array — computed from data already loaded on `leaderboard`,
                              // not the platform-filtered `baseRankings` used for on-screen numbering.
                              const totalRankings = leaderboard?.rankings.length ?? 0;
                              return (
                                <div className="space-y-3">
                                  {chron.length > 1 && (
                                    <div>
                                      <p className="text-faint text-[10px] uppercase tracking-wider mb-1">Progression</p>
                                      <Sparkline data={chron.map(h => h.score)} width={400} height={40} />
                                    </div>
                                  )}
                                  {totalRankings >= 2 && (
                                    <p className="text-faint text-[10px] uppercase tracking-wider">
                                      Top {Math.ceil((entry.rank / totalRankings) * 100)}% of {totalRankings} players
                                    </p>
                                  )}
                                  {activeEntries.length > 0 && (
                                    <div>
                                      <p className="text-neon-cyan text-[10px] uppercase tracking-wider mb-1">
                                        This tournament{activeTournamentName ? ` · ${activeTournamentName}` : ''}
                                      </p>
                                      <div className="space-y-1">
                                        {activeEntries.map(h => (
                                          <ScoreHistoryRow
                                            key={h.id}
                                            h={h}
                                            canDelete={canDeleteScoreHistory(h)}
                                            onDelete={() => handleDeleteScoreHistory(h)}
                                            witness={leaderboard?.witnessByHistoryId?.[String(h.id)]}
                                            quit={quitLabelFor(integrity?.quits, h.id)}
                                            midnight={midnightLabelFor(integrity?.midnights, h.id)}
                                            signed={signedLabelFor(integrity?.signed, h.id)}
                                            canCorrect={canCorrectScoreHistory(h)}
                                            onCorrect={() => setPendingCorrect({
                                              historyId: h.id,
                                              score: h.score,
                                              label: h.display_name || h.iscored_username,
                                            })}
                                            canVerify={canVerifyScoreHistory()}
                                            onToggleVerified={() => handleToggleVerified(h)}
                                            canReport={!!viewerClaims?.discordId}
                                            onReport={() => setScoreFlagTarget(h)}
                                            onShare={() => setPhotoModal({
                                              playerName: h.display_name || h.iscored_username,
                                              score: h.score,
                                              photoUrl: h.photo_url ?? null,
                                              sharePath: `/${slug}/games/${encodeURIComponent(name || '')}?score=${h.id}`,
                                            })}
                                          />
                                        ))}
                                      </div>
                                    </div>
                                  )}
                                  {otherEntries.length > 0 && (
                                    <div>
                                      <p className="text-faint text-[10px] uppercase tracking-wider mb-1">
                                        {activeEntries.length > 0 ? 'All time' : 'Score history'}
                                      </p>
                                      <div className="space-y-1">
                                        {otherEntries.map(h => (
                                          <ScoreHistoryRow
                                            key={h.id}
                                            h={h}
                                            canDelete={canDeleteScoreHistory(h)}
                                            onDelete={() => handleDeleteScoreHistory(h)}
                                            witness={leaderboard?.witnessByHistoryId?.[String(h.id)]}
                                            quit={quitLabelFor(integrity?.quits, h.id)}
                                            midnight={midnightLabelFor(integrity?.midnights, h.id)}
                                            signed={signedLabelFor(integrity?.signed, h.id)}
                                            canCorrect={canCorrectScoreHistory(h)}
                                            onCorrect={() => setPendingCorrect({
                                              historyId: h.id,
                                              score: h.score,
                                              label: h.display_name || h.iscored_username,
                                            })}
                                            canVerify={canVerifyScoreHistory()}
                                            onToggleVerified={() => handleToggleVerified(h)}
                                            canReport={!!viewerClaims?.discordId}
                                            onReport={() => setScoreFlagTarget(h)}
                                            onShare={() => setPhotoModal({
                                              playerName: h.display_name || h.iscored_username,
                                              score: h.score,
                                              photoUrl: h.photo_url ?? null,
                                              sharePath: `/${slug}/games/${encodeURIComponent(name || '')}?score=${h.id}`,
                                            })}
                                          />
                                        ))}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })()
                          ) : (
                            <p className="text-faint text-xs py-2">No score history recorded yet.</p>
                          )}
                        </div>
                      )}
                    </div>
                  );
              };

              return (
                <div className="mb-8">
                  <h2 className="font-display text-sm text-muted uppercase tracking-wider mb-3">
                    {leaderboard?.gameStatus === 'ROOM' ? 'All-Time Leaderboard' : 'Current Leaderboard'}
                  </h2>
                  {/* v2.58.0 (ADR 0016): engine-stratified tabs. Hidden when the
                      game has ≤1 distinct engine across submitted scores —
                      degrades cleanly to the single-table view.

                      Built from `distinctEngines`, the SAME field the `?engine=`
                      filter queries, so a tab can no longer be labelled from
                      one column and then match zero rows in another. */}
                  {distinctEngines.length > 1 && (
                    <div className="flex flex-wrap gap-1.5 mb-3">
                      {/* s20: outer button carries the ≥44px hit area; inner span keeps the
                          original compact pill visual (same outer/inner split as the
                          Scoreboard.tsx submit button). */}
                      <button
                        type="button"
                        onClick={() => setSelectedEngine(null)}
                        aria-pressed={selectedEngine === null}
                        className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
                      >
                        <span className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                          selectedEngine === null
                            ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
                            : 'border-border text-muted hover:text-primary hover:border-border/80'
                        }`}>
                          All
                        </span>
                      </button>
                      {distinctEngines.map(e => {
                        const category = getEngineCategoryLabel(e);
                        return (
                          <button
                            key={e}
                            type="button"
                            onClick={() => setSelectedEngine(e)}
                            aria-pressed={selectedEngine === e}
                            /* The unspecified bucket is a real tab, not a
                               footnote — it is the majority of production
                               scores — but its title says why it has no
                               fidelity category rather than implying one. */
                            title={category
                              ? `${getEngineDisplay(e)} — ${category}`
                              : 'Provenance was never recorded for these scores'}
                            className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
                          >
                            <span className={`text-xs px-3 py-1 rounded-full border transition-colors ${
                              selectedEngine === e
                                ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
                                : 'border-border text-muted hover:text-primary hover:border-border/80'
                            }`}>
                              {getEngineDisplay(e)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div className="bg-surface border border-border rounded-lg overflow-hidden">
                    <div className="flex items-center justify-between px-5 py-2 border-b border-border/50 text-[10px] text-faint uppercase tracking-wider">
                      <div className="flex items-center gap-3">
                        <span className="w-8 text-center">Rank</span>
                        <span>Player</span>
                      </div>
                      <span>Score</span>
                    </div>
                    {tagged.length === 0 && untagged.length === 0 ? (
                      <p className="text-muted text-sm text-center py-6">
                        {/* Was interpolating the raw id — "No scores yet on
                            pinball_fx_classic." Uses the human label now. */}
                        {selectedEngine ? `No scores yet on ${getEngineDisplay(selectedEngine)}.` : 'No scores yet.'}
                      </p>
                    ) : (
                      <>{tagged.map((entry, i) => renderRow(entry, i + 1))}</>
                    )}
                    {/* v2.190.0 (W22) — an event under 'prevent' left these out
                        (the Witness saw the game start before the round
                        opened). Shown so the player sees WHY, never ranked;
                        same copy as the event page. "All" view only: an engine
                        tab is a filtered view of the ranked rows. */}
                    {!selectedEngine && (leaderboard.notCounted?.length ?? 0) > 0 && (
                      <div className="border-t border-border bg-surface/50" data-testid="not-counted">
                        {leaderboard.notCounted!.map(entry => (
                          <div
                            key={`nc-${entry.history_id ?? entry.iscored_username.toLowerCase()}`}
                            className="flex items-center gap-2 px-5 py-2 text-sm opacity-60"
                            title={NOT_COUNTED_TITLE}
                          >
                            <span className="text-primary truncate">{entry.display_name || entry.iscored_username}</span>
                            <span className="text-xs text-neon-amber whitespace-nowrap">{NOT_COUNTED_LABEL}</span>
                            <span className="ml-auto font-mono text-faint line-through" title={scoreTitle(entry.score)}>
                              {formatScore(entry.score)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* Record Holder */}
            {stats?.allTimeHighPlayer && (
              <div className="bg-surface border border-neon-amber/30 rounded-lg p-5 mb-8 text-center">
                <p className="text-faint text-xs uppercase tracking-wider mb-1">All-Time Record Holder</p>
                <p className="font-display text-xl font-bold text-neon-amber">{stats.allTimeHighPlayer}</p>
                <p className="text-muted text-sm">{stats.allTimeHigh.toLocaleString()} points</p>
              </div>
            )}

            {roomId && slug && name && <TableRunsPanel roomId={roomId} slug={slug} gameName={name} />}

            {/* Past Results */}
            {stats && stats.recentResults.length > 0 && (
              <div>
                <h2 className="font-display text-sm text-muted uppercase tracking-wider mb-3">Past Results</h2>
                <div className="bg-surface border border-border rounded-lg overflow-hidden">
                  {stats.recentResults.map((r, i) => (
                    <div
                      key={i}
                      className="flex items-center justify-between px-5 py-3 border-b border-border/30 last:border-0"
                    >
                      <div>
                        <p className="font-medium">{r.tournament_name}</p>
                        <p className="text-faint text-xs">
                          {r.end_date ? new Date(r.end_date).toLocaleDateString() : 'In progress'}
                        </p>
                      </div>
                      <div className="text-right">
                        {r.winner_name ? (
                          <>
                            <p className="text-neon-green text-sm font-medium">{r.winner_name}</p>
                            <p className="font-display font-bold text-neon-amber">
                              {r.winner_score?.toLocaleString() ?? '--'}
                            </p>
                          </>
                        ) : (
                          <p className="text-faint text-sm">No winner</p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Full Score History */}
            <div className="mt-8">
              <button
                onClick={loadGameHistory}
                className="flex items-center gap-2 text-sm text-muted hover:text-primary transition-colors"
              >
                <History size={14} />
                {showGameHistory ? 'Hide' : 'Show'} All Score History
                {showGameHistory ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
              {showGameHistory && (
                <div className="mt-3 bg-surface border border-border rounded-lg overflow-hidden">
                  {gameHistory.length > 0 ? (
                    <>
                      {/* Score column is `min-w`, never `w` — it lines up with the
                          header for ordinary scores but grows rather than clipping
                          when a 12+ digit score lands. */}
                      <div className="flex items-center justify-between gap-3 px-5 py-2 border-b border-border/50 text-[10px] text-faint uppercase tracking-wider">
                        <span className="min-w-0 truncate">Player</span>
                        <div className="flex items-center gap-3 sm:gap-6 flex-shrink-0">
                          <span>Source</span>
                          <span className="min-w-[6rem] text-right">Score</span>
                          <span className="w-20 text-right">Date</span>
                        </div>
                      </div>
                      {gameHistory.map(h => (
                        <div key={h.id} className="flex items-center justify-between gap-3 px-5 py-2.5 border-b border-border/20 last:border-0 text-sm">
                          <span className="font-medium truncate min-w-0">{h.display_name || h.iscored_username}</span>
                          <div className="flex items-center gap-3 sm:gap-6 flex-shrink-0">
                            <SourceChip source={h.source} />
                            <span
                              className="font-display font-bold min-w-[6rem] text-right flex-shrink-0 whitespace-nowrap tabular-nums"
                              title={scoreTitle(h.score)}
                            >
                              {formatScore(h.score)}
                            </span>
                            <span className="text-faint text-xs w-20 text-right flex-shrink-0">{parseServerDate(h.created_at)?.toLocaleDateString() ?? ''}</span>
                          </div>
                        </div>
                      ))}
                    </>
                  ) : (
                    <p className="text-muted text-sm text-center py-6">No score history recorded for this game.</p>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === 'community' && (
          <>
            {/* Submit Score */}
            <div className="mb-6">
              <div className="flex items-center justify-between mb-3">
                <h2 className="font-display text-sm text-muted uppercase tracking-wider">Community Scores</h2>
                <button
                  onClick={() => setSubmissionOpen(true)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-neon-green/15 border border-neon-green/40 text-neon-green rounded-lg text-xs font-medium hover:bg-neon-green/25 transition-colors"
                >
                  <Plus size={14} />
                  Submit Score
                </button>
              </div>
            </div>

            {/* Community Leaderboard */}
            {communityBoard.length > 0 ? (
              <div className="mb-8">
                <h2 className="font-display text-sm text-muted uppercase tracking-wider mb-3">Best Scores</h2>
                <div className="bg-surface border border-border rounded-lg overflow-hidden">
                  {/* ── Mobile: two stacked lines per row ────────────────────
                      The score stopped clipping in the first pass, but four
                      things on one 390px line left the player name as "Pi…".
                      Same answer History took: the name gets a line to itself,
                      the number gets the next one, and the columnar header is
                      hidden because the stack has no columns to name. Rank
                      stays the row's left anchor beside both lines. */}
                  <div className="sm:hidden">
                    {communityBoard.map((entry, i) => (
                      <div
                        key={entry.player_key ?? entry.iscored_username}
                        className={`flex items-start gap-3 px-4 py-3 border-b border-border/20 last:border-0 ${
                          i === 0 ? 'bg-neon-amber/8' : ''
                        }`}
                      >
                        <span className={`font-display font-bold w-6 flex-shrink-0 text-center leading-5 ${communityRankColor(i)}`}>
                          {i + 1}
                        </span>
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                          <span className="min-w-0 truncate font-medium text-sm">
                            {entry.display_name || entry.iscored_username}
                          </span>
                          <div className="flex items-baseline gap-2 min-w-0">
                            <span className="min-w-0 truncate text-faint text-[11px]">
                              {entry.times_played} {entry.times_played === 1 ? 'play' : 'plays'}
                            </span>
                            <span
                              className={`ml-auto flex-shrink-0 whitespace-nowrap tabular-nums font-display font-bold ${
                                i === 0 ? 'text-neon-amber' : 'text-primary'
                              }`}
                              title={scoreTitle(entry.best_score)}
                            >
                              {formatScore(entry.best_score)}
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* ── Desktop: header + rows share ONE grid ────────────────
                      Two sibling grids with the same template still drift,
                      because each sizes its own `auto` tracks to its own
                      content — the label "PLAYS" is wider than "14", so the
                      header stopped sitting over the column it names (the
                      reported misalignment). Rows are therefore
                      `display:contents` wrappers whose CELLS are the grid
                      items. Score and plays keep `auto` tracks so a 12-digit
                      number widens its own column rather than clipping; the
                      player name is the one track that yields. */}
                  <div className="hidden sm:grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center [&>*:last-child>*]:border-b-0">
                    <span className={`${CB_HEAD} pl-5 pr-3 justify-center`}>#</span>
                    <span className={`${CB_HEAD} pr-3`}>Player</span>
                    <span className={`${CB_HEAD} pr-6 justify-end`}>Plays</span>
                    <span className={`${CB_HEAD} pr-5 justify-end`}>Best</span>
                    {communityBoard.map((entry, i) => {
                      const tint = i === 0 ? 'bg-neon-amber/8' : '';
                      return (
                        <div key={entry.player_key ?? entry.iscored_username} className="contents">
                          <span className={`${CB_CELL} ${tint} pl-5 pr-3 justify-center font-display font-bold ${communityRankColor(i)}`}>
                            {i + 1}
                          </span>
                          <span className={`${CB_CELL} ${tint} pr-3`}>
                            <span className="min-w-0 truncate font-medium">
                              {entry.display_name || entry.iscored_username}
                            </span>
                          </span>
                          <span className={`${CB_CELL} ${tint} pr-6 justify-end text-muted text-sm tabular-nums`}>
                            {entry.times_played}
                          </span>
                          <span
                            className={`${CB_CELL} ${tint} pr-5 justify-end whitespace-nowrap tabular-nums font-display font-bold ${
                              i === 0 ? 'text-neon-amber' : 'text-primary'
                            }`}
                            title={scoreTitle(entry.best_score)}
                          >
                            {formatScore(entry.best_score)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : (
              <div className="bg-surface border border-border rounded-lg p-8 text-center mb-8">
                <p className="text-muted">No community scores yet. Be the first to submit!</p>
              </div>
            )}

            {/* Recent Submissions */}
            {communityHistory.length > 0 && (
              <div>
                <h2 className="font-display text-sm text-muted uppercase tracking-wider mb-3">Recent Submissions</h2>
                <div className="bg-surface border border-border rounded-lg overflow-hidden">
                  {communityHistory.slice(0, 10).map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-center justify-between gap-3 px-5 py-3 border-b border-border/20 last:border-0"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="font-medium truncate min-w-0">{entry.display_name || entry.iscored_username}</span>
                        <span className="flex items-center gap-1 text-faint text-xs flex-shrink-0">
                          <Clock size={12} />
                          {parseServerDate(entry.created_at)?.toLocaleDateString() ?? ''}
                        </span>
                      </div>
                      <span
                        className="font-display font-bold text-primary flex-shrink-0 whitespace-nowrap tabular-nums"
                        title={scoreTitle(entry.score)}
                      >
                        {formatScore(entry.score)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {activeTab === 'tips' && (
          <>
            {/* Post a comment/tip — v2.86.0: requires login (mirrors
                GlobalGameDetail's playerToken gate). */}
            {playerToken ? (
              <div className="bg-surface border border-border rounded-lg p-4 mb-6">
                <form onSubmit={handleSubmitComment}>
                  <div className="flex gap-2 mb-3">
                    <input
                      type="text"
                      placeholder="Your name"
                      value={commentDisplayName}
                      onChange={e => setCommentDisplayName(e.target.value)}
                      className="bg-raised border border-border rounded-lg px-3 py-2 text-sm text-primary placeholder:text-faint focus:outline-none focus:border-neon-cyan/50 w-40"
                    />
                    <select
                      value={commentType}
                      onChange={e => setCommentType(e.target.value as 'comment' | 'tip')}
                      className="bg-raised border border-border rounded-lg px-3 py-2 text-sm text-primary focus:outline-none focus:border-neon-cyan/50"
                    >
                      <option value="comment">Comment</option>
                      <option value="tip">Pro Tip</option>
                    </select>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder={commentType === 'tip' ? 'Share a pro tip...' : 'Leave a comment...'}
                      value={commentBody}
                      onChange={e => setCommentBody(e.target.value)}
                      maxLength={500}
                      className="flex-1 bg-raised border border-border rounded-lg px-3 py-2 text-sm text-primary placeholder:text-faint focus:outline-none focus:border-neon-cyan/50"
                    />
                    <button
                      type="submit"
                      disabled={!commentDisplayName.trim() || !commentBody.trim() || commentSubmitting}
                      className="px-4 py-2 bg-neon-cyan/15 border border-neon-cyan/40 text-neon-cyan rounded-lg text-sm font-medium hover:bg-neon-cyan/25 transition-colors disabled:opacity-40"
                    >
                      Post
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              <div className="text-xs text-muted mb-6">
                <button onClick={handleLogin} className="text-neon-cyan hover:underline">Log in with Discord</button> to leave tips and comments.
              </div>
            )}

            {/* Pro Tips */}
            {tips.length > 0 && (
              <div className="mb-6">
                <h2 className="font-display text-sm text-muted uppercase tracking-wider mb-3 flex items-center gap-2">
                  <Lightbulb size={14} className="text-neon-amber" /> Pro Tips
                </h2>
                <div className="space-y-2">
                  {tips.map(tip => (
                    <div key={tip.id} className="bg-surface border border-neon-amber/20 rounded-lg px-4 py-3 flex items-start gap-3">
                      <Lightbulb size={16} className="text-neon-amber flex-shrink-0 mt-0.5" />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-primary">{tip.body}</p>
                        <p className="text-xs text-faint mt-1">
                          {tip.display_name} &middot; {parseServerDate(tip.created_at)?.toLocaleDateString() ?? ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        {/* v2.86.0 — admins (super_admin, or room_admin of
                            this room) can moderate any tip, not just their own. */}
                        {(isOwnComment(tip) || canModerateComments) && (
                          <button onClick={() => handleDeleteComment(tip.id)} className="text-faint hover:text-neon-coral transition-colors">
                            <Trash2 size={14} />
                          </button>
                        )}
                        {!!viewerClaims?.discordId && !isOwnComment(tip) && !canModerateComments && (
                          <button onClick={() => setFlagTarget(tip)} title="Report this tip" className="text-faint hover:text-neon-magenta transition-colors">
                            <Flag size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Comments */}
            <div>
              <h2 className="font-display text-sm text-muted uppercase tracking-wider mb-3 flex items-center gap-2">
                <MessageCircle size={14} className="text-neon-cyan" /> Comments
              </h2>
              {comments.length > 0 ? (
                <div className="space-y-2">
                  {comments.map(comment => (
                    <div key={comment.id} className="bg-surface border border-border rounded-lg px-4 py-3 flex items-start gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-sm font-medium text-primary">{comment.display_name}</span>
                          <span className="text-xs text-faint">{parseServerDate(comment.created_at)?.toLocaleDateString() ?? ''}</span>
                        </div>
                        <p className="text-sm text-muted">{comment.body}</p>
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        {/* v2.86.0 — admins (super_admin, or room_admin of
                            this room) can moderate any comment, not just their own. */}
                        {(isOwnComment(comment) || canModerateComments) && (
                          <button onClick={() => handleDeleteComment(comment.id)} className="text-faint hover:text-neon-coral transition-colors">
                            <Trash2 size={14} />
                          </button>
                        )}
                        {!!viewerClaims?.discordId && !isOwnComment(comment) && !canModerateComments && (
                          <button onClick={() => setFlagTarget(comment)} title="Report this comment" className="text-faint hover:text-neon-magenta transition-colors">
                            <Flag size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-muted text-sm text-center py-8">No comments yet. Be the first!</p>
              )}
            </div>
          </>
        )}

        {flagTarget && (
          <ReportContentModal
            title={flagTarget.type === 'tip' ? 'Report this tip' : 'Report this comment'}
            targetLabel={`"${flagTarget.body}" — ${flagTarget.display_name}`}
            endpoint={`/global/comments/${flagTarget.id}/report`}
            onClose={() => setFlagTarget(null)}
          />
        )}

        {/* S23.6 — room-scoped score report. Points at the room route (not
            GlobalGameDetail's window.prompt), so the report lands in the
            super-admin Reports queue tagged with this room. */}
        {scoreFlagTarget && roomId && (
          <ReportContentModal
            title="Report this score"
            targetLabel={`${scoreFlagTarget.score.toLocaleString()} — ${scoreFlagTarget.display_name || scoreFlagTarget.iscored_username}`}
            endpoint={`/rooms/${roomId}/score-history/${scoreFlagTarget.id}/report`}
            onClose={() => setScoreFlagTarget(null)}
          />
        )}

        {/* v2.147.0 — per-score share. Opened by a row's Share icon or by the
            `?score=<id>` deep link effect above. */}
        {photoModal && (
          <ScorePhotoModal
            playerName={photoModal.playerName}
            score={photoModal.score}
            photoUrl={photoModal.photoUrl}
            sharePath={photoModal.sharePath}
            onClose={() => setPhotoModal(null)}
          />
        )}

        {activeTab === 'player-stats' && (
          <div className="space-y-6">
            {/* Top Players */}
            {gamePlayerRankings.length > 0 && (
              <div className="bg-surface border border-border rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-border/50">
                  <h3 className="font-display font-bold text-sm text-primary">Top Players</h3>
                </div>
                <div className="divide-y divide-border/20">
                  {gamePlayerRankings.map(p => (
                    <button
                      key={p.iscored_username}
                      onClick={() => lookupPlayer(p.iscored_username)}
                      className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-raised/50 transition-colors cursor-pointer text-left"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className={`font-display font-bold text-sm w-6 text-center flex-shrink-0 ${
                          p.rank === 1 ? 'text-neon-amber' :
                          p.rank === 2 ? 'text-neon-cyan' :
                          p.rank === 3 ? 'text-neon-green' :
                          'text-faint'
                        }`}>
                          {p.rank}
                        </span>
                        <span className={`text-sm truncate ${playerName === p.iscored_username && playerStats ? 'text-neon-cyan font-medium' : 'text-primary'}`}>
                          {p.display_name || p.iscored_username}
                        </span>
                      </div>
                      <span className={`font-display font-bold text-sm flex-shrink-0 ${
                        p.rank === 1 ? 'text-neon-amber' : 'text-primary'
                      }`}>
                        {p.best_score.toLocaleString()}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Player Lookup */}
            <div className="bg-surface border border-border rounded-lg p-5">
              <h3 className="font-display font-bold text-sm text-primary mb-3">Player Lookup</h3>
              <form onSubmit={e => { e.preventDefault(); lookupPlayer(); }} className="flex gap-2 mb-4">
                <div className="relative flex-1">
                  <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
                  <input
                    type="text"
                    placeholder="Enter a player name..."
                    value={playerName}
                    onChange={e => setPlayerName(e.target.value)}
                    className="w-full bg-raised border border-border rounded-lg pl-9 pr-3 py-2 text-sm text-primary placeholder:text-faint focus:outline-none focus:border-neon-cyan/50"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!playerName.trim() || playerLoading}
                  className="px-4 py-2 bg-neon-cyan/15 border border-neon-cyan/40 text-neon-cyan rounded-lg text-sm font-medium hover:bg-neon-cyan/25 transition-colors disabled:opacity-40 cursor-pointer"
                >
                  {playerLoading ? 'Loading...' : 'Look Up'}
                </button>
              </form>

              {playerError && (
                <p className="text-neon-coral text-sm">{playerError}</p>
              )}

              {playerStats && (
                <div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
                    <MiniStat icon={<Target size={14} />} label="Times Played" value={playerStats.times_played.toString()} />
                    <MiniStat icon={<Medal size={14} />} label="Avg Rank" value={`#${playerStats.avg_rank}`} />
                    <MiniStat icon={<Trophy size={14} />} label="Wins" value={playerStats.wins.toString()} />
                    <MiniStat icon={<TrendingUp size={14} />} label="Personal Best" value={playerStats.best_score.toLocaleString()} />
                  </div>

                  {/* Score trend chart */}
                  {playerStats.trend.length >= 2 && (
                    <div className="pt-3 border-t border-border/30 mb-4">
                      <span className="text-faint text-[10px] uppercase tracking-wider block mb-2">Score Trend</span>
                      <div className="bg-raised/50 rounded-lg p-3">
                        <Sparkline data={playerStats.trend.map(t => t.score)} width={400} height={80} />
                      </div>
                      <div className="flex justify-between text-[10px] text-faint mt-1 px-1">
                        <span>{playerStats.trend[0]?.date ? new Date(playerStats.trend[0].date).toLocaleDateString() : ''}</span>
                        <span>{playerStats.trend[playerStats.trend.length - 1]?.date ? new Date(playerStats.trend[playerStats.trend.length - 1].date).toLocaleDateString() : ''}</span>
                      </div>
                    </div>
                  )}

                  {/* Score history with dates */}
                  {playerScoreHistory.length > 0 && (
                    <div className="pt-3 border-t border-border/30">
                      <h3 className="text-faint text-[10px] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                        <History size={12} /> Score History
                      </h3>
                      <div className="space-y-1">
                        {playerScoreHistory.map(h => (
                          <div key={h.id} className="flex items-center justify-between text-sm">
                            <div className="flex items-center gap-2">
                              <span className="font-display font-bold text-primary">{h.score.toLocaleString()}</span>
                              <SourceChip source={h.source} />
                            </div>
                            <span className="text-faint text-xs">{parseServerDate(h.created_at)?.toLocaleDateString() ?? ''}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Show trend data as history fallback when score_history is empty */}
                  {playerScoreHistory.length === 0 && playerStats.trend.length > 0 && (
                    <div className="pt-3 border-t border-border/30">
                      <h3 className="text-faint text-[10px] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                        <History size={12} /> Tournament History
                      </h3>
                      <div className="space-y-1">
                        {playerStats.trend.map((t, i) => (
                          <div key={i} className="flex items-center justify-between text-sm">
                            <div className="flex items-center gap-2">
                              <span className="font-display font-bold text-primary">{t.score.toLocaleString()}</span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-neon-cyan/10 text-neon-cyan">#{t.rank}</span>
                            </div>
                            <span className="text-faint text-xs">{t.date ? new Date(t.date).toLocaleDateString() : '--'}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!playerStats && !playerError && !playerLoading && (
                <p className="text-muted text-sm text-center py-4">
                  {gamePlayerRankings.length > 0
                    ? 'Click a player above or search by name to view their stats.'
                    : 'Enter a player name to look up their stats for this game.'}
                </p>
              )}
            </div>
          </div>
        )}

        {/* About this game — catalogue metadata (Table Authors, Downloads,
            Tutorials, References). Sits below tab content on every tab;
            hidden entirely when the room game has no catalogue mapping or
            the fetch failed. Mirrors GlobalGameDetail's block rendering,
            restyled to match this page's existing section conventions. */}
        {catalogueGame && (
          catalogueGame.manufacturer ||
          catalogueGame.year ||
          catalogueGame.themes.length > 0 ||
          catalogueGame.designers.length > 0 ||
          catalogueGame.table_authors.length > 0 ||
          catalogueGame.table_download_urls.length > 0 ||
          catalogueGame.tutorial_urls.length > 0 ||
          catalogueGame.rules_urls.length > 0 ||
          catalogueGame.ipdb_url
        ) && (
          <div className="mt-8 pt-8 border-t border-border">
            <h2 className="font-display text-sm text-muted uppercase tracking-wider mb-3">About This Game</h2>

            <div className="bg-surface border border-border rounded-lg p-5 mb-4">
              <p className="text-sm text-muted">
                {[
                  catalogueGame.manufacturer,
                  catalogueGame.year ? String(catalogueGame.year) : null,
                  catalogueGame.type ? catalogueGame.type.charAt(0).toUpperCase() + catalogueGame.type.slice(1) : null,
                ].filter(Boolean).join(' · ')}
              </p>
              {catalogueGame.themes.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-3">
                  {catalogueGame.themes.map(t => (
                    <span key={t} className="px-2 py-0.5 text-xs rounded bg-raised border border-border text-muted">
                      {t}
                    </span>
                  ))}
                </div>
              )}
              {catalogueGame.designers.length > 0 && (
                <p className="text-xs text-faint mt-3">
                  <span className="uppercase tracking-wider">Designers:</span> {catalogueGame.designers.join(', ')}
                </p>
              )}
            </div>

            {catalogueGame.table_authors.length > 0 && (
              <div className="bg-surface border border-border rounded-lg p-4 mb-4">
                <div className="text-faint text-[10px] uppercase tracking-wider mb-2">Table Authors</div>
                <div className="text-sm text-primary">{catalogueGame.table_authors.join(', ')}</div>
              </div>
            )}

            {catalogueGame.table_download_urls.length > 0 && (
              <div className="mb-4">
                <h3 className="text-faint text-[10px] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                  <Download size={12} /> Downloads
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {catalogueGame.table_download_urls.map((dl, i) => (
                    <a
                      key={i}
                      href={dl.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-border bg-surface hover:border-neon-cyan text-sm text-primary no-underline transition-colors"
                    >
                      <span className="truncate">
                        {dl.format || 'Download'}
                        {dl.version ? ` · v${dl.version}` : ''}
                      </span>
                      <ExternalLink size={12} className="flex-shrink-0 text-faint" />
                    </a>
                  ))}
                </div>
              </div>
            )}

            {catalogueGame.tutorial_urls.length > 0 && (
              <div className="mb-4">
                <h3 className="text-faint text-[10px] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                  <Play size={12} /> Tutorials
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {catalogueGame.tutorial_urls.map((t, i) => {
                    const href = t.youtubeId ? `https://www.youtube.com/watch?v=${t.youtubeId}` : t.url;
                    if (!href) return null;
                    return (
                      <a
                        key={i}
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-2 px-3 py-2 rounded-lg border border-border bg-surface hover:border-neon-cyan text-sm text-primary no-underline transition-colors"
                      >
                        <Play size={14} className="text-faint flex-shrink-0" />
                        <span className="truncate">{t.title || href}</span>
                      </a>
                    );
                  })}
                </div>
              </div>
            )}

            {(catalogueGame.rules_urls.length > 0 || catalogueGame.ipdb_url) && (
              <div className="mb-4">
                <h3 className="text-faint text-[10px] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                  <BookOpen size={12} /> References
                </h3>
                <div className="flex flex-col gap-1.5">
                  {catalogueGame.ipdb_url && (
                    <a
                      href={catalogueGame.ipdb_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-1 text-sm text-neon-cyan hover:underline w-fit"
                    >
                      <ExternalLink size={12} /> IPDB
                    </a>
                  )}
                  {catalogueGame.rules_urls.map((r, i) => (
                    <a
                      key={i}
                      href={r.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-1 text-sm text-neon-cyan hover:underline w-fit"
                    >
                      <ExternalLink size={12} /> {r.version ? `Rules v${r.version}` : 'Rules sheet'}
                    </a>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* v2.25.0 report-a-problem — gated on the catalogue mapping (reports
            file against the global entry). Discord login handled in-modal. */}
        {leaderboard?.globalGameId && (
          <div className="mt-6 text-right">
            <button
              onClick={() => setReportOpen(true)}
              className="inline-flex items-center gap-1.5 text-xs text-faint hover:text-muted transition-colors cursor-pointer"
            >
              <Flag size={12} /> Report a problem with this game's info
            </button>
          </div>
        )}
      </main>

      {pendingDeleteEntry && (
        <ConfirmModal
          title="Delete score"
          message={deleteConfirmText(`Delete this score (${pendingDeleteEntry.score.toLocaleString()})?`, pendingDeleteEntry)}
          confirmLabel="Delete"
          onConfirm={() => {
            const entry = pendingDeleteEntry;
            setPendingDeleteEntry(null);
            performDeleteScoreHistory(entry);
          }}
          onCancel={() => setPendingDeleteEntry(null)}
        />
      )}

      {/* v2.108.0 (F5) — confirm for the CURRENT LEADERBOARD row delete. */}
      {pendingDeleteRanked && (
        <ConfirmModal
          title="Delete score"
          message={deleteConfirmText(`Delete this score (${pendingDeleteRanked.score.toLocaleString()})?`, pendingDeleteRanked)}
          confirmLabel="Delete"
          onConfirm={() => {
            const entry = pendingDeleteRanked;
            setPendingDeleteRanked(null);
            performDeleteRankedEntry(entry);
          }}
          onCancel={() => setPendingDeleteRanked(null)}
        />
      )}

      {pendingCorrect && (
        <CorrectScoreModal
          playerLabel={pendingCorrect.label}
          currentScore={pendingCorrect.score}
          onCancel={() => setPendingCorrect(null)}
          onConfirm={async (newScore) => {
            const { historyId } = pendingCorrect;
            setPendingCorrect(null);
            await handleCorrectScore(historyId, newScore);
          }}
        />
      )}

      {reportOpen && leaderboard?.globalGameId && (
        <ReportProblemModal
          globalGameId={leaderboard.globalGameId}
          gameName={stats?.gameName || name || ''}
          playerToken={playerToken}
          onClose={() => setReportOpen(false)}
        />
      )}

      {/* v2.0.1: Community Submit flow now uses unified SubmissionSheet
          (photo support + anon-claim prompt + login gate + OAuth draft). */}
      {submissionOpen && roomId && name && (
        <SubmissionSheet
          target={{
            kind: 'tournament',
            roomId,
            gameName: name,
            gameStatus: leaderboard?.gameStatus,
            requirePhoto,
            gameId: leaderboard?.gameId,
          }}
          roomSlug={slug}
          discordEnabled={discordEnabled}
          onClose={() => setSubmissionOpen(false)}
          onSubmitted={() => {
            setSubmissionOpen(false);
            if (roomId && name) loadCommunityData(roomId, name);
          }}
        />
      )}
    </div>
  );
}

/** v2.1.0 — one row in the expanded score-history view. Keeps the visual
    consistent between "This tournament" + "All time" groupings. Trash icon
    appears when `canDelete` is true (admin viewing any row, or player viewing
    their own row); kept hover-only to avoid visual noise on the common case.

    S23.6/S23.7 add two more hover-only controls beside it: a flag (report this
    score — any logged-in viewer) and a verify toggle (admins only). The
    verified checkmark itself is always visible, not hover-gated: it's the
    signal, not an action.

    v2.147.0 adds a share icon, always available (every row is shareable, not
    just admin/owner rows) — it opens the ScorePhotoModal for this exact row
    rather than performing the share itself; the modal's own Share button does
    the copy/native-share. */
function ScoreHistoryRow({ h, canDelete, onDelete, witness, quit, midnight, signed, canCorrect, onCorrect, canVerify, onToggleVerified, canReport, onReport, onShare }: {
  h: ScoreHistoryEntry;
  canDelete: boolean;
  onDelete: () => void;
  /** v2.190.0 (W22) — this score's witness verdict when it belongs to an event round. */
  witness?: WitnessVerdict | null;
  /** v2.191.0 (W53) - the quit badge (same map as the ranked rows). Neutral; it still counts. */
  quit?: QuitLabelSpec | null;
  /** W123 - the midnight badge (same map as the ranked rows). It still counts. */
  midnight?: MidnightLabelSpec | null;
  /** W72 - the launcher-signed badge (same map as the ranked rows). Additive. */
  signed?: SignedLabelSpec | null;
  canCorrect?: boolean;
  onCorrect?: () => void;
  canVerify?: boolean;
  onToggleVerified?: () => void;
  canReport?: boolean;
  onReport?: () => void;
  onShare?: () => void;
}) {
  const isVerified = !!h.verified_at;
  return (
    /* Left cell WRAPS (score, then chip/verified/proof flowing under it on a
       narrow screen); right cell (date + actions) is flex-shrink-0. Pre-fix
       both were non-shrinking content in a justify-between row with no
       overflow clip, so on a phone the date and icons drew over the chip and
       the "proof" link (owner screenshot, 2026-09-06). */
    <div className="flex items-start sm:items-center justify-between gap-2 text-sm group">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        <span className="text-muted flex-shrink-0 whitespace-nowrap tabular-nums" title={scoreTitle(h.score)}>
          {formatScore(h.score)}
        </span>
        <SourceChip source={h.source} />
        <WitnessBadge witness={witness} />
        <QuitChip quit={quit ?? null} />
        <MidnightChip midnight={midnight ?? null} />
        <SignedChip signed={signed ?? null} />
        {isVerified && (
          <span
            className="inline-flex items-center text-neon-green"
            title={`Verified by an admin${h.verified_at ? ` on ${parseServerDate(h.verified_at)?.toLocaleDateString() ?? ''}` : ''}`}
            aria-label="Verified score"
          >
            <BadgeCheck size={13} />
          </span>
        )}
        {h.photo_url && (
          <a href={h.photo_url} target="_blank" rel="noopener noreferrer" className="text-[10px] text-neon-cyan/70 hover:text-neon-cyan no-underline" title="View proof">
            proof
          </a>
        )}
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">
        <span className="text-faint text-xs whitespace-nowrap">{parseServerDate(h.created_at)?.toLocaleDateString() ?? ''}</span>
        {onShare && (
          <button
            type="button"
            onClick={onShare}
            className="p-4 -m-2 opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 text-muted/60 hover:text-neon-cyan transition-all cursor-pointer"
            title="Share this score"
            aria-label="Share this score"
          >
            <Share2 size={12} />
          </button>
        )}
        {canReport && onReport && (
          <button
            type="button"
            onClick={onReport}
            className="p-4 -m-2 opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 text-muted/60 hover:text-neon-amber transition-all cursor-pointer"
            title="Report this score"
            aria-label="Report this score"
          >
            <Flag size={12} />
          </button>
        )}
        {canVerify && onToggleVerified && (
          <button
            type="button"
            onClick={onToggleVerified}
            className={`p-4 -m-2 opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-all cursor-pointer ${
              isVerified ? 'text-neon-green hover:text-neon-green/70' : 'text-muted/60 hover:text-neon-green'
            }`}
            title={isVerified ? 'Remove verification' : 'Verify this score'}
            aria-label={isVerified ? 'Remove verification' : 'Verify this score'}
          >
            <BadgeCheck size={12} />
          </button>
        )}
        {/* Correction sits BEFORE delete: on a mistyped score it is almost
            always the right action, and putting it after the trash invites
            the destructive one to be reached first. */}
        {canCorrect && onCorrect && (
          <button
            type="button"
            onClick={onCorrect}
            className="p-4 -m-2 opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 text-muted/60 hover:text-neon-cyan transition-all cursor-pointer"
            title="Correct this score"
            aria-label="Correct this score"
          >
            <Pencil size={12} />
          </button>
        )}
        {canDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="p-4 -m-2 opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 text-red-400/60 hover:text-red-400 transition-all cursor-pointer"
            title="Delete this score"
            aria-label="Delete this score"
          >
            <Trash2 size={12} />
          </button>
        )}
      </div>
    </div>
  );
}

function StatCard({ label, value, color }: { label: string; value: string; color: string }) {
  // Auto-shrink font for long values to fit within card width. A grouped number
  // has no break opportunity (browsers don't wrap at commas), so the ramp is the
  // only thing standing between a 12-digit all-time high and a clipped card at
  // 390px, where this grid is 2-up — hence the extra `text-xs` step.
  const fontSize = value.length > 13 ? 'text-xs' : value.length > 10 ? 'text-base' : value.length > 7 ? 'text-xl' : 'text-2xl';
  return (
    <div className="bg-surface border border-border rounded-lg p-4 text-center">
      <p className="text-faint text-xs uppercase tracking-wider mb-1">{label}</p>
      <p className={`font-display font-bold ${fontSize} ${color} whitespace-nowrap tabular-nums`}>{value}</p>
    </div>
  );
}

function MiniStat({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  // Same length-aware ramp as StatCard — a Personal Best can be 12+ digits and
  // these sit in a 4-column grid on phones.
  const fontSize = value.length > 13 ? 'text-[11px]' : value.length > 10 ? 'text-xs' : value.length > 7 ? 'text-sm' : 'text-lg';
  return (
    <div className="bg-raised border border-border/50 rounded-lg p-3 text-center">
      <div className="flex items-center justify-center gap-1 text-faint mb-1">
        {icon}
        <span className="text-[10px] uppercase tracking-wider">{label}</span>
      </div>
      <p className={`font-display font-bold ${fontSize} text-primary whitespace-nowrap tabular-nums`}>{value}</p>
    </div>
  );
}
