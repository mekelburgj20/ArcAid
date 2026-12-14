import { AutocompleteInteraction, ChatInputCommandInteraction, SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { Command } from './index.js';
import { logError } from '../../utils/logger.js';
import { checkCooldown } from '../../utils/cooldown.js';
import { NotificationService, NotificationType, PLAY_REMINDER_HOURS_KEY, playReminderHoursOf } from '../../services/NotificationService.js';

const PREF_LABELS: Record<NotificationType, string> = {
    tournamentWin: 'Tournament Win',
    turnToPick: 'Turn to Pick',
    tournamentStarting: 'Tournament Starting',
    rankDethroned: 'Rank Dethroned',
    friendScore: 'Friend Score',
    rotationReady: 'Rotation Ready',
    queueLow: 'Queue Running Low',
    playReminder: 'Not Played Yet',
    halfwayReminder: 'Halfway Point',
    endingSoon: '3 Days Left',
    inactiveReminder: '3 Days Without a Score',
    podiumLost: 'Knocked Off the Podium',
    witnessPlayMove: 'Witness Play Moves',
    standingsFlag: 'Score Not Verified',
    appealDecision: 'Appeal Decided',
    friendPassed: 'Passed by a Player You Follow',
    pickHeld: 'Pick On Hold',
    overrideRequest: 'Exception Requests (admins)',
};

/** Choice value -> hours for the "Not Played Yet" delay choices. */
const PLAY_DELAY_CHOICES: Record<string, number> = {
    play_delay_24: 24,
    play_delay_48: 48,
    play_delay_72: 72,
};

/**
 * What the `action` option offers. Suggestions, not fixed choices: Discord
 * allows 25 of those and the notification types had nearly filled them (E30).
 * Past 25 the list shows the first 25, and typing finds the rest.
 */
const ACTIONS: Array<{ name: string; value: string }> = [
    { name: 'Show current settings', value: 'show' },
    ...Object.entries(PREF_LABELS).map(([value, label]) => ({ name: `Toggle: ${label}`, value })),
    ...Object.entries(PLAY_DELAY_CHOICES).map(([value, hours]) => ({ name: `Not Played Yet delay: ${hours} hours`, value })),
    { name: 'Enable all', value: 'enable_all' },
    { name: 'Disable all', value: 'disable_all' },
    // v2.125.0 — Arcaid Chat Responses. Two explicit choices rather than a
    // toggle: this one defaults ON, so someone reaching for it wants a
    // specific direction ("make it stop"), not a flip whose result they have
    // to read back.
    { name: 'Chat responses: ON', value: 'chat_responses_on' },
    { name: 'Chat responses: OFF', value: 'chat_responses_off' },
];

/** The action a chosen value or a fully typed name means. */
function findAction(input: string): string | undefined {
    const typed = input.trim().toLowerCase();
    return ACTIONS.find(a => [a.value, a.name, a.name.replace('Toggle: ', '')].some(v => v.toLowerCase() === typed))?.value;
}

export const notifications: Command = {
    data: new SlashCommandBuilder()
        .setName('arcaid-notifications')
        .setDescription('Manage your Arcaid notification preferences.')
        .addStringOption(opt =>
            opt.setName('action')
                .setDescription('Show or toggle notifications (type to search)')
                .setRequired(true)
                .setAutocomplete(true)),

    async autocomplete(interaction: AutocompleteInteraction) {
        const typed = interaction.options.getFocused().toLowerCase();
        await interaction.respond(ACTIONS
            .filter(a => a.name.toLowerCase().includes(typed) || a.value.toLowerCase().includes(typed))
            .slice(0, 25));
    },

    async execute(interaction: ChatInputCommandInteraction) {
        const remaining = checkCooldown(interaction.user.id, 'arcaid-notifications', 3);
        if (remaining > 0) {
            await interaction.reply({ content: `Please wait ${remaining}s before using this again.`, ephemeral: true });
            return;
        }

        await interaction.deferReply({ ephemeral: true });

        try {
            const action = findAction(interaction.options.getString('action', true));
            if (!action) {
                await interaction.editReply('That is not one of the actions. Choose one from the list that opens as you type.');
                return;
            }
            const userId = interaction.user.id;
            const prefs = await NotificationService.getPrefs(userId);

            if (action === 'chat_responses_on' || action === 'chat_responses_off') {
                const enabled = action === 'chat_responses_on';
                await NotificationService.setChatResponsesEnabled(userId, enabled);
                await interaction.editReply(enabled
                    ? "**Arcaid chat responses**: `ON` — I'll reply to your messages again."
                    : "**Arcaid chat responses**: `OFF` — I'll stay out of your conversations.");
                return;
            }

            if (action in PLAY_DELAY_CHOICES) {
                const hours = PLAY_DELAY_CHOICES[action]!;
                await NotificationService.mergePrefs(userId, { [PLAY_REMINDER_HOURS_KEY]: hours });
                await interaction.editReply(`**Not Played Yet** reminders will now wait \`${hours} hours\` after a table goes live.`);
                return;
            }

            if (action === 'show') {
                const embed = new EmbedBuilder()
                    .setTitle('Notification Preferences')
                    .setColor(0x00BFFF)
                    .setDescription('You will receive Discord DMs for enabled notifications.\nUse `/arcaid-notifications` to toggle each type.')
                    .setTimestamp();

                for (const [key, label] of Object.entries(PREF_LABELS)) {
                    const enabled = prefs[key as NotificationType];
                    embed.addFields({
                        name: label,
                        value: enabled ? '`ON`' : '`OFF`',
                        inline: true,
                    });
                }

                // Not one of PREF_LABELS: it is an inbound reply defaulting to
                // ON, not an outbound DM defaulting to OFF, so it is reported
                // apart from them (and is untouched by Enable/Disable all).
                embed.addFields({
                    name: 'Not Played Yet delay',
                    value: `${playReminderHoursOf(prefs)} hours`,
                    inline: true,
                });
                const chatOn = await NotificationService.chatResponsesEnabled(userId);
                embed.addFields({
                    name: 'Arcaid Chat Responses',
                    value: chatOn ? '`ON`' : '`OFF`',
                    inline: true,
                });

                await interaction.editReply({ embeds: [embed] });
                return;
            }

            if (action === 'enable_all' || action === 'disable_all') {
                const value = action === 'enable_all';
                const updated: Record<string, boolean> = {};
                for (const key of Object.keys(PREF_LABELS)) {
                    updated[key] = value;
                }
                // mergePrefs (NOT a wholesale replace) so cross-feature keys in
                // the same JSON — the S15 webPush channel flag, the one-time
                // footer marker — survive a bulk enable/disable.
                await NotificationService.mergePrefs(userId, updated);
                await interaction.editReply(`All notifications ${value ? 'enabled' : 'disabled'}.`);
                return;
            }

            // Toggle a specific pref
            const key = action as NotificationType;
            const newValue = !prefs[key];
            await NotificationService.mergePrefs(userId, { [key]: newValue });

            await interaction.editReply(`**${PREF_LABELS[key]}** notifications: ${newValue ? '`ON`' : '`OFF`'}`);
        } catch (error) {
            logError('notifications command error:', error);
            await interaction.editReply('Something went wrong. Please try again.');
        }
    },
};
