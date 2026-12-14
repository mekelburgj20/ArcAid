import type { ChatInputCommandInteraction } from 'discord.js';
import { getDatabase } from '../database/database.js';
import {
    resolveGuildReadScope, buildGuildScopedRoomSqlFilter,
    DISCORD_GUILD_NOT_LINKED_MESSAGE, notMemberMessage, type GuildReadScope,
} from '../utils/discordRoomFilter.js';
import { choiceLabel } from './gameAutocomplete.js';

/**
 * The `tournament` option of `/activate-game` and `/pick-game` (E28): which
 * tournament a player means, from the invoking server's rooms only. Same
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

/**
 * The tournaments an option value names: a choice's id, else a typed name. A
 * running one wins over a stopped one of its name, since the list offers only
 * running ones. A room-less Throwdown is never one. No input = every running one.
 */
export async function findTournamentCandidates(scope: GuildReadScope, input?: string): Promise<TournamentCandidate[]> {
    const db = await getDatabase();
    const { sql: scopeFilter, params } = buildGuildScopedRoomSqlFilter('t.game_room_id', scope);
    const id = pickedTournamentId(input);
    const match = input === undefined ? 't.is_active = 1' : id ? 't.id = ?' : 't.name = ? COLLATE NOCASE';
    const rows = await db.all<TournamentCandidate[]>(
        `SELECT t.id, t.name, t.type, t.mode, t.platform_rules, t.game_room_id, t.is_active, t.poll_picks, gr.name AS room_name
           FROM tournaments t
           JOIN game_rooms gr ON gr.id = t.game_room_id
          WHERE ${match} ${scopeFilter}
          ORDER BY t.display_order ASC, t.name ASC`,
        ...(input === undefined ? [] : [id ?? input.trim()]), ...params,
    );
    const running = rows.filter(r => r.is_active === 1);
    return running.length > 0 ? running : rows;
}

function pickedTournamentId(input: string | undefined): string | null {
    return input?.startsWith(TOURNAMENT_CHOICE_PREFIX) ? input.slice(TOURNAMENT_CHOICE_PREFIX.length) : null;
}

const sameName = (a: TournamentCandidate, b: TournamentCandidate) => a.name.toLowerCase() === b.name.toLowerCase();

/** "Weekly Grind", or "Weekly Grind (RTX Pinball)" for a shared name; its tag too when one room runs both. */
function candidateLabel(c: TournamentCandidate, all: TournamentCandidate[]): string {
    const twins = all.filter(o => o.id !== c.id && sameName(o, c));
    if (twins.length === 0) return choiceLabel(c.name, null, null);
    const sameRoom = twins.some(o => o.game_room_id === c.game_room_id);
    return choiceLabel(c.name, sameRoom ? `${c.room_name}, ${c.type}` : c.room_name, null);
}

/**
 * Up to 25 choices among this server's running tournaments. `offer` leaves
 * some out of the list; they still count when deciding whether a name is
 * shared, because a typed name would still fit them.
 */
export async function tournamentChoices(
    scope: GuildReadScope, typed: string, offer: (t: TournamentCandidate) => boolean = () => true,
): Promise<Array<{ name: string; value: string }>> {
    const all = await findTournamentCandidates(scope);
    return all
        .filter(t => offer(t) && t.name.toLowerCase().includes(typed.toLowerCase()))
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
 * BEFORE deferring and send `message` as an ephemeral reply: these two
 * commands' own replies can be public.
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
            message: `More than one tournament here is called **${candidates[0]!.name}**, so nothing was changed:\n`
                + candidates.map(c => `- ${candidateLabel(c, candidates)}`).join('\n')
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
