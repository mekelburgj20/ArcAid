import type { ChatInputCommandInteraction } from 'discord.js';
import { getDatabase } from '../database/database.js';
import {
    resolveGuildReadScope, buildGuildScopedRoomSqlFilter,
    DISCORD_GUILD_NOT_LINKED_MESSAGE, notMemberMessage, type GuildReadScope,
} from '../utils/discordRoomFilter.js';
import { escapeMd } from '../utils/runRecapText.js';
import { rankName } from '../utils/searchRank.js';
import { choiceLabel } from './gameAutocomplete.js';

/**
 * The `tournament` option of a command (E28, E30), and `/check-in`'s `event`:
 * which one a player means, from the invoking server's rooms only. Same
 * contract as `/submit-score`'s `game` option: a name one running tournament
 * has is a plain name, a name several have carries the id as
 * `tournament:<id>`, and a typed name that fits several is asked back.
 */
export const TOURNAMENT_CHOICE_PREFIX = 'tournament:';

export interface TournamentCandidate {
    id: string;
    name: string;
    type: string;
    mode: string | null;
    platform_rules: string | null;
    game_room_id: string;
    is_active: number;
    poll_picks: number | null;
    room_name: string;
}

/** What it takes to tell two tournaments of one name apart. */
export type NamedTournament = Pick<TournamentCandidate, 'id' | 'name' | 'type' | 'game_room_id' | 'room_name'>;

/** The ones an option value names: a choice's id, else a typed name, else a typed tag. */
export function matchTournaments<T extends NamedTournament>(all: T[], input: string): T[] {
    const id = pickedTournamentId(input);
    if (id) return all.filter(t => t.id === id);
    const typed = input.trim().toLowerCase();
    const named = all.filter(t => t.name.toLowerCase() === typed);
    return named.length > 0 ? named : all.filter(t => t.type.toLowerCase() === typed);
}

/**
 * The tournaments an option value names. A running one wins over a stopped one
 * of its name, since the list offers only running ones. A room-less Throwdown
 * is never one. No input = every running one.
 */
export async function findTournamentCandidates(scope: GuildReadScope, input?: string): Promise<TournamentCandidate[]> {
    const db = await getDatabase();
    const { sql: scopeFilter, params } = buildGuildScopedRoomSqlFilter('t.game_room_id', scope);
    const all = await db.all<TournamentCandidate[]>(
        `SELECT t.id, t.name, t.type, t.mode, t.platform_rules, t.game_room_id, t.is_active, t.poll_picks, gr.name AS room_name
           FROM tournaments t
           JOIN game_rooms gr ON gr.id = t.game_room_id
          WHERE 1 = 1 ${scopeFilter}
          ORDER BY t.display_order ASC, t.name ASC`,
        ...params,
    );
    const rows = input === undefined ? all : matchTournaments(all, input);
    const running = rows.filter(r => r.is_active === 1);
    return running.length > 0 || input === undefined ? running : rows;
}

function pickedTournamentId(input: string): string | null {
    return input.startsWith(TOURNAMENT_CHOICE_PREFIX) ? input.slice(TOURNAMENT_CHOICE_PREFIX.length) : null;
}

const sameName = (a: NamedTournament, b: NamedTournament) => a.name.toLowerCase() === b.name.toLowerCase();

/** "Weekly Grind", or "Weekly Grind (RTX Pinball)" for a shared name; its tag too when one room runs both. */
function candidateLabel(c: NamedTournament, all: NamedTournament[]): string {
    const twins = all.filter(o => o.id !== c.id && sameName(o, c));
    if (twins.length === 0) return choiceLabel(c.name, null, null);
    const sameRoom = twins.some(o => o.game_room_id === c.game_room_id);
    return choiceLabel(c.name, sameRoom ? `${c.room_name}, ${c.type}` : c.room_name, null);
}

/** The candidates one per line, for a reply that asks which one. */
export function candidateList(all: NamedTournament[]): string {
    return all.map(c => `- ${escapeMd(candidateLabel(c, all))}`).join('\n');
}

/** `tournamentChoices` over this server's running tournaments. */
export async function tournamentChoices(
    scope: GuildReadScope, typed: string, offer?: (t: TournamentCandidate) => boolean,
): Promise<Array<{ name: string; value: string }>> {
    return choicesAmong(await findTournamentCandidates(scope), typed, offer);
}

/**
 * Up to 25 choices, the nearest match to what is typed first. `offer` leaves
 * some out of the list; they still count when deciding whether a name is
 * shared, because a typed name would still fit them.
 */
export function choicesAmong<T extends NamedTournament>(
    all: T[], typed: string, offer: (t: T) => boolean = () => true,
): Array<{ name: string; value: string }> {
    return all
        .filter(t => offer(t) && [t.name, t.type].some(v => v.toLowerCase().includes(typed.toLowerCase())))
        .sort((a, b) => rankName(a.name, typed) - rankName(b.name, typed))
        .slice(0, 25)
        .map(t => ({
            name: candidateLabel(t, all),
            value: all.some(o => o.id !== t.id && sameName(o, t)) ? `${TOURNAMENT_CHOICE_PREFIX}${t.id}` : t.name,
        }));
}

/** The one tournament the `tournament` option names, for another option's list; `null` when none or several fit. */
export async function chosenTournament(scope: GuildReadScope, input: string | null): Promise<TournamentCandidate | null> {
    const candidates = input ? await findTournamentCandidates(scope, input) : [];
    return candidates.length === 1 ? candidates[0]! : null;
}

/**
 * The command's tournament, or the reply that says why there is none. Call it
 * BEFORE deferring and send `message` as an ephemeral reply: the command's own
 * reply can be public.
 */
export async function resolveTournamentOption(
    interaction: ChatInputCommandInteraction,
): Promise<{ tournament: TournamentCandidate } | { tournament: null; message: string }> {
    const input = interaction.options.getString('tournament', true);
    const scope = await resolveGuildReadScope(interaction.guildId, interaction.user.id);
    if (!scope) return { tournament: null, message: DISCORD_GUILD_NOT_LINKED_MESSAGE };

    const candidates = await findTournamentCandidates(scope, input);
    if (candidates.length === 1) return { tournament: candidates[0]! };
    if (candidates.length > 1) {
        return {
            tournament: null,
            message: `More than one tournament here fits **${escapeMd(input)}**, so the command did nothing:\n`
                + candidateList(candidates)
                + (candidates[0]!.is_active === 1
                    ? '\nRun the command again and choose the tournament from the list that opens as you type. Each choice names its room.'
                    : '\nNone of them is running right now.'),
        };
    }
    const notFound = pickedTournamentId(input)
        ? 'That tournament is no longer available here. Choose it from the list again.'
        : `Could not find a tournament named '${input}'.`;
    return {
        tournament: null,
        message: scope.notMemberOf.length > 0 ? `${notFound}\n${notMemberMessage(scope.notMemberOf)}` : notFound,
    };
}
