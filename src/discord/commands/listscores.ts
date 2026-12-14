import { ChatInputCommandInteraction, SlashCommandBuilder, EmbedBuilder, embedLength } from 'discord.js';
import { Command } from './index.js';
import { getDatabase } from '../../database/database.js';
import { getTerminology } from '../../utils/terminology.js';
import { logError } from '../../utils/logger.js';
import { checkCooldown } from '../../utils/cooldown.js';
import { LeaderboardService } from '../../services/LeaderboardService.js';
import { getTournamentColor } from '../../utils/discord.js';
import {
    resolveGuildReadScope,
    buildGuildScopedRoomSqlFilter,
    DISCORD_GUILD_NOT_LINKED_MESSAGE,
    notMemberMessage,
} from '../../utils/discordRoomFilter.js';
import { escapeMd } from '../../utils/runRecapText.js';
import { resolveTournamentOption, tournamentChoices } from '../tournamentChoice.js';

const PAGE_SIZE = 10;

/** Discord's limits on one message: 10 embeds, and 6,000 characters of text across them. */
const MAX_EMBEDS_PER_MESSAGE = 10;
const MAX_EMBED_CHARS_PER_MESSAGE = 6000;

/** The embeds in order, split into as few messages as Discord accepts (E2). */
export function splitEmbeds(embeds: EmbedBuilder[]): EmbedBuilder[][] {
    const messages: EmbedBuilder[][] = [];
    let chars = 0;
    for (const embed of embeds) {
        const size = embedLength(embed.toJSON());
        const current = messages[messages.length - 1];
        if (current && current.length < MAX_EMBEDS_PER_MESSAGE && chars + size <= MAX_EMBED_CHARS_PER_MESSAGE) {
            current.push(embed);
            chars += size;
        } else {
            messages.push([embed]);
            chars = size;
        }
    }
    return messages;
}

