import { getDatabase } from '../database/database.js';
import { sendDirectMessage, type MessageButtons } from '../utils/discord.js';
import { isDiscordUserId } from '../utils/identityProvider.js';
import { logError, logInfo } from '../utils/logger.js';
import { PickAwardGate } from './PickAwardGate.js';
import { SettingsService } from './SettingsService.js';
import { WebPushService, type WebPushPayload } from './WebPushService.js';
import { DiscordReachabilityService } from './DiscordReachabilityService.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import { plainMd } from '../utils/runRecapText.js';

/** Notification preference keys — all default to false (opt-in only). */
export interface NotificationPrefs {
    tournamentWin: boolean;
    turnToPick: boolean;
    tournamentStarting: boolean;
    rankDethroned: boolean;
    friendScore: boolean;
    /** Next-win disposition rotation-readiness nudge (v2.9x) — "get your pick
     *  ready, rotation is coming up". Under the NOTIFY_HIGH_VALUE_DEFAULT_ON
     *  umbrella (see HIGH_VALUE_TYPES below) since it's time-sensitive. */
    rotationReady: boolean;
    /** Pick-queue running low (v2.126.0) - "the engine just spent one of
     *  your queued picks and you're nearly out". High-value for the same
     *  reason rotationReady is: it is the only warning before a player
     *  silently stops getting the game they wanted. */
    queueLow: boolean;
    /** Engagement reminders (opt-in, never default-on): the engine nudges a
     *  member about a table that is live in a rotation they belong to. Sent by
     *  EngagementReminderService, at most one DM per player per ~20 hours. */
    playReminder: boolean;
    halfwayReminder: boolean;
    endingSoon: boolean;
    inactiveReminder: boolean;
    podiumLost: boolean;
    /** W131.4 - a player on a shared Witness device asks to move plays to or from you, or answered your request. */
    witnessPlayMove: boolean;
    /** B32.3 - a Witness score of yours was not verified, so Witness only leaves it out. */
    standingsFlag: boolean;
    /** B32.3 - your appeal of such a score was decided. */
    appealDecision: boolean;
    /** B32.4 - a player you follow went above you on a Global table. Sent by FriendPassedService, one digest a day at most. */
    friendPassed: boolean;
    /** A6 - a pick of yours waits for its table's cooldown, or an admin answered your request to allow it once. */
    pickHeld: boolean;
    /** A6 - for a room's admins: a player asks to play a table before its cooldown ends. */
    overrideRequest: boolean;
}

export type NotificationType = keyof NotificationPrefs;

/** The per-type opt-in keys — the ONLY keys external writers may set. */
export const PREF_TYPE_KEYS: readonly NotificationType[] = [
    'tournamentWin',
    'turnToPick',
    'tournamentStarting',
    'rankDethroned',
    'friendScore',
    'rotationReady',
    'queueLow',
    'playReminder',
    'halfwayReminder',
    'endingSoon',
    'inactiveReminder',
    'podiumLost',
    'witnessPlayMove',
    'standingsFlag',
    'appealDecision',
    'friendPassed',
    'pickHeld',
    'overrideRequest',
];

/**
 * The types that are on until the player turns them off; every other type is
 * off. A stored choice always wins. The settings read merges these in, so the
 * page shows what is really in force. `appealDecision` (owner 2026-12-13): the
 * player asked, so they get the answer.
 */
export const DEFAULT_ON_PREFS: Partial<NotificationPrefs> = { appealDecision: true };

/**
 * The `notification_prefs` key holding how long after a table goes live the
 * "you haven't played it yet" reminder waits. NOT a NotificationType (it is a
 * setting, not an opt-in), so it is not in PREF_TYPE_KEYS and Enable/Disable
 * all never sweeps it.
 */
export const PLAY_REMINDER_HOURS_KEY = 'playReminderHours';
export const PLAY_REMINDER_HOUR_OPTIONS = [24, 48, 72] as const;
export type PlayReminderHours = (typeof PLAY_REMINDER_HOUR_OPTIONS)[number];

