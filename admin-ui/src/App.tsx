import { lazy, Suspense, useState } from 'react';
import { Routes, Route, Navigate, useParams } from 'react-router-dom';
import { ToastProvider } from './components/ToastProvider';
import { ThemeProvider } from './components/ThemeProvider';
import DisplaySettingsHost from './components/DisplaySettingsHost';
import { ViewerAuthProvider } from './contexts/ViewerAuthProvider';
import LoadingState from './components/LoadingState';
import ChunkErrorBoundary from './components/ChunkErrorBoundary';
import EnvironmentBanner from './components/EnvironmentBanner';

// Layouts
import PublicLayout from './components/PublicLayout';

// S17 — the ENTIRE admin surface (both layouts + every subtree page) is
// code-split via React.lazy: a QR-scanning player must never download admin
// code. Vite emits one chunk per lazy import, fetched on first admin
// navigation; the single <Suspense> around <Routes> shows the standard
// spinner during that fetch. Public/player pages stay static — they are the
// latency-critical path.
const SuperAdminLayout = lazy(() => import('./components/SuperAdminLayout'));
const RoomAdminLayout = lazy(() => import('./components/RoomAdminLayout'));

// Pages — Super Admin (lazy)
import LandingPage from './pages/LandingPage';
import Login from './pages/Login';
const SuperAdminDashboard = lazy(() => import('./pages/SuperAdminDashboard'));
const GameRoomManager = lazy(() => import('./pages/GameRoomManager'));
const GlobalSettings = lazy(() => import('./pages/GlobalSettings'));
const Backups = lazy(() => import('./pages/Backups'));
const Logs = lazy(() => import('./pages/Logs'));
const StyleCatalogue = lazy(() => import('./pages/StyleCatalogue'));
const StyleGuide = lazy(() => import('./pages/StyleGuide'));
const GlobalCatalogue = lazy(() => import('./pages/GlobalCatalogue'));
const CatalogueApproval = lazy(() => import('./pages/CatalogueApproval'));
const GameNameReconcile = lazy(() => import('./pages/GameNameReconcile'));
const Reports = lazy(() => import('./pages/Reports'));

// Pages — Room Admin (lazy)
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Tournaments = lazy(() => import('./pages/Tournaments'));
const GameLibrary = lazy(() => import('./pages/GameLibrary'));
const Leaderboard = lazy(() => import('./pages/Leaderboard'));
const Rankings = lazy(() => import('./pages/Rankings'));
const Stats = lazy(() => import('./pages/Stats'));
const History = lazy(() => import('./pages/History'));
const Settings = lazy(() => import('./pages/Settings'));
const Help = lazy(() => import('./pages/Help'));
const ActivityLog = lazy(() => import('./pages/ActivityLog'));
const SuperAdminActivity = lazy(() => import('./pages/SuperAdminActivity'));
const CabinetFrame = lazy(() => import('./pages/CabinetFrame'));
const SuperAdminAppeals = lazy(() => import('./pages/SuperAdminAppeals'));
const SuperAdminWitnessReleases = lazy(() => import('./pages/SuperAdminWitnessReleases'));
const GameStates = lazy(() => import('./pages/GameStates'));
const Identity = lazy(() => import('./pages/Identity'));
const JoinRequests = lazy(() => import('./pages/JoinRequests'));
const IdentityClaims = lazy(() => import('./pages/IdentityClaims'));
const PickExceptions = lazy(() => import('./pages/PickExceptions'));
const RoomAdminMembers = lazy(() => import('./pages/RoomAdminMembers'));
const RoomAdminWitness = lazy(() => import('./pages/RoomAdminWitness'));
const LobbyAdmin = lazy(() => import('./pages/LobbyAdmin'));

// Pages — Public
import Scoreboard from './pages/Scoreboard';
import PlayerDetail from './pages/PlayerDetail';
import GameDetail from './pages/GameDetail';
import Picks from './pages/Picks';
import MysteryAwardPage from './pages/MysteryAwardPage';
import Lobby from './pages/Lobby';
import PublicStats from './pages/PublicStats';
import PublicHistory from './pages/PublicHistory';
import TournamentDetail from './pages/TournamentDetail';
import EventDetail from './pages/EventDetail';
import ThrowdownDetail from './pages/ThrowdownDetail';
import RankingsFullStandings from './pages/RankingsFullStandings';
import ComparePlayers from './pages/ComparePlayers';
import CreateRoom from './pages/CreateRoom';
import RoomMembers from './pages/RoomMembers';

