import { createContext, useContext } from 'react';
import type { ThemeId } from '../lib/themeIds';
import type { FloorChoice } from '../lib/floor';

// The theme context, its hook and the theme tables. The provider that resolves
// and applies the theme is `ThemeProvider.tsx` (X8: a module exports components
// or non-components, never both, for React Fast Refresh).

/**
 * The picker list (v2.133.0; eleven themes since v2.263.0, G29). Order is
 * DARKS first, LIGHTS last, the same order as `THEME_IDS` in
 * `lib/themeIds.ts`, which this object is keyed by. The default (`dark`) is
 * labelled "Arcaid": it wears the logo's colours.
 *
 * Every description states what the theme RENDERS: background tone, ink,
 * accent colours. No metaphors — the previous set had a "Playfield" theme
 * described as "dark green felt pinball playing surface", which is a pool
 * table, and a "Minimal" that was neither minimal nor light. Check any new
 * entry against its `.theme-<id>` block in index.css before writing the copy.
 */
export const THEMES: Record<ThemeId, { label: string; description: string }> = {
  dark: { label: 'Arcaid', description: 'Navy, ice-white text, pink lead, cyan second' },
  synthwave: { label: 'Synthwave', description: 'Real violet, hot magenta lead, electric cyan' },
  backglass: { label: 'Backglass', description: 'Warm brown, cream text, orange lead, red second' },
  forest: { label: 'Forest', description: 'Deep green, lime lead, jade second, berry' },
  nordic: { label: 'Nordic', description: 'Slate blue-grey, frost blue lead, soft pastels' },
  graphite: { label: 'Graphite', description: 'Neutral charcoal, periwinkle lead, silver second' },
  retro: { label: 'Retro terminal', description: 'Green-black, phosphor green text, amber second' },
  contrast: { label: 'High contrast', description: 'Pure black, white text, signal-yellow lead, no glow' },
  light: { label: 'Light', description: 'Cool pale page, white cards, raspberry + cobalt' },
  paper: { label: 'Paper', description: 'Warm cream, brown ink, copper lead, teal second' },
  speegle: { label: 'Speegle', description: 'Yellow page, navy and amber tiger stripes, blue text' },
};

/** v2.50.0 (A1) — global pages are light/dark only, never a named theme. */
export type GlobalPagePolarity = 'light' | 'dark';

/**
 * v2.130.0 — the ONE viewer-level light/dark switch, applying to every page
 * class (room public, room/super admin, global). `'auto'` is the historical
 * behaviour verbatim; `'light'`/`'dark'` is a POLARITY OVERRIDE applied as the
 * LAST step of theme resolution (see `resolveAppearance`).
 */
export type Appearance = 'dark' | 'light' | 'auto';

export interface ThemeContextType {
  /** The theme actually applied to <html> — i.e. post-appearance-override. */
  theme: ThemeId;
  setTheme: (theme: ThemeId) => void;
  globalTheme: ThemeId;
  setGlobalTheme: (theme: ThemeId) => void;
  /** The room's underlying theme pick, BEFORE any appearance override. */
  publicTheme: ThemeId;
  setPublicTheme: (theme: ThemeId) => void;
  /**
   * The viewer's own theme ("my theme everywhere"), or null for "use each
   * room's default". Persisted to `/me/preferences.ui_theme`.
   */
  personalTheme: ThemeId | null;
  setPersonalTheme: (theme: ThemeId | null) => void;
  /**
   * The "theme for this room only" override for the room currently on screen
   * (`scoreboard_prefs.roomThemes[roomId]`), or null off-room. The provider
   * fetches it; the Display settings sheet writes it through
   * `setRoomThemeOverride` after its own PUT.
   */
  roomThemeOverride: ThemeId | null;
  setRoomThemeOverride: (theme: ThemeId | null) => void;
  /**
   * @deprecated v2.132.0 aliases of `personalTheme` — the "admin theme" is
   * just the personal theme, and applies far beyond admin pages now. Kept so
   * older call sites keep compiling; `adminTheme` reads `dark` for null.
   */
  adminTheme: ThemeId;
  setAdminTheme: (theme: ThemeId) => void;
  /** Resolved light/dark for global pages (appearance -> OS -> dark). */
  globalPageTheme: GlobalPagePolarity;
  /** The viewer's Dark/Light/Auto choice. */
  appearance: Appearance;
  /** Records the choice: localStorage now, server too when signed in. */
  setAppearance: (appearance: Appearance) => void;
  /**
   * G29 (v2.264.0): the viewer's carpet floor choice, or null for "no choice"
   * (the room's setting applies on its pages, and on elsewhere).
   */
  floorChoice: FloorChoice | null;
  /** Records the viewer's choice: localStorage now, server too when signed in. */
  setFloorChoice: (floor: FloorChoice | null) => void;
  /** The room's `UI_FLOOR` for the room on screen (the last one resolved off-room). */
  publicFloor: FloorChoice;
  /**
   * The room's setting, for the room Settings page's live preview: state now,
   * and the per-slug mirror (`slug` defaults to the room on screen; the admin
   * page passes its room's). Never written to the server from here.
   */
  setPublicFloor: (floor: FloorChoice, slug?: string) => void;
  /**
   * Whether the floor is on here (see the model block). High contrast hides
   * it regardless, which `ThemeFloor` applies; a switch shows this value.
   */
  floor: boolean;
}

export const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

/**
 * v2.130.0 — which polarity each theme actually renders at.
 *
 * The source of truth is `color-scheme` in admin-ui/src/index.css: exactly
 * three theme blocks declare `color-scheme: light` (`.theme-light`,
 * `.theme-paper`, `.theme-speegle`) and `html` declares `color-scheme: dark`
 * for everything else. Note the traps: `graphite` is neutral and
 * pale-sounding but dark-surfaced, and `contrast` is pure black.
 * Add a theme to `THEMES` and `appearancePolarity.test.ts` fails until it is
 * classified here.
 */
export const THEME_POLARITY: Record<ThemeId, GlobalPagePolarity> = {
  dark: 'dark',
  synthwave: 'dark',
  backglass: 'dark',
  forest: 'dark',
  nordic: 'dark',
  graphite: 'dark',
  retro: 'dark',
  contrast: 'dark',
  light: 'light',
  paper: 'light',
  speegle: 'light',
};

/**
 * The LAST step of theme resolution (v2.130.0), shared by every route class.
 *
 * `auto` changes nothing. Otherwise the resolved theme is kept when it already
 * renders at the requested polarity — a room already on `paper` stays on ITS
 * light theme under appearance=light rather than being flattened to the
 * generic `light` — and is swapped for the canonical theme of that polarity
 * when it does not.
 */
export function resolveAppearance(base: ThemeId, appearance: Appearance): ThemeId {
  if (appearance === 'auto') return base;
  if (THEME_POLARITY[base] === appearance) return base;
  return appearance === 'light' ? 'light' : 'dark';
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
}