/** The delay a player chose, from their parsed prefs blob; 24 when absent or invalid. */
export function playReminderHoursOf(parsedPrefs: unknown): PlayReminderHours {
    if (parsedPrefs && typeof parsedPrefs === 'object') {
        const v = (parsedPrefs as Record<string, unknown>)[PLAY_REMINDER_HOURS_KEY];
        if (v === 24 || v === 48 || v === 72) return v;
    }
    return 24;
}

/**
 * High-value retention types. These draw from an INDEPENDENT rate-limit budget
 * from the "chatty" types (turnToPick/friendScore/tournamentStarting) so a flood
 * of cosmetic DMs can never starve a dethrone/win/rotation-ready notification —
 * and they are the only types eligible for the `NOTIFY_HIGH_VALUE_DEFAULT_ON`
 * flag flip. `rotationReady` joined in v2.9x (next-win disposition) — it's
 * time-sensitive in the same way turnToPick is, but unlike turnToPick it fires
 * BEFORE the player has any standing obligation, so it rides the "worth
 * defaulting on" tier rather than the plain opt-in one.
 */
const HIGH_VALUE_TYPES: ReadonlySet<NotificationType> = new Set<NotificationType>([
    'rankDethroned',
    'tournamentWin',
    'rotationReady',
    // v2.126.0 - the queue-low nudge is the pick flow's other silent
    // failure (rotationReady covers "nothing queued at rotation time",
    // this covers "nearly nothing queued at all"), so it rides the same
    // tier.
    'queueLow',
]);

type NotifClass = 'high' | 'chatty';
function classOf(type: NotificationType): NotifClass {
    return HIGH_VALUE_TYPES.has(type) ? 'high' : 'chatty';
}

/**
 * Types eligible for the browser web-push channel (S15). Smallest shippable
 * per the sprint plan: the two high-value retention types only. Kept as a
 * separate set from HIGH_VALUE_TYPES — today the members coincide, but the
 * flag-default semantics and the push channel are independent concepts.
 */
export const WEB_PUSH_TYPES: ReadonlySet<NotificationType> = new Set<NotificationType>([
    'rankDethroned',
    'tournamentWin',
    // D4 (standalone rooms, v2.32.0) — turn-to-pick is time-sensitive (a
    // pick window expiring costs the player the pick), so it belongs on
    // the same "worth waking up your phone for" tier as a win/dethrone.
    //
    // v2.70.0 wired the two emission sites that actually produce one — the
    // placeholder-creation branch in TournamentEngine and the runner-up pivot
    // in TimeoutManager (which previously sent no personal notification at
    // all) — and gave both a `pushBody` carrying the deadline instead of the
    // DM's opening sentence. Membership in this set was never the missing
    // piece; a body worth reading was.
    'turnToPick',
    // v2.9x (next-win disposition) — the rotation-readiness nudge fires
    // within an hour of the slot rotating, same "worth waking up your phone
    // for" reasoning as turnToPick.
    'rotationReady',
    // v2.126.0 - the queue-low nudge is actionable in the same window:
    // top the queue up before the next rotation spends the last pick.
    'queueLow',
    // Engagement reminders: all five are time-boxed ("closes in 3 days"), so a
    // phone buzz is the point.
    'playReminder',
    'halfwayReminder',
    'endingSoon',
    'inactiveReminder',
    'podiumLost',
    // W131.4 - a move request waits on your answer and expires in 7 days.
    'witnessPlayMove',
    // B32.3 - an appeal has to be made within 7 days of the game.
    'standingsFlag',
    'appealDecision',
    // B32.4 - once a day, and the score to beat is the point.
    'friendPassed',
    // A6 - both wait on an answer, and a request closes after 7 days.
    'pickHeld',
    'overrideRequest',
]);

