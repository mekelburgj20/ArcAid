import { Client, GatewayIntentBits, Collection, Events, REST, Routes, Message, ChannelType } from 'discord.js';
import { logInfo, logError, logWarn } from '../utils/logger.js';
import { outboundAllowed } from '../utils/outboundGuard.js';
import { emitBotStatus } from '../api/websocket.js';
import { Command } from './commands/index.js';
import { ping } from './commands/ping.js';
import { pickgame } from './commands/pickgame.js';
import { submitscore } from './commands/submitscore.js';
import { listactive } from './commands/listactive.js';
import { listscores } from './commands/listscores.js';
import { viewstats } from './commands/viewstats.js';
import { listwinners } from './commands/listwinners.js';
import { viewqueue } from './commands/viewqueue.js';
import { forcemaintenance } from './commands/forcemaintenance.js';
import { runcleanup } from './commands/runcleanup.js';
import { pausepick } from './commands/pausepick.js';
import { nominatepicker } from './commands/nominatepicker.js';
import { mystats } from './commands/mystats.js';
import { activategame } from './commands/activategame.js';
import { deactivategame } from './commands/deactivategame.js';
import { checkin } from './commands/checkin.js';
import { reorderlineup } from './commands/reorderlineup.js';
import { notifications } from './commands/notifications.js';
import { join } from './commands/join.js';
import { handleCalloutMessage } from './callouts.js';
import { registerGatewayChannelTypeLookup, logAutocompleteError } from '../utils/discord.js';
import { registerGatewayChannelNameLookup } from '../utils/channelNames.js';

/**
 * Module-level handle to the live DiscordClient, set in the constructor so
 * route/service code (e.g. the S10 /admin/health endpoint) can query real
 * gateway readiness + guild membership. Null when Discord isn't configured
 * (the constructor throws before assigning if creds are missing, and
 * index.ts only constructs it when canStartBot) — callers must null-check and
 * treat null as "not ready".
 */
let _instance: DiscordClient | null = null;

export function getDiscordClient(): DiscordClient | null {
    return _instance;
}

export class DiscordClient {
    private client: Client;
    private commands: Collection<string, Command>;
    private readonly token: string;
    private readonly clientId: string;

