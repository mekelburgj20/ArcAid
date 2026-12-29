import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { CheckCircle, Crosshair, PauseCircle, Search } from 'lucide-react';
import MysteryAward from '../components/MysteryAward';
import PickGameModal from '../components/PickGameModal';
import LoginButtons from '../components/LoginButtons';
import GameQuickView from '../components/GameQuickView';
import { MysteryAwardIcon } from '../assets/icons/ThemedIcons';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { usePickAwardEnabled } from '../hooks/usePickAwardEnabled';
import { useToast } from '../components/Toast';
import { getPortalPatiently } from '../lib/portal';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import LoadFailedNotice from '../components/LoadFailedNotice';
import { getPlatformDisplay, normalizePlatformList } from '../lib/platforms';
import {
  UNKNOWN,
  enginesFromLegacyPlatforms,
  getEngineShortLabel,
  getLegacyPlatformLabel,
  isCanonicalEngine,
} from '../lib/scoreProvenance';
import { compareByRank } from '../lib/searchRank';
import { compareByRating } from '../lib/ratingSort';
import { roomFetch } from '../lib/roomFetch';
import RoomNoticeSlot from '../components/RoomNoticeSlot';
import { SkeletonRows } from '../components/parts/Skeleton';
import EmptyState from '../components/parts/EmptyState';
import Button from '../components/parts/Button';
import TournamentRail from '../components/picks/TournamentRail';
import { buildRailItems, rotationText } from '../components/picks/railItems';
import QueueList from '../components/picks/QueueList';
import CooldownPickDialog from '../components/picks/CooldownPickDialog';
import IfIWinPanel from '../components/picks/IfIWinPanel';
import { PickGameCard, PickGameRow } from '../components/picks/PickGameRow';
import { pickTimeSpan } from '../components/picks/pickTime';
import TableChooser from '../components/picks/TableChooser';
import { useHoverPreview } from '../components/picks/useHoverPreview';
import { useDepsChanged } from '../hooks/useDepsChanged';
import {
  makerLine, ownersLine, ratingLine, statusLine, tableLine, typeLine, useGameInfo, type VpsTable,
} from '../components/picks/gameInfo';
import { isWaiting, type DispositionKind, type GameAvailabilityEntry, type PendingPick, type QueuedGame } from '../components/picks/types';
import '../components/picks/picks.css';

/**
 * The Picks page, Redesign B (A51.3, v2.308.0): you always pick inside ONE
 * tournament. The tournament rail (a swipeable strip on phones) is the page's
 * one tournament switch and keeps `?t=` in the URL; beside it the selected
 * tournament's header ("Picking for", the Mystery Award, your turn), its game
 * list, and My queue with "If I win here" under it. A room with one tournament
 * has no rail. The Pick window picks for the selected tournament only.
 */

/**
 * The engine ids a game denotes, over catalogue platforms ∪ room tags.
 *
 * Canonical engine ids pass through untouched (ADR 0016 hazard H-B: running
 * `fx` through the LEGACY alias table would re-legacy it to `pinball_fx`);
 * anything else folds through the legacy map. Tokens that denote no engine —
 * device-only ids like `atgames`, and room-invented tags — contribute nothing,
 * which is correct for a filter that is explicitly on the ENGINE axis.
 */
function engineIdsFor(g: GameAvailabilityEntry): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(g.platforms ?? []), ...(g.room_tags ?? [])]) {
    const token = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!token) continue;
    const engines = isCanonicalEngine(token) ? [token] : enginesFromLegacyPlatforms([token]);
    for (const e of engines) {
      if (!e || e === UNKNOWN || seen.has(e)) continue;
      seen.add(e);
      out.push(e);
    }
  }
  return out;
}

/**
 * The chip labels a row renders — so search matches what the eye sees.
 *
 * Tags contribute BOTH spellings: the short form the uniform-style chip
 * actually renders (`getLegacyPlatformLabel`) and the long catalogue name
 * (`getPlatformDisplay`), so a player typing either "VPX" or "Visual Pinball X"
 * lands on the same rows. For an unrecognised free-form tag the two agree.
 */
function chipLabelsFor(g: GameAvailabilityEntry): string[] {
  return [
    ...normalizePlatformList(g.platforms ?? []).map(p => getLegacyPlatformLabel(p)),
    ...(g.room_tags ?? []).filter(Boolean).flatMap(t => [getLegacyPlatformLabel(t), getPlatformDisplay(t)]),
  ];
}

/** A51.2: one row per catalogue game, so a shared name is not a key. */
const gameKey = (g: GameAvailabilityEntry) => g.global_game_id ?? g.name;

/**
 * A51.4: Pick presses that wait on a game's tables. `next()` numbers a press;
 * `isLatest(n)` says no later press, pick window, pop-up or tournament switch
 * (`cancel()`) has come in since.
 */
function usePickRequests() {
  const seq = useRef(0);
  return useMemo(() => ({
    next: () => ++seq.current,
    isLatest: (n: number) => n === seq.current,
    cancel: () => { seq.current++; },
  }), []);
}

interface TournamentOption {
  id: string;
  name: string;
  type: string;
  mode?: string;
  /** Pick by poll (ADR 0026): the weekly poll is the only queue writer. A raw row, so 0/1. */
  poll_picks?: number | boolean;
  /** 0 on a paused rotation (a pause, never "closed"). A raw row, so 0/1. */
  is_active?: number | boolean;
}

interface AvailabilityData {
  tournament: { id: string; name: string; type: string; mode: string };
  eligibilityDays: number;
  games: GameAvailabilityEntry[];
}

interface PickStatusData {
  pendingPicks: PendingPick[];
  queuedGames: QueuedGame[];
  /** Server-owned queue cap (PICK_QUEUE_MAX). */
  queueMax?: number;
  tournaments: Array<{
    id: string; name: string; type: string; mode: string; max_active_games: number; platform_rules: string;
    /** Next maintenance-cron fire (ISO), or null for a no-cron cadence (Live
     *  Events) or a malformed one. The rail's and header's "Next rotation". */
    nextRotationAt?: string | null;
    /** Pick by poll: the weekly poll is the only queue writer. */
    poll_picks?: boolean;
    /** Pick by poll: how it is picked and what is next, in the server's words (same as /view-queue). */
    poll_status_line?: string | null;
    /** A6: players may ask an admin to allow a game in cooldown once. */
    cooldown_overrides_enabled?: boolean;
  }>;
}

/**
 * v2.77.0 — the Picks page reads the SAME endpoint the nav badge reads, so
 * every state the badge counts has something to look at here: a pending pick
 * is the rail's "Your turn to pick", an empty queue its "Nothing queued", an
 * ineligible head-of-queue the amber "Next pick on cooldown" and the row's
 * amber line.
 */
interface PickAlertsData {
  pendingPickCount: number;
  emptyQueue: Array<{ tournamentId: string; tournamentName: string }>;
  ineligible: Array<{ tournamentId: string; tournamentName: string; gameId: string; gameName: string; reason: 'cooldown' }>;
  count: number;
  urgent: boolean;
}

/**
 * v2.2.10: URL param is a human-readable slug derived from the tournament
 * name (e.g. "Daily Grind" → "daily_grind"), not the UUID. The raw id is
 * still used internally for API calls. Back-compat: a UUID in the URL (from
 * bookmarks etc.) still selects its tournament.
 */
function tournamentSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

type FilterKind = 'all' | 'available' | 'cooldown' | 'owned';