/** Notification-tray titles per push-eligible type; body carries the detail. */
const PUSH_TITLES: Partial<Record<NotificationType, string>> = {
    tournamentWin: '\u{1F3C6} You won the tournament!',
    rankDethroned: '\u{1F451} You’ve been dethroned!',
    turnToPick: '\u{1F3AE} Your turn to pick!',
    rotationReady: '\u{23F0} Rotation soon — get your pick ready!',
    queueLow: '\u{1F4CB} Your pick queue is running low',
    playReminder: '\u{1F3AF} You haven\u2019t played this table yet',
    halfwayReminder: '\u{23F3} Halfway point',
    endingSoon: '\u{23F0} 3 days left',
    inactiveReminder: '\u{1F44B} It\u2019s been a few days',
    podiumLost: '\u{1F949} You\u2019ve been knocked off the podium',
    witnessPlayMove: 'Arcaid Witness: whose plays?',
    standingsFlag: 'A score was not verified',
    appealDecision: 'Your appeal was decided',
    friendPassed: 'You\u2019ve been passed',
    pickHeld: 'Your pick is on hold',
    overrideRequest: 'A player asks for an exception',
};

/**
 * Reduce a Discord-markdown DM message to a push notification body: strip
 * the markdown and drop everything past the first line (deep links ride
 * the payload's `url` field, not the text).
 */
function toPushBody(message: string): string {
    return plainMd(message.split('\n')[0] ?? '').trim();
}

/**
 * Global SettingsService key. When `'true'`, the two HIGH_VALUE types
 * (rankDethroned, tournamentWin) are treated as opted-IN by default for any
 * Discord-linked user who has NOT set an explicit pref for that type. Ships with
 * NO seed row → resolves OFF → fully inert on deploy. An explicit user pref
 * (true OR false) ALWAYS wins over this default. Rollback = set to 'false'.
 */
export const NOTIFY_HIGH_VALUE_DEFAULT_ON = 'NOTIFY_HIGH_VALUE_DEFAULT_ON';

/** Marker key written into a user's notification_prefs JSON after the first
 * flag-defaulted DM, so the "manage these notifications" footer appends once. */
const HV_FOOTER_MARKER = '_hvFooterShown';

const HV_FOOTER_TEXT = '\n\n_You can manage these notifications via /arcaid-notifications or Account Settings._';

interface NotifyParams {
    userId: string;
    type: NotificationType;
    message: string;
    /**
     * Game room the event originated in. When supplied, the per-room
     * DISCORD_ENABLED gate applies to EVERY room-originating event (not just
     * `turnToPick`): a room with DISCORD_ENABLED=false suppresses the DM the
     * same way it silences announcements and command responses. Legacy
     * single-room callers may omit it (the gate is skipped when absent).
     */
    roomId?: string | null;
    /** Used by the pick-award gate defense-in-depth check (turnToPick only). */
    tournamentId?: string | null;
    /**
     * Deep link opened when the user clicks the web-push notification (S15).
     * Only consulted for WEB_PUSH_TYPES; the Discord DM already embeds its
     * link inside `message`. Falls back to the app root when absent.
     */
    pushUrl?: string;
    /**
     * Body text for the web-push notification, when the DM's own first line is
     * the wrong thing to show (v2.70.0).
     *
     * `toPushBody` derives one by stripping markdown and taking line 1, which
     * suits DMs whose opening sentence IS the news. It suits the pick prompt
     * badly: that DM opens by naming the game won and the slot, so the tray
     * would show a sentence about the past instead of the deadline. Callers
     * that can say it better in a phrase pass one here. Ignored for types
     * outside WEB_PUSH_TYPES, and the DM text is never affected.
     */
    pushBody?: string;
    /** Button rows under the Discord DM (A6). */
    components?: MessageButtons;
}

/** In-memory rate limit bucket per (user, class). */
interface RateBucket {
    count: number;
    resetAt: number;
}