    constructor() {
        this.token = process.env.DISCORD_BOT_TOKEN || '';
        this.clientId = process.env.DISCORD_CLIENT_ID || '';

        if (!this.token || !this.clientId) {
            throw new Error('Missing DISCORD_BOT_TOKEN or DISCORD_CLIENT_ID in environment.');
        }

        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.GuildMembers // Required for identity mapping auto-match
            ]
        });

        this.commands = new Collection();
        this.registerCommands();

        // Register this live instance so route/service code can reach real
        // gateway state via getDiscordClient() (S10 health surface).
        _instance = this;
        // v2.221.0 (E8): forum-aware senders in utils/discord.ts read channel
        // types from this gateway cache before falling back to REST.
        registerGatewayChannelTypeLookup(id => this.getCachedChannelType(id));
        // G16: the activity log shows channel names, not ids.
        registerGatewayChannelNameLookup(id => this.getCachedChannelName(id));
    }

    /** A channel's name from the gateway cache; null when not ready, unknown or nameless. */
    public getCachedChannelName(channelId: string): string | null {
        try {
            if (!this.client.isReady()) return null;
            const channel = this.client.channels.cache.get(channelId);
            return channel && 'name' in channel && typeof channel.name === 'string' ? channel.name : null;
        } catch {
            return null;
        }
    }

    /** A channel's type from the gateway cache; null when not ready or unknown. */
    public getCachedChannelType(channelId: string): number | null {
        try {
            if (!this.client.isReady()) return null;
            const channel = this.client.channels.cache.get(channelId);
            return channel ? channel.type : null;
        } catch {
            return null;
        }
    }

    private registerCommands(): void {
        const commandList = [
            ping, join, pickgame, submitscore,
            listactive, listscores, viewstats, listwinners, viewqueue,
            forcemaintenance, runcleanup, pausepick, nominatepicker, mystats,
            activategame, deactivategame, reorderlineup, notifications,
            checkin,
        ];
        for (const command of commandList) {
            this.commands.set(command.data.name, command);
        }
    }

    /**
     * True once the Discord gateway has fired ClientReady. Reflects real
     * connection state (not env-var presence) for the S10 health surface.
     */
    public isReady(): boolean {
        return this.client.isReady();
    }

    /**
     * Whether the bot is currently a member of the given guild. Reads the
     * gateway's guild cache (populated under the Guilds intent). Returns false
     * when the gateway isn't ready yet.
     */
    public isInGuild(guildId: string): boolean {
        return this.client.guilds.cache.has(guildId);
    }

    /**
     * Whether `userId` is a member of `guildId` (Discord HQ arc, v2.72.0).
     *
     * This is the deliverability primitive behind `DiscordReachabilityService`:
     * a bot may DM a user only while they share at least one guild, so
     * membership here is the closest thing to a "can I DM them?" probe that
     * does not involve actually sending a message.
     *
     * Reads via `guild.members.fetch(userId)`, which needs the SERVER MEMBERS
     * (`GatewayIntentBits.GuildMembers`) privileged intent — already requested
     * in this client's constructor (see `intents` above), so no portal change
     * is implied by this method existing.
     *
     * Returns false — never throws — for: gateway not ready, bot not in the
     * guild, unknown member (Discord error 10007), or any transport failure.
     * Callers must treat false as "unknown or absent", not as proof of
     * non-membership.
     */
    public async isMemberOfGuild(guildId: string, userId: string): Promise<boolean> {
        try {
            if (!this.client.isReady()) return false;
            const guild = this.client.guilds.cache.get(guildId);
            if (!guild) return false;
            const member = await guild.members.fetch(userId);
            return !!member;
        } catch {
            // 10007 Unknown Member is the expected "not a member" path; every
            // other failure (rate limit, transport) degrades the same way.
            return false;
        }
    }

    /**
     * The role ids `userId` holds in `guildId` (v2.213.0, the `discord_role`
     * join policy). Same read as `isMemberOfGuild` (`guild.members.fetch`,
     * GuildMembers intent). The guild's own id (`@everyone`) is left out.
     *
     * Returns null - never throws - when the answer is UNKNOWN: gateway not
     * ready, bot not in the guild, member not found, or any transport
     * failure. Callers must treat null as "cannot tell" and degrade to the
     * manual join queue, never as "holds no roles".
     */
    public async getMemberRoleIds(guildId: string, userId: string): Promise<string[] | null> {
        try {
            if (!this.client.isReady()) return null;
            const guild = this.client.guilds.cache.get(guildId);
            if (!guild) return null;
            const member = await guild.members.fetch(userId);
            if (!member) return null;
            return Array.from(member.roles.cache.keys()).filter(id => id !== guildId);
        } catch {
            return null;
        }
    }

    /**
     * The guild's roles from the gateway role cache (v2.213.0), for the room
     * Settings role picker. `@everyone` (the role whose id is the guild id)
     * is excluded. Sorted highest position first, the way Discord lists them.
     * Returns an empty array - never throws - when the gateway isn't ready or
     * the bot isn't in the guild.
     */
    public listGuildRoles(guildId: string): Array<{ id: string; name: string; position: number; managed: boolean }> {
        try {
            if (!this.client.isReady()) return [];
            const guild = this.client.guilds.cache.get(guildId);
            if (!guild) return [];
            return Array.from(guild.roles.cache.values())
                .filter(r => r.id !== guildId)
                .sort((a, b) => b.position - a.position)
                .map(r => ({ id: r.id, name: r.name, position: r.position, managed: r.managed }));
        } catch {
            return [];
        }
    }

    /**
     * The guild's text channels the bot can post in, for the Arcaid Chat
     * Responses channel picker (v2.125.0).
     *
     * Reads the gateway's CHANNEL CACHE, which the non-privileged `Guilds`
     * intent already populates and keeps current — so this needs no portal
     * change and costs no API call. Filtered to text and announcement channels
     * (`GuildText` = 0, `GuildAnnouncement` = 5): voice, forum and category
     * channels can't carry a chat reply, and offering them would produce a
     * setting that silently never matches.
     *
     * `parent` is the category name, so the picker can render "general" under
     * "TEXT CHANNELS" the way Discord does. Sorted by category then by
     * Discord's own `position`, so the list reads in channel-list order.
     *
     * Returns an empty array — never throws — when the gateway isn't ready or
     * the bot isn't in the guild. The ROUTE turns those into a 400 with a
     * message; here they are simply "nothing to offer".
     */
    public listGuildTextChannels(
        guildId: string,
        opts?: { includeForums?: boolean },
    ): Array<{ id: string; name: string; parent: string | null; type: 'text' | 'announcement' | 'forum' }> {
        try {
            if (!this.client.isReady()) return [];
            const guild = this.client.guilds.cache.get(guildId);
            if (!guild) return [];
            // v2.221.0 (E8): forums (GuildForum 15, GuildMedia 16) only for
            // the announcement-channel picker, which posts a thread into them.
            const isForum = (t: ChannelType) => t === ChannelType.GuildForum || t === ChannelType.GuildMedia;
            return guild.channels.cache
                .filter(c => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement
                    || (!!opts?.includeForums && isForum(c.type)))
                .sort((a, b) => {
                    const parentDiff = (a.parent?.position ?? -1) - (b.parent?.position ?? -1);
                    if (parentDiff !== 0) return parentDiff;
                    // Every kept type (text, announcement, forum, media) has a
                    // position; the widened filter just no longer narrows it.
                    const pos = (c: unknown) => (c as { position?: number }).position ?? 0;
                    return pos(a) - pos(b);
                })
                .map(c => ({
                    id: c.id,
                    name: c.name,
                    parent: c.parent?.name ?? null,
                    type: isForum(c.type) ? 'forum' as const
                        : c.type === ChannelType.GuildAnnouncement ? 'announcement' as const : 'text' as const,
                }));
        } catch {
            return [];
        }
    }

    /**
     * The registered slash commands (v2.217.0, E7), for the room Settings
     * command-policy editor - the live set, so the UI never hardcodes names.
     */
    public listCommands(): Array<{ name: string; description: string; adminOnly: boolean }> {
        return this.commands
            .map(command => {
                const json = command.data.toJSON() as {
                    name: string; description?: string; default_member_permissions?: string | null;
                };
                // v2.224.0 (E14): a command with default member permissions is
                // an admin command; the policy UI warns when default roles gate
                // the player ones (adminOnly false).
                const perms = json.default_member_permissions;
                return { name: json.name, description: json.description ?? '', adminOnly: perms !== undefined && perms !== null };
            })
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    /**
     * Deploys the slash commands to Discord.
     */
    public async deployCommands(guildId?: string): Promise<void> {
        // X37: a non-production copy must not re-register the global command set.
        if (!outboundAllowed('discord-gateway', 'slash-command registration')) return;
        const rest = new REST({ version: '10' }).setToken(this.token);
        const body = this.commands.map(command => command.data.toJSON());

        try {
            logInfo(`Started refreshing ${body.length} application (/) commands.`);

            if (guildId) {
                // Guild-specific deployment (faster for testing)
                await rest.put(
                    Routes.applicationGuildCommands(this.clientId, guildId),
                    { body }
                );
            } else {
                // Global deployment
                await rest.put(
                    Routes.applicationCommands(this.clientId),
                    { body }
                );
            }

            logInfo(`Successfully reloaded application (/) commands.`);
        } catch (error) {
            logError('Error deploying commands:', error);
        }
    }

    /**
     * Connects to Discord and starts listening for events.
     */
    public async connect(): Promise<void> {
        // X37: a non-production copy holding the production token must not log
        // in and race production. Callers already treat a never-ready client as
        // "not ready" (isReady() is false).
        if (!outboundAllowed('discord-gateway', 'gateway login')) return;
        this.client.once(Events.ClientReady, (readyClient) => {
            logInfo(`Discord bot ready! Logged in as ${readyClient.user.tag}`);
            emitBotStatus({ online: true });
        });

        // Callouts (Easter egg) — v2.123.0 moved the list into the DB and the
        // on/off decision into a per-room opt-in. This listener stays a
        // one-liner on purpose: `handleCalloutMessage` owns the gate order
        // (DM → legacy master switch → guild→rooms scope → CALLOUTS_ENABLED →
        // CALLOUTS_CHANNEL_ID) and never throws. Pre-v2.123.0 this block
        // re-read and re-parsed data/callouts.json from disk on EVERY message.
        this.client.on(Events.MessageCreate, async (message: Message) => {
            await handleCalloutMessage(message);
        });

        this.client.on(Events.InteractionCreate, async (interaction) => {
            if (interaction.isAutocomplete()) {
                const command = this.commands.get(interaction.commandName);
                if (!command || !command.autocomplete) return;

                // v2.217.0 (E7) - the room's slash-command policy. A refused
                // command offers no suggestions; fail-open on error.
                // v2.224.0 (E15): it offers ONE explanatory choice instead of
                // an empty list ("No options match your search" read as a bug).
                if (interaction.guildId) {
                    try {
                        const { commandPolicyBlockReason, memberRoleIdsOf, policyRefusedAutocompleteChoices } =
                            await import('../utils/discordCommandPolicy.js');
                        const refused = await commandPolicyBlockReason(
                            interaction.guildId, interaction.user.id, interaction.commandName,
                            interaction.channelId, memberRoleIdsOf(interaction.member),
                        );
                        if (refused) {
                            await interaction.respond(policyRefusedAutocompleteChoices())
                                .catch(err => logAutocompleteError(interaction.commandName, err));
                            return;
                        }
                    } catch (policyErr) {
                        logError('Discord command-policy check (autocomplete) failed - allowing:', policyErr);
                    }
                }

                try {
                    await command.autocomplete(interaction);
                } catch (error) {
                    logAutocompleteError(interaction.commandName, error);
                }
                return;
            }

            // A6 - the cooldown exception buttons. Any other button belongs to
            // the command that is waiting for it (`/submit-score`).
            if (interaction.isButton?.()) {
                const { handleCooldownButton } = await import('./cooldownOverrideButtons.js');
                await handleCooldownButton(interaction);
                return;
            }

            if (!interaction.isChatInputCommand()) return;

            const command = this.commands.get(interaction.commandName);
            if (!command) return;

            // Per-room gate: if this guild maps to a room that has Discord
            // integration disabled OR is suspended (S22 Phase 2, v2.44.0),
            // refuse. Covers slash commands the same way
            // `resolveAnnouncementChannelId` gates outbound announcements.
            // DM interactions (no guildId) and guilds not linked to any room
            // fall through to normal handling. See `guildInteractionBlockReason`
            // for the combined check (extracted for unit-testability).
            let ephemeral = true;
            if (interaction.guildId) {
                try {
                    const { guildInteractionBlockReason } = await import('../utils/discord.js');
                    const blockReason = await guildInteractionBlockReason(interaction.guildId);
                    if (blockReason) {
                        const { ActivityLogService } = await import('../services/ActivityLogService.js');
                        void ActivityLogService.recordCommandRefusal(
                            interaction.guildId, interaction.user.id, interaction.commandName, blockReason,
                        );
                        await interaction.reply({ content: blockReason, ephemeral: true });
                        return;
                    }
                } catch (gateErr) {
                    logError('Discord-enabled/suspension gate check failed — allowing command:', gateErr);
                }

                // v2.217.0 (E7) - the room's slash-command policy (enabled /
                // channel / role locks set in Room Settings). The ONE gate is
                // `commandPolicyDecision`; any error allows the command.
                // v2.218.0 (E9) - the same decision says whether the room
                // flipped this command to visible; the default is ephemeral.
                try {
                    const { commandPolicyDecision, memberRoleIdsOf } = await import('../utils/discordCommandPolicy.js');
                    const decision = await commandPolicyDecision(
                        interaction.guildId, interaction.user.id, interaction.commandName,
                        interaction.channelId, memberRoleIdsOf(interaction.member),
                    );
                    if (decision.refusal) {
                        // G14 (ADR 0037) - a refusal is a problem row on the guild's room(s).
                        const { ActivityLogService } = await import('../services/ActivityLogService.js');
                        void ActivityLogService.recordCommandRefusal(
                            interaction.guildId, interaction.user.id, interaction.commandName, decision.refusal,
                        );
                        await interaction.reply({ content: decision.refusal, ephemeral: true });
                        return;
                    }
                    ephemeral = decision.ephemeral;
                } catch (policyErr) {
                    logError('Discord command-policy check failed - allowing command:', policyErr);
                }
            }

            // v2.218.0 (E9, Mox 2026-11-02): every slash command answers
            // privately unless the room made it visible. Wrapping the
            // interaction here covers all 23 commands' reply / deferReply /
            // followUp calls without touching them; their channel.send
            // announcements are unaffected. DMs and unlinked guilds stay private.
            if (ephemeral) {
                try {
                    const { forceEphemeralReplies } = await import('../utils/discordCommandPolicy.js');
                    forceEphemeralReplies(interaction);
                } catch (wrapErr) {
                    logError('Could not apply ephemeral replies - running the command as is:', wrapErr);
                }
            }

            try {
                logInfo(`Executing command: /${interaction.commandName} (User: ${interaction.user.tag})`);
                await command.execute(interaction);
            } catch (error) {
                logError(`Error executing command /${interaction.commandName}:`, error);
                if (interaction.guildId) {
                    const { ActivityLogService } = await import('../services/ActivityLogService.js');
                    void ActivityLogService.recordCommandRefusal(
                        interaction.guildId, interaction.user.id, interaction.commandName,
                        `the command failed (${error instanceof Error ? error.message : String(error)})`,
                    );
                }
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp({ content: 'There was an error while executing this command!', ephemeral: true });
                } else {
                    await interaction.reply({ content: 'There was an error while executing this command!', ephemeral: true });
                }
            }
        });

        await this.client.login(this.token);
    }
}
