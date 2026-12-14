import { ChatInputCommandInteraction, SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { Command } from './index.js';
import { getDatabase } from '../../database/database.js';
import { TournamentEngine } from '../../engine/TournamentEngine.js';
import { logError } from '../../utils/logger.js';
import { rankName } from '../../utils/searchRank.js';
import { resolveGuildReadScope, buildGuildScopedRoomSqlFilter } from '../../utils/discordRoomFilter.js';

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

        const db = await getDatabase();
        const focused = interaction.options.getFocused();
        const { sql: scopeFilter, params: scopeParams } = buildGuildScopedRoomSqlFilter('t.game_room_id', scope);
        const rows = await db.all(
            `SELECT t.id, t.name FROM tournaments t WHERE t.is_active = 1 ${scopeFilter}`,
            ...scopeParams,
        );
        const filtered = rows
            .filter((r: any) => r.name.toLowerCase().includes(focused.toLowerCase()))
            .sort((a: any, b: any) => {
                const diff = rankName(a.name, focused) - rankName(b.name, focused);
                return diff !== 0 ? diff : a.name.localeCompare(b.name);
            })
            .slice(0, 25);
        await interaction.respond(filtered.map((r: any) => ({ name: r.name, value: r.id })));
    },

    async execute(interaction: ChatInputCommandInteraction) {
        await interaction.deferReply({ ephemeral: true });
        const tournamentId = interaction.options.getString('tournament', true);
        const engine = TournamentEngine.getInstance();

        try {
            const db = await getDatabase();
            const row = await db.get('SELECT name, game_room_id FROM tournaments WHERE id = ?', tournamentId);
            const name = row?.name || tournamentId;

            // S22 Phase 2 (v2.44.0, M1 fix) — autocomplete lists ALL active
            // tournaments regardless of the invoking guild, so the guild-level
            // suspension gate can't catch a tournament belonging to a
            // DIFFERENT, suspended room. Drift-audit fix: also rejects a room
            // that's Discord-disabled/approval-gated or linked to a DIFFERENT
            // guild — see discordWriteTarget.ts.
            if (row && !row.game_room_id) {
                // A Throwdown belongs to no room, so to no server (E28).
                await interaction.editReply("That tournament belongs to a room this server isn't linked to.");
                return;
            }
            if (row?.game_room_id) {
                const { validateDiscordWriteTarget, DISCORD_WRITE_NOT_A_MEMBER_MESSAGE } = await import('../../utils/discordWriteTarget.js');
                const targetCheck = await validateDiscordWriteTarget(row.game_room_id, interaction.guildId, interaction.user?.id);
                if (!targetCheck.allowed) {
                    await interaction.editReply(
                        targetCheck.denial === 'suspended'
                            ? `**${name}**'s room has been suspended pending review. Maintenance is disabled.`
                            : targetCheck.denial === 'not_a_member' ? DISCORD_WRITE_NOT_A_MEMBER_MESSAGE : "That tournament belongs to a room this server isn't linked to."
                    );
                    return;
                }
            }

            await engine.runMaintenance(tournamentId);
            await interaction.editReply(`Maintenance for **${name}** has been manually triggered and completed.`);
        } catch (error) {
            logError('Error in force-maintenance command:', error);
            await interaction.editReply('An error occurred while running maintenance.');
        }
    },
};
