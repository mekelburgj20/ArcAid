/**
 * Scoreboard constants and pure helpers, moved out of
 * `components/ScoreboardComponents.tsx` so that file exports components only
 * (React Fast Refresh, X8).
 */

// --- Constants ---

export const TOURNAMENT_COLORS: Record<string, string> = {
  DG:       'border-neon-magenta/50',
  'WG-VPXS': 'border-neon-blue/50',
  'WG-VR':  'border-neon-purple/50',
  MG:       'border-neon-coral/50',
};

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
// --- Layout helpers ---

export const cardWidthMap: Record<string, number> = { small: 240, medium: 288, large: 360 };
