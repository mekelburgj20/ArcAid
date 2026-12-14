import { useContext, useEffect, useState, useRef, useMemo, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Lock, Plus, Minus, Camera, Upload, ChevronRight } from 'lucide-react';
import { WitnessFlagMark, VerifiedMark, type WitnessVerdict } from './WitnessBadge';
import QRCode from 'qrcode';
import ScorePhotoModal from './ScorePhotoModal';
import GameInfoPopup from './scoreboard/GameInfoPopup';
import FitRowName from './scoreboard/FitRowName';
import { fetchScoreCounts } from './scoreboard/scoreCountsBatcher';
import { tournamentChipLabel } from './scoreboard/tournamentChip';
import CardAttemptStart from './scoreboard/CardAttemptStart';
import CardAtGamesJoin from './scoreboard/CardAtGamesJoin';
import { looksLikeUserId } from '../lib/looksLikeUserId';
import CardEventLink from './scoreboard/CardEventLink';
import { resolveRowClick, opensQuickView, QUICK_VIEW_HINT } from '../lib/scoreGesture';
import { AnonymousAvatarIcon } from '../assets/icons/ThemedIcons';
// ShowcaseThemeConfig imported via SHOWCASE_THEMES lookup in RankingGroupCard
import { SHOWCASE_THEMES, DEFAULT_SHOWCASE_THEME } from '../lib/scoreboardThemes';
import { formatScore, parseServerDate } from '../lib/format';
import { getTournamentColorHex, getTournamentInk } from '../lib/tournamentColors';
import { resolveAvatarUrl } from '../lib/avatar';
import { roomFetch } from '../lib/roomFetch';
import { ThemePolarityContext } from '../lib/themePolarity';
import { CARD_TITLE, cardTitleMinHeight } from '../hooks/useLevelCardTitles';

// --- Shared interfaces ---

export interface RankedEntry {
  rank: number;
  discord_user_id: string;
  iscored_username: string;
  /** v2.8.0: user-chosen global display name. Renders in place of iscored_username when set. */
  display_name?: string | null;
  score: number;
  avatar_hash?: string | null;
  /** v2.74.0 (S24.1): full avatar URL (Google-linked users). Preferred over avatar_hash. */
  avatar_url?: string | null;
  /**
   * v2.58.0 (ADR 0016) — per-score provenance. `engine` is what produced the
   * score (and the only thing that determines comparability); `device` is what
   * it ran on. Both are `'unknown'` rather than null when unrecorded. Optional
   * on this shared type because several endpoints ship ranking rows without
   * them; render via `ProvenanceTags`, which handles the absent case.
   */
  engine?: string | null;
  device?: string | null;
  /** @deprecated v2.58.0 — superseded by `engine` + `device`. */
  platform?: string | null;
  /**
   * v2.78.0 — true when an admin has verified this score (S23.7's
   * verify/unverify loop, resolved at read time by
   * `LeaderboardService.hydrate`). Not every endpoint that ships a
   * `RankedEntry` resolves it — absent/undefined renders the same as false.
   */
  verified?: boolean;
  /**
   * v2.108.0 (B3) — the `score_history.id` this collapsed entry was built
   * from. What the per-row delete acts on. Absent from producers that don't
   * resolve it, in which case the row simply isn't deletable from here.
   */
  history_id?: number | null;
  /** v2.108.0 — `score_history.source` of that same row. */
  source?: string | null;
  /**
   * v2.108.0 — RAW `score_history.submitted_by_user_id`: the ONLY ownership
   * claim. `discord_user_id` above is a RESOLVED DISPLAY identity (an
   * `iscored:*` synthetic resolves through `user_mappings`), so gating
   * self-delete or own-row interaction on it would hand an alias holder rights
   * over rows they never submitted.
   */
  submitted_by_user_id?: string | null;
  /**
   * v2.109.0 (score-gesture-photos) — `score_history.photo_url` of the SAME
   * row `history_id` points at. Drives the quick popup's camera glyph +
   * click-to-view-photo affordance on the MAIN ranked row. Optional because
   * not every `RankedEntry` producer resolves it.
   */
  photo_url?: string | null;
  /**
   * v2.190.0 (W22) — the Arcaid Witness verdict of this score. Present ONLY on
   * an event round's rows (derived server-side from the round board); absent
   * everywhere else. Cards mark a `flagged` one; the game page shows the badge.
   */
  witness?: WitnessVerdict | null;
}

/**
 * Resolves the user-facing player name. Use everywhere a player name renders.
 * Matching/keying logic should still use `iscored_username` (stable identifier);
 * only display strings should call this.
 */
export function playerName(e: { iscored_username: string; display_name?: string | null }): string {
  if (e.display_name) return e.display_name;
  return looksLikeUserId(e.iscored_username) ? 'A player' : e.iscored_username;
}

export interface GameLeaderboard {
  gameId: string;
  gameName: string;
  displayName?: string | null;
  tournamentName: string;
  tournamentType: string;
  /** v2.4.0: true when this card is a pinned standalone game (no tournament). */
  isPinned?: boolean;
  imageUrl: string | null;
  gameStatus: string;
  catalogueStyleId: string | null;
  logoStyleId: string | null;
  bgStyleId: string | null;
  styleHeaderDisabled: boolean;
  /** v2.115.0 — per-game background framing. Null on each axis = unframed
   *  (100% zoom, centred), which renders exactly as it did before. */
  bgZoom?: number | null;
  bgPosX?: number | null;
  bgPosY?: number | null;
  bgHasBg?: number | null;
  logoHasHeader?: number | null;
  catHasBg?: number | null;
  catHasHeader?: number | null;
  externalUrl?: string | null;
  notes?: string | null;
  rankings: RankedEntry[];
  nextMaintenanceAt?: string | null;
  globalGameId?: string | null;
  /** v2.236.0 (B23) — the owning tournament (null on a pinned board); the
   *  room board groups a tournament's finished cards into one pile by it. */
  tournamentId?: string | null;
  /** v2.236.0 (B23) — when a COMPLETED card's run ended (ISO); null while live. */
  endedAt?: string | null;
  /**
   * A51.5 — the VPS table this run's pick chose (open cards only): `label` is
   * "<authors> v<version>", built by the server so the card and the Discord
   * post agree. Null/absent when the pick named no table.
   */
  playTable?: { vpsTableId: string; label: string; downloadUrl: string | null; downloadHost: string | null } | null;
  /**
   * v2.190.0 (W22) — event rounds only. Under 'prevent' the round's flagged
   * scores are left out of `rankings` and listed here (shown, never ranked).
   */
  notCounted?: Array<Omit<RankedEntry, 'rank'>>;
  witnessFlagMode?: 'prevent' | 'flag';
  /** B36 — event rounds only: the event's readable address (`/:slug/events/<this>`). */
  eventSlug?: string | null;
  /** Every score of the round's verdict, by `score_history.id` (history expand). */
  witnessByHistoryId?: Record<string, WitnessVerdict>;
}

export interface RankingGroupData {
  group: {
    id: string;
    name: string;
    description: string;
    rank_method: string;
    best_n: number;
    min_games: number;
    /** v2.31.0 — underlying tournaments (id/name/type) for colored chips.
     *  Optional: absent on stale/cached responses predating this field. */
    tournaments?: { id: string; name: string; type: string }[];
    /** v2.9x (ranking-card backgrounds, owner-designed 2026-08-09) — admin-
     *  assigned style_catalogue id for this group's card background. Snake
     *  case like the rest of `group` (unlike GameLeaderboard, which is
     *  camelCase) — this whole object is a passthrough of the BE row shape. */
    bg_style_id?: string | null;
    /** has_background flag of the resolved style; null/undefined when no
     *  style is assigned or the style lacks a background image. */
    bg_has_bg?: number | null;
  };
  rankings: Array<{
    rank: number;
    iscored_username: string;
    /** v2.8.0: user-chosen global display name. */
    display_name?: string | null;
    discord_user_id?: string;
    total_points: number;
    games_played: number;
    avatar_hash?: string | null;
    /** v2.74.0 (S24.1): full avatar URL (Google-linked users). */
    avatar_url?: string | null;
  }>;
}

// --- Constants ---

export const TOURNAMENT_COLORS: Record<string, string> = {
  DG:       'border-neon-magenta/50',
  'WG-VPXS': 'border-neon-blue/50',
  'WG-VR':  'border-neon-purple/50',
  MG:       'border-neon-coral/50',
};

export const RANKINGS_TOP_N = 10;

/** `onDark` is the same hue light enough to read on a card that is always dark. */
export const TOURNAMENT_BADGE_COLORS: Record<string, { bg: string; text: string; border: string; onDark: string }> = {
  DG:       { bg: 'rgba(236,72,153,0.15)', text: '#ec4899', border: 'rgba(236,72,153,0.3)', onDark: 'var(--sb-on-dark-tag-dg)' },
  'WG-VPXS': { bg: 'rgba(59,130,246,0.15)', text: '#3b82f6', border: 'rgba(59,130,246,0.3)', onDark: 'var(--sb-on-dark-tag-wg)' },
  'WG-VR':  { bg: 'rgba(168,85,247,0.15)', text: '#a855f7', border: 'rgba(168,85,247,0.3)', onDark: 'var(--sb-on-dark-tag-wg-vr)' },
  MG:       { bg: 'rgba(251,146,60,0.15)', text: '#fb923c', border: 'rgba(251,146,60,0.3)', onDark: 'var(--sb-on-dark-tag-mg)' },
};

export const METHOD_LABELS: Record<string, { label: string; scoreLabel: string }> = {
  max_10: { label: 'Max 10', scoreLabel: 'Points' },
  average_rank: { label: 'Average Rank', scoreLabel: 'Avg Rank' },
  best_game_papa: { label: 'Best Game (PAPA)', scoreLabel: 'Points' },
  best_game_linear: { label: 'Countdown', scoreLabel: 'Points' },
};

// --- Helper functions ---

export function getTournamentBorderColor(type: string): string {
  if (!type) return 'border-border';
  const upper = type.toUpperCase();
  return TOURNAMENT_COLORS[upper] ?? 'border-border';
}

export function getTitleStyleClass(style: string): string {
  switch (style) {
    case 'glow': return 'title-glow';
    case 'retro': return 'title-retro';
    case 'pixel': return 'title-pixel';
    case 'neon-magenta': return 'title-neon-magenta';
    case 'chrome': return 'title-chrome';
    case 'fire': return 'title-fire';
    case 'plasma': return 'title-plasma';
    case 'backglass': return 'title-backglass';
    case 'marquee': return 'title-marquee';
    case 'shadow': return 'title-shadow';
    case 'outlined': return 'title-outlined';
    // Global-Scoreboard-matched set (owner ask, 2026-08-15).
    case 'arcade-red': return 'title-arcade-red';
    case 'arcade-cyan': return 'title-arcade-cyan';
    case 'arcade-amber': return 'title-arcade-amber';
    case 'arcade-green': return 'title-arcade-green';
    case 'holo': return 'title-holo';
    default: return '';
  }
}

