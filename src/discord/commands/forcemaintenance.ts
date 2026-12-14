import { ChatInputCommandInteraction, SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { Command } from './index.js';
import { TournamentEngine } from '../../engine/TournamentEngine.js';
import { logError } from '../../utils/logger.js';
import { resolveGuildReadScope } from '../../utils/discordRoomFilter.js';
import { resolveTournamentOption, tournamentChoices } from '../tournamentChoice.js';

export const forcemaintenance: Command = {
    data: new SlashCommandBuilder()
        .setName('force-maintenance')
        .setDescription('(Admin) Manually trigger a tournament rotation.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption(option =>
            option.setName('tournament')
                .setDescription('The tournament to run maintenance for')
                .setRequired(true)
                .setAutocomplete(true)
        ) as SlashCommandBuilder,

    async autocomplete(interaction) {
        // v2.120.2 — guild-scoped autocomplete. Pre-fix this listed EVERY
        // room's active tournaments, so one guild's admins saw (and could
        // target) another room's tournament names. `null` scope = unlinked
        // guild or DM → empty list, the autocomplete analogue of the
        // not-linked reply the execute paths give.
        const scope = await resolveGuildReadScope(interaction.guildId, interaction.user?.id);
        if (!scope) {
            await interaction.respond([]);
            return;
        }
        await interaction.respond(await tournamentChoices(scope, interaction.options.getFocused()));
    },

    async execute(interaction: ChatInputCommandInteraction) {
        const picked = await resolveTournamentOption(interaction);
        if (!picked.tournament) {
            await interaction.reply({ content: picked.message, ephemeral: true });
            return;
        }
        const { id, name, game_room_id: roomId, is_active: isActive } = picked.tournament;
        await interaction.deferReply({ ephemeral: true });

        try {
            // Drift-audit fix — every Discord write re-checks its room
            // (suspended, Discord off, another server's); see discordWriteTarget.ts.
            const { validateDiscordWriteTarget, DISCORD_WRITE_NOT_A_MEMBER_MESSAGE } = await import('../../utils/discordWriteTarget.js');
            const targetCheck = await validateDiscordWriteTarget(roomId, interaction.guildId, interaction.user?.id);
            if (!targetCheck.allowed) {
                await interaction.editReply(
                    targetCheck.denial === 'suspended'
                        ? `**${name}**'s room has been suspended pending review. Maintenance is disabled.`
                        : targetCheck.denial === 'not_a_member' ? DISCORD_WRITE_NOT_A_MEMBER_MESSAGE : "That tournament belongs to a room this server isn't linked to."
                );
                return;
            }
            // The list offers running ones only, but a name can be typed.
            if (isActive !== 1) {
                await interaction.editReply(`**${name}** is not running, so nothing was rotated.`);
                return;
            }

            await TournamentEngine.getInstance().runMaintenance(id);
            await interaction.editReply(`Maintenance for **${name}** has been manually triggered and completed.`);
        } catch (error) {
            logError('Error in force-maintenance command:', error);
            await interaction.editReply('An error occurred while running maintenance.');
        }
    },
};
