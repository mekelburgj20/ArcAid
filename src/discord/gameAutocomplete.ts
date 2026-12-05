import { getDatabase } from '../database/database.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import {
    parseTournamentRules, emptyTournamentRules, firstQualifyingVariant, parsePlatformsList,
    type TournamentRules, type QualificationVariant,
} from '../utils/platformRules.js';
import { rankName } from '../utils/searchRank.js';
import { disambiguationsFor } from '../services/CatalogueDisambiguation.js';

/**
 * The `game` autocomplete shared by `/pick-game` and `/nominate-picker queue`
 * (v2.121.0).
 *
 * Lifted verbatim out of `pickgame.ts` when the admin queue-on-behalf
 * subcommand needed the same list: both must offer exactly the games that
 * tournament will accept, or an admin ends up picking something the shared
 * eligibility pipeline then rejects. GUILD SCOPING IS THE CALLER'S JOB — this
 * helper takes an already-resolved tournament row, and every caller resolves
 * it through `resolveGuildReadScope` first.
 */

/** The tournament fields the filter needs. `null` = no tournament chosen yet. */
export interface AutocompleteTournament {
    id: string;
    mode: string | null;
    game_room_id: string | null;
    /** Raw `tournaments.platform_rules` blob — read via `parseTournamentRules`. */
    platform_rules?: string | null;
}

/**
 * A51.2 (v2.307.0): a choice for a name several catalogue games share carries
 * the game's id as `catalogue:<id>` (Discord option values are strings of at
 * most 100 characters; a catalogue id is a 36-character UUID). A name only
 * one game holds stays a plain name, so a typed name still works.
 */
export const CATALOGUE_CHOICE_PREFIX = 'catalogue:';

/** Discord's limit on a choice's name and value. */
export const DISCORD_CHOICE_MAX = 100;

/** A `game` option value: a catalogue id when it was a shared-name choice, else a typed or chosen name. */
export function parseGameChoice(value: string): { gameName: string | null; globalGameId: string | null } {
    const v = value.trim();
    if (v.toLowerCase().startsWith(CATALOGUE_CHOICE_PREFIX)) {
        const id = v.slice(CATALOGUE_CHOICE_PREFIX.length).trim();
        return { gameName: null, globalGameId: id || null };
    }
    return { gameName: v, globalGameId: null };
}

/**
 * "Big Trouble in Little China (Original 2022, Balutito and team)", within
 * Discord's 100 characters: the label gives way first, never the name.
 */
export function choiceLabel(name: string, disambiguation: string | null, suffix: string | null): string {
    const tail = suffix ? ` ${suffix}` : '';
    const full = disambiguation ? `${name} (${disambiguation})${tail}` : `${name}${tail}`;
    if (full.length <= DISCORD_CHOICE_MAX) return full;
    if (disambiguation) {
        const room = DISCORD_CHOICE_MAX - name.length - tail.length - 3;
        if (room >= 8) return `${name} (${disambiguation.slice(0, room).trimEnd()})${tail}`;
    }
    return full.slice(0, DISCORD_CHOICE_MAX);
}

interface CatalogueVariant extends QualificationVariant {
    id: string;
    name: string;
}

/**
 * Up to 25 Discord choices for the catalogue, filtered by the tournament's
 * mode + platform rules (∪ the room's game tags) and ranked
 * nearest-exact-match first. Cooldown-blocked games stay in the list but are
 * labelled `(recently played)` — same as the pre-extraction behaviour.
 *
 * A51.2: a name with ONE qualifying catalogue game is one choice whose value
 * is the name; a name with several gives one choice per game, each labelled
 * with its maker, year and table author and valued `catalogue:<id>`.
 */