/**
 * Returns an inline fontSize value for scoreboard title sizes.
 * These are deliberately larger than Tailwind defaults for impact on scoreboards.
 */
const TITLE_SIZE_PX: Record<string, string> = {
  xs: '16px',
  sm: '20px',
  base: '28px',
  lg: '36px',
  xl: '44px',
  '2xl': '56px',
  '3xl': '68px',
  '4xl': '80px',
};

export function getTitleSizeStyle(size: string): string {
  return TITLE_SIZE_PX[size] || TITLE_SIZE_PX.sm;
}

/** @deprecated Use getTitleSizeStyle() for inline fontSize instead */
export function getTitleSizeClass(size: string): string {
  // Keep backward compat but map to custom sizes via CSS custom properties
  switch (size) {
    case 'xs': return 'text-[16px]';
    case 'sm': return 'text-[20px]';
    case 'base': return 'text-[28px]';
    case 'lg': return 'text-[36px]';
    case 'xl': return 'text-[44px]';
    case '2xl': return 'text-[56px]';
    case '3xl': return 'text-[68px]';
    case '4xl': return 'text-[80px]';
    default: return 'text-[20px]';
  }
}

// --- Player Avatar Component ---

const AVATAR_COLORS = [
  'bg-neon-magenta', 'bg-neon-cyan', 'bg-neon-green', 'bg-neon-amber',
  'bg-neon-purple', 'bg-neon-coral', 'bg-neon-blue',
];

