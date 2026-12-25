import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { createPortal } from 'react-dom';
import { RoomNoticeSlotContext, type RoomNoticeSlotApi } from './roomNoticeSlotContext';
import { Link, Outlet, useParams, useLocation } from 'react-router-dom';
import EventBanner from './EventBanner';
import WitnessScoresGoTo from './WitnessScoresGoTo';
import RoomMessageToast from './RoomMessageToast';
import { Monitor, Gamepad2, BarChart3, Trophy, MessageSquare, Users, UserPlus } from 'lucide-react';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { usePickAwardEnabled } from '../hooks/usePickAwardEnabled';
import { useMyRooms } from '../hooks/useMyRooms';
import { useToast } from './Toast';
import { getPortal, getPortalPatiently, invalidatePortal, type Portal } from '../lib/portal';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { navSectionForPath, type NavSection } from '../lib/navSections';
import RoomSwitcher, { type SwitcherCurrentRoom } from './RoomSwitcher';
import { RoomContext } from '../contexts/RoomContext';
import { setToken } from '../lib/api';
import { decodeJwtPayload, isExpiredOrInvalid } from '../lib/adminSlotSeed';
import { parseServerDate } from '../lib/format';
import UserMenu from './UserMenu';
import GlobalThemeToggle from './GlobalThemeToggle';
import DisplaySettingsButton from './DisplaySettingsButton';
import LoginButtons from './LoginButtons';
import PendingSubmissionWatcher from './PendingSubmissionWatcher';
import ScoreboardTicker from './ScoreboardTicker';
import LoadingState from './LoadingState';
import RoomJoinGate from './RoomJoinGate';
import { PlayerQuickViewProvider } from '../contexts/PlayerQuickViewProvider';
import ReportContentModal from './ReportContentModal';
import ConfirmModal from './ConfirmModal';
import TourController from './TourController';
import NotificationNudgeBanner from './NotificationNudgeBanner';
import UpdateNudgeBanner from './UpdateNudgeBanner';
import ThemeFloor from './ThemeFloor';
import { tigerColumnFor } from '../lib/tigerColumn';
import { roomFetch } from '../lib/roomFetch';
import { leaveRoomConfirm } from '../lib/leaveRoomCopy';

interface PublicLayoutProps {
  gameRoomName?: string;
}

/** A footer link on a touch screen (G22): a 44 px target, the text centred in it. */
const FOOTER_TOUCH = 'pointer-coarse:inline-flex pointer-coarse:items-center pointer-coarse:justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11';