export async function buildGameAutocompleteChoices(
    tournament: AutocompleteTournament | null,
    query: string,
): Promise<Array<{ name: string; value: string }>> {
    const db = await getDatabase();

    const tournamentId = tournament?.id ?? null;
    const tournamentMode = tournament?.mode ?? null;
    const tournamentRoomId = tournament?.game_room_id ?? null;
    const platformRules: TournamentRules = tournament ? parseTournamentRules(tournament) : emptyTournamentRules();

    // Fetch the catalogue for autocomplete — one row per catalogue VARIANT
    // (not per name). v2.144.1: a prior `GROUP BY LOWER(name)` +
    // `MIN()`-per-column here could pair one variant's `platforms` with a
    // DIFFERENT variant's `features` (the Walking Dead miss); qualification
    // must judge each variant's platforms + features together, never mixed.
    const rows = await db.all(`
        SELECT id, name, type AS mode, platforms, features
        FROM global_games WHERE status = 'approved'
        ORDER BY name, year, id
    `);

    // Group by name (case-insensitive) into per-name variant lists.
    const grouped = new Map<string, { name: string; variants: CatalogueVariant[] }>();
    for (const r of rows) {
        const key = r.name.toLowerCase();
        const entry = grouped.get(key) ?? { name: r.name, variants: [] as CatalogueVariant[] };
        entry.variants.push({
            id: r.id,
            name: r.name,
            mode: r.mode,
            platforms: parsePlatformsList(r.platforms || '[]'),
            features: parsePlatformsList(r.features || '[]'),
        });
        grouped.set(key, entry);
    }

    // Pre-load this room's tag map (name → tags) so the platform-rule filter
    // unions room tags into each game's effective platforms. Single query —
    // much cheaper than per-game lookup at autocomplete latencies.
    let tagMap: Map<string, string[]> = new Map();
    if (tournamentRoomId) {
        const { RoomGameTagsService } = await import('../services/RoomGameTagsService.js');
        tagMap = await RoomGameTagsService.getTagMapByGameNameForRoom(tournamentRoomId);
    }

    // Filter by tournament mode + platform rules + the v2.102.2
    // no-submittable-platform hide (mirrors game-availability's JS gate
    // exactly: a game whose EVERY platform the rules exclude can be picked
    // but never scored, so it stays out of the list; a game merely CARRYING
    // an excluded platform — e.g. a real machine with a VPXS port in a VPXS
    // tournament — stays IN, per ADR 0009's excluded-is-not-eligibility).
    // Each variant is judged on its own (v2.144.1); A51.2 keeps EVERY
    // qualifying variant, since two of them are two games.
    const choices = [...grouped.values()]
        .map(g => {
            const tags = tagMap.get(g.name.toLowerCase()) || [];
            const qualifying = g.variants.filter(v =>
                !!firstQualifyingVariant([v], tournamentMode, platformRules, tags, { requireSubmittable: true }));
            return { name: g.name, qualifying };
        })
        .filter(g => g.qualifying.length > 0);

    // Filter by what the user is currently typing, ranked nearest-exact-match
    // first (search-relevance work package, 2026-08-13) before slicing to
    // Discord's 25-choice cap.
    const filtered = choices
        .filter(r => r.name.toLowerCase().includes(query.toLowerCase()))
        .sort((a, b) => {
            const diff = rankName(a.name, query) - rankName(b.name, query);
            return diff !== 0 ? diff : a.name.localeCompare(b.name);
        });

    // One choice per name, or one per game for a shared name.
    const expanded = filtered
        .flatMap(g => g.qualifying.length === 1
            ? [{ name: g.name, id: g.qualifying[0]!.id, shared: false }]
            : g.qualifying.map(v => ({ name: v.name, id: v.id, shared: true })))
        .slice(0, 25);

    // Labels come from each shared name's WHOLE group, so a game whose
    // siblings fell past the 25-choice cut still carries its label.
    const sharedNames = new Set(expanded.filter(c => c.shared).map(c => c.name.toLowerCase()));
    const labels = await disambiguationsFor(filtered
        .filter(g => g.qualifying.length > 1 && sharedNames.has(g.name.toLowerCase()))
        .flatMap(g => g.qualifying.map(v => ({ id: v.id, name: v.name }))));

    // Check eligibility for display labels
    const engine = TournamentEngine.getInstance();
    return Promise.all(expanded.map(async (c) => {
        const value = c.shared ? `${CATALOGUE_CHOICE_PREFIX}${c.id}` : c.name;
        const label = c.shared ? (labels.get(c.id) ?? null) : null;
        if (!tournamentId) return { name: choiceLabel(c.name, label, null), value };
        const eligible = await engine.isGameEligible(tournamentId, c.name, undefined, c.shared ? { globalGameId: c.id } : undefined);
        return { name: choiceLabel(c.name, label, eligible ? null : '(recently played)'), value };
    }));
}
