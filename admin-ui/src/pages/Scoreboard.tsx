import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { Search } from 'lucide-react';
import { getSocket } from '../lib/websocket';
import { useLiveRefresh } from '../hooks/useLiveRefresh';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { isTransientStatus } from '../lib/loadRetry';
import { useRoom } from '../contexts/RoomContext';
import { useViewerAuth, useViewerHeaders, usePlayerHeaders } from '../contexts/ViewerAuthContext';
import type { GameLeaderboard, RankingGroupData } from '../components/ScoreboardComponents';
import ScoreboardSurface from '../components/scoreboard/ScoreboardSurface';
import type { LeaderboardWithViewer } from '../components/scoreboard/ScoreboardSurface';
import { tournamentCardTitleLink, tournamentCardTitleClick } from '../components/scoreboard/tournamentCardTitle';
import { tournamentChipLink } from '../components/scoreboard/tournamentChip';
import { eventPageLink } from '../components/scoreboard/eventLink';
import RoomScoresView from '../components/RoomScoresView';
import GlobalScoresView from '../components/GlobalScoresView';
import GameQuickView from '../components/GameQuickView';
import SubmissionSheet from '../components/SubmissionSheet';
import { useReloadOnResumedScore } from '../hooks/useSubmissionResume';
import {
  DISPLAY_SETTINGS_LIVE_EVENT, DISPLAY_SETTINGS_SAVED_EVENT, prefsDevice, readGuestPrefs, type DisplaySettingsLiveDetail,
} from '../lib/displaySettingsLive';
import { TAB_LABELS } from '../lib/scoresCopy';
import { SeasonPollLobbyNudge } from '../components/SeasonPollCard';
import { CardAttemptStartContext } from '../components/scoreboard/cardAttemptStartContext';
import { useRoomAttemptStarts } from '../hooks/useRoomAttemptStarts';
import { useRoomAtGamesJoin } from '../hooks/useRoomAtGamesJoin';
import { CardAtGamesJoinContext } from '../components/scoreboard/cardAtGamesJoinContext';
import { usePinnedPiles } from '../hooks/usePinnedPiles';
import RoomNoticeSlot from '../components/RoomNoticeSlot';
import EmptyState from '../components/parts/EmptyState';
import Button, { ButtonLink } from '../components/parts/Button';
import { decodeViewerClaims, isRoomAdminFor } from '../lib/viewerClaims';

type ScoresTab = 'tournaments' | 'room' | 'global';

/**
 * Tournaments | Room Scores | Global tab chips (F2 3-tab unification).
 *
 * Owner-asked header compression (2026-08-08) — hoisted out of `headerExtras` so it can render on
 * the SAME control row as each tab's search bar instead of always sitting up
 * in the measured title/logo zone. `aboveCards` renders it for the
 * Tournaments tab; `RoomScoresView`/`GlobalScoresView` receive the same
 * element as a `tabSwitcher` prop so their own control rows carry it too —
 * one definition, three call sites, byte-identical chips everywhere.
 */
function TabSwitcher({ tab, onSelect }: { tab: ScoresTab; onSelect: (next: ScoresTab) => void }) {
  return (
    <div className="flex items-center gap-1" role="tablist" aria-label="Leaderboard tabs">
      {/* s20: outer button carries the ≥44px hit area; inner span keeps the
          original compact tab-chip visual. */}
      {(['tournaments', 'room', 'global'] as const).map(t => (
        <button
          key={t}
          role="tab"
          aria-selected={tab === t}
          onClick={() => onSelect(t)}
          className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
        >
          <span className={`px-3 py-1 text-xs rounded-lg border transition-colors whitespace-nowrap ${
            tab === t
              ? 'bg-lead/10 border-lead/40 ink-lead'
              : 'border-border/50 text-muted hover:text-primary'
          }`}>
            {TAB_LABELS[t]}
          </span>
        </button>
      ))}
    </div>
  );
}