export default function PublicLayout({ gameRoomName }: PublicLayoutProps) {
  const { slug } = useParams<{ slug: string }>();
  const location = useLocation();
  const [portal, setPortal] = useState<Portal | null>(null);
  const [portalError, setPortalError] = useState(false);
  // G31 — the room lookup has failed for now and is being asked again.
  const [portalWaiting, setPortalWaiting] = useState(false);
  // G13 — the room notices live in ONE DOM node that never remounts; it is
  // moved into the page's <RoomNoticeSlot /> (after the page's own header), or
  // into the fallback wrapper at the top of the content when no page has one.
  const [noticeContainer] = useState(() => {
    const el = document.createElement('div');
    el.setAttribute('data-testid', 'room-notices');
    el.className = 'flex flex-wrap items-start gap-2 w-full [&:not(:empty)]:mb-4';
    return el;
  });
  const [noticeSlotEl, setNoticeSlotEl] = useState<HTMLElement | null>(null);
  const [noticeFallbackEl, setNoticeFallbackEl] = useState<HTMLElement | null>(null);
  const noticeSlotApi = useMemo<RoomNoticeSlotApi>(() => ({
    register: (el, from) => setNoticeSlotEl(cur => (el ? el : (from && cur !== from ? cur : null))),
  }), []);
  const noticeTarget = noticeSlotEl ?? noticeFallbackEl;
  useLayoutEffect(() => {
    if (noticeTarget && noticeContainer.parentNode !== noticeTarget) noticeTarget.appendChild(noticeContainer);
  }, [noticeTarget, noticeContainer]);
  useEffect(() => () => { noticeContainer.remove(); }, [noticeContainer]);
  const { discordUser, playerToken, loginWithDiscord, loginWithGoogle, logoutPlayer } = useViewerAuth();
  const { loading: pickAwardLoading, enabled: pickAwardEnabled } = usePickAwardEnabled(slug);
  // D2 (v2.38.0) — room-page join/leave affordance, surfaced as a UserMenu
  // contextual item (chosen over a header button: s20/s21 already made mobile
  // header space tight, and the menu item needs no extra layout work here).
  // G26 — the same list feeds the room switcher in the nav.
  const { rooms: myRooms, loading: myRoomsLoading, isMember: isRoomMember, joinDetailed, leave: leaveRoom, requestJoin } = useMyRooms();
  const { toast } = useToast();

  // v2.39.0 — approval rooms hard-gate viewing. Mirrors the server-side gate:
  // 'open' (or absent) never gates; 'approval' gates unless the viewer is a
  // member/admin. 'pending' also renders the gate (with a "request pending"
  // message) rather than the normal room content.
  const joinPolicy = portal?.join_policy ?? 'open';
  const viewerStatus = portal?.viewer_status ?? 'none';
  const isGated = joinPolicy === 'approval' && (viewerStatus === 'none' || viewerStatus === 'pending');
  // S22 Phase 2 (v2.44.0) — suspended rooms ship a minimal portal shape (no
  // roomId/settings/config). Checked ahead of the loading/gated branches
  // below since `resolvedRoomId` is never present for a suspended room.
  const isSuspended = !!portal?.suspended;

  const [lobbyHasNew, setLobbyHasNew] = useState(false);
  // Picks nav badge — count of things the signed-in player needs to act on
  // (pending pick they won / empty queue where they have standing / queued
  // pick gone ineligible). Guests never get one.
  const [pickAlerts, setPickAlerts] = useState<{ count: number; urgent: boolean } | null>(null);
  // S22 Phase 1 (v2.43.0) — discreet "Report room" affordance, signed-in
  // users only (any provider), hidden for guests.
  const [showReportRoom, setShowReportRoom] = useState(false);

  // Show prefs gear only on scoreboard page (/:slug with no extra segments)
  const pathParts = location.pathname.split('/').filter(Boolean);
  const isScoreboard = pathParts.length === 1 && !!slug;
  const isLobbyPage = pathParts.length === 2 && pathParts[1] === 'lobby';

  // Single portal fetch for the whole public subtree — getPortal() dedupes
  // concurrent resolvers of the same slug, so this is the only network call
  // no matter how many other consumers (nav's usePickAwardEnabled, child
  // pages) resolve the same slug on the same mount.
  // Reset so the loading gate re-engages on cross-room slug changes — children
  // must never render under a stale room's context with the new slug's URL.
  // Done in the render that brings the new slug, so not even one commit shows
  // the old room under it (X8.2).
  const slugChanged = useDepsChanged([slug]);
  if (slugChanged && slug) {
    setPortal(null);
    setPortalError(false);
    setPortalWaiting(false);
  }
  useEffect(() => {
    if (!slug) return;
    let cancelled = false;
    // G31 — a lookup that fails FOR NOW (no connection, a refused request, a
    // restart) is asked again until the room answers; only a definite "no
    // such room" is "Room not found".
    const leaving = new AbortController();
    getPortalPatiently(slug, {
      signal: leaving.signal,
      onWaiting: () => { if (!cancelled) setPortalWaiting(true); },
    })
      .then(p => { if (!cancelled) { setPortal(p); setPortalWaiting(false); } })
      .catch(() => { if (!cancelled) { setPortalError(true); setPortalWaiting(false); } });
    return () => { cancelled = true; leaving.abort(); };
  }, [slug]);

  const roomName = portal?.name ?? gameRoomName ?? 'ARCAID';
  const resolvedRoomId = portal?.roomId ?? null;

  // v2.45.5 — the nav names the room with its Leaderboard Branding: the
  // SCOREBOARD_TITLE text + the branding logo. G26: both now sit in the room
  // switcher (desktop and phone), in the one Arcaid standard style; the
  // room's Title Style stays on the scoreboard itself. Fetched from the
  // public scoreboard-config endpoint once the room resolves; best-effort
  // (falls back to plain roomName until/unless it loads). Kept per room id,
  // so switching rooms never shows the previous room's title for a moment.
  const [navBrandState, setNavBrand] = useState<{ roomId: string; title: string; logoUrl: string } | null>(null);
  const navBrand = navBrandState && navBrandState.roomId === resolvedRoomId ? navBrandState : null;
  // G31 — the read tries again by itself when it fails for now, so a refused
  // request no longer leaves the switcher on the room's initial and plain
  // name until a reload. The hook drops an answer for a room we have left.
  const { load: loadNavBrand } = useRetryingLoad(
    () => fetch(`/api/rooms/${resolvedRoomId}/scoreboard-config`),
    async res => {
      const cfg = await res.json();
      if (!cfg || !resolvedRoomId) return;
      setNavBrand({
        roomId: resolvedRoomId,
        title: cfg.SCOREBOARD_TITLE || '',
        logoUrl: cfg.SCOREBOARD_LOGO_ENABLED === 'false' ? '' : (cfg.LOGO_URL || ''),
      });
    },
    resolvedRoomId,
  );
  useEffect(() => {
    if (resolvedRoomId) loadNavBrand();
  }, [resolvedRoomId, loadNavBrand]);
  const switcherRoom: SwitcherCurrentRoom = {
    slug: slug || '',
    name: roomName,
    title: navBrand?.title || roomName,
    logoUrl: navBrand?.logoUrl || null,
    roomId: resolvedRoomId,
  };
  // Stable identity across re-renders (lobby-dot/discordUser/pickAward state
  // changes) so RoomContext consumers don't re-render on every parent update.
  const roomCtx = useMemo(
    () => ({ roomId: resolvedRoomId ?? '', roomSlug: slug || '', roomName }),
    [resolvedRoomId, slug, roomName],
  );

  // Lobby activity indicator — depends on resolvedRoomId rather than fetching
  // its own portal; guard until it's set.
  // On the lobby page the dot clears in the render that arrives there (X8.2).
  const lobbyVisitChanged = useDepsChanged([resolvedRoomId, location.pathname]);
  if (lobbyVisitChanged && slug && isLobbyPage) setLobbyHasNew(false);
  useEffect(() => {
    if (!slug) return;
    // When on lobby page, mark as seen
    if (isLobbyPage) {
      localStorage.setItem(`lobby_last_seen_${slug}`, new Date().toISOString());
      return;
    }
    // Otherwise, check if there are newer events
    if (!resolvedRoomId) return;
    roomFetch(`/api/rooms/${resolvedRoomId}/lobby/feed?limit=1`)
      .then(r => r.ok ? r.json() : null)
      .then(events => {
        if (!events?.length) return;
        const lastSeen = localStorage.getItem(`lobby_last_seen_${slug}`);
        const latestEventAt = parseServerDate(events[0].created_at);
        if (!lastSeen || (latestEventAt && latestEventAt > new Date(lastSeen))) {
          setLobbyHasNew(true);
        }
      })
      .catch(() => {});
  }, [resolvedRoomId, location.pathname]);

  // Picks badge probe. Piggybacks the lobby-dot's trigger model — fired on
  // navigation, no interval — so the nav stays as cheap as it was. Unlike the
  // lobby dot there is no localStorage "last seen": these alerts are server
  // state, so the badge clears exactly when the underlying thing is resolved
  // rather than when the player glances at the page.
  //
  // Also re-runs on `arcaid_pick_alerts_changed`, which the Picks page fires
  // after a pick/queue write — without it the badge would sit stale until the
  // next navigation, which is precisely when the player is watching it.
  // No room or signed out: no badge, cleared in the render that loses either.
  const resetKeyChanged = useDepsChanged([resolvedRoomId, playerToken, location.pathname]);
  if (resetKeyChanged && (!resolvedRoomId || !playerToken)) {
    setPickAlerts(null);
  }
  useEffect(() => {
    if (!resolvedRoomId || !playerToken) return;
    let cancelled = false;
    const load = () => {
      fetch(`/api/rooms/${resolvedRoomId}/pick-alerts`, {
        headers: { Authorization: `Bearer ${playerToken}` },
      })
        .then(r => {
          // v2.77.0 — a 401 means the token is dead (expired / logged out in
          // another tab). Anything painted from the last successful probe is
          // now unowned state, so clear it. Other failures (500, offline) are
          // transient and the last known count is still the best guess:
          // keeping it beats flickering the badge off and back on.
          if (r.status === 401) {
            if (!cancelled) setPickAlerts(null);
            return null;
          }
          return r.ok ? r.json() : null;
        })
        .then(data => {
          if (cancelled || !data) return;
          setPickAlerts({ count: data.count ?? 0, urgent: !!data.urgent });
        })
        .catch(() => { /* badge is decoration — stay silent */ });
    };
    load();
    window.addEventListener('arcaid_pick_alerts_changed', load);
    return () => {
      cancelled = true;
      window.removeEventListener('arcaid_pick_alerts_changed', load);
    };
  }, [resolvedRoomId, playerToken, location.pathname]);

  // Field report fix (v2.100.0) — the admin affordance ("Room admin" menu
  // item) must derive from the CURRENT login, not just presence of whatever
  // sits in the admin-token slot. Two sources, either qualifies:
  //   1. The admin slot itself, when present AND unexpired.
  //   2. The current player token, when it decodes to a role that's an admin
  //      HERE — `super_admin` unconditionally, `room_admin` only if this
  //      room's id is in its `gameRoomIds` claim.
  // When only #2 qualifies (slot empty/expired but the player token is
  // admin-y), copy the player token into the admin slot via `setToken` (not
  // a raw localStorage write — the admin slot's in-memory cache in lib/api.ts
  // must also see it, since clicking "Room admin" is a client-side route
  // change, not a full reload) so the click-through actually works. Both
  // tokens are the identical JWT format minted by the same issuance path
  // (the OAuth callbacks already write this exact token to both slots for a
  // fresh login) — only the refresh token stays un-copied (dual-slot refresh
  // rotation hazard, out of scope here).
  const adminSlotToken = localStorage.getItem('arcaid_token');
  const adminSlotLive = !isExpiredOrInvalid(adminSlotToken);
  const playerClaims = playerToken ? decodeJwtPayload(playerToken) : null;
  const playerRole = playerClaims?.role as string | undefined;
  const playerGameRoomIds = Array.isArray(playerClaims?.gameRoomIds) ? (playerClaims!.gameRoomIds as string[]) : [];
  const playerIsAdminHere = !!playerClaims && (
    playerRole === 'super_admin' ||
    (playerRole === 'room_admin' && !!resolvedRoomId && playerGameRoomIds.includes(resolvedRoomId))
  );
  const hasAdminToken = adminSlotLive || playerIsAdminHere;

  useEffect(() => {
    if (adminSlotLive || !playerIsAdminHere || !playerToken) return;
    setToken(playerToken);
  }, [adminSlotLive, playerIsAdminHere, playerToken]);

  const handleJoinRoom = async () => {
    if (!resolvedRoomId) return;
    // v2.213.0 - a "Discord role required" room answers with a reason
    // (no Discord link, missing role) or a pending request; say which.
    const outcome = await joinDetailed(resolvedRoomId, { name: roomName, slug, logoUrl: portal?.logo_url ?? null });
    if (!outcome.ok) {
      toast(outcome.message, 'error');
    } else if (outcome.status === 'pending') {
      toast(`Your request to join ${roomName} is waiting for a room admin.`, 'info');
    } else {
      toast(`Added ${roomName} to My Game Rooms.`, 'success');
    }
  };

  // W21 (WWS 2026-10-23) — leaving takes a confirm. TomatoGrass left the
  // event's room by accident from his phone with one tap; this (the user menu,
  // inside the room) is now the ONLY place to leave, and it asks first.
  const [confirmLeave, setConfirmLeave] = useState(false);
  const handleLeaveRoom = () => {
    if (resolvedRoomId) setConfirmLeave(true);
  };
  const leaveConfirmed = async () => {
    setConfirmLeave(false);
    if (!resolvedRoomId) return;
    const ok = await leaveRoom(resolvedRoomId);
    toast(ok ? `Left ${roomName}.` : 'Could not leave this room — try again.', ok ? 'info' : 'error');
  };

  // v2.80.0 — AUTO_APPROVE_GUILD_MEMBERS can resolve a join-request straight
  // to 'member'. `portal.viewer_status` (which `isGated` above is derived
  // from) came from the cached `getPortal` fetch and won't pick that up on
  // its own — invalidate + re-resolve so the gate drops without a full page
  // reload. 'pending' needs no portal change; RoomJoinGate tracks that itself.
  const handleRequestJoin = async (): Promise<'pending' | 'member' | null> => {
    if (!resolvedRoomId) return null;
    const status = await requestJoin(resolvedRoomId);
    if (status === 'member' && slug) {
      invalidatePortal(slug);
      try {
        setPortal(await getPortal(slug));
      } catch {
        // best-effort — RoomJoinGate still reflects 'member' locally even if
        // the re-fetch fails, so the user isn't stuck on a stale error.
      }
    }
    return status;
  };

  // Sprint 7 nav: Lobby | Scores | Picks* | Stats | Global
  // Picks is suppressed when no tournament in this room has winner-picks on
  // (v2.56.0 — was the room-level ENABLE_GAME_PICK_AWARD setting). Keep it
  // hidden during the initial fetch to avoid a flash of mismatched nav.
  // v2.39.0 — while gated, every room-scoped tab leads to a page that would
  // just 403 (each fetches its own gated endpoints) — only "Global" survives,
  // since /scoreboard isn't room-scoped.
  // `badge` generalizes what used to be a hardcoded `item.label === 'Lobby'`
  // check at the render site: 'dot' for "there's something new", 'count' for
  // "there are N things to act on".
  //
  // `section` drives the lit state via `navSectionForPath` (lib/navSections.ts)
  // — see that function for why NavLink's built-in matching can't do it. The
  // Global tab has no section on purpose: the room nav unmounts on /scoreboard,
  // so it is structurally unable to be active.
  type NavBadge = { kind: 'dot' } | { kind: 'count'; value: number; urgent: boolean };
  const navItems: Array<{ path: string; label: string; icon: React.ReactNode; section?: NavSection; tour?: string; badge?: NavBadge }> = [];
  if (!isGated && !isSuspended) {
    navItems.push({
      path: `/${slug}/lobby`,
      label: 'Lobby',
      icon: <MessageSquare size={16} />,
      section: 'lobby',
      badge: lobbyHasNew ? { kind: 'dot' } : undefined,
    });
    navItems.push({ path: `/${slug}`, label: 'Scores', icon: <Monitor size={16} />, section: 'scores', tour: 'nav-scores' });
    if (!pickAwardLoading && pickAwardEnabled) {
      navItems.push({
        path: `/${slug}/picks`,
        label: 'Picks',
        icon: <Gamepad2 size={16} />,
        section: 'picks',
        badge: pickAlerts && pickAlerts.count > 0
          ? { kind: 'count', value: pickAlerts.count, urgent: pickAlerts.urgent }
          : undefined,
      });
    }
    navItems.push({ path: `/${slug}/stats`, label: 'Stats', icon: <BarChart3 size={16} />, section: 'stats' });
    // v2.42.0 — Members/Players page. Static "Players" label in the nav
    // (reads fine whether the room is roster-based or score-poster-based);
    // the page itself flips its own header between "Members"/"Players"
    // depending on join_policy.
    navItems.push({ path: `/${slug}/members`, label: 'Players', icon: <Users size={16} />, section: 'players' });
  }
  navItems.push({ path: '/scoreboard', label: 'Global', icon: <Trophy size={16} /> });

  const activeNavSection = navSectionForPath(location.pathname, slug);

  return (
    <div className="h-[100dvh] bg-deep text-primary relative flex flex-col overflow-hidden">
      {/* G29 (v2.264.0): the carpet floor. First child, so it paints over
          this root's bg-deep; the nav and footer (z-40) and the positioned
          page content and ticker below paint over it. */}
      <ThemeFloor column={tigerColumnFor(location.pathname)} />
      {/* Stale-PWA "new version available" nudge — fixed position, renders
          regardless of room load state (portal loading/error/gated). */}
      <UpdateNudgeBanner />
      {/* Sprint 10 — resumes an anonymous submission draft after Discord OAuth. */}
      <PendingSubmissionWatcher roomSlug={slug} />
      {/* Public Nav Bar */}
      <nav aria-label="Room navigation" className="border-b border-border bg-surface/80 backdrop-blur-sm z-40 flex-shrink-0">
        {/* s20: top-of-screen bar under viewport-fit=cover — paddingTop grows
            for the status-bar/notch safe area without shrinking below the
            existing py-3 baseline on non-notched devices. */}
        <div
          className="max-w-5xl xl:max-w-6xl 2xl:max-w-7xl mx-auto px-4 sm:px-6 py-3 max-lg:pb-1 flex flex-wrap lg:flex-nowrap items-center gap-x-2 gap-y-1 sm:gap-x-3"
          style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}
        >
          {/* v2.45.5 mobile nav layout: three hard-separated regions so the
              room name and nav items can NEVER paint over each other —
              (1) brand (logo + the room switcher) never shrinks,
              (2) nav items live in their own scrollable middle region
              (left-aligned on phones so overflow stays reachable — flexbox
              can't scroll into start-side overflow under justify-end),
              (3) auth stays pinned at the right. G22: below lg the row
              wraps and the nav items take a full-width row of their own
              (`max-lg:order-last basis-full`, each item an equal share), so
              all six labels are whole: 12 px on a 360 px phone, and no
              longer scrolled out of sight on a tablet; lg+ (where the six
              fit, 1024 px) is the one row it always was. G26: the room name is the
              room switcher (components/RoomSwitcher.tsx), one line, its
              width capped in CSS (`.room-switch--inline`) so the six nav
              items still fit at 1024 px; the full name is its title. */}
          <div className="flex items-center gap-1.5 sm:gap-3 flex-shrink-0">
            <Link to="/" className="no-underline flex-shrink-0 flex items-center pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label="All game rooms" title="All game rooms">
              <img src="/arcaid-logo-wide-v2.png" alt="Arcaid" className="h-6 sm:h-9 w-auto flex-shrink-0" />
            </Link>
            {/* The inline switcher is sm+ only — phones get it in the
                centered brand row below the icons instead (user direction:
                the top-row name looked terrible squeezed next to the nav). */}
            <div className="hidden sm:block min-w-0">
              <RoomSwitcher variant="inline" current={switcherRoom} rooms={myRooms} loading={myRoomsLoading} signedIn={!!discordUser} />
            </div>
            {/* Visible "Join room" pill (owner request 2026-08-12) — reverses
                v2.38.0's menu-item-only decision: the UserMenu "Add to My
                Rooms" item was too buried for testers to find. Open rooms
                only (approval rooms hard-gate the page with their own Join
                flow), signed-in non-members only; disappears on join. Kept
                to one tiny pill so the s20/s21 mobile-header-tightness
                concern that motivated the original decision still holds. */}
            {playerToken && resolvedRoomId && !isRoomMember(resolvedRoomId) && joinPolicy !== 'approval' && (
              <button
                type="button"
                onClick={handleJoinRoom}
                data-testid="nav-join-room"
                className="relative flex-shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium border border-neon-cyan/50 bg-neon-cyan/10 text-neon-cyan hover:bg-neon-cyan/20 transition-colors cursor-pointer touch-manipulation pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:-translate-y-1/2"
              >
                <UserPlus size={12} />
                Join room
              </button>
            )}
          </div>
          {/* G26: when the row is tight (a long room name beside the
              switcher), the items give up padding, never their icons —
              `[&>svg]:shrink-0` and the badge wrapper's `shrink-0` keep the
              icons at 16 px (a flex item's svg otherwise shrinks first). */}
          <div className="flex-1 min-w-0 max-lg:order-last max-lg:basis-full flex items-center justify-start sm:justify-end gap-0.5 sm:gap-1 overflow-x-auto" data-tour="nav">
            {navItems.map(item => {
              const isActive = item.section != null && item.section === activeNavSection;
              return (
              <Link
                key={item.path}
                to={item.path}
                aria-label={item.label}
                aria-current={isActive ? 'page' : undefined}
                data-tour={item.tour}
                className={
                  `flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-2 min-h-11 min-w-11 max-lg:flex-1 px-0.5 sm:px-2 lg:px-3 py-1 sm:py-2 rounded transition-colors no-underline [&>svg]:shrink-0 ${
                    isActive ? 'ink-lead bg-lead/10' : 'text-muted hover:ink-lead'
                  }`
                }
              >
                {item.badge ? (
                  <span className="relative shrink-0">
                    {item.icon}
                    {item.badge.kind === 'dot' ? (
                      <span
                        data-testid={`nav-badge-dot-${item.label.toLowerCase()}`}
                        className="absolute -top-0.5 -right-0.5 w-2 h-2 bg-neon-cyan rounded-full"
                      />
                    ) : (
                      // Urgent (a pending pick with a running clock) reads
                      // magenta; the softer nudges (empty queue / ineligible
                      // head-of-queue) reuse the cyan the lobby dot already
                      // taught players means "worth a look".
                      //
                      // v2.70.0 — trimmed one step (16px -> 14px, 9px -> 8px
                      // type, tighter offsets) on the user's "just a tad too
                      // large" note. Both colour states and the 9+ cap are
                      // unchanged; this is dimensions only.
                      <span
                        data-testid={`nav-badge-count-${item.label.toLowerCase()}`}
                        aria-label={`${item.badge.value} pick ${item.badge.value === 1 ? 'item' : 'items'} need attention`}
                        className={`absolute -top-1 -right-1.5 min-w-3.5 h-3.5 px-0.5 flex items-center justify-center rounded-full text-[8px] font-bold leading-none text-deep ${
                          item.badge.urgent ? 'bg-neon-magenta' : 'bg-neon-cyan'
                        }`}
                      >
                        {item.badge.value > 9 ? '9+' : item.badge.value}
                      </span>
                    )}
                  </span>
                ) : item.icon}
                {/* s20: label now always visible — small stacked caption on mobile
                    (was icon-only, unlabeled for screen readers relying on visible
                    text), inline row label unchanged on sm+. G22: 12 px, never
                    cut (below lg their own row gives every item an equal share). */}
                <span className="text-xs sm:text-sm leading-none whitespace-nowrap">{item.label}</span>
              </Link>
              );
            })}
          </div>
          <div className="ml-auto flex items-center flex-shrink-0 gap-1 sm:gap-2">
            {/* v2.130.0 — the site-wide light/dark switch, in the room nav for
                the same reason it is on the global pages: "every page" needs
                the affordance. The 3-way form lives one click deeper, in the
                display-settings sheet and account settings. */}
            <GlobalThemeToggle />
            {/* G34c: signed-out visitors open Display settings here; signed-in ones use the user menu. */}
            {!discordUser && <span className="hidden sm:inline-flex" data-testid="display-button-bar"><DisplaySettingsButton /></span>}
            {/* Discord login / user menu */}
            {discordUser ? (
              <UserMenu
                user={discordUser}
                slug={slug}
                hasAdminToken={hasAdminToken}
                onLogout={logoutPlayer}
                roomMembership={resolvedRoomId ? {
                  roomName,
                  isMember: isRoomMember(resolvedRoomId),
                  onJoin: handleJoinRoom,
                  onLeave: handleLeaveRoom,
                } : undefined}
              />
            ) : (
              <LoginButtons
                onDiscordLogin={() => slug && loginWithDiscord(slug, location.pathname + location.search)}
                onGoogleLogin={() => slug && loginWithGoogle(slug, location.pathname + location.search)}
                label="Login"
                className="ml-1 sm:ml-2"
                buttonClassName="min-h-11 min-w-11 justify-center sm:min-h-0 sm:min-w-0 pointer-coarse:min-h-11"
                nudgeTitle={portal?.discord_enabled !== false ? 'Sign in with Discord to get DM notifications and tournament picks.' : undefined}
              />
            )}
          </div>
        </div>
        {/* Mobile brand row — centered under the nav icons: the room
            switcher, the same button as the sm+ inline one (the room's
            Leaderboard Branding logo + its SCOREBOARD_TITLE, Arcaid
            standard style), opening the same menu of the viewer's rooms. */}
        <div className="sm:hidden relative flex justify-center px-4 pb-2 -mt-0.5 min-w-0" data-testid="brandrow">
          <RoomSwitcher variant="brandrow" current={switcherRoom} rooms={myRooms} loading={myRoomsLoading} signedIn={!!discordUser} />
          {/* G34c: on a phone the signed-out Display button sits here, right of the room name, so the top bar stays as it was. */}
          {!discordUser && <DisplaySettingsButton className="absolute right-4 top-1/2 -translate-y-[60%]" />}
        </div>
      </nav>

      {/* Page Content. `relative` keeps it above the carpet floor. */}
      <div className="relative flex-1 min-h-0 overflow-y-auto">
        {portalError ? (
          <div className="flex flex-col items-center justify-center py-16 gap-2 text-center px-4">
            <p className="font-pixel text-neon-coral text-lg mb-1">Room not found</p>
            <p className="text-muted text-sm">We couldn't find a room at this address.</p>
          </div>
        ) : !portal ? (
          portalWaiting ? (
            <div role="status">
              <LoadingState message="Can't reach this room right now. Trying again..." />
            </div>
          ) : (
            <LoadingState message="Loading room..." />
          )
        ) : isSuspended ? (
          // S22 Phase 2 (v2.44.0) — styled like the approval-gate shell below:
          // centered message, room branding withheld (the minimal portal
          // response has no logo_url), no login CTA needed.
          <div className="flex flex-col items-center justify-center flex-1 px-6 py-16 text-center">
            <h1 className="font-display text-2xl font-bold mb-2">{portal.name}</h1>
            <div className="flex items-center gap-2 text-neon-coral mb-2">
              <span className="font-medium">This room has been suspended</span>
            </div>
            <p className="text-muted text-sm max-w-sm">
              This room is temporarily hidden pending review. Check back later.
            </p>
          </div>
        ) : !resolvedRoomId ? (
          <LoadingState message="Loading room..." />
        ) : isGated ? (
          <RoomJoinGate
            portal={portal}
            discordUser={discordUser}
            onLoginDiscord={() => slug && loginWithDiscord(slug, location.pathname + location.search)}
            onLoginGoogle={() => slug && loginWithGoogle(slug, location.pathname + location.search)}
            onRequestJoin={handleRequestJoin}
          />
        ) : (
          /* v2.13.16 — PlayerQuickViewProvider so PlayerNameLink calls from
              any public page can open the player preview modal.
              S18 — RoomContext is provided here (outside PlayerQuickViewProvider)
              so every page under the Outlet gets slug→room resolution for free. */
          <RoomContext.Provider value={roomCtx}>
            {/* v2.48.0 — first-login player tutorial. Mounted only once the
                RoomJoinGate has resolved, so a gated/suspended/loading room
                never shows it. See docs/contracts/first-login-tutorial-contract.md. */}
            <TourController />
            {/* B2.2 - a host's live message, on whichever room page is open. */}
            {resolvedRoomId && <RoomMessageToast roomId={resolvedRoomId} />}
            {/* v2.72.0 (Discord HQ) — "we couldn't DM you" / "set up
                notifications" nudge. Renders nothing for guests, for users
                with no pending nudge, and in Discord-connected rooms. */}
            {/* W83 / G13 — ONE row of room-page notices, rendered here once
                into a stable node (`noticeContainer`) so nothing remounts. Each
                page puts <RoomNoticeSlot /> after its own header and the node
                moves into it; with no slot it sits at the top of the content
                (the fallback wrapper below). Every notice is dismissible (X, or
                swipe on touch — lib/roomNotices.ts). */}
            {resolvedRoomId && createPortal(
              <>
                {/* v2.72.0 (Discord HQ) — "we couldn't DM you" / "set up
                    notifications" nudge. Renders nothing for guests, for users
                    with no pending nudge, and in Discord-connected rooms. */}
                <NotificationNudgeBanner roomDiscordEnabled={portal?.discord_enabled !== false} roomId={resolvedRoomId} />
                {/* v2.141.0 — live/upcoming event discovery. Rendered at the
                    layout so every public page carries it. Suppressed on the
                    event pages themselves — a banner linking to the page you
                    are on is noise. */}
                {!location.pathname.includes('/events/') && (
                  <EventBanner roomId={resolvedRoomId} roomSlug={slug || ''} roomName={roomName} />
                )}
                {/* W27.3 (ADR 0033 §5) — does each of the viewer's paired
                    Witness devices send here? Renders nothing for guests and
                    players with no paired device. */}
                <WitnessScoresGoTo roomId={resolvedRoomId} roomSlug={slug} />
              </>,
              noticeContainer,
            )}
            {resolvedRoomId && !noticeSlotEl && (
              <div className="max-w-5xl mx-auto px-4 sm:px-6 pt-3 w-full" ref={setNoticeFallbackEl} />
            )}
            <RoomNoticeSlotContext.Provider value={noticeSlotApi}>
              <PlayerQuickViewProvider>
                <Outlet />
              </PlayerQuickViewProvider>
            </RoomNoticeSlotContext.Provider>
          </RoomContext.Provider>
        )}
      </div>

      {/* s21 — lobby feed ticker, scoreboard page only. In-flow above the
          footer (was fixed-bottom inside Scoreboard.tsx, painting over the
          Privacy/Terms links). Renders null while the feed is empty. */}
      {isScoreboard && resolvedRoomId && !portalError && !isGated && (
        <ScoreboardTicker roomId={resolvedRoomId} />
      )}

      {/* Slim legal footer — flex-shrink-0 so it sits below the scroll region.
          s21: owns the safe-area bottom inset under viewport-fit=cover (was on
          the fixed ticker). G22: 12 px; on a touch screen each link is a 44 px
          target and gives up the footer's own padding, so it grows by less. */}
      <footer
        className="flex-shrink-0 border-t border-border pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] pointer-coarse:pt-0 pointer-coarse:pb-[env(safe-area-inset-bottom)] px-4 flex items-center justify-center gap-3 text-xs text-faint z-40"
      >
        <Link to="/privacy" className={`hover:text-neon-cyan transition-colors no-underline ${FOOTER_TOUCH}`}>Privacy</Link>
        <span aria-hidden="true">·</span>
        <Link to="/terms" className={`hover:text-neon-cyan transition-colors no-underline ${FOOTER_TOUCH}`}>Terms</Link>
        {/* S22 Phase 1 (v2.43.0) — discreet, signed-in-only report affordance. */}
        {discordUser && resolvedRoomId && (
          <>
            <span aria-hidden="true">·</span>
            <button
              onClick={() => setShowReportRoom(true)}
              className={`hover:text-neon-magenta transition-colors bg-transparent border-0 p-0 cursor-pointer text-xs text-faint ${FOOTER_TOUCH}`}
            >
              Report room
            </button>
          </>
        )}
      </footer>

      {confirmLeave && (
        <ConfirmModal
          {...leaveRoomConfirm(roomName)}
          onConfirm={leaveConfirmed}
          onCancel={() => setConfirmLeave(false)}
        />
      )}
      {showReportRoom && resolvedRoomId && (
        <ReportContentModal
          title="Report this room"
          targetLabel={roomName}
          endpoint={`/global/rooms/${resolvedRoomId}/report`}
          onClose={() => setShowReportRoom(false)}
        />
      )}

      {/* Scanline overlay */}
      <div className="fixed inset-0 pointer-events-none z-50 scanlines" />
    </div>
  );
}