export default function Picks() {
  const { slug } = useParams<{ slug: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  /** Every tournament in the room, paused ones included; the rail is `tournaments` below. */
  const [allTournaments, setAllTournaments] = useState<TournamentOption[]>([]);
  /** Paused tournaments the viewer emptied this visit: they stay put instead of vanishing under them. */
  const [keptPausedIds, setKeptPausedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [roomName, setRoomName] = useState<string>('');
  const [roomLogoUrl, setRoomLogoUrl] = useState<string>('');
  const [filter, setFilter] = useState<FilterKind>('all');
  const [search, setSearch] = useState('');
  // A14.1: list order. 'default' keeps the server order (search relevance while searching).
  const [sortMode, setSortMode] = useState<'default' | 'rating'>('default');
  /** Engine-axis pill filter. `'all'` = no engine restriction. */
  const [engineFilter, setEngineFilter] = useState<string>('all');
  const [showPicker, setShowPicker] = useState(false);
  /**
   * Quick-view popup subject. The name stays a real <Link> (`PickGameName`)
   * and only a plain left-click opens this instead, so closing it leaves the
   * scroll position and every active filter exactly as they were.
   */
  const [quickView, setQuickView] = useState<GameAvailabilityEntry | null>(null);
  /**
   * A51.4: each game's catalogue facts and VPS tables, fetched the first time
   * its hover card, pop-up, Pick or queue row needs them and kept per game.
   */
  const { ensure: ensureInfo, loadTables, view: infoView } = useGameInfo();
  /** The desktop list's one hover card. */
  const hover = useHoverPreview();
  /** The phone card whose picture was tapped: its preview is open inside it. */
  const [tapKey, setTapKey] = useState<string | null>(null);
  /** A6: the game in cooldown being queued to wait. */
  const [waitTarget, setWaitTarget] = useState<{
    tournamentId: string; gameName: string; label: string | null; globalGameId: string | null; table: VpsTable | null; daysLeft: number;
  } | null>(null);
  /** The table chooser, for a game with two or more VPS tables. */
  const [chooser, setChooser] = useState<{ game: GameAvailabilityEntry; tables: VpsTable[]; initialTableId: string | null } | null>(null);

  const { discordUser, playerToken, loginWithDiscord, loginWithGoogle } = useViewerAuth();
  const { toast } = useToast();
  const [pickStatus, setPickStatus] = useState<PickStatusData | null>(null);
  const [pickTarget, setPickTarget] = useState<string | null>(null);
  // A51.2: the catalogue game the Pick button was on (names are not unique).
  const [pickTargetId, setPickTargetId] = useState<string | null>(null);
  // A51.4: the one VPS table a one-table game's pick names ("Pick this table").
  const [pickTable, setPickTable] = useState<VpsTable | null>(null);
  // A51.4: a Pick press waiting on its game's tables. Only the latest press
  // may open anything; its button shows that it is working.
  const pickRequests = usePickRequests();
  const [pendingPick, setPendingPick] = useState<{ seq: number; key: string; tournamentId: string | null } | null>(null);
  // F4: the queue row a fresh pick landed in wears "Just added" for a moment.
  const [highlightRowId, setHighlightRowId] = useState<string | null>(null);
  // The confirmation line in the header, for the tournament it was said about.
  const [notice, setNotice] = useState<{ tournamentId: string; text: string } | null>(null);
  // My queue is a one-line bar under 1180 px: folded until opened (or a pick lands).
  const [queueOpen, setQueueOpen] = useState(false);
  // The selected tournament's next-win choice, for the rail's "If you win" line.
  const [dispositionInfo, setDispositionInfo] = useState<{ tournamentId: string; kind: DispositionKind } | null>(null);
  // Pick-award gate (plan §5) — when false the whole pick + Mystery Award flow is disabled room-wide.
  // Sprint 9: this page is the Picks surface; when the gate is off the page should not exist.
  const { loading: pickAwardLoading, enabled: pickAwardEnabled } = usePickAwardEnabled(slug);

  // Resolve room. S18 — reads the already-cached portal (PublicLayout resolved
  // it for the same slug) via getPortal instead of fetching the full rooms list.
  useEffect(() => {
    if (!slug) return;
    // G32: waits out a lookup that fails for now; only a definite "no such
    // room" ends the loading state.
    const leaving = new AbortController();
    getPortalPatiently(slug, { signal: leaving.signal })
      .then(portal => {
        setRoomId(portal.roomId);
        setRoomName(portal.name);
        if (portal.logo_url) setRoomLogoUrl(portal.logo_url);
      })
      .catch(() => {})
      .finally(() => { if (!leaving.signal.aborted) setLoading(false); });
    return () => leaving.abort();
  }, [slug]);

  // Load tournaments for this room (G32: tries again by itself on a failure
  // for now; the page says so instead of reading as "nothing to pick").
  const { load: loadTournaments, phase: tournamentsPhase } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/tournaments`),
    async res => {
      const ts = await res.json();
      if (!Array.isArray(ts)) throw new Error('unexpected tournaments body');
      setAllTournaments(ts as TournamentOption[]);
    },
    roomId,
  );
  useEffect(() => {
    if (!roomId) return;
    loadTournaments();
  }, [roomId, loadTournaments]);

  // Load pick status when a player is logged in (G32: quiet retry).
  const { load: loadPickStatus, phase: pickStatusPhase } = useRetryingLoad(
    () => fetch(`/api/rooms/${roomId}/pick-status`, {
      headers: { Authorization: `Bearer ${playerToken}` },
    }),
    async res => {
      const body = await res.json();
      if (body) setPickStatus(body);
    },
    `${roomId}|${playerToken}`,
  );
  const fetchPickStatus = useCallback(() => {
    if (!roomId || !playerToken) return;
    loadPickStatus();
  }, [roomId, playerToken, loadPickStatus]);

  useEffect(() => { fetchPickStatus(); }, [fetchPickStatus]);

  /**
   * The rail's tournaments: every running one, plus a PAUSED one the viewer
   * still has games queued in (`is_active = 0` is a pause, never "closed";
   * the queue there stays theirs to remove and reorder). A paused tournament
   * with nothing of theirs queued stays out.
   */
  const tournaments = useMemo(() => {
    const queuedIn = new Set((pickStatus?.queuedGames ?? []).map(g => g.tournament_id));
    return allTournaments.filter(t => t.is_active || queuedIn.has(t.id) || keptPausedIds.has(t.id));
  }, [allTournaments, pickStatus, keptPausedIds]);
  const pausedIds = useMemo(
    () => new Set(tournaments.filter(t => !t.is_active).map(t => t.id)),
    [tournaments],
  );

  /**
   * The selected tournament comes from `?t=` (a name slug, or a UUID from an
   * old bookmark). With none (or one that names no running tournament) the
   * page opens on the first tournament where it is the viewer's turn, else
   * the room's first; a signed-in viewer's default waits for /pick-status so
   * the page does not open on one tournament and jump to another. Once
   * chosen, the default is written into `?t=`, which then holds it still.
   */
  const urlTournament = searchParams.get('t');
  const urlTournamentId = useMemo(() => {
    if (!urlTournament) return null;
    if (isUuid(urlTournament)) {
      return tournaments.length === 0 || tournaments.some(t => t.id === urlTournament) ? urlTournament : null;
    }
    return tournaments.find(t => tournamentSlug(t.name) === urlTournament.toLowerCase())?.id ?? null;
  }, [urlTournament, tournaments]);
  const waitingForTurns = !!playerToken && !pickStatus && pickStatusPhase === 'loading';
  const defaultTournamentId = useMemo(() => {
    if (tournaments.length === 0 || waitingForTurns) return null;
    const turn = tournaments.find(t => pickStatus?.pendingPicks.some(p => p.tournament_id === t.id));
    return (turn ?? tournaments.find(t => t.is_active) ?? tournaments[0]!).id;
  }, [tournaments, waitingForTurns, pickStatus]);
  const selectedTournamentId = urlTournamentId ?? defaultTournamentId;

  useEffect(() => {
    if (!selectedTournamentId) return;
    const t = tournaments.find(x => x.id === selectedTournamentId);
    const want = t ? tournamentSlug(t.name) : selectedTournamentId;
    if (urlTournament !== want) setSearchParams({ t: want }, { replace: true });
  }, [selectedTournamentId, tournaments, urlTournament, setSearchParams]);

  /** The rail: the page's one tournament switch. A new history entry, so Back returns. */
  const selectTournament = (id: string) => {
    if (id === selectedTournamentId) return;
    const t = tournaments.find(x => x.id === id);
    setSearchParams({ t: t ? tournamentSlug(t.name) : id });
  };

  // Load availability data (G32: only an ok answer with a games list is
  // stored, with the tournament it belongs to, so a different tournament
  // never draws the previous one's games).
  const libraryKey = `${roomId}|${selectedTournamentId}`;
  const [library, setLibrary] = useState<{ key: string; data: AvailabilityData } | null>(null);
  const { load: loadLibrary, phase: libraryPhase } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/game-availability/${selectedTournamentId}`),
    async res => {
      const body = await res.json();
      if (!body || !Array.isArray(body.games)) throw new Error('unexpected game-availability body');
      setLibrary({ key: libraryKey, data: body as AvailabilityData });
    },
    libraryKey,
  );
  const data = library?.key === libraryKey ? library.data : null;
  useEffect(() => {
    if (!roomId || !selectedTournamentId) return;
    loadLibrary();
  }, [roomId, selectedTournamentId, loadLibrary]);

  // C2 - the viewer's inventory (My Tables), fetched once per login. null =
  // not loaded / not logged in; the "I own" chip only renders once it is a Set.
  // Keyed by the token it was fetched with, so a logout (or a different
  // login) never shows the previous viewer's inventory.
  const [ownedFor, setOwnedFor] = useState<{ token: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (!playerToken) return;
    let cancelled = false;
    fetch('/api/me/tables', { headers: { Authorization: `Bearer ${playerToken}` } })
      .then(r => (r.ok ? r.json() : null))
      .then((body: { tables?: Array<{ global_game_id: string }> } | null) => {
        if (cancelled) return;
        const tables = Array.isArray(body?.tables) ? body!.tables : [];
        setOwnedFor({ token: playerToken, ids: new Set(tables.map(t => t.global_game_id)) });
      })
      .catch(() => { if (!cancelled) setOwnedFor({ token: playerToken, ids: new Set() }); });
    return () => { cancelled = true; };
  }, [playerToken]);
  const ownedIds = playerToken && ownedFor?.token === playerToken ? ownedFor.ids : null;
  const isOwned = useCallback(
    (g: GameAvailabilityEntry) => !!(ownedIds && g.global_game_id && ownedIds.has(g.global_game_id)),
    [ownedIds],
  );

  // Same probe the nav badge runs (see PickAlertsData above). Silent on
  // failure — it marks the rail and queue rows, never the page's core data.
  const [pickAlerts, setPickAlerts] = useState<PickAlertsData | null>(null);
  // No room or signed out: no marks, cleared in the render that loses either (X8.2).
  const alertsKeyChanged = useDepsChanged([roomId, playerToken]);
  if (alertsKeyChanged && (!roomId || !playerToken)) setPickAlerts(null);
  const fetchPickAlerts = useCallback(() => {
    if (!roomId || !playerToken) return;
    fetch(`/api/rooms/${roomId}/pick-alerts`, {
      headers: { Authorization: `Bearer ${playerToken}` },
    })
      .then(r => (r.ok ? r.json() : null))
      .then(data => { if (data) setPickAlerts(data); })
      .catch(() => {});
  }, [roomId, playerToken]);

  useEffect(() => { fetchPickAlerts(); }, [fetchPickAlerts]);

  // Tells the nav (PublicLayout) to re-probe /pick-alerts, and re-probes for
  // this page too so the marks clear in the same tick the badge does. Fired
  // only from write paths — both surfaces already probe on mount/navigation.
  // Cross-component DOM event because PublicLayout renders Picks through an
  // <Outlet /> and can't be passed props.
  const refreshPickAlerts = () => {
    window.dispatchEvent(new Event('arcaid_pick_alerts_changed'));
    fetchPickAlerts();
  };

  // The time left on a turn ticks while a deadline is on screen.
  const [now, setNow] = useState(() => Date.now());
  const hasDeadline = !!pickStatus?.pendingPicks.some(p => p.pick_deadline);
  useEffect(() => {
    if (!hasDeadline) return;
    const id = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, [hasDeadline]);

  /**
   * The one pick write: the Pick window and the table chooser both land here.
   * A51.4: `table` is the VPS table the pick names (it must be one of the
   * game's); none means any of its tables.
   */
  const submitPick = async (
    tournamentId: string, gameName: string, globalGameId: string | null, table: VpsTable | null, onCooldown?: 'wait' | 'ask',
  ) => {
    if (!roomId || !playerToken) return;
    const res = await fetch(`/api/rooms/${roomId}/pick-game`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${playerToken}`,
      },
      body: JSON.stringify({
        tournamentId,
        gameName,
        ...(globalGameId ? { globalGameId } : {}),
        ...(globalGameId && table ? { vpsTableId: table.vpsTableId } : {}),
        ...(onCooldown ? { onCooldown } : {}),
      }),
    });
    const result = await res.json();
    if (!res.ok && result.code === 'COOLDOWN' && !onCooldown) {
      // It went into cooldown after the list was read: offer to let it wait.
      setPickTarget(null);
      setChooser(null);
      setWaitTarget({ tournamentId, gameName, label: null, globalGameId, table, daysLeft: result.daysLeft ?? 1 });
      loadLibrary();
      return;
    }
    if (!res.ok) throw new Error(result.error || 'Pick failed');

    dialogClosed();
    setPickTarget(null);
    setChooser(null);
    setWaitTarget(null);
    const withTable = table ? `, ${tableLine(table)}` : '';
    if (result.status === 'activated') {
      toast(`${result.gameName} is now active for ${result.tournamentName}!`, 'success');
      setNotice({ tournamentId, text: `${result.gameName} starts now in ${result.tournamentName}${withTable}.` });
    } else {
      // F4 — newest-first means a fresh queue always lands at position 1
      // within its tournament (after any held rows), but we still look the
      // row up in the REFRESHED list rather than assume, so the words can't
      // drift from reality if something raced it.
      const fresh = await fetch(`/api/rooms/${roomId}/pick-status`, {
        headers: { Authorization: `Bearer ${playerToken}` },
      }).then(r => (r.ok ? r.json() as Promise<PickStatusData> : null)).catch(() => null);
      if (fresh) setPickStatus(fresh);
      const ownRows = (fresh?.queuedGames ?? []).filter(g => g.tournament_id === tournamentId);
      const pos = ownRows.findIndex(g => g.game_name === result.gameName) + 1;
      const landed = ownRows.find(g => g.game_name === result.gameName);
      if (result.status === 'waiting') {
        const wait = `${result.gameName} is queued for ${result.tournamentName} and waits for its cooldown (${result.daysLeft} day${result.daysLeft === 1 ? '' : 's'} left).`;
        const asked = result.asked ? ' The room\'s admins have your request.' : result.askError ? ` No request was sent: ${result.askError}` : '';
        toast(result.askError ? result.askError : `${result.gameName} queued, waiting for its cooldown`, result.askError ? 'info' : 'success');
        setNotice({ tournamentId, text: wait + asked });
      } else if (pos > 0) {
        toast(`${result.gameName} queued #${pos} for ${result.tournamentName}`, 'success');
        setNotice({ tournamentId, text: `Queued #${pos} for ${result.tournamentName}: ${result.gameName}${withTable}.` });
      } else {
        toast(`${result.gameName} queued for ${result.tournamentName}`, 'success');
        setNotice({ tournamentId, text: `Queued for ${result.tournamentName}: ${result.gameName}${withTable}.` });
      }
      setQueueOpen(true);
      if (landed) {
        setHighlightRowId(landed.id);
        window.setTimeout(() => setHighlightRowId(cur => (cur === landed.id ? null : cur)), 4000);
      }
    }
    // Refresh data
    fetchPickStatus();
    refreshPickAlerts();
    if (selectedTournamentId) loadLibrary();
  };

  const handlePickConfirm = (tournamentId: string) =>
    submitPick(tournamentId, pickTarget ?? '', pickTargetId, pickTable);

  /** A6: ask the room's admins to let a waiting pick play once. */
  const [askingId, setAskingId] = useState<string | null>(null);
  const handleAsk = async (row: QueuedGame) => {
    if (!roomId || !playerToken) return;
    setAskingId(row.id);
    try {
      const res = await fetch(`/api/rooms/${roomId}/queue/${row.id}/ask-exception`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (res.ok) toast(`Asked the room's admins to allow ${row.game_name} once`, 'success');
      else toast((await res.json()).error || 'Could not send the request', 'error');
      fetchPickStatus();
    } catch { toast('Could not send the request', 'error'); }
    setAskingId(null);
  };

  const handleDeleteQueued = async (gameId: string) => {
    if (!roomId || !playerToken) return;
    // Removing the last game from a paused tournament would drop it from the
    // rail and move the page; it stays until the next visit.
    const from = pickStatus?.queuedGames.find(g => g.id === gameId)?.tournament_id;
    if (from && pausedIds.has(from)) setKeptPausedIds(prev => new Set(prev).add(from));
    try {
      const res = await fetch(`/api/rooms/${roomId}/queue/${gameId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (!res.ok) { const d = await res.json(); toast(d.error || 'Failed to remove', 'error'); return; }
      toast('Game removed from queue', 'success');
      fetchPickStatus();
      refreshPickAlerts();
    } catch { toast('Failed to remove game', 'error'); }
  };

  /**
   * F3 — the ONE place that writes a reorder. `fullOrderedIds` is the
   * complete row order for ONE tournament (held rows included, in their
   * pinned positions) — arrows, To top and drag all funnel through here, so
   * the payload never carries another tournament's ids. Optimistic: this
   * tournament's rows re-order locally at once; a failure re-fetches.
   */
  const commitReorder = async (tournamentId: string, fullOrderedIds: string[]) => {
    if (!roomId || !playerToken || !pickStatus) return;
    const byId = new Map(pickStatus.queuedGames.map(g => [g.id, g]));
    const reordered = fullOrderedIds.map(id => byId.get(id)).filter((g): g is QueuedGame => !!g);
    const otherRows = pickStatus.queuedGames.filter(g => g.tournament_id !== tournamentId);
    setPickStatus({ ...pickStatus, queuedGames: [...otherRows, ...reordered] });
    try {
      const res = await fetch(`/api/rooms/${roomId}/queue/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
        body: JSON.stringify({ gameIds: fullOrderedIds }),
      });
      if (!res.ok) { fetchPickStatus(); toast('Failed to reorder', 'error'); }
      // Reorder changes which game is head-of-queue, so it can flip the
      // "queued pick is ineligible" alert either way.
      refreshPickAlerts();
    } catch { fetchPickStatus(); }
  };

  /**
   * Per-game derived index: the engine ids it denotes and one lowercase
   * haystack covering everything the row shows (name, manufacturer, year, and
   * its chip labels). Built once per payload so typing doesn't re-fold the
   * taxonomy for every keystroke × game.
   *
   * `features` is deliberately NOT in the haystack: those tokens aren't
   * rendered as chips, and matching on something invisible makes the result
   * list look wrong.
   */
  // G32: a body without a games list can never throw the render.
  const games = useMemo(() => (Array.isArray(data?.games) ? data!.games : []), [data]);
  const gameIndex = useMemo(() => {
    const index = new Map<string, { engines: string[]; haystack: string }>();
    for (const g of games) {
      index.set(gameKey(g), {
        engines: engineIdsFor(g),
        haystack: [
          g.name,
          g.disambiguation ?? '',
          g.manufacturer ?? '',
          g.year != null ? String(g.year) : '',
          ...chipLabelsFor(g),
        ].join(' ').toLowerCase(),
      });
    }
    return index;
  }, [games]);

  /** Distinct engines in THIS tournament's list; the pills show only with two or more. */
  const engineOptions = useMemo(() => {
    const seen = new Set<string>();
    for (const entry of gameIndex.values()) {
      for (const e of entry.engines) seen.add(e);
    }
    return [...seen]
      .map(id => ({ id, label: getEngineShortLabel(id) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [gameIndex]);

  // Switching tournaments can drop the engine the pill selected. Falling back
  // to 'all' beats rendering an empty list under a pill that no longer exists.
  const activeEngine = engineOptions.some(e => e.id === engineFilter) ? engineFilter : 'all';

  const filteredGames = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = games.filter(g => {
      if (filter === 'available' && !g.available) return false;
      if (filter === 'cooldown' && g.available) return false;
      if (filter === 'owned' && !isOwned(g)) return false;
      const entry = gameIndex.get(gameKey(g));
      if (activeEngine !== 'all' && !(entry?.engines ?? []).includes(activeEngine)) return false;
      if (q && !(entry?.haystack ?? g.name.toLowerCase()).includes(q)) return false;
      return true;
    });
    // Nearest-exact-match first while searching; an explicit "Top rated"
    // sort (A14.1) wins over search relevance.
    if (sortMode === 'rating') filtered.sort(compareByRating);
    else if (q) filtered.sort(compareByRank(q, g => g.name));
    return filtered;
  }, [games, filter, activeEngine, search, gameIndex, isOwned, sortMode]);

  // A51.4: the hover card closes when its row leaves the list (a filter, a
  // search, another tournament), and nothing opened or pressed in one
  // tournament carries over to the next.
  const listedKeys = useMemo(() => new Set(filteredGames.map(gameKey)), [filteredGames]);
  const { openId: hoverOpenId, close: closeHover } = hover;
  useEffect(() => {
    if (hoverOpenId && !listedKeys.has(hoverOpenId)) closeHover();
  }, [hoverOpenId, listedKeys, closeHover]);
  useEffect(() => {
    pickRequests.cancel();
    closeHover();
  }, [selectedTournamentId, closeHover, pickRequests]);
  const [tapTournament, setTapTournament] = useState(selectedTournamentId);
  if (tapTournament !== selectedTournamentId) {
    setTapTournament(selectedTournamentId);
    setTapKey(null);
  }

  const availableCount = games.filter(g => g.available).length;
  const cooldownCount = games.filter(g => !g.available).length;
  const ownedCount = games.filter(isOwned).length;
  // The "I own" chip exists only for a logged-in viewer whose inventory loaded.
  const showOwnedChip = !!playerToken && ownedIds !== null;
  const totalCount = games.length;

  // ---- The selected tournament ------------------------------------------
  const selected = tournaments.find(t => t.id === selectedTournamentId) ?? null;
  const selectedName = selected?.name ?? data?.tournament.name ?? '';
  const statusTournaments = pickStatus?.tournaments ?? [];
  const pollIds = useMemo(() => new Set([
    ...tournaments.filter(t => !!t.poll_picks).map(t => t.id),
    ...(pickStatus?.tournaments ?? []).filter(t => t.poll_picks).map(t => t.id),
  ]), [tournaments, pickStatus]);
  const isPoll = !!selectedTournamentId && pollIds.has(selectedTournamentId);
  const pollStatusLine = statusTournaments.find(t => t.id === selectedTournamentId)?.poll_status_line ?? null;
  const signedIn = !!discordUser;
  const myTurns = signedIn ? (pickStatus?.pendingPicks ?? []).filter(p => p.tournament_id === selectedTournamentId) : [];
  const isTurn = myTurns.length > 0 && !isPoll;
  // Pick by poll: the poll is the only thing that picks there (the server
  // refuses with 409 POLL_PICKED), so the page offers no Pick at all.
  // Paused: nothing rotates and the server lists no paused tournament to
  // pick for (/pick-status), so Pick is hidden; the queue stays manageable.
  const paused = !!selectedTournamentId && pausedIds.has(selectedTournamentId);
  const canPickHere = signedIn && !isPoll && !paused;
  const queueRows = (pickStatus?.queuedGames ?? []).filter(g => g.tournament_id === selectedTournamentId);
  const queueMax = pickStatus?.queueMax ?? 30;
  const selectedRotation = rotationText(statusTournaments.find(t => t.id === selectedTournamentId)?.nextRotationAt);
  const ineligibleIds = useMemo(() => new Set((pickAlerts?.ineligible ?? []).map(i => i.gameId)), [pickAlerts]);
  // By name only where ONE game holds the name: an unlinked queued row of a
  // shared name cannot say which game it is, so it gets no maker line.
  const gamesByName = useMemo(() => {
    const byName = new Map<string, GameAvailabilityEntry | null>();
    for (const g of games) byName.set(g.name, byName.has(g.name) ? null : g);
    return byName;
  }, [games]);
  const gamesById = useMemo(
    () => new Map(games.filter(g => g.global_game_id).map(g => [g.global_game_id!, g])),
    [games],
  );
  /** A queued row's "Bally · 1990", or its A51.2 label when another game shares its name. */
  const subFor = (q: QueuedGame) => {
    const g = (q.global_game_id ? gamesById.get(q.global_game_id) : undefined) ?? gamesByName.get(q.game_name);
    if (!g) return null;
    if (g.disambiguation) return g.disambiguation;
    const parts = [g.manufacturer, g.year != null ? String(g.year) : null].filter(Boolean);
    return parts.length ? parts.join(' · ') : null;
  };

  /**
   * Pick, from a row, the game pop-up or one of its tables (A51.4). A game with
   * two or more VPS tables opens the table chooser (with `tableId` selected,
   * when one was named); a game with one or none goes straight to the Pick
   * window, as before. The tables are fetched here when no preview has yet.
   */
  const openWait = (g: GameAvailabilityEntry, table: VpsTable | null) => {
    if (!selectedTournamentId) return;
    setWaitTarget({
      tournamentId: selectedTournamentId, gameName: g.name, label: g.disambiguation ?? null,
      globalGameId: g.global_game_id ?? null, table, daysLeft: g.daysUntilAvailable,
    });
  };
  const startPick = async (g: GameAvailabilityEntry, tableId: string | null = null) => {
    const seq = pickRequests.next();
    hover.close();
    setTapKey(null);
    if (quickView) hover.suppressFocusOpen();
    setQuickView(null);
    const gid = g.global_game_id ?? null;
    ensureInfo(gid); // the chooser's "Solid state, 4 players" line
    setPendingPick({ seq, key: gameKey(g), tournamentId: selectedTournamentId ?? null });
    const known = gid ? await loadTables(gid) : null;
    setPendingPick(p => (p?.seq === seq ? null : p));
    // A later Pick press, another pick window, a pop-up or a tournament switch
    // came in while the tables were on their way: this press opens nothing.
    if (!pickRequests.isLatest(seq)) return;
    const tables = known?.tables ?? [];
    if (tables.length >= 2) {
      setChooser({ game: g, tables, initialTableId: tableId });
      return;
    }
    const named = tableId ? tables.find(t => t.vpsTableId === tableId) ?? null : null;
    if (!g.available) { openWait(g, named); return; }
    setPickTarget(g.name);
    setPickTargetId(gid);
    setPickTable(named);
  };
  const pickGame = (g: GameAvailabilityEntry) => { void startPick(g); };
  const isPending = (g: GameAvailabilityEntry) =>
    !!pendingPick && pendingPick.key === gameKey(g) && pendingPick.tournamentId === (selectedTournamentId ?? null);
  /** A pop-up or pick window closed: the focus it hands back opens no hover card. */
  const dialogClosed = () => hover.suppressFocusOpen();

  /** The game pop-up, from a row's picture or name, or a preview card. */
  const openGame = (g: GameAvailabilityEntry) => {
    pickRequests.cancel();
    hover.close();
    setTapKey(null);
    ensureInfo(g.global_game_id);
    setQuickView(g);
  };

  // A51.4: the queue names each pick's table, so the queued games' tables are
  // fetched (only theirs, and once per game).
  const queuedGameIds = [...new Set(queueRows.map(q => q.global_game_id).filter((id): id is string => !!id))].join('|');
  useEffect(() => {
    if (!queuedGameIds) return;
    for (const id of queuedGameIds.split('|')) void loadTables(id);
  }, [queuedGameIds, loadTables]);
  /** "table v2.0 by Bord and 1 other", or "any of its 3 tables" when the pick named none. */
  const tableFor = (q: QueuedGame): string | null => {
    if (!q.global_game_id) return null;
    const tables = infoView(q.global_game_id).tables;
    if (!tables) return null;
    if (q.picked_vps_table_id) {
      const t = tables.find(x => x.vpsTableId === q.picked_vps_table_id);
      return t ? tableLine(t) : null;
    }
    return tables.length >= 2 ? `any of its ${tables.length} tables` : null;
  };
  const pickTargetLabel = pickTargetId ? gamesById.get(pickTargetId)?.disambiguation ?? null : null;

  const railItems = buildRailItems({
    tournaments,
    signedIn,
    pendingPicks: pickStatus?.pendingPicks ?? [],
    queuedGames: pickStatus?.queuedGames ?? [],
    ineligibleGameIds: ineligibleIds,
    pollIds,
    pausedIds,
    nextRotation: new Map(statusTournaments.map(t => [t.id, t.nextRotationAt])),
    disposition: dispositionInfo,
    now,
  });

  // Defense-in-depth (plan §3): when gate off the Picks page should not exist.
  // Sprint 7 already hides the nav tab; this covers direct-URL access.
  if (!pickAwardLoading && !pickAwardEnabled && slug) {
    return <Navigate to={`/${slug}`} replace />;
  }

  // Wait for gate state so we never briefly render Picks UI for a disabled room.
  if (pickAwardLoading) {
    return (
      <main className="px-4 sm:px-6 lg:px-10 py-6">
        <SkeletonRows count={4} label="Loading the picks" />
      </main>
    );
  }

  const mysteryAvailable = availableCount >= 2;
  const tournamentsLoading = loading || (!!roomId && tournamentsPhase === 'loading');
  const noTournaments = !tournamentsLoading && tournamentsPhase === 'ready' && tournaments.length === 0;
  const showRail = tournamentsLoading || tournaments.length > 1;
  const listLoading = tournamentsLoading || !selectedTournamentId || libraryPhase === 'loading';

  const factParts = [
    data ? `Games rest ${data.eligibilityDays} day${data.eligibilityDays === 1 ? '' : 's'} between plays` : null,
    selectedRotation ? `Next rotation ${selectedRotation}` : null,
    canPickHere && pickStatus ? `${queueRows.length} of ${queueMax} queued` : null,
  ].filter(Boolean);

  const turnText = (() => {
    if (!isTurn) return '';
    const won = myTurns.map(p => p.won_game_name).filter((n): n is string => !!n);
    const span = pickTimeSpan(myTurns[0]!.pick_deadline, now);
    return [
      won.length ? `You won ${won.join(' and ')}.` : null,
      span ? `You have ${span} to choose the next game before the turn passes to the runner-up.` : null,
      'Press "Pick and start" on any available game below and it starts right away.',
    ].filter(Boolean).join(' ');
  })();

  const queueTitle = !signedIn ? 'Your queue' : isPoll ? 'Picked by poll' : 'My queue';
  const queueSummary = !signedIn
    ? 'Log in to pick games'
    : isPoll
      ? 'Vote in the Lobby'
      : queueRows.length > 0
        ? `${queueRows.length} queued · next: ${(queueRows.find(q => !isWaiting(q)) ?? queueRows[0]!).game_name}`
        : 'Nothing queued yet';

  const loginBack = () => `/${slug}/picks${window.location.search || ''}`;

  const filterChips: Array<{ kind: FilterKind; label: string; count: number }> = [
    { kind: 'all', label: 'All', count: totalCount },
    { kind: 'available', label: 'Available', count: availableCount },
    { kind: 'cooldown', label: 'Cooldown', count: cooldownCount },
  ];

  const clearListFilters = () => { setSearch(''); setFilter('all'); setEngineFilter('all'); };

  return (
    <main className="px-4 sm:px-6 lg:px-10 py-6">
      <Link to={`/${slug}`} className="sb-hit text-muted text-xs hover:text-neon-cyan active:opacity-70 no-underline transition-colors">
        &larr; Scoreboard
      </Link>

      <div className="mt-3 mb-4">
        <h1 className="font-display text-xl font-bold text-primary">Picks</h1>
        <p className="text-muted text-xs mt-1">
          Choose a tournament, then pick the games you want it to play next.
        </p>
      </div>
      <RoomNoticeSlot />

      {tournamentsPhase === 'retrying' ? (
        <LoadFailedNotice what="the picks" onRetry={loadTournaments} testId="picks-tournaments-load-failed" className="py-12" />
      ) : noTournaments ? (
        <EmptyState title="No tournaments to pick for">
          When this room runs a tournament, you can pick the games it plays next here.
        </EmptyState>
      ) : (
        <div className={`pk-shell${showRail ? '' : ' pk-shell--solo'}`}>
          {showRail && (
            <TournamentRail
              items={railItems}
              selectedId={selectedTournamentId}
              onSelect={selectTournament}
              loading={tournamentsLoading}
              footnote={signedIn ? `Each tournament keeps its own queue, up to ${queueMax} games.` : null}
            />
          )}

          <div className="pk-work">
            {/* The selected tournament's header: what you are picking for,
                its facts, the Mystery Award, and your turn. */}
            <section className="pk-head pk-panel" aria-labelledby="pk-tname" data-testid="picks-header">
              <div className="flex gap-4 justify-between items-start flex-wrap">
                <div className="min-w-0 flex-[1_1_320px]">
                  <p className="pk-kicker">Picking for</p>
                  {selectedName ? (
                    <h2 id="pk-tname" className="pk-head__name" data-testid="picks-tournament-name">{selectedName}</h2>
                  ) : (
                    <h2 id="pk-tname" className="pk-head__name"><span className="sr-only">Loading</span><span aria-hidden="true">&nbsp;</span></h2>
                  )}
                  {factParts.length > 0 && <p className="text-xs text-muted mt-1.5">{factParts.join(' · ')}</p>}
                </div>
                <div className="pk-spin-box flex flex-col items-start gap-1">
                  <button
                    type="button"
                    onClick={() => setShowPicker(true)}
                    disabled={!mysteryAvailable}
                    className="pk-spin inline-flex items-center gap-1.5 rounded-lg border border-neon-green/40 bg-neon-green/10 text-neon-green text-sm font-semibold px-3.5 py-2 hover:bg-neon-green/20 hover:border-neon-green/60 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <MysteryAwardIcon size={16} />
                    Spin the Mystery Award
                  </button>
                  <span className="text-xs text-faint">
                    {mysteryAvailable ? `A random game from the ${availableCount} available here` : 'Needs at least 2 available games'}
                  </span>
                </div>
              </div>
              {paused && (
                <div role="status" className="mt-3.5 flex gap-2.5 items-start rounded-lg border border-neon-amber/40 bg-neon-amber/10 px-3.5 py-2.5" data-testid="picks-paused">
                  <PauseCircle size={18} className="text-neon-amber flex-shrink-0 mt-px" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-sm text-neon-amber font-semibold">This tournament is paused</p>
                    <p className="text-xs text-primary mt-0.5">No games rotate and nothing new can be picked here until the host starts it again. Your queue stays as you left it: you can still remove or reorder its games.</p>
                  </div>
                </div>
              )}
              {isTurn && (
                <div role="status" className="mt-3.5 flex gap-2.5 items-start rounded-lg border border-neon-green/40 bg-neon-green/10 px-3.5 py-2.5" data-testid="picks-your-turn">
                  <Crosshair size={18} className="text-neon-green flex-shrink-0 mt-px" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-sm text-neon-green font-semibold">Your turn to pick</p>
                    <p className="text-xs text-primary mt-0.5">{turnText}</p>
                  </div>
                </div>
              )}
              {notice && notice.tournamentId === selectedTournamentId && (
                <div role="status" className="mt-3.5 flex gap-2.5 items-center rounded-lg border border-neon-cyan/40 bg-neon-cyan/5 px-3.5 py-2.5 text-sm text-primary" data-testid="picks-confirmation">
                  <CheckCircle size={16} className="text-neon-cyan flex-shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{notice.text}</span>
                </div>
              )}
            </section>

            {/* My queue, with "If I win here" under it. Under 1180 px it folds
                into a one-line bar above the list. */}
            <aside
              className="pk-queue pk-panel"
              data-open={queueOpen ? 'true' : 'false'}
              aria-label={selectedName ? `${queueTitle} for ${selectedName}` : queueTitle}
              data-testid="picks-queue"
            >
              <button
                type="button"
                className="pk-qtoggle"
                aria-expanded={queueOpen}
                aria-controls="pk-qbody"
                onClick={() => setQueueOpen(v => !v)}
              >
                <span className="flex flex-col gap-0.5 min-w-0">
                  <span className="pk-kicker">{queueTitle}</span>
                  <span className="pk-line pk-line--strong">{queueSummary}</span>
                </span>
                <span className="text-xs text-neon-cyan flex-shrink-0">{queueOpen ? 'Hide' : 'Show'}</span>
              </button>
              <div className="pk-qhead flex justify-between items-baseline gap-2">
                <h3 className="pk-kicker">{queueTitle}</h3>
                {canPickHere && pickStatus && <span className="text-xs text-faint">{queueRows.length} of {queueMax}</span>}
              </div>
              <div id="pk-qbody" className="pk-qbody">
                {!signedIn ? (
                  <div className="mt-2 flex flex-col gap-2.5" data-testid="picks-guest">
                    <p className="text-sm text-primary font-semibold">Log in to pick games</p>
                    <p className="pk-line">
                      Once you log in, your queue for each tournament shows here, and the page tells you when it is your turn to pick.
                    </p>
                    {slug && (
                      <LoginButtons
                        onDiscordLogin={() => loginWithDiscord(slug, loginBack())}
                        onGoogleLogin={() => loginWithGoogle(slug, loginBack())}
                        label="Log in"
                        className="flex-wrap"
                      />
                    )}
                  </div>
                ) : isPoll ? (
                  <div className="mt-2 flex flex-col gap-2" data-testid="poll-picked-notice">
                    <p className="text-sm text-primary font-semibold">This tournament picks its games by poll</p>
                    {pollStatusLine && <p className="pk-line" data-testid="poll-status-line">{pollStatusLine}</p>}
                    <p className="pk-line">
                      There is no queue here: the poll in the Lobby chooses what plays next. The list shows what the poll can choose from.
                    </p>
                    <Link to={`/${slug}/lobby`} className="text-sm text-neon-cyan no-underline hover:underline self-start">Vote in the Lobby &rarr;</Link>
                  </div>
                ) : (
                  <>
                    <p className="pk-line mt-1.5">
                      For <span className="text-primary">{selectedName}</span>. {paused
                        ? 'Paused: nothing rotates until the host starts it again. Drag or use the arrows to reorder.'
                        : queueRows.some(isWaiting)
                          ? 'The first game that is not on hold plays at the next rotation. Drag or use the arrows to reorder.'
                          : 'The top game plays at the next rotation; a new pick goes on top. Drag or use the arrows to reorder.'}
                    </p>
                    {!pickStatus ? (
                      <div className="mt-2"><SkeletonRows count={2} label="Loading your queue" /></div>
                    ) : queueRows.length > 0 ? (
                      <QueueList
                        rows={queueRows}
                        subFor={subFor}
                        tableFor={tableFor}
                        ineligibleIds={ineligibleIds}
                        highlightRowId={highlightRowId}
                        onReorder={ids => { if (selectedTournamentId) commitReorder(selectedTournamentId, ids); }}
                        onRemove={handleDeleteQueued}
                        onAsk={handleAsk}
                        askingId={askingId}
                      />
                    ) : (
                      <div className="mt-2.5 flex flex-col gap-1 rounded-lg border border-neon-cyan/25 bg-neon-cyan/5 p-3.5" data-testid="picks-queue-empty">
                        <p className="text-sm text-primary font-semibold">Nothing queued here yet</p>
                        <p className="pk-line">
                          {paused
                            ? `You can line up games here again once ${selectedName} is running.`
                            : `Press Pick on a game to line it up. When you win in ${selectedName}, your pick comes from this queue.`}
                        </p>
                      </div>
                    )}
                    {roomId && playerToken && selectedTournamentId && (
                      <IfIWinPanel
                        key={selectedTournamentId}
                        roomId={roomId}
                        playerToken={playerToken}
                        tournamentId={selectedTournamentId}
                        viewerDiscordId={discordUser?.discordId ?? null}
                        onChange={kind => setDispositionInfo(kind ? { tournamentId: selectedTournamentId, kind } : null)}
                      />
                    )}
                  </>
                )}
              </div>
            </aside>

            {/* The game list for the selected tournament. */}
            <section className="pk-list" aria-labelledby="pk-gtitle">
              <div className="flex justify-between items-baseline gap-3 flex-wrap mb-2.5">
                <h3 id="pk-gtitle" className="pk-kicker">{selectedName ? `Games in ${selectedName}` : 'Games'}</h3>
                {data && <span className="text-xs text-faint">{filteredGames.length} of {totalCount} games</span>}
              </div>
              {/* Search — matches name, manufacturer, year and the row's chip
                  labels, so "Bally", "1992" and "VPX" all find something. */}
              <div className="relative mb-2.5">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint pointer-events-none" aria-hidden="true" />
                <input
                  type="text"
                  placeholder="Search by title, manufacturer, year, platform..."
                  aria-label="Search games"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="pk-search w-full bg-surface border border-border rounded-lg pl-9 pr-4 py-2 text-base sm:text-sm text-primary placeholder:text-faint focus:border-neon-cyan/50"
                />
              </div>
              {/* One row: Show (with counts), Engine (two or more engines), Sort. */}
              <div className="pk-filters flex justify-between items-center gap-x-4 gap-y-2.5 flex-wrap mb-3">
                <div role="group" aria-label="Show" className="pk-fgroup flex gap-1.5 flex-wrap items-center">
                  {filterChips.map(f => (
                    <button
                      key={f.kind}
                      type="button"
                      className="pk-fchip"
                      aria-pressed={filter === f.kind}
                      onClick={() => setFilter(filter === f.kind && f.kind !== 'all' ? 'all' : f.kind)}
                    >
                      {f.label} <span className="tabular-nums font-bold">{f.count}</span>
                    </button>
                  ))}
                  {/* C2 - "I own": the viewer's My Tables inventory, logged-in only. */}
                  {showOwnedChip && (
                    <button
                      type="button"
                      className="pk-fchip"
                      aria-pressed={filter === 'owned'}
                      onClick={() => setFilter(filter === 'owned' ? 'all' : 'owned')}
                      title={ownedIds!.size === 0 ? 'Add tables at Account -> My Tables' : 'Show only tables you own'}
                      data-testid="picks-owned-filter"
                    >
                      I own <span className="tabular-nums font-bold">{ownedCount}</span>
                    </button>
                  )}
                  {showOwnedChip && ownedIds!.size === 0 && (
                    <Link to="/account/tables" className="text-xs text-neon-cyan hover:underline">Add my tables -&gt;</Link>
                  )}
                </div>
                {engineOptions.length > 1 && (
                  <div role="group" aria-label="Engine" data-testid="picks-engine-pills" className="pk-fgroup flex gap-1.5 flex-wrap items-center">
                    <button type="button" className="pk-fchip" aria-pressed={activeEngine === 'all'} onClick={() => setEngineFilter('all')}>
                      Any engine
                    </button>
                    {engineOptions.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        className="pk-fchip"
                        aria-pressed={activeEngine === opt.id}
                        onClick={() => setEngineFilter(activeEngine === opt.id ? 'all' : opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
                {/* A14.1: list order. "Top rated" ranks by the per-rater average. */}
                <div role="group" aria-label="Sort" data-testid="picks-sort" className="pk-fgroup flex gap-1.5 items-center">
                  <span className="text-xs text-faint">Sort</span>
                  {([['default', 'Default'], ['rating', 'Top rated']] as const).map(([mode, label]) => (
                    <button key={mode} type="button" className="pk-fchip" aria-pressed={sortMode === mode} onClick={() => setSortMode(mode)}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {libraryPhase === 'retrying' && selectedTournamentId ? (
                <LoadFailedNotice what="the game list" onRetry={loadLibrary} testId="picks-load-failed" className="py-12" />
              ) : listLoading ? (
                <div className="pk-panel p-2"><SkeletonRows count={6} label="Loading the games" /></div>
              ) : !data || totalCount === 0 ? (
                <EmptyState title="This tournament has no game list yet">
                  When its host adds games to it, you can pick them here.
                </EmptyState>
              ) : filteredGames.length === 0 ? (
                <EmptyState
                  title="No games match"
                  action={<Button variant="secondary" size="sm" onClick={clearListFilters}>Show every game</Button>}
                >
                  Clear the search or choose All to see every game.
                </EmptyState>
              ) : (
                <>
                  <div className="pk-desk pk-panel">
                    {filteredGames.map(game => (
                      <PickGameRow
                        key={gameKey(game)}
                        game={game}
                        slug={slug || ''}
                        owned={isOwned(game)}
                        canPick={canPickHere}
                        turn={isTurn}
                        onPick={pickGame}
                        pending={isPending(game)}
                        onOpen={openGame}
                        info={infoView(game.global_game_id)}
                        ensure={ensureInfo}
                        hover={hover}
                        hoverKey={gameKey(game)}
                      />
                    ))}
                  </div>
                  <div className="pk-mob flex flex-col gap-3">
                    {filteredGames.map(game => (
                      <PickGameCard
                        key={gameKey(game)}
                        game={game}
                        slug={slug || ''}
                        owned={isOwned(game)}
                        canPick={canPickHere}
                        turn={isTurn}
                        onPick={pickGame}
                        pending={isPending(game)}
                        onOpen={openGame}
                        info={infoView(game.global_game_id)}
                        ensure={ensureInfo}
                        tapOpen={tapKey === gameKey(game)}
                        onTapPicture={g => setTapKey(cur => (cur === gameKey(g) ? null : gameKey(g)))}
                      />
                    ))}
                  </div>
                </>
              )}
            </section>
          </div>
        </div>
      )}

      {/* Peek at a game to confirm it's the one you meant, then close and pick
          up exactly where you left off — no navigation, so scroll position and
          the active filters survive. */}
      {quickView && (() => {
        // A51.4: the pop-up stays on this page; its Pick goes through the
        // chooser (two or more tables) or the Pick window, like a row's.
        const info = infoView(quickView.global_game_id);
        const pickable = canPickHere;
        return (
          <GameQuickView
            lb={{
              gameName: quickView.name,
              imageUrl: quickView.image_url ?? null,
              globalGameId: quickView.global_game_id ?? null,
              tournamentName: selectedName || null,
            }}
            slug={slug || ''}
            highlightStat={{
              label: 'All-Time High',
              value: quickView.allTimeHigh ?? null,
              player: quickView.allTimeHighPlayer,
            }}
            picks={{
              label: quickView.disambiguation ?? null,
              status: statusLine(quickView),
              rating: ratingLine(quickView),
              owners: ownersLine(quickView.owner_count),
              meta: info.meta,
              tables: quickView.global_game_id ? info.tables : [],
              hasRom: info.hasRom,
              tablesFailed: info.tablesFailed,
              pickLabel: !quickView.available ? 'Queue and wait' : isTurn ? 'Pick and start' : 'Pick this game',
              onPickGame: pickable ? (openTableId) => { void startPick(quickView, openTableId); } : undefined,
              onPickTable: pickable ? (tableId) => { void startPick(quickView, tableId); } : undefined,
            }}
            onClose={() => { dialogClosed(); setQuickView(null); }}
          />
        );
      })()}

      {/* A51.4: the table chooser, for a game with two or more VPS tables. */}
      {chooser && selectedTournamentId && selectedName && (
        <TableChooser
          // A fresh chooser (and selection) for each game and each table it was opened on.
          key={`${gameKey(chooser.game)}|${chooser.initialTableId ?? ''}`}
          gameName={chooser.game.name}
          subLine={[makerLine(chooser.game), typeLine(infoView(chooser.game.global_game_id).meta)].filter(Boolean).join(' · ') || null}
          tables={chooser.tables}
          initialTableId={chooser.initialTableId}
          tournament={{ id: selectedTournamentId, name: selectedName }}
          turn={isTurn && chooser.game.available}
          waits={!chooser.game.available}
          onConfirm={async (vpsTableId) => {
            const table = chooser.tables.find(t => t.vpsTableId === vpsTableId) ?? null;
            if (!chooser.game.available) { setChooser(null); openWait(chooser.game, table); return; }
            await submitPick(selectedTournamentId, chooser.game.name, chooser.game.global_game_id ?? null, table);
          }}
          onClose={() => { dialogClosed(); setChooser(null); }}
        />
      )}

      {/* A6: a game in cooldown can be queued to wait, and an exception asked for. */}
      {waitTarget && waitTarget.tournamentId === selectedTournamentId && selectedName && (
        <CooldownPickDialog
          key={`${waitTarget.globalGameId ?? waitTarget.gameName}|${waitTarget.table?.vpsTableId ?? ''}`}
          gameName={waitTarget.label ? `${waitTarget.gameName} (${waitTarget.label})` : waitTarget.gameName}
          tableLine={waitTarget.table ? tableLine(waitTarget.table) : null}
          daysLeft={waitTarget.daysLeft}
          tournamentName={selectedName}
          turn={isTurn}
          ask={!statusTournaments.find(t => t.id === selectedTournamentId)?.cooldown_overrides_enabled ? 'no'
            : queueRows.filter(q => q.exception?.state === 'pending').length >= 2 ? 'full' : 'yes'}
          onConfirm={(choice) => submitPick(waitTarget.tournamentId, waitTarget.gameName, waitTarget.globalGameId, waitTarget.table, choice)}
          onClose={() => { dialogClosed(); setWaitTarget(null); }}
        />
      )}

      {showPicker && data && (
        <MysteryAward
          availableGames={[...new Set(games.filter(g => g.available).map(g => g.name))]}
          onClose={() => setShowPicker(false)}
          roomName={roomName}
          backglassUrl={roomLogoUrl}
          onPickGame={canPickHere ? (name) => { pickRequests.cancel(); setShowPicker(false); setPickTarget(name); setPickTargetId(null); setPickTable(null); } : undefined}
        />
      )}

      {/* The Pick window: for the selected tournament only (the rail is the one switch). */}
      {pickTarget && pickStatus && selectedTournamentId && selectedName && (
        <PickGameModal
          key={pickTargetId ?? pickTarget}
          gameName={pickTargetLabel ? `${pickTarget} (${pickTargetLabel})` : pickTarget}
          tableLine={pickTable ? tableLine(pickTable) : null}
          tournament={{ id: selectedTournamentId, name: selectedName }}
          hasPendingPick={isTurn}
          onConfirm={handlePickConfirm}
          onClose={() => { dialogClosed(); setPickTarget(null); }}
        />
      )}
    </main>
  );
}
