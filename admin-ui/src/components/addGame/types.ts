import { catalogueTypeLabel } from '../../lib/catalogueType';
import { getLegacyPlatformLabel } from '../../lib/scoreProvenance';

/** The shapes of `game_library/add*` (`src/services/AddGameService.ts`). */

export type AddGameSource = 'catalogue' | 'arcade' | 'ra' | 'igdb';

export interface CatalogueGame {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  type: string;
  platforms: string[];
  /** `approved` can be used; `pending` waits for approval. */
  status: string;
  /** Usable, added by hand, and not checked by an Arcaid admin yet. */
  in_review: boolean;
  image_url: string | null;
  local_image_path: string | null;
  wheel_image_path: string | null;
}

export interface SourceResult {
  key: string;
  title: string;
  type: 'arcade' | 'video_game';
  maker: string | null;
  year: number | null;
  platforms: string[];
  image_url: string | null;
  known_as?: string | null;
  ra_picture?: { key: string; image_url: string } | null;
  match: { game: CatalogueGame; sure: boolean } | null;
}

export interface SearchGroup {
  source: AddGameSource;
  state: 'ok' | 'off' | 'building' | 'error';
  message: string | null;
  games: CatalogueGame[];
  results: SourceResult[];
}

export interface AddOutcome {
  outcome: 'added' | 'existing' | 'released';
  game: CatalogueGame;
  picture: 'used' | 'kept_existing' | null;
}

/** A catalogue game a typed name could already be. */
export interface GameMatch {
  id: string;
  name: string;
  manufacturer?: string | null;
  year?: number | null;
  type: string;
  status?: string;
  from_this_room?: boolean;
}

/** "Arcade · Namco 1981 · NES": a Set, so an arcade game on Arcade says it once. */
export function describeGame(g: { type: string; manufacturer?: string | null; year?: number | null; platforms?: string[] }): string {
  return [...new Set([
    catalogueTypeLabel(g.type),
    ...(g.manufacturer || g.year ? [[g.manufacturer, g.year].filter(Boolean).join(' ')] : []),
    ...(g.platforms ?? []).map(p => getLegacyPlatformLabel(p)),
  ])].join(' · ');
}

/** A waiting pinball table cannot be used before it is approved; anything else listed can. */
export function canUse(g: { type: string; status?: string }): boolean {
  return g.status === undefined || g.status === 'approved' || (g.status === 'pending' && g.type !== 'pinball');
}

/** Pulls the server's own sentence out of a refusal. */
export function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** Names one row of the results, so the one being added can say so. */
export const rowKey = (source: AddGameSource, key: string): string => `${source}:${key}`;
