import { tournamentUrlSlug } from './tournamentSlug.js';

/**
 * The deployment's public origin, for links written into Discord copy.
 *
 * `PUBLIC_URL` is the pre-existing knob (`submitscore.ts`,
 * `NotificationService`, `WebPushService` all read it); `https://arcaid.app`
 * is the hardcoded fallback those call sites — and `TournamentEngine`'s pick
 * links — already use. Centralised here so a new link doesn't have to pick a
 * side. Trailing slashes are trimmed so callers can always concatenate.
 */
export function publicBaseUrl(): string {
    return (process.env.PUBLIC_URL || 'https://arcaid.app').replace(/\/+$/, '');
}

/**
 * A room's public page — the scoreboard, since `/:slug` renders it as the
 * index route. Used by the callout responders and by any Discord copy that
 * needs to point a player at 'where the scores live'.
 */
export function roomUrl(slug: string): string {
    return `${publicBaseUrl()}/${slug}`;
}

/**
 * A room's game page (`/:slug/games/:name` - the FE route keys on the game
 * NAME, URL-encoded so spaces and punctuation like "WHO dunnit?" survive).
 * `encodeURIComponent` leaves `! ' ( ) *` alone, and Discord ends a link before
 * trailing punctuation, so "Viper Night Drivin'" linked to "...Drivin" (E25).
 */
export function gamePageUrl(slug: string, gameName: string): string {
    const name = encodeURIComponent(gameName)
        .replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${publicBaseUrl()}/${slug}/games/${name}`;
}

/**
 * One table's board on the Global Scoreboard: the game page opened on that card
 * category. Same shape as the FE's `cardDetailHref` (components/GlobalGameCard.tsx).
 */
export function globalBoardUrl(globalGameId: string, category: string): string {
    return `${publicBaseUrl()}/games/${encodeURIComponent(globalGameId)}?category=${encodeURIComponent(category)}`;
}

/** The Global Scoreboard narrowed to the reader and the players they follow (B32.1). */
export function friendsBoardUrl(): string {
    return `${publicBaseUrl()}/scoreboard?slice=friends`;
}

/**
 * One run's final standings on the tournament page (v2.238.0, B24):
 * `/:slug/tournaments/:id?run=<gameId>` opens the Runs tab with that run
 * expanded. Same shape as the FE's `tournamentResultsPath` (lib/tournamentLinks.ts).
 */
export function tournamentRunUrl(slug: string, tournamentId: string, gameId: string): string {
    return `${publicBaseUrl()}/${slug}/tournaments/${encodeURIComponent(tournamentId)}?run=${encodeURIComponent(gameId)}`;
}

/**
 * A run's "By the numbers" recap (B31): the run link plus `&recap=1`. Change
 * with `tournamentRecapPath` in admin-ui/src/lib/tournamentLinks.ts.
 */
export function tournamentRunRecapUrl(slug: string, tournamentId: string, gameId: string): string {
    return `${tournamentRunUrl(slug, tournamentId, gameId)}&recap=1`;
}

/** An event's page by its readable slug (B36). Same shape as the FE's `eventPagePath`. */
export function eventPageUrl(slug: string, eventSlug: string): string {
    return `${publicBaseUrl()}/${slug}/events/${encodeURIComponent(eventSlug)}`;
}

/** A room's Lobby - where the season/poll voting card lives. */
export function roomLobbyUrl(slug: string): string {
    return `${publicBaseUrl()}/${slug}/lobby`;
}

/**
 * A room's Picks page. With `tournamentName` it deep-links to that
 * tournament's tab via the human slug (`?t=daily_grind`), matching
 * `TournamentEngine.announceNomineeOnboarding`.
 */
export function roomPicksUrl(slug: string, tournamentName?: string | null): string {
    const base = `${publicBaseUrl()}/${slug}/picks`;
    return tournamentName ? `${base}?t=${tournamentUrlSlug(tournamentName)}` : base;
}

/**
 * Account Settings — the surface that owns iScored-name claiming (P1). Used by
 * rotation copy that has to tell an unlinked leader where to go; a room-scoped
 * link would be wrong, because `user_mappings` is global and Account Settings
 * is where the claim form lives.
 */
export function accountSettingsUrl(): string {
    return `${publicBaseUrl()}/account/settings`;
}
