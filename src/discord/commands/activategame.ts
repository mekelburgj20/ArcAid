import { ChatInputCommandInteraction, SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { Command } from './index.js';
import { getDatabase } from '../../database/database.js';
import { getTerminology } from '../../utils/terminology.js';
import { logInfo, logError } from '../../utils/logger.js';
import { TournamentEngine, DuplicateActiveGameError } from '../../engine/TournamentEngine.js';
// IScoredClient construction is owned by IScoredSessionRegistry.
import { getTournamentColor } from '../../utils/discord.js';
import { passesplatformRules, parsePlatformsList, parseTournamentRules, hasAnyPlatformRules } from '../../utils/platformRules.js';
import { catalogueTypeMatchesTournamentMode } from '../../utils/tournamentMode.js';
import { catalogueSnapshot, matchTyped } from '../autocompleteSnapshot.js';
import { resolveGuildReadScope } from '../../utils/discordRoomFilter.js';
import { tournamentChoices, chosenTournament, resolveTournamentOption } from '../tournamentChoice.js';
import { trackBackground } from '../../utils/backgroundTasks.js';

export const activategame: Command = {
    data: new SlashCommandBuilder()
        .setName('activate-game')
        .setDescription('(Admin) Immediately activate a game for a tournament.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption(option =>
            option.setName('tournament')
                .setDescription('The tournament to activate for')
                .setRequired(true)
                .setAutocomplete(true)
        )
        .addStringOption(option =>
            option.setName('game_name')
                .setDescription('The name of the game to activate')
                .setRequired(true)
                .setAutocomplete(true)
        ) as SlashCommandBuilder,

    async autocomplete(interaction) {
        const focusedOption = interaction.options.getFocused(true);

        // v2.120.2 — guild-scoped autocomplete. The `tournament` list is
        // room-owned data and pre-fix showed every room's tournaments; the
        // `game_name` list is the GLOBAL catalogue (not room data) but its
        // mode filter resolves a tournament by name, which must not resolve
        // to another guild's tournament. `null` scope → empty list.
        const scope = await resolveGuildReadScope(interaction.guildId, interaction.user?.id);
        if (!scope) {
            await interaction.respond([]);
            return;
        }

        if (focusedOption.name === 'tournament') {
            await interaction.respond(await tournamentChoices(scope, focusedOption.value));
        } else if (focusedOption.name === 'game_name') {
            // Filter by tournament mode, same as /pick-game's autocomplete
            // (catalogueTypeMatchesTournamentMode bridges tournament.mode
            // against global_games.type — see src/utils/tournamentMode.ts).
            const tournamentMode = (await chosenTournament(scope, interaction.options.getString('tournament')))?.mode ?? null;

            // A shared name fits when any of its games does.
            const filtered = matchTyped(await catalogueSnapshot(), focusedOption.value)
                .filter(n => n.variants.some(v => catalogueTypeMatchesTournamentMode(v.mode, tournamentMode)))
                .slice(0, 25);
            await interaction.respond(filtered.map(({ name }) => ({ name, value: name })));
        }
    },

    async execute(interaction: ChatInputCommandInteraction) {
        // E28: before the defer, so this reply is private even where the room
        // made the command's replies public.
        const picked = await resolveTournamentOption(interaction);
        if (!picked.tournament) {
            await interaction.reply({ content: picked.message, ephemeral: true });
            return;
        }
        const tournament = picked.tournament;
        const tournamentName = tournament.name;

        await interaction.deferReply();

        const gameName = interaction.options.getString('game_name', true);

        try {
            const db = await getDatabase();

            // Drift-audit fix — every Discord write re-checks its room
            // (suspended, Discord off, another server's); see discordWriteTarget.ts.
            if (tournament.game_room_id) {
                const { validateDiscordWriteTarget, DISCORD_WRITE_NOT_A_MEMBER_MESSAGE } = await import('../../utils/discordWriteTarget.js');
                const targetCheck = await validateDiscordWriteTarget(tournament.game_room_id, interaction.guildId, interaction.user?.id);
                if (!targetCheck.allowed) {
                    await interaction.editReply(
                        targetCheck.denial === 'suspended'
                            ? 'This room has been suspended pending review. Game activation is disabled.'
                            : targetCheck.denial === 'not_a_member' ? DISCORD_WRITE_NOT_A_MEMBER_MESSAGE : "That game belongs to a room this server isn't linked to."
                    );
                    return;
                }
            }

            // Enforce platform rules. Game's effective platforms = catalogue ∪ room tags.
            const platformRules = parseTournamentRules(tournament);
            if (hasAnyPlatformRules(platformRules)) {
                const { resolveCatalogueEntry } = await import('../../services/CatalogueEntryResolver.js');
                const entry = (await resolveCatalogueEntry({ gameName, tournamentId: tournament.id }))?.entry;
                const cataloguePlatforms = entry?.platforms ?? [];
                const { RoomGameTagsService } = await import('../../services/RoomGameTagsService.js');
                const roomTags = await RoomGameTagsService.getTagsForGameName(tournament.game_room_id, gameName);
                const gamePlatforms = Array.from(new Set([...cataloguePlatforms, ...roomTags]));
                const gameFeatures = entry?.features ?? [];
                if (!passesplatformRules(gamePlatforms, platformRules, gameFeatures)) {
                    await interaction.editReply(`**${gameName}** does not meet the platform requirements for **${tournamentName}**.`);
                    return;
                }
            }

            const term = getTerminology(tournament.mode);
            const engine = TournamentEngine.getInstance();

            const styleId: string | undefined = undefined;

            // Before the iScored create: activateGame refuses a table that is
            // already live, and by then a second entry would be on the board.
            const live = await db.get(
                `SELECT id FROM games WHERE tournament_id = ? AND status = 'ACTIVE' AND LOWER(name) = LOWER(?)`,
                tournament.id, gameName,
            );
            if (live) {
                await interaction.editReply(`${new DuplicateActiveGameError(gameName).message} Deactivate it first if you mean to restart it.`);
                return;
            }

            await interaction.editReply(`Creating **${gameName}** on iScored... This may take a moment.`);

            // Create game on iScored if credentials available (per-room → env fallback).
            let iscoredId: string | undefined;
            const { getIScoredCredsForRoom } = await import('../../utils/iscoredCreds.js');
            const creds = await getIScoredCredsForRoom(tournament.game_room_id);
            if (creds) {
                const { IScoredSessionRegistry } = await import('../../engine/IScoredSessionRegistry.js');
                const { createIScoredGame } = await import('../../engine/iscoredGameCreate.js');
                iscoredId = await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                    const id = await createIScoredGame(client, {
                        roomId: tournament.game_room_id, name: gameName, styleId, tag: tournament.type,
                    });
                    await client.setGameTags(id, tournament.type);
                    await client.setGameStatus(id, { locked: false, hidden: false });
                    return id;
                });
            }

            // Activate in DB without completing existing active games
            let activatedGameId: string | undefined;
            await db.exec('BEGIN TRANSACTION');
            try {
                // A47: a queued copy of this table goes live instead of staying behind.
                activatedGameId = (await engine.activateGame(tournament.id, gameName, styleId, iscoredId, false, {
                    actor: `admin:${interaction.user.id}`,
                    source: 'admin_manual',
                }, { promoteQueued: true })).id;
                await db.exec('COMMIT');
            } catch (dbError) {
                await db.exec('ROLLBACK');
                // v2.103.0 duplicate-activation guard — friendly reply, not
                // the generic error path.
                if (dbError instanceof DuplicateActiveGameError) {
                    await interaction.editReply(`${dbError.message} Deactivate it first if you mean to restart it.`);
                    return;
                }
                throw dbError;
            }

            logInfo(`Admin ${interaction.user.tag} activated ${gameName} for ${tournamentName}`);

            // v2.155.7 — same channel announcement as the admin page and the
            // pick paths. Skipped when this command was typed in the
            // announcement channel itself AND the reply below is public
            // (v2.218.0, E9: replies are ephemeral unless the room made
            // /activate-game visible, and an ephemeral reply announces nothing).
            trackBackground(engine.announceGameActivated({
                tournamentId: tournament.id,
                gameName,
                skipChannelId: interaction.ephemeral ? undefined : interaction.channelId,
                // A51.5: a promoted queued pick keeps its chosen table.
                gameId: activatedGameId,
            }).catch(err => logError('Failed to announce /activate-game activation:', err)));

            const color = getTournamentColor(tournament.type);
            const embed = new EmbedBuilder()
                .setTitle(`${term.game} Activated`)
                .setDescription(`**${gameName}** is now active for **${tournamentName}**.`)
                .setColor(color)
                .setFooter({ text: `Activated by ${interaction.user.displayName}` })
                .setTimestamp();
            await interaction.editReply({ embeds: [embed] });

        } catch (error) {
            logError('Error in /activate-game:', error);
            await interaction.editReply('An error occurred while activating the game. Check the logs for details.');
        }
    },
};