// Separate budgets per notification class so high-value (retention) DMs cannot
// be starved by chatty (cosmetic) ones. Keyed `${userId}:${class}`.
const RATE_LIMIT_HIGH = 5;      // max high-value DMs per user per window
const RATE_LIMIT_CHATTY = 5;    // max chatty DMs per user per window
const RATE_WINDOW_MS = 3600000; // 1 hour
const rateBuckets = new Map<string, RateBucket>();

// Tiny TTL cache for the global default-on flag — reading SettingsService on
// every notify() is a settings-table hit. Mirrors PickAwardGate's pattern.
let flagCache: { value: boolean; ts: number } | null = null;
const FLAG_TTL_MS = 10_000;

/**
 * The `notification_prefs` key holding the Arcaid Chat Responses mute
 * (v2.125.0). Absent === ON; only an explicit `false` silences the bot.
 */
export const CHAT_RESPONSES_PREF_KEY = 'chatResponses';

/**
 * Per-user memo for that flag. The Discord MessageCreate path consults it once
 * per MATCHED message, which in a busy guild is often enough that a DB read
 * each time is waste; every write path drops the entry, so a mute is never
 * stale by more than the write itself.
 */
const chatResponseCache = new Map<string, { value: boolean; ts: number }>();
const CHAT_RESPONSE_TTL_MS = 60_000;