function hashString(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

const ANONYMOUS_SENTINELS = new Set(['SYSTEM', 'COMMUNITY', 'ANON', '']);

function isAnonymousDiscordId(discordUserId?: string | null): boolean {
  if (!discordUserId) return true;
  return ANONYMOUS_SENTINELS.has(discordUserId);
}

export function PlayerAvatar({ username, discordUserId, avatarHash, avatarUrl, size = 24 }: {
  username: string;
  discordUserId?: string | null;
  avatarHash?: string | null;
  /** v2.35.0 — full avatar URL (Google users). Preferred over avatarHash when both are present. */
  avatarUrl?: string | null;
  size?: number;
}) {
  const [imgError, setImgError] = useState(false);

  // Sentinel IDs (SYSTEM/COMMUNITY/ANON) never map to a real Discord CDN path.
  const anonymous = isAnonymousDiscordId(discordUserId);
  const resolvedSrc = !anonymous ? resolveAvatarUrl(discordUserId, avatarUrl ?? avatarHash) : null;
  const hasDiscordAvatar = !anonymous && !!resolvedSrc && !imgError;

  if (hasDiscordAvatar) {
    return (
      <img
        src={resolvedSrc!}
        alt={username}
        loading="lazy"
        decoding="async"
        width={size}
        height={size}
        className="rounded-full flex-shrink-0 object-cover"
        style={{ width: size, height: size }}
        onError={() => setImgError(true)}
      />
    );
  }

  // Sprint 10 / plan §15: anonymous rows get a themed silhouette rather than a
  // colored-letter chip so they read as "not a Discord user" at a glance.
  if (anonymous) {
    return (
      <div
        className="rounded-full flex-shrink-0 flex items-center justify-center text-muted bg-raised border border-border/60"
        style={{ width: size, height: size }}
        aria-label={`${username} (anonymous)`}
        title={`${username} — anonymous`}
      >
        <AnonymousAvatarIcon size={Math.round(size * 0.72)} />
      </div>
    );
  }

  // Colored-letter fallback (real Discord user with no avatar yet). The letter
  // is the page colour: every accent clears 4.5:1 on it in every theme.
  const colorIndex = hashString(username) % AVATAR_COLORS.length;
  const bgColor = AVATAR_COLORS[colorIndex];
  const letter = (username[0] || '?').toUpperCase();

  return (
    <div
      className={`rounded-full flex-shrink-0 flex items-center justify-center text-deep font-bold ${bgColor}`}
      style={{ width: size, height: size, fontSize: Math.max(size * 0.45, Math.min(12, size * 0.6)) }}
    >
      {letter}
    </div>
  );
}

// --- Countdown helper ---

export function formatCountdown(targetDate: string): string | null {
  const now = Date.now();
  const target = new Date(targetDate).getTime();
  const diff = target - now;
  if (diff <= 0) return null;

  const totalMinutes = Math.floor(diff / 60000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;

  if (days > 0) return `${days}d ${hours}h left`;
  if (hours > 0) return `${hours}h ${minutes}m left`;
  if (totalMinutes > 0) return `< 1h left`;
  return null;
}

// --- QR Code Component ---

export function GameQRCode({ slug, gameId, size = 48 }: { slug: string; gameId: string; size?: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    const url = `${window.location.origin}/${slug}/submit/${gameId}`;
    QRCode.toCanvas(canvasRef.current, url, {
      width: size,
      margin: 1,
      color: { dark: '#ffffff', light: '#00000000' },
    }).catch(() => {});
  }, [slug, gameId, size]);

  return <canvas ref={canvasRef} className="rounded" style={{ width: size, height: size }} />;
}

// --- Components ---

interface ScoreHistoryEntry {
  id: number;
  score: number;
  source: string;
  photo_url: string | null;
  created_at: string;
}

export interface GlobalCardStyles {
  enabled: boolean;
  cssTitle?: string;
  cssScores?: string;
  cssBox?: string;
  bgColor?: string;
}

export function GameCard({ lb, slug, eventLinkTo, maxScores: maxScoresProp, roomId, onSubmitScore, cardOpacity, scoreColumns = 1, viewerUsername, viewerEntry, qrMode = 'disabled', headerStyle = 'banner', globalStyles, wheelScale = 150, bgFill = 'off', bgSize = 'cover', cardWidth = 288, glassOpacity = 60, gameTitleStyle = 'default', gameTitleEnhance = false, scoreStyle = 'glass', onOpenQuickView }: {
  lb: GameLeaderboard; slug: string; maxScores: number; roomId?: string;
  /** B35 — an ACTIVE event round's own page. */
  eventLinkTo?: string;
  onSubmitScore?: (lb: GameLeaderboard) => void;
  cardOpacity?: number;
  scoreColumns?: number;
  viewerUsername?: string;
  viewerEntry?: RankedEntry | null;
  qrMode?: string;
  headerStyle?: string;
  globalStyles?: GlobalCardStyles;
  wheelScale?: number;
  bgFill?: string;
  bgSize?: string;
  cardWidth?: number;
  glassOpacity?: number;
  gameTitleStyle?: string;
  gameTitleEnhance?: boolean;
  scoreStyle?: string;
  /** v2.109.0 (score-gesture-photos) — opens the game quick popup. */
  onOpenQuickView?: () => void;
}) {
  // When 2-column scores are enabled, double the visible scores so both columns fill
  const maxScores = scoreColumns === 2 ? Math.max(maxScoresProp, maxScoresProp * 2) : maxScoresProp;
  const borderColor = getTournamentBorderColor(lb.tournamentType);
  const chipLabel = tournamentChipLabel(lb);
  const [scoreCounts, setScoreCounts] = useState<Record<string, number>>({});
  const [expandedPlayer, setExpandedPlayer] = useState<string | null>(null);
  const [playerHistory, setPlayerHistory] = useState<ScoreHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [photoModal, setPhotoModal] = useState<{ playerName: string; score: number; photoUrl: string | null; historyId: number; gameName: string } | null>(null);
  const [countdown, setCountdown] = useState<string | null>(
    lb.nextMaintenanceAt ? formatCountdown(lb.nextMaintenanceAt) : null
  );

  // Update countdown every 60 seconds
  useEffect(() => {
    if (!lb.nextMaintenanceAt) { setCountdown(null); return; }
    setCountdown(formatCountdown(lb.nextMaintenanceAt));
    const interval = setInterval(() => {
      setCountdown(formatCountdown(lb.nextMaintenanceAt!));
    }, 60000);
    return () => clearInterval(interval);
  }, [lb.nextMaintenanceAt]);

  // Unmount guard for the two async chains below — the score-counts batcher's
  // module-level 50ms timer outlives any one card, so its promise can resolve
  // after unmount (the "window is not defined" CI flake; see useScoreExpand.ts
  // for the fuller note — this is the legacy GameCard twin of that fix).
  const unmountedRef = useRef(false);
  useEffect(() => () => { unmountedRef.current = true; }, []);

  // Fetch score counts for this game to know which players have multiple scores
  useEffect(() => {
    if (!roomId || !lb.gameId || lb.rankings.length === 0) return;
    fetchScoreCounts(roomId, lb.gameId).then(counts => {
      if (!unmountedRef.current) setScoreCounts(counts);
    });
  }, [roomId, lb.gameId, lb.rankings.length]);

  const togglePlayer = (username: string) => {
    if (expandedPlayer === username) {
      setExpandedPlayer(null);
      setPlayerHistory([]);
      return;
    }
    if (!roomId) return;
    setExpandedPlayer(username);
    setHistoryLoading(true);
    roomFetch(`/api/rooms/${roomId}/score-history/${encodeURIComponent(lb.gameName)}/player/${encodeURIComponent(username)}`)
      .then(r => r.ok ? r.json() : [])
      .then(h => { if (!unmountedRef.current) setPlayerHistory(h); })
      .catch(() => { if (!unmountedRef.current) setPlayerHistory([]); })
      .finally(() => { if (!unmountedRef.current) setHistoryLoading(false); });
  };

  // Independent logo/bg override the legacy catalogue style — fall through if style lacks the image type
  const effectiveBgId = (lb.bgStyleId && lb.bgHasBg !== 0) ? lb.bgStyleId
    : (lb.catalogueStyleId && lb.catHasBg !== 0) ? lb.catalogueStyleId : null;
  const effectiveLogoId = (lb.logoStyleId && lb.logoHasHeader !== 0) ? lb.logoStyleId
    : (lb.catalogueStyleId && lb.catHasHeader !== 0) ? lb.catalogueStyleId : null;
  const styleBgUrl = effectiveBgId ? `/api/styles/images/backgrounds/${effectiveBgId}.png` : null;
  const styleHeaderUrl = effectiveLogoId && !lb.styleHeaderDisabled ? `/api/styles/images/headers/${effectiveLogoId}.png` : null;
  const bgImage = styleBgUrl || lb.imageUrl || null;
  // Use the logo as the primary "icon" image for compact/wheel/sidebar, falling back to bgImage
  const iconImage = styleHeaderUrl || bgImage;
  const isFill = bgFill === 'fill';
  // Artwork under a black scrim: under a light theme the card is a dark-token
  // island (`.sb-on-art` in index.css). A dark theme's own ink already reads there.
  const artIsland = useContext(ThemePolarityContext) === 'light' && isFill;

  // Background sizing CSS
  const bgSizeStyle = (url: string) => ({
    backgroundImage: `url(${url})`,
    backgroundSize: bgSize === 'tile' ? 'auto' : bgSize,
    backgroundRepeat: bgSize === 'tile' ? 'repeat' : 'no-repeat',
    backgroundPosition: 'top center',
  });

  // Glass-panel helper for fill mode — dynamic opacity
  const glassPanel = `backdrop-blur-sm border border-white/10 rounded-lg`;
  const glassStyle = { backgroundColor: `rgba(0,0,0,${glassOpacity / 100})` };

  const displayText = (lb as GameLeaderboard & { displayName?: string | null }).displayName || lb.gameName;

  // Game title style CSS
  const titleStyleCSS = (() => {
    switch (gameTitleStyle) {
      case 'glow': return { textShadow: '0 0 8px currentColor, 0 0 16px currentColor' };
      case 'shadow': return { textShadow: '0 2px 6px rgba(0,0,0,0.8), 0 1px 3px rgba(0,0,0,0.9)' };
      case 'outlined': return { textShadow: '-1px -1px 0 rgba(0,0,0,0.8), 1px -1px 0 rgba(0,0,0,0.8), -1px 1px 0 rgba(0,0,0,0.8), 1px 1px 0 rgba(0,0,0,0.8)' };
      case 'backlit': return {};
      default: return {};
    }
  })();
  const titleEnhanceClass = gameTitleEnhance ? 'bg-black/50 px-2 py-0.5 rounded inline-block' : '';
  const titleBacklitClass = gameTitleStyle === 'backlit' ? 'bg-black/40 px-2 py-0.5 rounded inline-block' : '';

  // No-ellipsis rule (repo-wide): a title wraps to as many lines as it needs.
  // Two lines are reserved, as on BannerCard/ShowcaseCard, so short-title cards
  // in the same grid row line up with one that wraps once. The font size is
  // 0.875rem (14px) in every GameCard header variant, at `leading-tight` (1.25).
  const titleBoxMinHeight = 14 * 1.25 * 2;

  // Score entry style: glass uses panels, other styles use text effects with no panel
  const useGlassScores = scoreStyle === 'glass';
  const scoreTextCSS = (() => {
    switch (scoreStyle) {
      case 'glow': return { textShadow: '0 0 8px currentColor, 0 0 16px currentColor' };
      case 'shadow': return { textShadow: '0 2px 6px rgba(0,0,0,0.8), 0 1px 3px rgba(0,0,0,0.9)' };
      case 'outlined': return { textShadow: '-1px -1px 0 rgba(0,0,0,0.8), 1px -1px 0 rgba(0,0,0,0.8), -1px 1px 0 rgba(0,0,0,0.8), 1px 1px 0 rgba(0,0,0,0.8)' };
      default: return {};
    }
  })();

  return (
    <div
      className={`relative border-2 ${borderColor} rounded-lg ${headerStyle === 'wheel' ? 'overflow-visible' : 'overflow-hidden'} flex flex-col h-full${artIsland ? ' sb-theme-scope sb-on-art bg-surface' : ''}`}
      style={{
        ...(globalStyles?.enabled && globalStyles.cssBox ? { borderColor: globalStyles.cssBox } : {}),
        ...(globalStyles?.enabled && globalStyles.bgColor ? { backgroundColor: globalStyles.bgColor } : {}),
      }}
    >
      {/* Background layer — opacity controlled independently */}
      <div className={`absolute inset-0 ${isFill ? '' : 'bg-surface'}`} style={{
        ...(cardOpacity != null && cardOpacity < 1 ? { opacity: cardOpacity } : {}),
        ...(!isFill && globalStyles?.enabled && globalStyles.bgColor ? { backgroundColor: globalStyles.bgColor } : {}),
      }} />
      {/* Full-bleed background image when bgFill is enabled */}
      {isFill && bgImage && (
        <div className="absolute inset-0" style={bgSizeStyle(bgImage)} />
      )}
      {isFill && <div className="absolute inset-0 bg-black/30" />}
      {/* Header: compact mode with thumbnail */}
      {headerStyle === 'compact' && iconImage ? (
        <div
          className={`flex items-center gap-3 px-4 py-3 border-b ${isFill ? 'border-white/10' : 'border-border/30'} relative ${isFill ? glassPanel + ' m-2 mb-0' : ''} ${onSubmitScore ? 'cursor-pointer hover:bg-raised/50 transition-colors group' : ''}`}
          style={isFill ? glassStyle : undefined}
          onClick={onSubmitScore ? () => onSubmitScore(lb) : undefined}
        >
          <div className="w-12 h-12 flex-shrink-0 rounded overflow-hidden bg-raised">
            {/* Card-header art stays EAGER: the first card row is the page's
                LCP candidate and the kiosk wall is always fully visible. */}
            <img src={iconImage} alt="" decoding="async" className="w-full h-full object-contain" />
          </div>
          <div className="min-w-0 flex-1">
            {(
              <h3 {...CARD_TITLE} className={`font-display font-bold leading-tight ${isFill ? 'text-white' : ''} ${titleEnhanceClass} ${titleBacklitClass} flex items-center gap-1`} style={{ fontSize: '0.875rem', overflowWrap: 'break-word', wordBreak: 'break-word', minHeight: cardTitleMinHeight(titleBoxMinHeight), ...titleStyleCSS, ...(globalStyles?.enabled && globalStyles.cssTitle ? { color: globalStyles.cssTitle } : {}) }}>
                <span>{displayText}</span>
                <GameInfoPopup externalUrl={lb.externalUrl} notes={lb.notes} roomId={roomId} gameName={lb.gameName} globalGameId={lb.globalGameId} size={13} />
              </h3>
            )}
            {chipLabel && <p className={`text-xs uppercase tracking-wider mt-0.5 ${isFill ? 'text-white/60' : 'text-muted'}`}>{chipLabel}</p>}
          </div>
          {lb.gameStatus === 'COMPLETED' && <span title="Completed" className="flex-shrink-0"><Lock size={18} strokeWidth={2.5} className="text-neon-amber" /></span>}
          {onSubmitScore && (
            <span className="absolute left-3 top-3 hidden"><Upload size={14} className="text-faint group-hover:text-neon-cyan transition-colors" /></span>
          )}
        </div>
      ) : headerStyle === 'wheel' ? (
        <>
          {/* Wheel mode: icon sits on top of card, poking above the border */}
          <div
            className={`relative flex flex-col items-center ${onSubmitScore ? 'cursor-pointer' : ''}`}
            onClick={onSubmitScore ? () => onSubmitScore(lb) : undefined}
          >
            {/* Wheel icon — negative top margin pushes it above the card edge */}
            {iconImage && (
              <div className="flex items-center justify-center z-10" style={{ height: `${wheelScale * 0.07}rem`, marginTop: '-2.5rem' }}>
                <img
                  src={iconImage}
                  alt=""
                  decoding="async"
                  className="h-full max-w-full object-contain drop-shadow-lg"
                />
              </div>
            )}
            {/* Title + tournament below the wheel */}
            <div className="w-full text-center px-4 pb-2 pt-1 relative">
              {(
                <h3
                  {...CARD_TITLE}
                  className={`font-display font-bold leading-tight ${titleEnhanceClass} ${titleBacklitClass} flex items-center justify-center gap-1`}
                  style={{ fontSize: '0.875rem', overflowWrap: 'break-word', wordBreak: 'break-word', minHeight: cardTitleMinHeight(titleBoxMinHeight), ...titleStyleCSS, ...(globalStyles?.enabled && globalStyles.cssTitle ? { color: globalStyles.cssTitle } : {}) }}
                >
                  <span>{displayText}</span>
                  <GameInfoPopup externalUrl={lb.externalUrl} notes={lb.notes} roomId={roomId} gameName={lb.gameName} globalGameId={lb.globalGameId} size={13} />
                </h3>
              )}
              {chipLabel && <p className={`text-xs uppercase tracking-wider mt-0.5 ${isFill ? 'text-white/60' : 'text-muted'}`}>{chipLabel}</p>}
              {lb.gameStatus === 'COMPLETED' && <span title="Completed" className="absolute right-3 top-1"><Lock size={18} strokeWidth={2.5} className="text-neon-amber" /></span>}
              {onSubmitScore && (
                <span className="absolute left-3 top-1"><Upload size={14} className="text-faint group-hover:text-neon-cyan transition-colors" /></span>
              )}
            </div>
          </div>
        </>
      ) : headerStyle === 'sidebar' ? (
        <div
          className={`flex items-center border-b ${isFill ? 'border-white/10' : 'border-border/30'} relative ${isFill ? glassPanel + ' m-2 mb-0' : ''} ${onSubmitScore ? 'cursor-pointer hover:bg-raised/50 transition-colors group' : ''}`}
          style={isFill ? glassStyle : undefined}
          onClick={onSubmitScore ? () => onSubmitScore(lb) : undefined}
        >
          {/* Image panel on the left — square, proportional to title height */}
          {iconImage && (
            <div className="w-16 h-16 flex-shrink-0 bg-raised relative overflow-hidden rounded">
              <img
                src={iconImage}
                alt=""
                decoding="async"
                className="w-full h-full object-contain"
              />
            </div>
          )}
          {/* Title + tournament on the right */}
          <div className="flex-1 min-w-0 px-4 py-3 flex flex-col justify-center">
            {(
              <h3
                {...CARD_TITLE}
                className={`font-display font-bold leading-tight ${titleEnhanceClass} ${titleBacklitClass} flex items-center gap-1`}
                style={{ fontSize: '0.875rem', overflowWrap: 'break-word', wordBreak: 'break-word', minHeight: cardTitleMinHeight(titleBoxMinHeight), ...titleStyleCSS, ...(globalStyles?.enabled && globalStyles.cssTitle ? { color: globalStyles.cssTitle } : {}) }}
              >
                <span>{displayText}</span>
                <GameInfoPopup externalUrl={lb.externalUrl} notes={lb.notes} roomId={roomId} gameName={lb.gameName} globalGameId={lb.globalGameId} size={13} />
              </h3>
            )}
            {chipLabel && <p className={`text-xs uppercase tracking-wider mt-0.5 ${isFill ? 'text-white/60' : 'text-muted'}`}>{chipLabel}</p>}
          </div>
          {/* Status icons */}
          <div className="flex items-center gap-1.5 pr-3 flex-shrink-0">
            {lb.gameStatus === 'COMPLETED' && <span title="Completed"><Lock size={18} strokeWidth={2.5} className="text-neon-amber" /></span>}
            {onSubmitScore && <Upload size={14} className="text-faint group-hover:text-neon-cyan transition-colors" />}
          </div>
        </div>
      ) : (
        <>
          {/* Title area — clickable to submit score if handler provided */}
          <div
            className={`px-4 py-3 text-center border-b ${isFill ? 'border-white/10' : 'border-border/30'} relative ${isFill ? glassPanel + ' m-2 mb-0' : ''} ${onSubmitScore ? 'cursor-pointer hover:bg-raised/50 transition-colors group' : ''}`}
            style={isFill ? glassStyle : undefined}
            onClick={onSubmitScore ? () => onSubmitScore(lb) : undefined}
          >
            {(
              <h3 {...CARD_TITLE} className={`font-display font-bold leading-tight px-5 ${isFill ? 'text-white' : ''} ${titleEnhanceClass} ${titleBacklitClass} flex items-center justify-center gap-1`} style={{ fontSize: '0.875rem', overflowWrap: 'break-word', wordBreak: 'break-word', minHeight: cardTitleMinHeight(titleBoxMinHeight), ...titleStyleCSS, ...(globalStyles?.enabled && globalStyles.cssTitle ? { color: globalStyles.cssTitle } : {}) }}>
                <span>{displayText}</span>
                <GameInfoPopup externalUrl={lb.externalUrl} notes={lb.notes} roomId={roomId} gameName={lb.gameName} globalGameId={lb.globalGameId} size={13} />
              </h3>
            )}
            {lb.gameStatus === 'COMPLETED' && <span title="Completed" className="absolute right-3 top-3"><Lock size={18} strokeWidth={2.5} className="text-neon-amber" /></span>}
            {onSubmitScore && (
              <span className="absolute left-3 top-3"><Upload size={14} className="text-faint group-hover:text-neon-cyan transition-colors" /></span>
            )}
            {chipLabel && <p className={`text-xs uppercase tracking-wider mt-0.5 ${isFill ? 'text-white/60' : 'text-muted'}`}>{chipLabel}</p>}
          </div>

          {/* Background image area — only shown in non-fill mode (fill mode uses the full card) */}
          {bgImage && !isFill && (
            <div
              className={`relative h-28 bg-raised ${onSubmitScore ? 'cursor-pointer' : ''}`}
              onClick={onSubmitScore ? () => onSubmitScore(lb) : undefined}
            >
              <div className="absolute inset-0" style={bgSizeStyle(bgImage)} />
              {styleHeaderUrl && (
                <img src={styleHeaderUrl} alt="" decoding="async" className="absolute inset-0 w-full h-full object-contain z-[1]" />
              )}
            </div>
          )}
        </>
      )}

      {/* Scores */}
      <div className={`flex-1 relative ${isFill && useGlassScores ? glassPanel + ' m-2' : isFill ? 'm-2' : ''}`} style={isFill && useGlassScores ? glassStyle : undefined}>
        {lb.rankings.length === 0 ? (
          <div className="py-8 text-center">
            <p className={`text-sm ${isFill ? 'text-white/40' : 'text-faint'}`}>No scores yet</p>
          </div>
        ) : (
          <div>
            {/* eslint-disable-next-line react-hooks/refs -- false positive:
                `togglePlayer` (below) only reads `unmountedRef.current`
                inside its async fetch `.then`/`.catch`/`.finally` callbacks,
                never synchronously during render. The compiler's static
                heuristic can't see that and misattributes a ref-access
                diagnostic to this whole IIFE once `renderEntry`'s
                `onRowClick` combines that closure with `onOpenQuickView` (a
                plain prop) in one conditional — verified via bisection,
                score-gesture-photos work package (v2.109.0). */}
            {(() => {
              // Build the visible entries list, injecting viewer entry if outside top N
              const lowerViewer = viewerUsername?.toLowerCase();
              let visibleEntries = lb.rankings.slice(0, maxScores);
              let viewerInjected = false;

              if (viewerEntry && lowerViewer) {
                const viewerInVisible = visibleEntries.some(
                  e => e.iscored_username.toLowerCase() === lowerViewer
                );
                if (!viewerInVisible && viewerEntry.rank > maxScores) {
                  // Replace last slot with viewer's entry
                  visibleEntries = [...visibleEntries.slice(0, maxScores - 1), viewerEntry];
                  viewerInjected = true;
                }
              }

              const useTwoColumns = scoreColumns === 2 && visibleEntries.length > 1 && cardWidth >= 288;
              const midpoint = useTwoColumns ? Math.ceil(visibleEntries.length / 2) : visibleEntries.length;
              const col1 = visibleEntries.slice(0, midpoint);
              const col2 = useTwoColumns ? visibleEntries.slice(midpoint) : [];

              const isCompactLayout = headerStyle === 'compact';

              const renderEntry = (entry: RankedEntry, isViewerRow: boolean, showSeparator: boolean) => {
                // Two-column mode has never been clickable, and stays that way.
                const hasMultiple = !useTwoColumns && scoreCounts[entry.iscored_username.toLowerCase()] > 1;
                const isExpanded = expandedPlayer === entry.iscored_username;
                const onRowClick = useTwoColumns ? undefined : resolveRowClick(
                  hasMultiple, isExpanded, () => togglePlayer(entry.iscored_username), onOpenQuickView,
                );
                const rowInteractive = !!onRowClick;
                const showHint = !useTwoColumns && opensQuickView(hasMultiple, isExpanded, !!onOpenQuickView);
                const rankColor = entry.rank === 1 ? 'text-neon-amber' :
                  entry.rank === 2 ? 'text-neon-cyan' :
                  entry.rank === 3 ? 'text-neon-green' :
                  isFill ? 'text-white/50' : 'text-faint';
                const scoreColor = entry.rank === 1 ? 'text-neon-amber' : isViewerRow ? 'text-neon-cyan' : isFill ? 'text-white' : 'text-primary';
                const formattedScore = formatScore(entry.score);
                // Tooltip only needed when the score was abbreviated (ends in "T").
                const scoreFullValueTitle = formattedScore.endsWith('T') ? entry.score.toLocaleString() : undefined;

                return (
                  <div key={`${entry.rank}-${entry.iscored_username}`}>
                    {showSeparator && (
                      <div className="border-t border-dashed border-neon-cyan/30 my-0.5" />
                    )}
                    {isCompactLayout ? (
                      /* Compact: stacked vertical layout — name above score */
                      <div
                        className={`flex flex-col items-center text-center px-2 py-2.5 border-b ${isFill ? 'border-white/10' : 'border-border/20'} last:border-0 ${
                          entry.rank === 1 ? 'bg-neon-amber/8' : ''
                        } ${isViewerRow ? 'bg-neon-cyan/10 border-l-2 border-l-neon-cyan' : ''}`}
                      >
                        <div className="flex items-center gap-1.5">
                          <span className={`font-display font-bold ${rankColor}`} style={{ fontSize: '0.8125rem', ...scoreTextCSS }}>
                            {entry.rank}
                          </span>
                          <PlayerAvatar username={playerName(entry)} discordUserId={entry.discord_user_id} avatarHash={entry.avatar_hash} avatarUrl={entry.avatar_url} size={20} />
                          <FitRowName className={`max-w-[10rem] sb-row-name ${isViewerRow ? 'text-neon-cyan font-medium' : isFill ? 'text-white' : ''}`} style={{ fontSize: '0.8125rem', ...scoreTextCSS }}>{playerName(entry)}</FitRowName>
                          {/* v2.190.0 (W22): a witness-flagged score (event round, flag mode). */}
                          <WitnessFlagMark witness={entry.witness} size={12} />
                          {entry.verified && <VerifiedMark size={12} />}
                        </div>
                        <span
                          className={`font-display font-bold mt-0.5 sb-row-score ${scoreColor}`}
                          style={{ fontSize: '0.875rem', ...scoreTextCSS, ...(globalStyles?.enabled && globalStyles.cssScores ? { color: globalStyles.cssScores } : {}) }}
                          title={scoreFullValueTitle}
                        >
                          {formattedScore}
                        </span>
                      </div>
                    ) : (
                      /* Default: horizontal row — name left, score right */
                      <div
                        className={`flex items-center justify-between px-3 py-2 border-b ${isFill ? 'border-white/10' : 'border-border/20'} last:border-0 ${
                          entry.rank === 1 ? 'bg-neon-amber/8' : ''
                        } ${isViewerRow ? 'bg-neon-cyan/10 border-l-2 border-l-neon-cyan' : ''
                        } ${rowInteractive ? 'cursor-pointer hover:bg-raised/50 transition-colors' : ''}`}
                        onClick={onRowClick}
                        title={showHint ? QUICK_VIEW_HINT : undefined}
                        role={rowInteractive ? 'button' : undefined}
                        tabIndex={rowInteractive ? 0 : undefined}
                        aria-expanded={hasMultiple && !useTwoColumns ? isExpanded : undefined}
                        onKeyDown={rowInteractive ? (e) => {
                          // m3: ignore keydowns bubbled from a focused child
                          // (e.g. the player-name Link) — only toggle when the
                          // row itself is focused.
                          if (e.target !== e.currentTarget) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onRowClick?.();
                          }
                        } : undefined}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className={`font-display font-bold w-6 text-center flex-shrink-0 ${rankColor}`} style={{ fontSize: '0.8125rem', ...scoreTextCSS }}>
                            {entry.rank}
                          </span>
                          <PlayerAvatar username={playerName(entry)} discordUserId={entry.discord_user_id} avatarHash={entry.avatar_hash} avatarUrl={entry.avatar_url} size={20} />
                          <FitRowName origin="left" className={`max-w-[55%] sb-row-name ${isViewerRow ? 'text-neon-cyan font-medium' : isFill ? 'text-white' : ''}`} style={{ fontSize: '0.8125rem', ...scoreTextCSS }}>{playerName(entry)}</FitRowName>
                          {/* v2.190.0 (W22): a witness-flagged score (event round, flag mode). */}
                          <WitnessFlagMark witness={entry.witness} size={12} />
                          {entry.verified && <VerifiedMark size={12} />}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`font-display font-bold flex-shrink-0 sb-row-score ${scoreColor}`}
                            style={{ fontSize: '0.8125rem', ...scoreTextCSS, ...(globalStyles?.enabled && globalStyles.cssScores ? { color: globalStyles.cssScores } : {}) }}
                            title={scoreFullValueTitle}
                          >
                            {formattedScore}
                          </span>
                          {hasMultiple && isExpanded ? (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); togglePlayer(entry.iscored_username); }}
                              className="p-1 -m-1 text-neon-cyan flex-shrink-0 cursor-pointer"
                              aria-label="Hide score history"
                              title="Hide score history"
                            >
                              <Minus size={12} />
                            </button>
                          ) : hasMultiple ? (
                            <Plus size={12} className="text-faint flex-shrink-0" />
                          ) : showHint ? (
                            <ChevronRight size={12} className="text-faint flex-shrink-0" aria-hidden />
                          ) : null}
                        </div>
                      </div>
                    )}
                    {isExpanded && !useTwoColumns && (
                      <div className="bg-deep/50 border-b border-border/20 px-4 py-2">
                        {historyLoading ? (
                          <p className="text-faint text-xs py-1">Loading...</p>
                        ) : playerHistory.length > 0 ? (
                          <div className="space-y-1">
                            {playerHistory.map(h => (
                              <div
                                key={h.id}
                                className={`flex items-center justify-between text-xs ${onOpenQuickView ? 'cursor-pointer' : ''}`}
                                onClick={onOpenQuickView}
                              >
                                <div className="flex items-center gap-1.5">
                                  <span className="text-muted">{h.score.toLocaleString()}</span>
                                  {h.photo_url && (
                                    <button
                                      className="text-neon-cyan hover:text-neon-cyan/80 transition-colors cursor-pointer"
                                      onClick={(e) => { e.stopPropagation(); setPhotoModal({ playerName: expandedPlayer || '', score: h.score, photoUrl: h.photo_url, historyId: h.id, gameName: lb.gameName }); }}
                                      title="View score photo"
                                    >
                                      <Camera size={12} />
                                    </button>
                                  )}
                                </div>
                                <span className="text-faint">{parseServerDate(h.created_at)?.toLocaleDateString() ?? ''}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="text-faint text-xs py-1">No additional scores recorded.</p>
                        )}
                      </div>
                    )}
                  </div>
                );
              };

              const isViewerEntry = (entry: RankedEntry) =>
                !!lowerViewer && entry.iscored_username.toLowerCase() === lowerViewer;

              if (useTwoColumns) {
                return (
                  <>
                    {/* Two-column grid: collapses to 1 on small screens */}
                    <div className="grid grid-cols-1 sm:grid-cols-2">
                      <div className={`sm:border-r ${isFill ? 'sm:border-white/10' : 'sm:border-border/20'}`}>
                        {col1.map((entry, i) => renderEntry(
                          entry,
                          isViewerEntry(entry),
                          viewerInjected && i === col1.length - 1 && isViewerEntry(entry)
                        ))}
                      </div>
                      <div>
                        {col2.map((entry, i) => renderEntry(
                          entry,
                          isViewerEntry(entry),
                          viewerInjected && i === col2.length - 1 && isViewerEntry(entry)
                        ))}
                      </div>
                    </div>
                  </>
                );
              }

              return (
                <>
                  {visibleEntries.map((entry, i) => renderEntry(
                    entry,
                    isViewerEntry(entry),
                    viewerInjected && i === visibleEntries.length - 1
                  ))}
                </>
              );
            })()}
          </div>
        )}
      </div>

      {/* W56 — Start attempts (public Scoreboard only; renders nothing elsewhere). */}
      <CardAttemptStart lb={lb} className={isFill ? 'mx-2 mt-1 rounded border-t-0 bg-black/40' : 'px-4'} />
      <CardAtGamesJoin lb={lb} className={isFill ? 'mx-2 mt-1 rounded border-t-0 bg-black/40' : 'px-4'} />

      {/* Viewer's best score */}
      {viewerEntry && (
        <div className={`${isFill && useGlassScores ? glassPanel + ' mx-2 px-3 py-1.5' : isFill ? 'mx-2 px-3 py-1.5' : 'border-t border-border/20 pt-2 mt-2 px-4 pb-3'} relative`} style={isFill && useGlassScores ? glassStyle : undefined}>
          <p className="text-xs text-neon-cyan/70" style={scoreTextCSS}>
            Your best: {viewerEntry.score.toLocaleString()} (Rank #{viewerEntry.rank})
          </p>
        </div>
      )}

      {/* Footer: link inside glass panel, QR code outside */}
      <div className={`relative flex items-center ${isFill ? 'mx-2 mb-2 mt-1 gap-2' : 'border-t border-border/50'}`}>
        <div className={`${isFill && useGlassScores ? glassPanel + ' px-3 py-2 flex-1' : isFill ? 'px-3 py-2 flex-1' : 'px-4 py-2.5 flex-1'} flex items-center gap-2`} style={isFill && useGlassScores ? glassStyle : undefined}>
          <CardEventLink to={eventLinkTo} lb={lb} className="text-xs text-neon-cyan hover:text-neon-cyan/80 no-underline transition-colors" style={scoreTextCSS}>
            <Link
              to={`/${slug}/games/${encodeURIComponent(lb.gameName)}`}
              className="text-xs text-neon-cyan hover:text-neon-cyan/80 no-underline transition-colors"
              style={scoreTextCSS}
            >
              Full Leaderboard &rarr;
            </Link>
          </CardEventLink>
          {countdown && (
            <span className={`text-xs ${isFill ? 'text-white/50' : 'text-muted'} ml-auto`} style={scoreTextCSS} title="Time until next rotation">
              {countdown}
            </span>
          )}
        </div>
        {qrMode !== 'disabled' && (
          <div className={`flex-shrink-0 ${isFill ? '' : 'pr-3 py-2'}`}>
            <GameQRCode slug={slug} gameId={lb.gameId} size={40} />
          </div>
        )}
      </div>

      {/* Score photo modal */}
      {photoModal && (
        <ScorePhotoModal
          playerName={photoModal.playerName}
          score={photoModal.score}
          photoUrl={photoModal.photoUrl}
          sharePath={`/${slug}/games/${encodeURIComponent(photoModal.gameName)}?score=${photoModal.historyId}`}
          onClose={() => setPhotoModal(null)}
        />
      )}
    </div>
  );
}