export default function Scoreboard() {
  const { slug } = useParams<{ slug: string }>();
  const [leaderboards, setLeaderboards] = useState<LeaderboardWithViewer[]>([]);
  const [rankingGroups, setRankingGroups] = useState<RankingGroupData[]>([]);
  const [flash, setFlash] = useState(false);
  const [scoreToast, setScoreToast] = useState<{ player: string; score: number; game: string } | null>(null);
  // G34a: the room's own look and the viewer's overrides are kept apart, so a
  // setting the viewer clears in the Display settings panel falls back to the
  // room's value while the panel is still open (the live event below).
  const [roomConfig, setRoomConfig] = useState<Record<string, string>>({});
  const [viewerPrefs, setViewerPrefs] = useState<Record<string, string>>({});
  const config = useMemo(() => ({ ...roomConfig, ...viewerPrefs }), [roomConfig, viewerPrefs]);
  // G34b: the viewer's "Flash on new scores" switch (unset = on); a ref, because the socket handler outlives renders.
  const flashOnRef = useRef(true);
  const flashOn = config.SCOREBOARD_SCORE_FLASH !== 'false';
  useEffect(() => { flashOnRef.current = flashOn; }, [flashOn]);
  const { roomId, roomName } = useRoom();
  const [selectedGame, setSelectedGame] = useState<GameLeaderboard | null>(null);
  // v2.13.12 — game quick-view modal triggered by title click on tournament cards.
  // RoomScoresView / GlobalScoresView own their own modal state for their tabs.
  const [quickViewLb, setQuickViewLb] = useState<GameLeaderboard | null>(null);
  const [tournamentSearch, setTournamentSearch] = useState('');
  // Season format — bumped by the `season:poll` socket event and by the
  // live-refresh hook below; the Lobby nudge refetches when it changes, so it
  // rides this page's liveness wiring instead of owning its own. (The voting
  // card itself lives on the Lobby — owner ruling 2026-10-18.)
  const [seasonRefreshKey, setSeasonRefreshKey] = useState(0);
  const bumpSeason = () => setSeasonRefreshKey(k => k + 1);
  const [searchParams, setSearchParams] = useSearchParams();
  // F2 — 3-tab unification: Tournaments | Room Scores | Global. Legacy
  // `all-games` / `games` links (old 2-tab toggle) redirect to `room`.
  const initialTab = (() => {
    const t = searchParams.get('tab');
    if (t === 'room' || t === 'global') return t;
    if (t === 'all-games' || t === 'games') return 'room';
    return 'tournaments';
  })();
  const [tab, setTab] = useState<'tournaments' | 'room' | 'global'>(initialTab);

  const selectTab = (next: 'tournaments' | 'room' | 'global') => {
    setTab(next);
    const params = new URLSearchParams(searchParams);
    if (next === 'tournaments') params.delete('tab');
    else params.set('tab', next);
    setSearchParams(params, { replace: true });
  };

  // Normalize legacy URL state on mount: strip the stale `played-here` param
  // (the old GamesTabView toggle no longer exists) and rewrite legacy tab
  // values (`all-games`/`games` → `room`) so shared URLs stay canonical (F2).
  useEffect(() => {
    const legacyTab = searchParams.get('tab') === 'all-games' || searchParams.get('tab') === 'games';
    if (!searchParams.has('played-here') && !legacyTab) return;
    const params = new URLSearchParams(searchParams);
    params.delete('played-here');
    if (legacyTab) params.set('tab', 'room');
    setSearchParams(params, { replace: true });
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, []);
  const viewerHeaders = useViewerHeaders();
  // S4: the leaderboard/rankings viewer-rank ("Your best — Rank #N") needs the
  // PLAYER token (Discord session), not the admin token (null for public viewers).
  const playerHeaders = usePlayerHeaders();
  const { discordUser, playerToken, loginWithDiscord } = useViewerAuth();

  // W56 (ADR 0033 §4) — the viewer's "Start attempts" list for this room: ONE
  // room-level read, handed to every card through context (no per-card fetch).
  // A guest has no list, so the cards draw no control.
  const { value: attemptStartValue, reload: reloadAttemptStarts } = useRoomAttemptStarts(roomId, playerToken);
  // v2.234.0 (A36) — the room's AtGames-joinable round cards, same pattern.
  const { value: atgamesJoinValue, reload: reloadAtGamesJoin, dialog: atgamesJoinDialog } =
    useRoomAtGamesJoin(roomId, playerToken, () => loginWithDiscord(slug ?? '', `/${slug ?? ''}`));
  // v2.236.0 (B23) — which tournaments' past-games piles this viewer keeps open.
  const pinnedPiles = usePinnedPiles(playerToken);

  /**
   * Fetch user prefs for current device; they are drawn over the room config.
   * A map = this viewer's overrides; `none` = this viewer has none to apply;
   * `later` = the read failed for now (G31), so the caller asks again.
   */
  const readUserPrefs = async (token: string): Promise<Record<string, string> | 'none' | 'later'> => {
    try {
      const prefsRes = await fetch(`/api/me/scoreboard-preferences?device=${prefsDevice()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (prefsRes.ok) {
        const prefs = await prefsRes.json();
        // v2.132.0 — this page no longer touches theme resolution at all. It
        // used to call `setPublicTheme(prefs.UI_THEME)`, which OVERWROTE the
        // room default in the provider (unrecoverable, and it buried the
        // personal theme). The per-room override moved out of these
        // per-device prefs entirely and `ThemeProvider` owns it now; the
        // legacy `UI_THEME` key that may still be in `prefs` is inert.
        return prefs && typeof prefs === 'object' ? prefs : {};
      }
      return isTransientStatus(prefsRes.status) ? 'later' : 'none';
    } catch {
      return 'later';
    }
  };

  // G31 (v2.265.4) — the page's three reads (the room's look, the board, the
  // rankings) each try again by themselves when they fail for now. Before
  // this a refused or dropped request left the page with no logo, no title
  // and "Waiting for active games" until a manual refresh (owner 2026-11-23).
  // Declared ABOVE the effects that call them (see the hook).

  // The room's look, with the viewer's own display choices merged over it.
  // One definition for the three things that reload it: arriving, a Display
  // settings save, and a room admin changing the room's appearance.
  const { load: loadConfig } = useRetryingLoad(
    () => fetch(`/api/rooms/${roomId}/scoreboard-config`, { headers: viewerHeaders }),
    async res => {
      const cfg: Record<string, string> = (await res.json()) || {};
      // G34c: a signed-out visitor's choices are this browser's copy.
      const prefs = playerToken ? await readUserPrefs(playerToken) : readGuestPrefs(prefsDevice());
      // Both together, so the room's own look never shows for a moment first.
      setRoomConfig(cfg);
      setViewerPrefs(typeof prefs === 'object' ? prefs : {});
      if (typeof prefs === 'object') return;
      // The room's own look is on screen; throwing asks again for the
      // viewer's choices instead of leaving them off until a reload.
      if (prefs === 'later') throw new Error('viewer display choices not read yet');
    },
    roomId,
  );

  const { load: loadBoard, phase: boardPhase } = useRetryingLoad(
    () => {
      // W56 — a rotation or a round change can open/close a start-required
      // table. Both ride every try, so they come back with the board.
      void reloadAttemptStarts();
      void reloadAtGamesJoin();
      return fetch(`/api/rooms/${roomId}/leaderboard`, { headers: playerHeaders });
    },
    async res => setLeaderboards(await res.json()),
    roomId,
  );

  const { load: loadRankingGroups } = useRetryingLoad(
    () => fetch(`/api/rooms/${roomId}/rankings`, { headers: playerHeaders }),
    async res => setRankingGroups(await res.json()),
    roomId,
  );

  const loadData = () => { if (roomId) loadBoard(); };
  const loadRankings = () => { if (roomId) loadRankingGroups(); };

  // Fetch scoreboard config (merged with user prefs if logged in). S18 —
  // roomId now comes from RoomContext (resolved once in PublicLayout)
  // instead of this effect fetching /api/portal itself.
  useEffect(() => {
    if (roomId) loadConfig();
  }, [roomId, playerToken, loadConfig]);

  // v2.132.0 — the Display settings sheet itself is mounted app-wide by
  // `DisplaySettingsHost` (so the user-menu item works on every page). This
  // page no longer owns it; it only reacts to a save, re-merging the viewer's
  // overrides over the room config exactly as the old `onSaved` callback did.
  useEffect(() => {
    if (!roomId) return;
    window.addEventListener(DISPLAY_SETTINGS_SAVED_EVENT, loadConfig);
    return () => window.removeEventListener(DISPLAY_SETTINGS_SAVED_EVENT, loadConfig);
  }, [roomId, loadConfig]);

  // G34a: every change in the open panel, before it is saved. Only this
  // window's set of card settings applies (the panel edits the device in hand).
  useEffect(() => {
    if (!roomId) return;
    const onLive = (e: Event) => {
      const detail = (e as CustomEvent<DisplaySettingsLiveDetail>).detail;
      if (!detail || detail.device !== prefsDevice()) return;
      setViewerPrefs(detail.prefs);
    };
    window.addEventListener(DISPLAY_SETTINGS_LIVE_EVENT, onLive);
    return () => window.removeEventListener(DISPLAY_SETTINGS_LIVE_EVENT, onLive);
  }, [roomId]);

  useEffect(() => {
    if (!roomId) return;
    loadData();
    loadRankings();

    const socket = getSocket();
    socket.emit('join:room', roomId);
    // Re-join on every (re)connect — socket.io room membership is per-connection
    // and doesn't survive a reconnect, so an idle/backgrounded tab or a TV kiosk
    // whose socket drops would otherwise silently stop receiving room events.
    const onConnect = () => socket.emit('join:room', roomId);
    socket.on('connect', onConnect);
    const onScore = (data?: { playerName?: string; score?: number; gameName?: string }) => {
      setFlash(flashOnRef.current);
      loadData();
      loadRankings();
      setTimeout(() => setFlash(false), 1500);
      if (data?.playerName && data?.gameName) {
        setScoreToast({ player: data.playerName, score: data.score ?? 0, game: data.gameName });
        setTimeout(() => setScoreToast(null), 5000);
      }
    };
    const onLeaderboard = () => { loadData(); loadRankings(); };
    const onRotated = () => { loadData(); };
    // v2.116.0 — a room admin saved the room's appearance. Same refetch the
    // prefs modal does on save (viewer prefs are re-applied over the new room
    // config, so a viewer's own overrides survive the room changing).
    const onSettings = () => loadConfig();
    socket.on('score:new', onScore);
    socket.on('leaderboard:updated', onLeaderboard);
    socket.on('game:rotated', onRotated);
    socket.on('settings:updated', onSettings);
    // Season poll tally/state changed (vote, Discord sync, open, close).
    socket.on('season:poll', bumpSeason);

    return () => {
      socket.emit('leave:room', roomId);
      socket.off('connect', onConnect);
      // Pass handler refs: the socket is a shared singleton, so a bare
      // socket.off('score:new') would also kill the admin Leaderboard's and
      // Kiosk's handlers for the same event (S4 fix).
      socket.off('score:new', onScore);
      socket.off('leaderboard:updated', onLeaderboard);
      socket.off('game:rotated', onRotated);
      socket.off('settings:updated', onSettings);
      socket.off('season:poll', bumpSeason);
    };
  }, [roomId, playerToken]);

  // The socket delivers live updates; this covers the gaps where it cannot —
  // a reconnect that missed events, a phone tab coming back to the
  // foreground, and a socket that died without saying so. See the hook.
  useLiveRefresh(() => { loadData(); loadRankings(); bumpSeason(); }, { enabled: !!roomId });
  useReloadOnResumedScore(() => { loadData(); loadRankings(); });

  const viewerUsername = discordUser?.username || undefined;
  // Not a rendering derivation — the surface owns every one of those. This one
  // feeds SubmissionSheet, which is page-owned.
  const requirePhoto = config.REQUIRE_SCORE_PHOTO === 'true';

  // G22 — a room with no active games says what goes here and what to do,
  // instead of "Waiting for active games...". A room admin is offered the
  // Tournaments page; everyone gets Room Scores (scores from past tables).
  const isRoomAdmin = isRoomAdminFor(decodeViewerClaims(playerToken), roomId);
  const emptyBoard = (
    <EmptyState
      title="No tables in play yet"
      action={(
        <span className="flex flex-wrap justify-center gap-2">
          {isRoomAdmin && <ButtonLink to={`/${slug}/admin/tournaments`}>Start a tournament</ButtonLink>}
          <Button variant={isRoomAdmin ? 'secondary' : 'primary'} onClick={() => selectTab('room')}>See Room Scores</Button>
        </span>
      )}
    >
      {isRoomAdmin
        ? 'Start a tournament and each of its tables gets a card here, with the best scores and a button to post one.'
        : 'When the room starts a tournament, each of its tables gets a card here, with the best scores and a button to post yours.'}
    </EmptyState>
  );

  return (
    <CardAttemptStartContext.Provider value={attemptStartValue}>
    <CardAtGamesJoinContext.Provider value={atgamesJoinValue}>
      <ScoreboardSurface
        config={config}
        roomName={roomName}
        roomId={roomId}
        slug={slug || ''}
        leaderboards={leaderboards}
        rankingGroups={rankingGroups}
        boardPhase={boardPhase}
        onRetryBoard={() => { loadData(); loadRankings(); loadConfig(); }}
        emptyBoard={emptyBoard}
        viewerUsername={viewerUsername}
        onSubmitScore={(lb) => setSelectedGame(lb)}
        titleLinkTo={tournamentCardTitleLink(slug || '')}
        chipLinkTo={tournamentChipLink(slug || '')}
        eventLinkTo={eventPageLink(slug || '')}
        titleLinkOnClick={tournamentCardTitleClick(setQuickViewLb)}
        // v2.109.0 (score-gesture-photos) — a click that opens the popup
        // (once a row is expanded, or immediately for a single-score row)
        // opens the same quick popup the title opens.
        onOpenQuickView={setQuickViewLb}
        searchFilter={tournamentSearch}
        historyPiles={pinnedPiles}
        // S14: reserve room for the fixed-bottom lobby ticker so it doesn't
        // cover the last row of cards.
        scrollPaddingBottom={roomId ? 40 : undefined}
        overlays={
          <>
            {/* Score flash overlay */}
            {flash && (
              <div data-testid="score-flash" className="fixed inset-0 bg-neon-cyan/5 pointer-events-none z-40 motion-safe:animate-pulse motion-reduce:hidden" />
            )}

            {/* Score toast notification */}
            {scoreToast && (
              <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 animate-slide-down">
                <div className="bg-surface border border-neon-cyan/40 rounded-lg shadow-lg px-6 py-3 text-sm text-primary">
                  <span className="text-neon-cyan font-bold">{scoreToast.player}</span>
                  {' '}posted{' '}
                  <span className="text-neon-cyan font-bold">{scoreToast.score.toLocaleString()}</span>
                  {' '}on{' '}
                  <span className="text-neon-cyan font-bold">{scoreToast.game}</span>!
                </div>
              </div>
            )}
          </>
        }
        aboveCards={
          /* Owner-asked header compression (2026-08-08), revised per owner
             feedback on the first pass: the Tournaments/Room Scores/Global
             chips must be TRULY centered on the row (centered against the
             full row width), not just pushed into leftover flex space. A
             3-column grid (`1fr auto 1fr`) does that — left/right tracks are
             equal width, so the auto-sized center track sits dead-center
             regardless of how much content is in the side tracks. Tournaments
             has no right-side content, so only two grid items are rendered;
             the empty 1fr third track still reserves the space, which is
             exactly what keeps the chips centered. Collapses to one column
             (stacked rows, search then chips) below `sm` — same
             never-horizontal-scroll guarantee as the flex-wrap it replaces. */
          <div className="px-4 sm:px-6 mb-4">
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] items-center gap-3">
              <div className="relative min-w-0 max-w-sm">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
                <input
                  type="text"
                  placeholder="Search active games..."
                  value={tournamentSearch}
                  onChange={e => setTournamentSearch(e.target.value)}
                  className="w-full pl-10 pr-3 py-2 rounded-lg border border-border/50 bg-surface text-primary placeholder:text-muted focus:outline-none focus:border-neon-cyan/40 text-sm"
                  aria-label="Search active games"
                />
              </div>
              <div className="min-w-0 flex justify-center">
                <TabSwitcher tab={tab} onSelect={selectTab} />
              </div>
            </div>
            {/* Season format — a one-line pointer to the Lobby, where the
                voting card lives (owner ruling 2026-10-18: the full card
                pushed the card rail down). Renders nothing with no open poll. */}
            {roomId && slug && (
              <div className="mt-3 max-w-2xl mx-auto">
                <SeasonPollLobbyNudge roomId={roomId} roomSlug={slug} refreshKey={seasonRefreshKey} />
              </div>
            )}
            {/* G13 - the room notices go under the tabs (owner 2026-11-25). */}
            <RoomNoticeSlot className="[&:has([data-testid=room-notices]:not(:empty))]:mt-3" />
          </div>
        }
        contentOverride={
          tab === 'room' ? (
            <RoomScoresView roomId={roomId} slug={slug || ''} config={config} roomName={roomName} viewerUsername={viewerUsername} tabSwitcher={<TabSwitcher tab={tab} onSelect={selectTab} />} />
          ) : tab === 'global' ? (
            <GlobalScoresView roomId={roomId} slug={slug || ''} config={config} roomName={roomName} viewerUsername={viewerUsername} tabSwitcher={<TabSwitcher tab={tab} onSelect={selectTab} />} />
          ) : undefined
        }
      />

      {/* v2.13.12 — game quick-view modal (lightweight preview triggered by
          title click on tournament cards). Falls through to GameDetail via
          "View full info →" or to GlobalGameDetail via "Global Leaderboard →". */}
      {quickViewLb && (
        <GameQuickView
          lb={quickViewLb}
          slug={slug || ''}
          fromTab="tournaments"
          // v2.108.0 (F4) — passing roomId turns on the per-row delete
          // affordances inside the popup (own rows for players, any row for
          // admins of this room).
          roomId={roomId}
          onScoreDeleted={() => { loadData(); loadRankings(); }}
          onClose={() => setQuickViewLb(null)}
        />
      )}

      {/* Score submission — SubmissionSheet (Sprint 10) handles anonymous flow.
          v2.79.0 — login is required room-wide; the sheet gates on its own. */}
      {selectedGame && roomId && (
        <SubmissionSheet
          target={{ kind: 'tournament', roomId, gameName: selectedGame.gameName, gameStatus: selectedGame.gameStatus, requirePhoto, gameId: selectedGame.gameId }}
          roomSlug={slug}
          discordEnabled={config.DISCORD_ENABLED !== 'false'}
          onClose={() => setSelectedGame(null)}
          onSubmitted={() => { loadData(); loadRankings(); setSelectedGame(null); }}
        />
      )}

      {atgamesJoinDialog}
    </CardAtGamesJoinContext.Provider>
    </CardAttemptStartContext.Provider>
  );
}