export class NotificationService {
    /**
     * Send a Discord DM notification if the user has opted in and is within rate limits.
     * Fire-and-forget — never throws.
     *
     * `roomId` (when supplied) drives the per-room DISCORD_ENABLED gate for ALL
     * room-originating events — future callers should pass it.
     */
    static async notify(params: NotifyParams): Promise<boolean> {
        try {
            const { userId, type, message, roomId, tournamentId } = params;
            if (!userId || !process.env.DISCORD_BOT_TOKEN) return false;

            // 0a. Per-room Discord gate — if roomId is supplied and the room
            // has DISCORD_ENABLED=false, suppress the DISCORD DM ONLY. A
            // standalone/Discord-disabled room must still be able to deliver
            // web push (2b, below) — pre-fix this early-returned and silently
            // dropped the push channel too, which broke the whole
            // Discord-disabled-room notification story (D4, v2.32.0).
            let discordDeliveryAllowed = true;
            if (roomId) {
                const { isDiscordEnabledForRoom } = await import('../utils/discord.js');
                const enabled = await isDiscordEnabledForRoom(roomId);
                if (!enabled) {
                    logInfo(`NotificationService: ${type} DM suppressed (DISCORD_ENABLED=false) for room ${roomId}`);
                    discordDeliveryAllowed = false;
                }
            }

            // 0a2. Non-Discord identities (e.g. `google:<sub>`) have no DM
            // channel — never attempt sendDirectMessage for them. Silent skip
            // (no logError, no wasted REST call); web push (2b, below)
            // evaluates independently of this flag.
            if (discordDeliveryAllowed && !isDiscordUserId(userId)) {
                discordDeliveryAllowed = false;
            }

            // 0b. Pick-award gate defense-in-depth (plan §5) — callers passing roomId
            // for `turnToPick` get suppressed here too, even if the upstream gate was
            // missed. Callers without roomId fall through to prefs check (legacy).
            // This is a feature-level gate (the whole pick-award flow is off for the
            // tournament — v2.56.0, was room-wide), unlike 0a above, so it suppresses
            // BOTH delivery channels.
            if (type === 'turnToPick' && roomId) {
                const pickEnabled = await PickAwardGate.isEnabled(roomId, tournamentId);
                if (!pickEnabled) {
                    logInfo(`NotificationService: turnToPick suppressed (pick-award gate off) for room ${roomId}`);
                    return false;
                }
            }

            // 1. Resolve effective opt-in. Stored prefs win; for the two
            // HIGH_VALUE types only, an UNSET pref may be defaulted-ON by the
            // global flag. An explicit pref (true OR false) ALWAYS overrides.
            const { prefs, explicitKeys, webPushOptIn } = await this.getPrefsWithExplicit(userId);
            let optedIn = prefs[type];
            let optedInByFlag = false;
            if (!optedIn && HIGH_VALUE_TYPES.has(type) && !explicitKeys.has(type)) {
                if (await this.highValueDefaultOn()) {
                    optedIn = true;
                    optedInByFlag = true;
                }
            }
            if (!optedIn) return false;

            // 1b. Known-unreachable short-circuit (Discord HQ arc, v2.72.0,
            // contract Section 5). An opted-in user who shares no guild with
            // the bot is ALREADY a failed send — Discord would reject it with
            // 50007 — so raise the nudge here without burning a REST
            // round-trip, and let the web-push channel below carry the event.
            //
            // Placed before the web-push branch on purpose: that branch reads
            // `discordDeliveryAllowed` to decide whether a push alone counts as
            // `delivered`, so flipping the flag afterwards would under-report
            // successful pushes to unreachable users.
            //
            // Three conditions guard this, and all three matter:
            //   • `isConfigured()` — with GLOBAL_DISCORD_GUILD_ID unset the arc
            //     is inert and this branch never runs, so an unconfigured
            //     server behaves exactly as it did before v2.72.0.
            //   • `gatewayReady` — reachability comes from the gateway's guild
            //     cache, but DMs ride REST. A gateway outage makes every
            //     verdict false while sends keep working perfectly; suppressing
            //     on that would turn a cosmetic outage into silent
            //     notification loss. "We couldn't tell" always means "send".
            //   • the verdict itself.
            if (discordDeliveryAllowed && await DiscordReachabilityService.isConfigured()) {
                const reach = await DiscordReachabilityService.canDm(userId);
                if (reach.gatewayReady && !reach.reachable) {
                    logInfo(`NotificationService: ${type} DM skipped for ${userId} — no shared guild (nudge raised).`);
                    // Dynamic import: DmNudgeService imports THIS module for
                    // `mergePrefs`, so a static import here would close a cycle.
                    trackBackground(
                        import('./DmNudgeService.js')
                            .then(m => m.DmNudgeService.record(userId, 'unreachable', type))
                            .catch(() => {}),
                    );
                    discordDeliveryAllowed = false;
                }
            }

            // 2. Check rate limit (per-class budget)
            if (!this.checkRateLimit(userId, type)) {
                logInfo(`NotificationService: rate-limited DM to ${userId} (type: ${type}, class: ${classOf(type)})`);
                return false;
            }

            // Tracks whether anything was actually delivered/queued, across
            // either channel — the return value's new, more accurate meaning
            // (D4, v2.32.0). See the per-branch comments below for exactly
            // when each channel counts toward it.
            let delivered = false;

            // 2b. Web push — second channel (S15). Evaluates INDEPENDENTLY of
            // the Discord-DM gate above (0a) — rides the same opt-in +
            // rate-limit result as the DM (one event = one budget slot);
            // additionally gated on the user's webPush channel flag (set when
            // they subscribe a browser — see POST /me/push-subscriptions) and
            // the smallest-shippable type allowlist. Fire-and-forget: a push
            // failure never affects the DM path, and a closed-DMs failure
            // never suppresses the push. VAPID-unconfigured and
            // no-subscriptions cases no-op inside WebPushService. Only counts
            // toward `delivered` when there was no DM channel to begin with
            // (discordDeliveryAllowed is false) — when a DM WAS attempted,
            // the return value keeps reflecting the DM's own outcome, same as
            // before this change (see s15-web-push.test.ts's closed-DMs case).
            if (WEB_PUSH_TYPES.has(type) && webPushOptIn) {
                const payload: WebPushPayload = {
                    title: PUSH_TITLES[type] ?? 'Arcaid',
                    body: params.pushBody?.trim() || toPushBody(message),
                    url: params.pushUrl || (process.env.PUBLIC_URL || 'https://arcaid.app'),
                    tag: `arcaid-${type}`,
                };
                trackBackground(WebPushService.sendToUser(userId, payload).catch(() => {}));
                if (!discordDeliveryAllowed) delivered = true;
            }

            // 3. Compose message. Flag-defaulted sends get a one-time footer so
            // newly-opted-in users learn how to manage these DMs. Users who set
            // the pref explicitly already know — no footer for them.
            let body = message;
            let appendFooter = false;
            if (optedInByFlag && !explicitKeys.has(HV_FOOTER_MARKER)) {
                body += HV_FOOTER_TEXT;
                appendFooter = true;
            }

            // 4. Send DM — only attempted when the per-room Discord gate (0a)
            // allows it.
            if (discordDeliveryAllowed) {
                const sent = await sendDirectMessage(userId, body, {
                    type, ...(params.components ? { components: params.components } : {}),
                });
                if (sent) {
                    logInfo(`NotificationService: sent ${type} DM to ${userId}`);
                    if (appendFooter) {
                        await this.markFooterShown(userId).catch(() => {});
                    }
                    delivered = true;
                }
            }

            return delivered;
        } catch (error) {
            logError('NotificationService.notify error:', error);
            return false;
        }
    }