export type RankingsCardStyle = 'match' | 'plaque' | 'compact' | 'sidebar' | 'ticker';

// ── D4: theme-derived gradient for banner/minimal ranking-card backgrounds ──
// Verified against admin-ui/src/index.css: `--color-surface` and
// `--color-border-glow` are both defined in the default @theme block AND all
// 16 `.theme-*` overrides (17/17), so this flows through every theme
// automatically. `--color-border-glow` is the closest existing "accent" var
// (used for glow/hover accents elsewhere, e.g. the scrollbar-thumb hover) —
// there is no dedicated `--color-accent` token in this codebase. Showcase
// paths never read these constants (they keep using `showcaseTheme.cardBg`).
const RANKING_CARD_GRADIENT_BG =
  'linear-gradient(165deg, ' +
  'color-mix(in srgb, var(--color-border-glow, #6366f1) 18%, var(--color-surface, #1a1a2e)) 0%, ' +
  'var(--color-surface, #1a1a2e) 55%, ' +
  'color-mix(in srgb, var(--color-border-glow, #6366f1) 8%, var(--color-surface, #1a1a2e)) 100%)';
const RANKING_CARD_GRADIENT_BORDER = 'color-mix(in srgb, var(--color-border-glow, #6366f1) 35%, transparent)';