// Pages — Kiosk
import KioskScoreboard from './pages/KioskScoreboard';

// Pages — Standalone
import ScoreSubmit from './pages/ScoreSubmit';

// Pages — Global (non-room-scoped)
import GlobalScoreboard from './pages/GlobalScoreboard';
import Standings from './pages/Standings';
import GlobalGameDetail from './pages/GlobalGameDetail';

// Pages — Social
import Friends from './pages/Friends';

// Pages — Account
import AccountSettings from './pages/AccountSettings';
import MyTables from './pages/MyTables';

// Pages — Stats (v2.82.0, My Stats)
import MyStats from './pages/MyStats';

// Pages — a score photo waiting for its game (B19)
import ShareIntake from './pages/ShareIntake';
import PhotoPasteHost from './components/PhotoPasteHost';

// Pages — Legal (static, public)
import Privacy from './pages/Privacy';
import Terms from './pages/Terms';

// Pages — Auth
import RoomLogin from './pages/RoomLogin';
import DiscordCallback from './pages/DiscordCallback';
import GoogleCallback from './pages/GoogleCallback';
import InviteAccept from './pages/InviteAccept';
import TournamentInvite from './pages/TournamentInvite';
import WitnessInstall from './pages/WitnessInstall';
import WitnessPair from './pages/WitnessPair';
import WitnessPairEntry from './pages/WitnessPairEntry';
import WitnessInvite from './pages/WitnessInvite';

function NavigateToRoomLogin() {
  const { slug } = useParams();
  return <Navigate to={`/${slug}/login`} replace />;
}

function FreeplayRedirect() {
  const { slug } = useParams();
  return <Navigate to={`/${slug}?tab=all-games`} replace />;
}

function PlayersToStatsRedirect() {
  const { slug } = useParams();
  return <Navigate to={`/${slug}/stats?view=players`} replace />;
}

/**
 * Sprint 9: `/:slug/games` was the winner-picks page; renamed to `/:slug/picks`.
 * Preserves query string so stale Discord DM links (`?t=<tournamentId>`) keep working.
 */
function GamesToPicksRedirect() {
  const { slug } = useParams();
  const search = window.location.search;
  return <Navigate to={`/${slug}/picks${search}`} replace />;
}

