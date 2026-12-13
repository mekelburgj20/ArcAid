/**
 * Catalogue types (`global_games.type`) and the tournament mode each plays in
 * (C20.1). A catalogue game is `pinball`, `video_game` or `arcade`; a
 * tournament is `pinball` or `videogame`. Ask here: an inline
 * `type === 'video_game' ? ... : 'pinball'` filed every arcade game as pinball.
 *
 * Mirrored below this comment at `admin-ui/src/lib/catalogueType.ts`
 * (`catalogue-type.test.ts` compares the two). Keep it dependency-free.
 */

/** Every value `global_games.type` holds. */
export const CATALOGUE_TYPES = ['pinball', 'video_game', 'arcade'] as const;
export type CatalogueType = typeof CATALOGUE_TYPES[number];

/** What a person reads where a game's own type is shown. */
export const CATALOGUE_TYPE_LABELS: Record<CatalogueType, string> = {
    pinball: 'Pinball',
    video_game: 'Video Game',
    arcade: 'Arcade',
};

export function isCatalogueType(raw: string | null | undefined): raw is CatalogueType {
    return (CATALOGUE_TYPES as readonly string[]).includes(raw ?? '');
}

/**
 * The tournament mode a catalogue type plays in: arcade and video games are
 * both `videogame`. Missing or unknown reads as pinball, as it always has.
 */
export function modeForCatalogueType(type: string | null | undefined): 'pinball' | 'videogame' {
    return type === 'video_game' || type === 'arcade' ? 'videogame' : 'pinball';
}

/** Label for a stored type; an unknown one is shown as stored, a blank one is Pinball. */
export function catalogueTypeLabel(type: string | null | undefined): string {
    if (!type) return CATALOGUE_TYPE_LABELS.pinball;
    return isCatalogueType(type) ? CATALOGUE_TYPE_LABELS[type] : type;
}

/**
 * A type as a person types it in a CSV ("Arcade", "videogame", "Video Game",
 * "video_game"). Null when it names none, so the caller says so instead of
 * filing the game as pinball.
 */
export function parseCatalogueType(text: string | null | undefined): CatalogueType | null {
    const key = (text ?? '').toLowerCase().replace(/[\s_-]+/g, '');
    return CATALOGUE_TYPES.find(t => t.replace('_', '') === key) ?? null;
}