// ── D3: tournament-name chips ──
// One chip per tournament, colored by tournament type (D2's getTournamentColorHex).
// Renders nothing when `tournaments` is absent/empty (stale cached payloads
// predating v2.31.0's additive `tournaments` field on the group object).
function TournamentChips({ tournaments, compact = false, justify = 'center' }: {
  tournaments?: { id: string; name: string; type: string }[];
  compact?: boolean;
  justify?: 'center' | 'flex-start';
}) {
  if (!tournaments || tournaments.length === 0) return null;
  const MAX_VISIBLE = 4;
  const visible = tournaments.slice(0, MAX_VISIBLE);
  const overflow = tournaments.length - visible.length;
  const fontSize = compact ? 9 : 10;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, justifyContent: justify, marginTop: compact ? 2 : 6 }}>
      {visible.map((t) => {
        const hex = getTournamentColorHex(t.type);
        return (
          <span
            key={t.id}
            style={{
              fontSize,
              lineHeight: 1.5,
              padding: '1px 7px',
              borderRadius: 999,
              color: getTournamentInk(t.type),
              border: `1px solid ${hex}73`,   // ~45% alpha
              // Its own ground, so the ink reads the same over a picture.
              background: `linear-gradient(${hex}1f, ${hex}1f), var(--color-deep)`,
              whiteSpace: 'nowrap',
              maxWidth: 130,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
            title={t.name}
          >
            {t.name}
          </span>
        );
      })}
      {overflow > 0 && (
        <span style={{
          fontSize,
          lineHeight: 1.5,
          padding: '1px 7px',
          borderRadius: 999,
          color: 'var(--color-faint)',
          border: '1px solid rgba(128,128,128,0.3)',
          background: 'linear-gradient(rgba(128,128,128,0.12), rgba(128,128,128,0.12)), var(--color-deep)',
        }}>
          +{overflow}
        </span>
      )}
    </div>
  );
}