    /**
     * Send notifications to multiple users. Each checked independently for prefs + rate limit.
     */
    static async notifyBulk(notifications: NotifyParams[]): Promise<void> {
        for (const n of notifications) {
            await this.notify(n);
        }
    }

    /**
     * Load notification preferences for a user: what they chose, else the default (off, except DEFAULT_ON_PREFS).
     */
    static async getPrefs(userId: string): Promise<NotificationPrefs> {
        const { prefs } = await this.getPrefsWithExplicit(userId);
        return prefs;
    }

    /**
     * Load prefs AND the set of keys explicitly present in the stored JSON.
     * The merged `prefs` object loses the "explicitly false" vs "absent"
     * distinction; `explicitKeys` preserves it so a flag default never
     * overrides an explicit user choice (true OR false).
     *
     * `webPushOptIn` is the channel flag (`webPush: true` in the same JSON,
     * written by POST /me/push-subscriptions) — deliberately NOT part of
     * NotificationPrefs, which models per-TYPE opt-ins.
     */
    private static async getPrefsWithExplicit(
        userId: string
    ): Promise<{ prefs: NotificationPrefs; explicitKeys: Set<string>; webPushOptIn: boolean }> {
        const defaults: NotificationPrefs = {
            tournamentWin: false,
            turnToPick: false,
            tournamentStarting: false,
            rankDethroned: false,
            friendScore: false,
            rotationReady: false,
            queueLow: false,
            playReminder: false,
            halfwayReminder: false,
            endingSoon: false,
            inactiveReminder: false,
            podiumLost: false,
            witnessPlayMove: false,
            standingsFlag: false,
            appealDecision: false,
            friendPassed: false,
            pickHeld: false,
            overrideRequest: false,
            ...DEFAULT_ON_PREFS,
        };
        try {
            const db = await getDatabase();
            const row = await db.get(
                'SELECT notification_prefs FROM user_preferences WHERE discord_user_id = ?',
                userId
            );
            if (!row?.notification_prefs) {
                return { prefs: defaults, explicitKeys: new Set(), webPushOptIn: false };
            }
            const parsed = JSON.parse(row.notification_prefs);
            const explicitKeys = new Set<string>(Object.keys(parsed));
            return {
                prefs: { ...defaults, ...parsed },
                explicitKeys,
                webPushOptIn: parsed['webPush'] === true,
            };
        } catch {
            return { prefs: defaults, explicitKeys: new Set(), webPushOptIn: false };
        }
    }