export const listscores: Command = {
    data: new SlashCommandBuilder()
        .setName('list-scores')
        .setDescription('Displays the leaderboard for active games.')
        .addUserOption(option =>
            option.setName('user')
                .setDescription('Filter scores to a specific player')
                .setRequired(false)
        )
        .addIntegerOption(option =>
            option.setName('page')
                .setDescription('Page number (default: 1)')
                .setRequired(false)
                .setMinValue(1)
        )
        .addStringOption(option =>
            option.setName('tournament')
                .setDescription('Only show scores for this tournament')
                .setRequired(false)
                .setAutocomplete(true)
        ) as SlashCommandBuilder,

    async autocomplete(interaction) {
        const focusedOption = interaction.options.getFocused(true);
        if (focusedOption.name !== 'tournament') {
            await interaction.respond([]);
            return;
        }

        // Guild-scoped, same contract as /activate-game's tournament
        // autocomplete (v2.120.2) — `null` scope (unlinked guild / DM) shows
        // nothing rather than every room's tournaments.
        const scope = await resolveGuildReadScope(interaction.guildId, interaction.user?.id);
        if (!scope) {
            await interaction.respond([]);
            return;
        }
        await interaction.respond(await tournamentChoices(scope, focusedOption.value));
    },

    async execute(interaction: ChatInputCommandInteraction) {
        // Check cooldown (5 seconds)
        const remaining = checkCooldown(interaction.user.id, 'list-scores', 5);
        if (remaining > 0) {
            await interaction.reply({ content: `Please wait ${remaining}s before listing scores again.`, ephemeral: true });
            return;
        }

        // v2.120.1 - guild-scoped read. Resolved BEFORE deferring so the
        // not-linked notice can be ephemeral. `null` = this guild maps to
        // no Arcaid room (or the interaction is a DM, which has no guild
        // context at all) - show nothing rather than every room's data.
        const scope = await resolveGuildReadScope(interaction.guildId, interaction.user?.id);
        if (!scope) {
            await interaction.reply({ content: DISCORD_GUILD_NOT_LINKED_MESSAGE, ephemeral: true });
            return;
        }
        if (scope.roomIds.length === 0 && scope.notMemberOf.length > 0) {
            await interaction.reply({ content: notMemberMessage(scope.notMemberOf), ephemeral: true });
            return;
        }

        let tournamentFilter: { id: string; name: string } | null = null;
        if (interaction.options.getString('tournament')) {
            const picked = await resolveTournamentOption(interaction);
            if (!picked.tournament) {
                await interaction.reply({ content: picked.message, ephemeral: true });
                return;
            }
            tournamentFilter = picked.tournament;
        }

        await interaction.deferReply();
        const term = getTerminology();
        const db = await getDatabase();
        const targetUser = interaction.options.getUser('user');
        const page = interaction.options.getInteger('page') ?? 1;
        const offset = (page - 1) * PAGE_SIZE;

        try {
            const { sql: enabledFilter, params } = buildGuildScopedRoomSqlFilter('t.game_room_id', scope);
            const tournamentIdFilter = tournamentFilter ? 'AND t.id = ?' : '';
            const tournamentIdParams = tournamentFilter ? [tournamentFilter.id] : [];
            // INNER JOIN — orphan games have no room and aren't relevant to
            // any Discord guild's scoreboard.
            const activeGames = await db.all(`
                SELECT g.id, g.name as game_name, t.name as tournament_name, t.type as tournament_type, t.display_order
                FROM games g
                JOIN tournaments t ON g.tournament_id = t.id
                WHERE g.status = 'ACTIVE' ${enabledFilter} ${tournamentIdFilter}
                ORDER BY COALESCE(t.display_order, 999) ASC, g.start_date DESC
            `, ...params, ...tournamentIdParams);

            if (activeGames.length === 0) {
                await interaction.editReply(tournamentFilter
                    ? `${tournamentFilter.name} has no active games right now.`
                    : `There are no recent ${term.games.toLowerCase()} to show scores for.`);
                return;
            }

            const embeds: EmbedBuilder[] = [];
            for (const game of activeGames) {
                let rankings = await LeaderboardService.getForGame(game.id);

                // Filter to a specific user if requested
                if (targetUser) {
                    const mapping = await db.get(
                        'SELECT iscored_username FROM user_mappings WHERE discord_user_id = ?',
                        targetUser.id
                    );
                    if (mapping) {
                        rankings = rankings.filter(e =>
                            e.iscored_username.toLowerCase() === mapping.iscored_username.toLowerCase()
                        );
                    } else {
                        rankings = [];
                    }
                }

                const total = rankings.length;
                const paged = rankings.slice(offset, offset + PAGE_SIZE);
                const tName = game.tournament_name || 'Manual Game';
                const color = getTournamentColor(game.tournament_type);

                const embed = new EmbedBuilder()
                    .setTitle(`Standings: [${tName}] ${game.game_name}`)
                    .setColor(color)
                    .setTimestamp();

                if (targetUser) {
                    embed.setFooter({ text: `Filtered to ${targetUser.displayName}` });
                }

                if (paged.length === 0) {
                    embed.setDescription(targetUser
                        ? `No scores found for ${escapeMd(targetUser.displayName)}.`
                        : `No ${term.submission.toLowerCase()}s submitted yet.`);
                } else {
                    let desc = '';
                    paged.forEach((entry) => {
                        const medal = `**${entry.rank}.**`;
                        desc += `${medal} **${escapeMd(entry.iscored_username)}** — ${entry.score.toLocaleString()}\n`;
                    });
                    if (total > PAGE_SIZE) {
                        const totalPages = Math.ceil(total / PAGE_SIZE);
                        desc += `\n*Page ${page}/${totalPages} — use \`/list-scores page:${page + 1}\` for more*`;
                    }
                    embed.setDescription(desc);
                }
                embeds.push(embed);
            }

            const [first, ...rest] = splitEmbeds(embeds);
            await interaction.editReply({ embeds: first! });
            // A follow-up is public unless told otherwise: match the first reply.
            for (const more of rest) {
                await interaction.followUp({ embeds: more, ephemeral: interaction.ephemeral === true });
            }
        } catch (error) {
            logError('Error in list-scores command:', error);
            await interaction.editReply('An error occurred while fetching the scores.');
        }
    },
};