export function RankingGroupCard({ group, rankings, cardOpacity, scoreboardStyle, showcaseThemeName, qrTopPad = 0, rankingsStyle = 'match', slug }: {
  group: RankingGroupData['group'];
  rankings: RankingGroupData['rankings'];
  cardOpacity?: number;
  scoreboardStyle?: string;
  showcaseThemeName?: string;
  qrTopPad?: number; // extra top margin to align with game cards that have QR above them
  /** v2.13.9 — independent rendering style for ranking cards. When 'match'
   *  (default), mirrors the parent scoreboardStyle/theme (legacy behavior).
   *  Other values pick a structurally distinct layout that still borrows the
   *  active showcase theme tokens (colors, fonts) for cohesion. */
  rankingsStyle?: RankingsCardStyle;
  /** B29 (v2.254.0) — room slug for the footer's "Full standings" link to
   *  `/:slug/rankings/:groupId`. Omitted → no link (previews with no room). */
  slug?: string;
}) {
  const methodInfo = METHOD_LABELS[group.rank_method] || { label: group.rank_method, scoreLabel: 'Score' };
  // B29 — the card shows the top RANKINGS_TOP_N; the full list (every player,
  // games played, player links) is `RankingsFullStandings`. Before this only
  // the ticker style linked there, so a card-style board had no way in
  // (GamerDad89, Mox 2026-11-20). Same words + arrow as a game card's
  // "Full Leaderboard" link, in every card style's footer.
  const fullStandingsLink = slug && rankings.length > 0 ? (
    <Link
      to={`/${slug}/rankings/${group.id}`}
      className="text-neon-cyan hover:brightness-(--sb-chip-hover) no-underline transition-colors whitespace-nowrap"
    >
      Full standings &rarr;
    </Link>
  ) : null;
  const showcaseTheme = scoreboardStyle === 'showcase'
    ? SHOWCASE_THEMES[showcaseThemeName || DEFAULT_SHOWCASE_THEME] ?? SHOWCASE_THEMES[DEFAULT_SHOWCASE_THEME]
    : undefined;

  // v2.9x (ranking-card backgrounds) — admin-assigned background image, same
  // resolution shape as GameCard's effectiveBgId (bg_has_bg gates the case
  // where a style exists but only carries a header/logo image). Ranking
  // groups have no catalogue_style_id fallback — just this one slot.
  // Rendered ONLY on the 'match' (showcase/minimal/banner) and 'plaque'
  // treatments below; 'compact' and 'sidebar' are deliberately unchanged
  // (owner call — those are chrome-less/dense layouts, not image cards).
  const effectiveRankBgId = (group.bg_style_id && group.bg_has_bg !== 0) ? group.bg_style_id : null;
  const rankBgUrl = effectiveRankBgId ? `/api/styles/images/backgrounds/${effectiveRankBgId}.png` : null;
  // The same island as GameCard's, for the two treatments that paint the image
  // and for a Showcase card, dark under every theme. Compact has no card.
  const onLightPage = useContext(ThemePolarityContext) === 'light';
  const darkCard = (rankBgUrl && (rankingsStyle === 'match' || rankingsStyle === 'plaque')) || (showcaseTheme && rankingsStyle !== 'compact');
  const onArt = onLightPage && darkCard ? ' sb-theme-scope sb-on-art' : '';

  const rankColor = (rank: number) =>
    rank === 1 ? 'text-neon-amber' : rank === 2 ? 'text-neon-cyan' : rank === 3 ? 'text-neon-green' : 'text-faint';

  const scoreDisplay = (entry: RankingGroupData['rankings'][0]) =>
    group.rank_method === 'average_rank' ? entry.total_points.toFixed(2) : entry.total_points.toLocaleString();

  const rankingRows = (borderStyle: string) => (
    rankings.length === 0 ? (
      <div className="py-8 text-center relative">
        <p className="text-faint text-sm">No ranked players yet</p>
      </div>
    ) : (
      <div className="relative">
        {rankings.slice(0, RANKINGS_TOP_N).map((entry) => (
          <div
            key={entry.iscored_username}
            className={`flex items-center gap-2.5 px-3 py-2 ${entry.rank === 1 ? 'bg-neon-amber/8' : ''}`}
            style={{ borderBottom: borderStyle }}
          >
            <span className={`font-display font-bold text-sm w-5 text-left flex-shrink-0 tabular-nums ${rankColor(entry.rank)}`}>
              {entry.rank}
            </span>
            <PlayerAvatar username={playerName(entry)} discordUserId={entry.discord_user_id} avatarHash={entry.avatar_hash} avatarUrl={entry.avatar_url} size={24} />
            <div className="flex-1 min-w-0">
              <div className="text-sm text-muted truncate">{playerName(entry)}</div>
              <div className="flex items-center gap-2 min-w-0">
                <span className={`text-sm font-bold tabular-nums flex-shrink-0 whitespace-nowrap ${entry.rank === 1 ? 'text-neon-amber' : 'text-primary'}`}>
                  {scoreDisplay(entry)}
                </span>
                <span className={`text-xs truncate min-w-0 ${entry.rank === 1 ? 'text-muted' : 'text-faint'}`}>Games: {entry.games_played}</span>
              </div>
            </div>
          </div>
        ))}
      </div>
    )
  );

  // ── Non-match rankings styles (v2.13.9) ─────────────────────────────────
  // Theme tokens borrowed from the active showcase theme when present; CSS
  // variable defaults otherwise. The new variants override the structural
  // layout (shape, width, chrome) but inherit the parent's color/font flavor
  // so they still feel like part of the same scoreboard.
  if (rankingsStyle !== 'match') {
    const tokens = {
      // D4: showcase keeps its own theme background unchanged; every other
      // style (plaque/sidebar consume `bg`/`border` directly — compact stays
      // chrome-less by design and never reads these) gets the theme-derived
      // gradient so all 17 themes flow through instead of a flat gray fill.
      bg: showcaseTheme?.cardBg ?? RANKING_CARD_GRADIENT_BG,
      border: showcaseTheme ? showcaseTheme.cardBorder.replace(/^1px solid /, '') : RANKING_CARD_GRADIENT_BORDER,
      shadow: showcaseTheme?.cardShadow ?? 'none',
      font: showcaseTheme?.fontFamily,
      titleColor: showcaseTheme?.titleColor ?? 'var(--color-primary)',
      titleShadow: showcaseTheme?.titleTextShadow,
      fontsHref: showcaseTheme?.googleFontsUrl,
    };
    // v2.13.10 — ranking cards always occupy the same slot dimensions as game
    // cards (visual distinction comes from internal rendering, not footprint).
    // showcaseTopPad mirrors the existing showcase RankingGroupCard wrapper so
    // the new variants align with game-card bodies, not the identifier-image
    // overhang above them. Wrapper is a flex container so inner cards center
    // horizontally on mobile vertical and any other narrow-slot context.
    const gameCardW = scoreboardStyle === 'showcase' || scoreboardStyle === 'minimal' ? 380
      : scoreboardStyle === 'banner' ? 280 : 320;
    const showcaseTopPad = scoreboardStyle === 'showcase' ? 42 : 0;
    const outerWrap = (children: ReactNode) => (
      // v2.13.11 — height: 100% lets the wrapper fill its stretched flex/grid
      // slot in horizontal scroll + grid layouts (where parent align-items is
      // stretch by default), so ranking cards match the tallest game card's
      // height. In vertical layout the parent's height is indeterminate and
      // 100% falls back to auto, so cards keep their natural height there.
      <div style={{ position: 'relative', paddingTop: showcaseTopPad, marginTop: qrTopPad || undefined, height: '100%', maxWidth: '100%', display: 'flex', justifyContent: 'center' }}>
        {tokens.fontsHref && <link rel="stylesheet" href={tokens.fontsHref} />}
        {children}
      </div>
    );

    // ─ Plaque: hall-of-fame frame at game-card width ─
    if (rankingsStyle === 'plaque') {
      return outerWrap(
        // S21 — scoreboard-card-slot: forces width:100% at <=640px so this
        // ranking card matches the full-width mobile game cards.
        <div className={`scoreboard-card-slot${onArt}`} style={{
          width: gameCardW,
          maxWidth: '100%',
          position: 'relative',
          overflow: 'hidden',
          borderRadius: 6,
          border: `2px solid ${tokens.border}`,
          outline: `1px solid ${tokens.border}`,
          outlineOffset: 4,
          background: tokens.bg,
          boxShadow: tokens.shadow,
          fontFamily: tokens.font,
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
        }}>
            {/* v2.9x — background image + darkening overlay, same treatment
                as game cards' cardBgFill mode (see BannerCard.tsx/
                ShowcaseCard.tsx). Plaque has no game-card counterpart of its
                own, so 55% matches the showcase/minimal darkness rather than
                banner's lighter 50%. */}
            {rankBgUrl && (
              <>
                <div className="absolute inset-0 z-0" style={{ backgroundImage: `url(${rankBgUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }} />
                <div className="absolute inset-0 z-0 bg-black/55" />
              </>
            )}
            {cardOpacity != null && cardOpacity < 1 && (
              <div className="absolute inset-0" style={{ background: tokens.bg, opacity: cardOpacity }} />
            )}
            <div className="px-4 pt-5 pb-3 text-center relative" style={{ borderBottom: `1px solid ${tokens.border}55` }}>
              <div style={{ fontSize: 16, color: tokens.titleColor, opacity: 0.55, lineHeight: 1, marginBottom: 6 }}>✦</div>
              <h2 style={{
                fontSize: 13,
                fontWeight: 700,
                letterSpacing: '0.22em',
                color: tokens.titleColor,
                textShadow: tokens.titleShadow,
                lineHeight: 1.1,
                margin: 0,
                textTransform: 'uppercase',
                fontFamily: tokens.font,
              }}>
                Hall of Fame
              </h2>
              <TournamentChips tournaments={group.tournaments} />
            </div>
            <div className="flex-1 relative" style={{ padding: '6px 10px' }}>
              {rankings.length === 0 ? (
                <p style={{ fontSize: 12, textAlign: 'center', padding: '24px 0', color: 'var(--color-faint)' }}>
                  No ranked players yet
                </p>
              ) : (
                rankings.slice(0, RANKINGS_TOP_N).map((entry) => (
                  <div key={entry.iscored_username} style={{
                    padding: '8px 4px',
                    textAlign: 'center',
                    borderBottom: `1px solid ${tokens.border}22`,
                  }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', gap: 10 }}>
                      <span className={`font-display font-bold ${rankColor(entry.rank)}`} style={{ fontSize: 15, fontFamily: tokens.font, fontVariantNumeric: 'tabular-nums' }}>
                        {entry.rank}
                      </span>
                      <span style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: 'var(--color-primary)',
                        textTransform: 'uppercase',
                        letterSpacing: '0.08em',
                        fontFamily: tokens.font,
                      }}>
                        {playerName(entry)}
                      </span>
                    </div>
                    <div style={{
                      fontSize: 13,
                      fontWeight: 700,
                      color: entry.rank === 1 ? 'var(--color-neon-amber)' : 'var(--color-primary)',
                      marginTop: 2,
                      fontFamily: tokens.font,
                      fontVariantNumeric: 'tabular-nums',
                    }}>
                      {scoreDisplay(entry)}
                    </div>
                  </div>
                ))
              )}
            </div>
            <div style={{
              padding: '6px 12px 8px',
              textAlign: 'center',
              borderTop: `1px solid ${tokens.border}55`,
              fontSize: 12,
              letterSpacing: '0.18em',
              textTransform: 'uppercase',
              color: 'var(--color-muted)',
              fontFamily: tokens.font,
              position: 'relative',
            }}>
              {group.name}
              {fullStandingsLink && <div style={{ marginTop: 3, letterSpacing: '0.12em' }}>{fullStandingsLink}</div>}
            </div>
          </div>
      );
    }

    // ─ Compact: text-only, no card chrome, at game-card width ─
    if (rankingsStyle === 'compact') {
      return outerWrap(
        // v2.13.11 — flex-column + height:100% so the footer floats to the
        // bottom when the slot stretches to match game-card height.
        <div className="scoreboard-card-slot" style={{ width: gameCardW, maxWidth: '100%', padding: '4px 12px', fontFamily: tokens.font, display: 'flex', flexDirection: 'column', height: '100%' }}>
            <div style={{
              display: 'flex',
              alignItems: 'baseline',
              flexWrap: 'wrap',
              gap: 6,
              marginBottom: 10,
              paddingBottom: 6,
              borderBottom: `1px solid ${tokens.border}33`,
            }}>
              <span style={{
                fontSize: 12,
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.18em',
                // Straight on the page: a Showcase theme's white title needs a dark one.
                color: onLightPage ? 'var(--color-primary)' : tokens.titleColor,
                textShadow: onLightPage ? undefined : tokens.titleShadow,
                opacity: 0.85,
              }}>
                {group.name}
              </span>
              {/* v2.31.0 — compact keeps chips inline (single row, reduced
                  size) rather than omitting them: the dense layout has room
                  for one wrapped row without pushing the ranked list down
                  meaningfully. */}
              <TournamentChips tournaments={group.tournaments} compact justify="flex-start" />
            </div>
            <div style={{ flex: 1, minHeight: 0 }}>
            {rankings.length === 0 ? (
              <p style={{ fontSize: 12, color: 'var(--color-faint)', padding: '8px 0' }}>No ranked players yet</p>
            ) : (
              rankings.slice(0, RANKINGS_TOP_N).map((entry) => (
                <div key={entry.iscored_username} style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 8,
                  padding: '4px 0',
                }}>
                  <span className={`font-display font-bold ${rankColor(entry.rank)}`} style={{ width: 18, textAlign: 'right', fontSize: 13, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                    {entry.rank}
                  </span>
                  <span style={{ fontSize: 13, color: 'var(--color-secondary)', flexShrink: 0, maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {playerName(entry)}
                  </span>
                  <span style={{
                    flex: 1,
                    borderBottom: '1px dotted var(--color-faint)',
                    opacity: 0.35,
                    alignSelf: 'flex-end',
                    marginBottom: 5,
                  }} />
                  <span style={{
                    fontSize: 13,
                    fontWeight: 700,
                    color: entry.rank === 1 ? 'var(--color-neon-amber)' : 'var(--color-primary)',
                    fontVariantNumeric: 'tabular-nums',
                  }}>
                    {scoreDisplay(entry)}
                  </span>
                </div>
              ))
            )}
            </div>
            <div style={{
              marginTop: 10,
              paddingTop: 6,
              borderTop: `1px solid ${tokens.border}22`,
              fontSize: 12,
              // Spaced, the two do not fit on one line at the narrowest width.
              letterSpacing: gameCardW < 300 ? '0.02em' : '0.12em',
              textTransform: 'uppercase',
              color: 'var(--color-faint)',
              display: 'flex',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '2px 8px',
            }}>
              {fullStandingsLink}
              <span>{rankings.length} player{rankings.length !== 1 ? 's' : ''} · {methodInfo.label}</span>
            </div>
          </div>
      );
    }

    // ─ Sidebar: compact row layout at game-card width ─
    if (rankingsStyle === 'sidebar') {
      const compactScore = (n: number) => {
        if (group.rank_method === 'average_rank') return n.toFixed(2);
        if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
        if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
        return n.toString();
      };
      return outerWrap(
        <div className={`scoreboard-card-slot${onArt}`} style={{
          width: gameCardW,
          maxWidth: '100%',
          position: 'relative',
          overflow: 'hidden',
          borderRadius: 4,
          border: `1px solid ${tokens.border}`,
          background: tokens.bg,
          boxShadow: tokens.shadow,
          fontFamily: tokens.font,
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
        }}>
          {cardOpacity != null && cardOpacity < 1 && (
            <div className="absolute inset-0" style={{ background: tokens.bg, opacity: cardOpacity }} />
          )}
          <div style={{
            padding: '6px 10px 8px',
            borderBottom: `1px solid ${tokens.border}44`,
            position: 'relative',
          }}>
            <div style={{
              fontSize: 12,
              fontWeight: 700,
              letterSpacing: '0.22em',
              textTransform: 'uppercase',
              color: 'var(--color-muted)',
              opacity: 0.7,
              fontFamily: tokens.font,
            }}>
              Overall
            </div>
            <div style={{
              fontSize: 12,
              fontWeight: 700,
              letterSpacing: '0.04em',
              color: tokens.titleColor,
              textShadow: tokens.titleShadow,
              fontFamily: tokens.font,
              marginTop: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}>
              {group.name}
            </div>
            <TournamentChips tournaments={group.tournaments} compact justify="flex-start" />
          </div>
            <div className="flex-1 relative" style={{ padding: '4px 0' }}>
              {rankings.length === 0 ? (
                <p style={{ fontSize: 11, textAlign: 'center', padding: '12px 0', color: 'var(--color-faint)' }}>
                  No ranked players
                </p>
              ) : (
                rankings.slice(0, RANKINGS_TOP_N).map((entry) => (
                  <div key={entry.iscored_username} style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '3px 10px',
                  }}>
                    <span className={`font-display font-bold ${rankColor(entry.rank)}`} style={{ width: 14, fontSize: 12, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                      {entry.rank}
                    </span>
                    <span style={{
                      flex: 1,
                      fontSize: 12,
                      color: 'var(--color-secondary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}>
                      {playerName(entry)}
                    </span>
                    <span style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: entry.rank === 1 ? 'var(--color-neon-amber)' : 'var(--color-primary)',
                      fontVariantNumeric: 'tabular-nums',
                      flexShrink: 0,
                    }}>
                      {compactScore(entry.total_points)}
                    </span>
                  </div>
                ))
              )}
            </div>
            <div style={{
              padding: '6px 10px',
              borderTop: `1px solid ${tokens.border}44`,
              fontSize: 12,
              letterSpacing: '0.12em',
              textTransform: 'uppercase',
              color: 'var(--color-faint)',
              position: 'relative',
              display: 'flex',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '2px 8px',
            }}>
              {fullStandingsLink}
              <span>{methodInfo.label} · {rankings.length}p</span>
            </div>
          </div>
      );
    }
  }

  // ── Showcase style ──
  if (scoreboardStyle === 'showcase' && showcaseTheme) {
    const border = showcaseTheme.cardBorder.replace(/1px solid /, '');
    return (
      <div style={{ position: 'relative', paddingTop: 42, marginTop: qrTopPad, maxWidth: '100%' }}>
        <link rel="stylesheet" href={showcaseTheme.googleFontsUrl} />
        <div className={`scoreboard-card-slot${onArt}`} style={{
          width: 380,
          maxWidth: '100%',
          position: 'relative',
          overflow: 'hidden',
          borderRadius: showcaseTheme.cardBorderRadius,
          border: showcaseTheme.cardBorder,
          background: showcaseTheme.cardBg,
          boxShadow: showcaseTheme.cardShadow,
          backdropFilter: showcaseTheme.backdropFilter,
          fontFamily: showcaseTheme.fontFamily,
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
        }}>
          {/* v2.9x — background image + darkening overlay, matching
              ShowcaseCard.tsx's cardBgFill treatment (rgba(0,0,0,0.55)). */}
          {rankBgUrl && (
            <>
              <div className="absolute inset-0 z-0" style={{ backgroundImage: `url(${rankBgUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }} />
              <div className="absolute inset-0 z-0" style={{ background: 'rgba(0,0,0,0.55)' }} />
            </>
          )}
          {cardOpacity != null && cardOpacity < 1 && (
            <div className="absolute inset-0" style={{ background: `${border}22`, opacity: cardOpacity }} />
          )}
          <div className="px-5 pt-5 pb-3 text-center relative" style={{ borderBottom: `1px solid ${border}33` }}>
            <h2 style={{
              fontSize: 18,
              fontWeight: 700,
              color: showcaseTheme.titleColor,
              textShadow: showcaseTheme.titleTextShadow,
              lineHeight: 1.2,
              marginBottom: 4,
              fontFamily: showcaseTheme.fontFamily,
            }}>
              OVERALL RANKINGS
            </h2>
            <p style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.1em', color: 'var(--color-muted)' }}>
              {group.name}
            </p>
            <TournamentChips tournaments={group.tournaments} />
          </div>
          <div className="flex-1">{rankingRows(`1px solid ${border}22`)}</div>
          <div className={`px-3 py-2 relative flex flex-wrap gap-x-2 ${fullStandingsLink ? 'justify-between' : 'justify-center'}`} style={{ borderTop: `1px solid ${border}33`, fontSize: 12, color: 'var(--color-faint)' }}>
            {fullStandingsLink}
            <span>{rankings.length} player{rankings.length !== 1 ? 's' : ''} &middot; {methodInfo.label}</span>
          </div>
        </div>
      </div>
    );
  }

  // ── Minimal style ──
  if (scoreboardStyle === 'minimal') {
    return (
      <div style={{ position: 'relative', marginTop: qrTopPad || undefined, maxWidth: '100%' }}>
        <div className={`scoreboard-card-slot${onArt}`} style={{
          width: 380,
          maxWidth: '100%',
          position: 'relative',
          overflow: 'hidden',
          borderRadius: '0.5rem',
          // D4: theme-derived gradient (was the flat `--color-surface` fill) —
          // flows through all 17 themes via --color-surface/--color-border-glow.
          border: `1px solid ${RANKING_CARD_GRADIENT_BORDER}`,
          background: RANKING_CARD_GRADIENT_BG,
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
        }}>
          {/* v2.9x — background image + darkening overlay, matching
              MinimalCard.tsx's cardBgFill treatment (bg-black/55). */}
          {rankBgUrl && (
            <>
              <div className="absolute inset-0 z-0" style={{ backgroundImage: `url(${rankBgUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }} />
              <div className="absolute inset-0 z-0 bg-black/55" />
            </>
          )}
          {cardOpacity != null && cardOpacity < 1 && (
            <div className="absolute inset-0 bg-raised" style={{ opacity: cardOpacity }} />
          )}
          <div className="px-5 pt-4 pb-3 relative" style={{ borderBottom: '1px solid rgba(var(--border-rgb, 128,128,128), 0.1)' }}>
            <h3 className="font-display font-bold leading-tight text-primary" style={{ fontSize: '1rem' }}>OVERALL RANKINGS</h3>
            <div className="flex items-center gap-3 mt-1">
              <span className="text-xs uppercase tracking-wider text-muted">{group.name}</span>
            </div>
            <TournamentChips tournaments={group.tournaments} justify="flex-start" />
          </div>
          <div className="flex-1">{rankingRows('1px solid rgba(var(--border-rgb, 128,128,128), 0.1)')}</div>
          <div className={`px-3 py-2 text-xs text-faint relative flex flex-wrap gap-x-2 ${fullStandingsLink ? 'justify-between' : 'justify-center'}`} style={{ borderTop: '1px solid rgba(var(--border-rgb, 128,128,128), 0.1)' }}>
            {fullStandingsLink}
            <span>{rankings.length} player{rankings.length !== 1 ? 's' : ''} &middot; {methodInfo.label}</span>
          </div>
        </div>
      </div>
    );
  }

  // ── Banner style (default) ──
  return (
    <div className="scoreboard-card-slot" style={{ position: 'relative', width: 280, display: 'flex', flexDirection: 'column', height: '100%', marginTop: qrTopPad || undefined }}>
      {/* D4: theme-derived gradient replaces the flat `bg-surface` fill; border
          color is set inline (overriding the `border-border` utility class)
          so the accent tint carries through here too. */}
      <div className={`relative border-2 rounded-lg overflow-hidden flex flex-col flex-1${onArt}`} style={{ borderColor: RANKING_CARD_GRADIENT_BORDER }}>
        <div className="absolute inset-0" style={{ background: RANKING_CARD_GRADIENT_BG }} />
        {/* v2.9x — background image + darkening overlay, matching
            BannerCard.tsx's cardBgFill treatment (bg-black/50). */}
        {rankBgUrl && (
          <>
            <div className="absolute inset-0 z-0" style={{ backgroundImage: `url(${rankBgUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }} />
            <div className="absolute inset-0 z-0 bg-black/50" />
          </>
        )}
        <div className="px-4 py-3 text-center border-b border-border/30 relative">
          <h3 className="font-display font-bold leading-tight" style={{ fontSize: '0.875rem' }}>OVERALL RANKINGS</h3>
          <p className="text-xs uppercase tracking-wider mt-0.5 text-muted">{group.name}</p>
          <TournamentChips tournaments={group.tournaments} />
        </div>
        <div className="flex-1 relative">{rankingRows('1px solid rgba(var(--border-rgb, 128,128,128), 0.1)')}</div>
        <div className={`border-t border-border/30 px-3 py-2 text-xs text-faint relative flex flex-wrap gap-x-2 ${fullStandingsLink ? 'justify-between' : 'justify-center'}`}>
          {fullStandingsLink}
          <span>{rankings.length} player{rankings.length !== 1 ? 's' : ''} &middot; {methodInfo.label}</span>
        </div>
      </div>
    </div>
  );
}

interface RankingsProps {
  rankingGroups: RankingGroupData[];
  cardOpacity?: number;
  scoreboardStyle?: string;
  showcaseThemeName?: string;
  sticky?: boolean;
  /** v2.13.9 — see RankingGroupCard.rankingsStyle. Forwarded unchanged to each
   *  card. As of v2.13.10 the column/row width is *not* affected by this; the
   *  ranking card always occupies the same slot dimensions as a game card. */
  rankingsStyle?: RankingsCardStyle;
  /** v2.9x (ranking-card backgrounds) — admin controls strip slot, mirroring
   *  ScoreboardSurface's `renderUnderCard` for game cards. Undefined on the
   *  public page (no admin chrome); the admin Leaderboard page supplies it. */
  renderUnderCard?: (group: RankingGroupData['group']) => ReactNode;
  /** B29 — forwarded to each card for its "Full standings" link. */
  slug?: string;
}

export function RankingsColumn({ rankingGroups, cardOpacity, scoreboardStyle, showcaseThemeName, sticky, rankingsStyle, renderUnderCard, slug }: RankingsProps) {
  // Match Showcase card paddingTop so Rankings aligns with card frames, not identifier images
  const topPad = scoreboardStyle === 'showcase' ? 42 : 0;
  // Match width to the current card style (same for all rankings styles — they fill the slot)
  const colWidth = scoreboardStyle === 'showcase' || scoreboardStyle === 'minimal' ? 380
    : scoreboardStyle === 'banner' ? 280 : 320;
  return (
    <div className={`w-full flex-shrink-0 ${sticky ? 'lg:sticky lg:top-6 lg:self-start lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto' : ''}`} style={{ ...(topPad ? { paddingTop: topPad } : {}), maxWidth: colWidth }}>
      <div className="flex flex-col gap-5">
        {rankingGroups.map(({ group, rankings }) => (
          <div key={group.id} className={renderUnderCard ? 'flex flex-col min-w-0' : undefined}>
            <RankingGroupCard group={group} rankings={rankings} cardOpacity={cardOpacity} scoreboardStyle={scoreboardStyle} showcaseThemeName={showcaseThemeName} rankingsStyle={rankingsStyle} slug={slug} />
            {renderUnderCard?.(group)}
          </div>
        ))}
      </div>
    </div>
  );
}

export function RankingsRow({ rankingGroups, cardOpacity, scoreboardStyle, showcaseThemeName, rankingsStyle, renderUnderCard, slug }: RankingsProps) {
  const cardW = scoreboardStyle === 'showcase' || scoreboardStyle === 'minimal' ? 380
    : scoreboardStyle === 'banner' ? 280 : 320;
  return (
    <div className="mb-6">
      <div className="flex gap-5 overflow-x-auto pb-2">
        {rankingGroups.map(({ group, rankings }) => (
          <div key={group.id} className="flex-shrink-0" style={{ width: cardW }}>
            <RankingGroupCard group={group} rankings={rankings} cardOpacity={cardOpacity} scoreboardStyle={scoreboardStyle} showcaseThemeName={showcaseThemeName} rankingsStyle={rankingsStyle} slug={slug} />
            {renderUnderCard?.(group)}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * v2.9x — the "ticker" treatment for SCOREBOARD_RANKINGS_STYLE (RTX demo
 * request: rankings should be able to "scroll" across the tournament view).
 *
 * Structurally distinct from `RankingGroupCard`/`RankingsRow`/`RankingsColumn`
 * (which render one card per ranking group): this is a single full-width
 * marquee strip that cycles EVERY group's top standings as one continuous
 * scroll. `ScoreboardSurface` renders it INSTEAD of the row/column/inline
 * card paths when `rankingsStyle === 'ticker'` — see the `tickerMode` branch
 * there. Ranking-card background styles (v2.89.0) do not apply here; there is
 * no card to paint one on.
 *
 * NOT the same component as `components/ScoreboardTicker.tsx` (the S14
 * lobby-feed activity marquee shown at the bottom of every public Scoreboard
 * tab) — same marquee mechanics (single-copy news-ticker track, distance-based duration,
 * pause-on-hover, reduced-motion-safe), different data source and different
 * mount point. Keep them separate; a shared name would be actively confusing
 * given both can be visible on the same page at once.
 *
 * Each ranking group is one clickable segment (group name + top-N standings)
 * linking to the full standings page at `/:slug/rankings/:groupId` — see
 * `pages/RankingsFullStandings.tsx`.
 */
export function RankingsTicker({ rankingGroups, slug, topN = 5 }: {
  rankingGroups: RankingGroupData[];
  /** Room slug for the click-through link. Omitted → segments render as
   *  plain (non-clickable) text, e.g. in an admin preview with no public URL. */
  slug?: string;
  /** Standings shown per group segment before the marquee repeats. Default 5
   *  (tighter than the RANKINGS_TOP_N=10 card treatments — a strip reads best
   *  short). */
  topN?: number;
}) {
  const trackRef = useRef<HTMLDivElement>(null);

  const segments = useMemo(() => rankingGroups
    .filter(({ rankings }) => rankings.length > 0)
    .map(({ group, rankings }) => {
      const methodInfo = METHOD_LABELS[group.rank_method] || { label: group.rank_method, scoreLabel: 'Score' };
      const unit = group.rank_method === 'average_rank' ? '' : ` ${methodInfo.scoreLabel === 'Points' ? 'pts' : methodInfo.scoreLabel}`;
      const entries = rankings.slice(0, topN).map(entry => {
        const score = group.rank_method === 'average_rank' ? entry.total_points.toFixed(2) : entry.total_points.toLocaleString();
        return `${entry.rank}. ${playerName(entry)} ${score}${unit}`;
      });
      // Owner (2026-08-13): the group name wears its tournament-tag color.
      // A group's color is well-defined only when every underlying tournament
      // shares one type (the common per-type-group setup); mixed-type or
      // typeless groups keep the neutral cyan.
      const types = [...new Set((group.tournaments ?? []).map(t => t.type))];
      const color = types.length === 1 ? TOURNAMENT_BADGE_COLORS[types[0]!]?.text : undefined;
      return { id: group.id, name: group.name, text: entries.join('   ·   '), color };
    }), [rankingGroups, topN]);

  // Distance-based duration (same idiom as ScoreboardTicker.tsx s21): constant
  // px/s over the FULL track width (offsetWidth includes the 100% left
  // padding, i.e. strip width + content width), so a fixed duration would
  // neither crawl with few groups nor race with many. Recomputed on resize
  // because the padding tracks the strip's width.
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const update = () => {
      const distance = track.offsetWidth;
      const seconds = Math.min(120, Math.max(20, distance / 55));
      track.style.setProperty('--rankings-ticker-duration', `${seconds}s`);
    };
    update();
    window.addEventListener('resize', update, { passive: true });
    return () => window.removeEventListener('resize', update);
  }, [segments]);

  if (segments.length === 0) return null;

  const renderSegment = (seg: { id: string; name: string; text: string; color?: string }, key: string) => {
    const inner = (
      <span className="inline-flex items-center gap-2.5 text-xs sm:text-sm whitespace-nowrap">
        <span
          className="font-display font-bold uppercase tracking-wider text-neon-cyan"
          style={seg.color ? { color: seg.color } : undefined}
        >
          {seg.name}
        </span>
        <span className="text-primary/85">{seg.text}</span>
      </span>
    );
    return slug ? (
      <Link key={key} to={`/${slug}/rankings/${seg.id}`} className="inline-flex items-center px-6 hover:opacity-80 transition-opacity no-underline">
        {inner}
      </Link>
    ) : (
      <span key={key} className="inline-flex items-center px-6">{inner}</span>
    );
  };

  return (
    <div className="w-full border-b border-border/40 bg-deep/95 backdrop-blur-sm rankings-ticker-strip" style={{ overflow: 'hidden' }}>
      <div ref={trackRef} className="rankings-ticker-track flex items-center h-11">
        {/* News-ticker contract (owner report 2026-10-18): ONE copy of the
            segments, entering from fully off the strip's right edge and
            exiting fully off its left before repeating. The old doubled
            track + translateX(-50%) only looked right when the content was
            wider than the strip; with one group it started on screen. */}
        {segments.map((seg) => renderSegment(seg, seg.id))}
      </div>
      <style>{`
        @keyframes rankings-ticker-scroll {
          from { transform: translateX(0); }
          to { transform: translateX(-100%); }
        }
        .rankings-ticker-track {
          width: max-content;
          box-sizing: content-box;
          padding-left: 100%;
          animation: rankings-ticker-scroll var(--rankings-ticker-duration, 40s) linear infinite;
        }
        .rankings-ticker-strip:hover .rankings-ticker-track {
          animation-play-state: paused;
        }
        @media (prefers-reduced-motion: reduce) {
          .rankings-ticker-track {
            animation: none;
            padding-left: 0;
          }
          .rankings-ticker-strip {
            overflow-x: auto !important;
          }
        }
      `}</style>
    </div>
  );
}

// --- Layout helpers ---

export const cardWidthMap: Record<string, number> = { small: 240, medium: 288, large: 360 };