function App() {
  const [, setAuthed] = useState(false);

  return (
    <ToastProvider>
      {/* S17: one Suspense boundary for every lazy admin chunk — the fallback
          renders while a first-visit admin chunk downloads. The error
          boundary catches stale-chunk failures after a deploy (auto-reload
          once, then a manual retry screen). */}
      <PhotoPasteHost />
      {/* X4: a copy that is not production says so on every page. */}
      <EnvironmentBanner />
      <ChunkErrorBoundary>
      <Suspense fallback={<LoadingState />}>
      <Routes>
        {/* Landing page */}
        <Route path="/" element={<ViewerAuthProvider><LandingPage /></ViewerAuthProvider>} />

        {/* Super admin login — deliberately obscure URL (owner ask, 2026-08-19).
            The old /login confused room admins into the __super__ OAuth flow
            (RetroTechX lockout); mistaken visits now land on the public
            landing page instead of an admin login form. */}
        <Route path="/superadmin" element={<Login onLogin={() => setAuthed(true)} />} />
        <Route path="/login" element={<Navigate to="/" replace />} />

        {/* Discord OAuth callback */}
        <Route path="/auth/discord/callback" element={<DiscordCallback onLogin={() => setAuthed(true)} />} />

        {/* Google OAuth callback */}
        <Route path="/auth/google/callback" element={<GoogleCallback onLogin={() => setAuthed(true)} />} />

        {/* Invite acceptance (public) */}
        <Route path="/invite/:token" element={<InviteAccept />} />
        {/* Tournament invite link (v2.179.0, W39) — a PLAYER joins an invite-only tournament */}
        <Route path="/tournament-invite/:code" element={<ViewerAuthProvider><TournamentInvite /></ViewerAuthProvider>} />

        {/* W103 — Arcaid Witness install guide and pair-by-phone (global pages, before /:slug) */}
        <Route path="/witness/install" element={<ViewerAuthProvider><WitnessInstall /></ViewerAuthProvider>} />
        <Route path="/pair" element={<WitnessPairEntry />} />
        <Route path="/pair/:code" element={<ViewerAuthProvider><WitnessPair /></ViewerAuthProvider>} />
        {/* W131.3 (ADR 0045) — join a shared Witness device by an owner's invite link */}
        <Route path="/witness-invite/:code" element={<ViewerAuthProvider><WitnessInvite /></ViewerAuthProvider>} />

        {/* Legal pages (static, public — must precede the /:slug dynamic route) */}
        <Route path="/privacy" element={<Privacy />} />
        <Route path="/terms" element={<Terms />} />

        {/* Super admin routes */}
        <Route path="/admin" element={<SuperAdminLayout />}>
          <Route index element={<Navigate to="/admin/dashboard" replace />} />
          <Route path="dashboard" element={<SuperAdminDashboard />} />
          <Route path="rooms" element={<GameRoomManager />} />
          {/* Master Library consolidated into Global Catalogue (2026-07). Redirect old links. */}
          <Route path="library" element={<Navigate to="/admin/catalogue" replace />} />
          <Route path="styles" element={<StyleCatalogue />} />
          <Route path="style-guide" element={<StyleGuide />} />
          <Route path="catalogue" element={<GlobalCatalogue />} />
          <Route path="catalogue/approvals" element={<CatalogueApproval />} />
          <Route path="game-names" element={<GameNameReconcile />} />
          <Route path="reports" element={<Reports />} />
          <Route path="backups" element={<Backups />} />
          <Route path="activity" element={<SuperAdminActivity />} />
          <Route path="appeals" element={<SuperAdminAppeals />} />
          <Route path="witness-releases" element={<SuperAdminWitnessReleases />} />
          <Route path="logs" element={<Logs />} />
          <Route path="settings" element={<GlobalSettings />} />
        </Route>

        {/* Room login */}
        <Route path="/:slug/login" element={<RoomLogin onLogin={() => setAuthed(true)} />} />

        {/* Redirect /:slug/admin/login → /:slug/login */}
        <Route path="/:slug/admin/login" element={<NavigateToRoomLogin />} />

        {/* Room admin routes */}
        <Route path="/:slug/admin" element={<RoomAdminLayout />}>
          <Route index element={<Navigate to="dashboard" replace />} />
          <Route path="dashboard" element={<Dashboard />} />
          <Route path="tournaments" element={<Tournaments />} />
          <Route path="library" element={<GameLibrary />} />
          <Route path="leaderboard" element={<Leaderboard />} />
          <Route path="rankings" element={<Rankings />} />
          <Route path="stats" element={<Stats />} />
          <Route path="history" element={<History />} />
          <Route path="games" element={<GameStates />} />
          <Route path="lobby" element={<LobbyAdmin />} />
          <Route path="styles" element={<StyleCatalogue />} />
          <Route path="identity" element={<Identity />} />
          <Route path="members" element={<RoomAdminMembers />} />
          <Route path="witness" element={<RoomAdminWitness />} />
          <Route path="join-requests" element={<JoinRequests />} />
          <Route path="identity-claims" element={<IdentityClaims />} />
          <Route path="pick-exceptions" element={<PickExceptions />} />
          <Route path="activity" element={<ActivityLog />} />
          <Route path="settings" element={<Settings />} />
          <Route path="help" element={<Help />} />
        </Route>

        {/* Friends (global, requires Discord login) */}
        <Route path="/friends" element={<ViewerAuthProvider><Friends /></ViewerAuthProvider>} />

        {/* Account settings (global, requires Discord login) */}
        <Route path="/account/settings" element={<ViewerAuthProvider><AccountSettings /></ViewerAuthProvider>} />
        {/* C2 - My Tables (global, requires login) */}
        <Route path="/account/tables" element={<ViewerAuthProvider><MyTables /></ViewerAuthProvider>} />

        {/* My Rooms retired (G35c): your rooms are on the landing page. Old links and bookmarks land there. */}
        <Route path="/my-rooms" element={<Navigate to="/" replace />} />

        {/* My Stats (global, requires Discord login; v2.82.0) */}
        <Route path="/my-stats" element={<ViewerAuthProvider><MyStats /></ViewerAuthProvider>} />

        {/* Create Room (global, requires Discord login) */}
        <Route path="/create-room" element={<ViewerAuthProvider><CreateRoom /></ViewerAuthProvider>} />

        {/* Global scoreboard (cross-room aggregate, public) */}
        <Route path="/scoreboard" element={<ViewerAuthProvider><GlobalScoreboard /></ViewerAuthProvider>} />
        {/* B32.2: Arcaid Points across every table (public) */}
        <Route path="/standings" element={<ViewerAuthProvider><Standings /></ViewerAuthProvider>} />
        <Route path="/games/:globalGameId" element={<ViewerAuthProvider><GlobalGameDetail /></ViewerAuthProvider>} />

        {/* B19: a photo you already took, then which game it is for. A GET of
            /share-target is only ever a reload after a share; the POST is
            answered by the service worker (or, without one, the server). */}
        <Route path="/share" element={<ViewerAuthProvider><ShareIntake /></ViewerAuthProvider>} />
        <Route path="/share-target" element={<Navigate to="/share" replace />} />

        {/* W132.3 (ADR 0046): the page the server's headless browser screenshots for the cabinet's pictures. Lazy, no layout. */}
        <Route path="/cabinet-frame" element={<CabinetFrame />} />

        {/* Kiosk mode (standalone, no layout wrapper) */}
        <Route path="/:slug/kiosk" element={<KioskScoreboard />} />

        {/* QR code score submission (standalone, with viewer auth for Discord prepopulation) */}
        <Route path="/:slug/submit/:gameId" element={<ViewerAuthProvider><ScoreSubmit /></ViewerAuthProvider>} />

        {/* v2.136.0 (ADR 0018) — a Throwdown has no room, so its route sits
            outside the /:slug group. The code is the whole address. */}
        <Route path="/throwdown/:code" element={<ViewerAuthProvider><ThrowdownDetail /></ViewerAuthProvider>} />

        {/* Public room routes */}
        <Route path="/:slug" element={<ViewerAuthProvider><PublicLayout /></ViewerAuthProvider>}>
          <Route index element={<Scoreboard />} />
          <Route path="lobby" element={<Lobby />} />
          <Route path="players" element={<PlayersToStatsRedirect />} />
          <Route path="players/:id" element={<PlayerDetail />} />
          <Route path="members" element={<RoomMembers />} />
          <Route path="picks" element={<Picks />} />
          <Route path="mystery-award" element={<MysteryAwardPage />} />
          <Route path="games" element={<GamesToPicksRedirect />} />
          <Route path="games/:name" element={<GameDetail />} />
          <Route path="freeplay" element={<FreeplayRedirect />} />
          <Route path="stats" element={<PublicStats />} />
          <Route path="history" element={<PublicHistory />} />
          <Route path="tournaments/:tournamentId" element={<TournamentDetail />} />
          {/* v2.135.0 (ADR 0017) — the public face of a Live Event, and the
              target of its shareable link. P5's Throwdowns reuse this page. */}
          <Route path="events/:id" element={<EventDetail />} />
          <Route path="rankings/:groupId" element={<RankingsFullStandings />} />
          <Route path="compare" element={<ComparePlayers />} />
        </Route>
      </Routes>
      </Suspense>
      </ChunkErrorBoundary>
    </ToastProvider>
  );
}

function AppWithTheme() {
  return (
    <ThemeProvider>
      <App />
      {/* v2.132.0 — the Display settings sheet, mounted ONCE outside the
          route table so the user-menu item that opens it works on every
          page instead of only the room scoreboard. */}
      <DisplaySettingsHost />
    </ThemeProvider>
  );
}

export default AppWithTheme;