    /**
     * Read the global high-value-default-on flag with a short TTL cache.
     * ON only when the stored value === 'true' (absent/null/'false' = OFF).
     */
    private static async highValueDefaultOn(): Promise<boolean> {
        const now = Date.now();
        if (flagCache && now - flagCache.ts < FLAG_TTL_MS) return flagCache.value;
        let value = false;
        try {
            value = (await SettingsService.get(NOTIFY_HIGH_VALUE_DEFAULT_ON)) === 'true';
        } catch {
            value = false;
        }
        flagCache = { value, ts: now };
        return value;
    }

    /** Invalidate the flag cache — call on write of NOTIFY_HIGH_VALUE_DEFAULT_ON. */
    static invalidateFlagCache(): void {
        flagCache = null;
    }

    /**
     * Merge `updates` into the user's stored notification_prefs JSON and
     * return the merged object. THE single write path for the prefs blob —
     * every writer (the PUT route, the /arcaid-notifications command, the
     * push-subscribe flow, the footer marker) must go through here so
     * cross-feature keys (`webPush`, `_hvFooterShown`) survive each other's
     * writes. Never rebuild-and-replace the JSON wholesale.
     */
    static async mergePrefs(
        userId: string,
        updates: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
        const db = await getDatabase();
        const row = await db.get(
            'SELECT notification_prefs FROM user_preferences WHERE discord_user_id = ?',
            userId
        );
        let parsed: Record<string, unknown> = {};
        if (row?.notification_prefs) {
            try { parsed = JSON.parse(row.notification_prefs); } catch { parsed = {}; }
        }
        const merged = { ...parsed, ...updates };
        // UPSERT so a user with no prior row still gets one.
        await db.run(
            `INSERT INTO user_preferences (discord_user_id, notification_prefs)
             VALUES (?, ?)
             ON CONFLICT(discord_user_id) DO UPDATE SET notification_prefs = excluded.notification_prefs`,
            userId, JSON.stringify(merged)
        );
        // Any write to the blob may have moved `chatResponses` — including a
        // bulk enable/disable that never names it. Dropping the entry is
        // cheaper than reasoning about which writers can touch it.
        chatResponseCache.delete(userId);
        return merged;
    }

    /**
     * Whether the bot may reply to THIS user's ordinary chat messages
     * (Arcaid Chat Responses, v2.125.0).
     *
     * Lives in the same `notification_prefs` JSON as the DM opt-ins but is NOT
     * a `NotificationType`: every type there is an outbound DM defaulting to
     * OFF, while this is an inbound reply defaulting to ON. Folding it into
     * `NotificationPrefs` would put it in `PREF_TYPE_KEYS`, where "Disable all"
     * would sweep it and the account page would render it as another DM switch.
     *
     * Read on a hot path — once per matched message — so the answer is memoized
     * per user for `CHAT_RESPONSE_TTL_MS`. `setChatResponsesEnabled` and
     * `mergePrefs` both drop the entry, so a mute takes effect on the very next
     * message rather than up to a minute later.
     */
    static async chatResponsesEnabled(userId: string): Promise<boolean> {
        const cached = chatResponseCache.get(userId);
        if (cached && Date.now() - cached.ts < CHAT_RESPONSE_TTL_MS) return cached.value;
        let value = true;
        try {
            const db = await getDatabase();
            const row = await db.get(
                'SELECT notification_prefs FROM user_preferences WHERE discord_user_id = ?',
                userId,
            );
            if (row?.notification_prefs) {
                const parsed = JSON.parse(row.notification_prefs);
                // Absent === ON. Only an explicit `false` silences the bot, so a
                // user who has never touched the setting still gets answers.
                value = parsed[CHAT_RESPONSES_PREF_KEY] !== false;
            }
        } catch {
            // A read failure must not silence the bot for everyone — the
            // permissive default is the same as never having set the pref.
            value = true;
        }
        chatResponseCache.set(userId, { value, ts: Date.now() });
        return value;
    }

