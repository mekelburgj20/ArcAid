import type { GameLeaderboard, RankedEntry } from '../ScoreboardComponents';
import type { CardStyleDraft } from './cardEditSession';

// The mock row behind `SyntheticCardPreview` (v2.124.0, C3); see that component.

/** Six rows: enough to fill a card at the default "scores per card" without
 *  pretending to be a leaderboard anybody should act on. */
export const PLACEHOLDER_ROWS: RankedEntry[] = [
  { rank: 1, discord_user_id: '', iscored_username: 'Player One', score: 123_456_789 },
  { rank: 2, discord_user_id: '', iscored_username: 'Player Two', score: 98_765_432 },
  { rank: 3, discord_user_id: '', iscored_username: 'Player Three', score: 76_543_210 },
  { rank: 4, discord_user_id: '', iscored_username: 'Player Four', score: 54_321_098 },
  { rank: 5, discord_user_id: '', iscored_username: 'Player Five', score: 32_109_876 },
  { rank: 6, discord_user_id: '', iscored_username: 'Player Six', score: 10_987_654 },
];

/** The art-bearing fields of whatever row is being edited — a library row, an
 *  active game row, anything with the same four ids and a framing triple. */
export interface SyntheticCardSource {
  gameName: string;
  displayName?: string | null;
  /** Catalogue art, the card's background when the style carries none. */
  imageUrl?: string | null;
  catalogueStyleId: string | null;
  logoStyleId?: string | null;
  bgStyleId?: string | null;
  catHasBg?: number | null;
  catHasHeader?: number | null;
  bgHasBg?: number | null;
  logoHasHeader?: number | null;
  styleHeaderDisabled: boolean;
  bgZoom?: number | null;
  bgPosX?: number | null;
  bgPosY?: number | null;
  /** Real values when the target is an activated game; omitted for a library
   *  row, which gets a neutral "Room default" chip instead of a borrowed tag. */
  tournamentName?: string | null;
  tournamentType?: string | null;
}

export function buildSyntheticLeaderboard(src: SyntheticCardSource, overlay?: CardStyleDraft): GameLeaderboard {
  const lb: GameLeaderboard = {
    gameId: `preview-${src.gameName}`,
    gameName: src.gameName,
    displayName: src.displayName ?? null,
    // The chip names the tournament tag, falling back to the name. A library
    // row belongs to no tournament, so it says so rather than borrowing a tag
    // it does not have.
    tournamentName: src.tournamentName || 'Room default',
    tournamentType: src.tournamentType || '',
    imageUrl: src.imageUrl ?? null,
    gameStatus: 'ACTIVE',
    catalogueStyleId: src.catalogueStyleId,
    logoStyleId: src.logoStyleId ?? null,
    bgStyleId: src.bgStyleId ?? null,
    styleHeaderDisabled: !!src.styleHeaderDisabled,
    // The `has_*` flags decide whether the ids draw anything at all
    // (`resolveImages`, build trap #6). A source that doesn't track them —
    // `games.catalogue_style_id` has no companion columns — is assumed to
    // carry both, which is what the real card assumes for the same row.
    catHasBg: src.catHasBg ?? (src.catalogueStyleId ? 1 : null),
    catHasHeader: src.catHasHeader ?? (src.catalogueStyleId ? 1 : null),
    bgHasBg: src.bgHasBg ?? (src.bgStyleId ? 1 : null),
    logoHasHeader: src.logoHasHeader ?? (src.logoStyleId ? 1 : null),
    bgZoom: src.bgZoom ?? null,
    bgPosX: src.bgPosX ?? null,
    bgPosY: src.bgPosY ?? null,
    notes: null,
    rankings: PLACEHOLDER_ROWS,
  };
  // Merged exactly as the Leaderboard page merges a draft into a real row: the
  // overlay is DERIVED from the edit session on every render, never stored.
  return overlay ? { ...lb, ...overlay } : lb;
}

