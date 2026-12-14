/**
 * FE port of `getTournamentColor` (src/utils/discord.ts:5-24) to hex strings.
 * Used for the ranking-card tournament-name chips (v2.31.0) — keep the lookup
 * order (uppercase tag/type key, then raw key, then gray fallback) identical
 * to the BE so a tournament's chip color matches its Discord embed color.
 */
const TAG_COLORS: Record<string, string> = {
  // By tag
  'DG': '#FFD700',       // gold
  'WG-VPXS': '#00BFFF',  // sky blue
  'WG-VR': '#AA00FF',    // purple
  'MG': '#00FF88',       // green
  // By generic type (fallback)
  'daily': '#FFD700',
  'weekly': '#00BFFF',
  'monthly': '#AA00FF',
  'custom': '#00FF88',
};

/** The same hues as text: an `--sb-tourney-*` token, which a light theme deepens. */
const INKS: Record<string, string> = {
  '#FFD700': 'var(--sb-tourney-gold)',
  '#00BFFF': 'var(--sb-tourney-sky)',
  '#AA00FF': 'var(--sb-tourney-violet)',
  '#00FF88': 'var(--sb-tourney-green)',
};

/** Returns the type's ink, or `fallback` for a type with no colour of its own. */
export function getTournamentInk(type?: string | null, fallback = 'var(--color-muted)'): string {
  return INKS[getTournamentColorHex(type)] ?? fallback;
}

/** Returns the chip color for a tournament type/tag string. */
export function getTournamentColorHex(type?: string | null): string {
  if (!type) return '#888888';
  return TAG_COLORS[type.toUpperCase()] ?? TAG_COLORS[type] ?? '#888888';
}