    /** Sets the chat-response mute and drops the cached answer immediately. */
    static async setChatResponsesEnabled(userId: string, enabled: boolean): Promise<void> {
        await this.mergePrefs(userId, { [CHAT_RESPONSES_PREF_KEY]: enabled });
    }

    /** Drops one user's cached mute state, or the whole cache when omitted. */
    static invalidateChatResponseCache(userId?: string): void {
        if (userId) chatResponseCache.delete(userId); else chatResponseCache.clear();
    }

    /**
     * Extract the chat-response mute from an untrusted body, if present.
     * Separate from `typedPrefUpdates` because that method's contract is "the
     * typed DM opt-ins and nothing else" — widening it would let a crafted body
     * reach keys it deliberately excludes.
     */
    static chatResponsePrefUpdate(body: unknown): { chatResponses?: boolean } {
        if (body && typeof body === 'object') {
            const value = (body as Record<string, unknown>)[CHAT_RESPONSES_PREF_KEY];
            if (typeof value === 'boolean') return { [CHAT_RESPONSES_PREF_KEY]: value };
        }
        return {};
    }

    /**
     * Extract the play-reminder delay from an untrusted body, if present. Same
     * reason as `chatResponsePrefUpdate`: it is not a typed opt-in, so it is
     * kept out of `typedPrefUpdates`. Only 24 / 48 / 72 are accepted.
     */
    static playReminderHoursUpdate(body: unknown): { playReminderHours?: number } {
        if (body && typeof body === 'object') {
            const value = (body as Record<string, unknown>)[PLAY_REMINDER_HOURS_KEY];
            if (value === 24 || value === 48 || value === 72) return { [PLAY_REMINDER_HOURS_KEY]: value };
        }
        return {};
    }

    /**
     * Extract ONLY the typed opt-in booleans from an untrusted body —
     * unknown keys and non-boolean values are dropped, so a caller-supplied
     * object can never set (or clobber) channel flags or internal markers.
     */
    static typedPrefUpdates(body: unknown): Partial<Record<NotificationType, boolean>> {
        const out: Partial<Record<NotificationType, boolean>> = {};
        if (body && typeof body === 'object') {
            for (const key of PREF_TYPE_KEYS) {
                const value = (body as Record<string, unknown>)[key];
                if (typeof value === 'boolean') out[key] = value;
            }
        }
        return out;
    }

    /**
     * Record that the one-time flag-default footer has been shown to this user,
     * by writing the `_hvFooterShown` marker into their notification_prefs JSON.
     */
    private static async markFooterShown(userId: string): Promise<void> {
        await this.mergePrefs(userId, { [HV_FOOTER_MARKER]: true });
    }

    /**
     * Check (and consume) the rate limit for a user + notification class.
     * High-value and chatty types draw from INDEPENDENT budgets. Returns true
     * if under the limit for that class.
     */
    private static checkRateLimit(userId: string, type: NotificationType): boolean {
        const cls = classOf(type);
        const cap = cls === 'high' ? RATE_LIMIT_HIGH : RATE_LIMIT_CHATTY;
        const bucketKey = `${userId}:${cls}`;
        const now = Date.now();
        let bucket = rateBuckets.get(bucketKey);

        if (!bucket || now >= bucket.resetAt) {
            bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
            rateBuckets.set(bucketKey, bucket);
        }

        if (bucket.count >= cap) return false;
        bucket.count++;
        return true;
    }

    /** Test-only: clear the in-memory rate buckets + flag cache between cases. */
    static _resetForTesting(): void {
        rateBuckets.clear();
        flagCache = null;
    }

    /**
     * Build a deep link URL for a room page.
     */
    static buildLink(roomSlug: string, path: string = ''): string {
        const base = process.env.PUBLIC_URL || 'https://arcaid.app';
        return `${base}/${roomSlug}${path}`;
    }
}
