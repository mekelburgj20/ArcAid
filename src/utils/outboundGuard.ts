import { logWarn } from './logger.js';

/**
 * X4 — `ARCAID_ENV` outbound guards (docs/infrastructure-improvement-plan.md §6).
 *
 * A copy of Arcaid run anywhere but production (a dev laptop holding the repo
 * `.env`, which carries production's Discord token and iScored login; a
 * staging server booted from a copy of prod's database) must never post to a
 * real Discord channel, DM a real player, push to a real browser, or write to
 * a real iScored board or AtGames account. Every one of those edges asks
 * `outboundAllowed(edge, summary)` at its lowest shared point:
 *
 * | edge              | where                                                        |
 * |-------------------|--------------------------------------------------------------|
 * | `discord-announce`| `sendChannelMessage` / `sendChannelEmbed` / `closeChannelEmbed` (utils/discord.ts), `postPoll` / `expirePoll` / `editMessageContent` (utils/discordPolls.ts) |
 * | `discord-dm`      | `sendDirectMessage` (utils/discord.ts)                       |
 * | `web-push`        | `WebPushService.sendToUser`                                  |
 * | `iscored-submit`  | `syncScoreToIScored`, `IScoredApiClient` writes              |
 * | `iscored-session` | `IScoredSessionRegistry.withSession` (every Playwright login) |
 * | `atgames`         | `AtGamesPrivateClient.ensureSession` (every AtGames sign-in) |
 * | `discord-gateway` | `DiscordClient.connect` (the bot's gateway login) and `DiscordClient.deployCommands` (global slash-command registration); `index.ts` skips both and logs one boot line (X37) |
 *
 * **Which copy is production.** Only `ARCAID_ENV=production` is. The image
 * deploy.yml builds bakes it in (Dockerfile `ARG ARCAID_ENV`, passed as a
 * build-arg), so production needs no setting; a local `docker compose up
 * --build` bakes `development`, and a staging server sets `ARCAID_ENV=staging`
 * in its `.env` (a value there beats the image's). Outside Docker an unset
 * value is `development`, except under vitest, where it is `test` and every
 * edge is open (the suites mock their transports; a guard test sets
 * `ARCAID_ENV` itself).
 *
 * **Letting an edge through on purpose.** `ARCAID_OUTBOUND_ALLOW` is a comma
 * list of edge names (or `all`), e.g. a staging server pointed at a test guild
 * sets `ARCAID_OUTBOUND_ALLOW=discord-announce,discord-dm`.
 *
 * Both values come from the process environment only: the settings table is
 * also copied into `process.env` at boot, so `loadSettingsToEnv` and
 * `SettingsService.saveMany` skip `PROCESS_ONLY_ENV_KEYS` — a copied database
 * (or an admin form) can never declare itself production.
 *
 * A blocked send never throws into a score path: each edge returns the value
 * its callers already handle for "not sent" (void / false / 0 / a failure
 * result), or the error its callers already catch for a failed login
 * (`withSession`, AtGames sign-in). One WARN line per blocked send, naming the
 * edge and a short summary — never a message body.
 */

export const OUTBOUND_EDGES = [
    'discord-announce',
    'discord-dm',
    'web-push',
    'iscored-submit',
    'iscored-session',
    'atgames',
    'discord-gateway',
] as const;

export type OutboundEdge = typeof OUTBOUND_EDGES[number];

/** Read from the process environment only, never from the settings table. */
export const PROCESS_ONLY_ENV_KEYS: ReadonlySet<string> = new Set(['ARCAID_ENV', 'ARCAID_OUTBOUND_ALLOW']);

export const PRODUCTION_ENV = 'production';

/** The explicit `ARCAID_ENV`, trimmed and lower-cased, or null when unset. */
function explicitEnv(): string | null {
    const raw = process.env.ARCAID_ENV;
    if (typeof raw !== 'string') return null;
    const value = raw.trim().toLowerCase();
    return value ? value : null;
}

function underVitest(): boolean {
    return !!process.env.VITEST;
}

/**
 * Which copy of Arcaid this is: `production`, `staging`, `development`,
 * `test`, or whatever `ARCAID_ENV` says. Unset = `development` (`test` under
 * vitest).
 */
export function arcaidEnv(): string {
    return explicitEnv() ?? (underVitest() ? 'test' : 'development');
}

export function isProductionEnv(): boolean {
    return arcaidEnv() === PRODUCTION_ENV;
}

/** The edges `ARCAID_OUTBOUND_ALLOW` lets through on a non-production copy. */
export function outboundAllowList(): Set<OutboundEdge> {
    const raw = (process.env.ARCAID_OUTBOUND_ALLOW ?? '').trim().toLowerCase();
    if (!raw) return new Set();
    const names = raw.split(',').map(s => s.trim()).filter(Boolean);
    if (names.includes('all')) return new Set(OUTBOUND_EDGES);
    return new Set(OUTBOUND_EDGES.filter(edge => names.includes(edge)));
}

/** True when `edge` may reach the outside world. Pure: logs nothing. */
export function isOutboundAllowed(edge: OutboundEdge): boolean {
    if (isProductionEnv()) return true;
    // A test run that did not choose an environment keeps the old behaviour:
    // the suites mock their transports.
    if (explicitEnv() === null && underVitest()) return true;
    return outboundAllowList().has(edge);
}

/**
 * The guard every edge calls. True = send. False = do not send; one WARN line
 * has been written naming the edge and `summary` (keep it short and free of
 * message text and personal data: a channel id, a notification type, a game).
 */
export function outboundAllowed(edge: OutboundEdge, summary: string): boolean {
    if (isOutboundAllowed(edge)) return true;
    logWarn(`[outbound] blocked ${edge} (ARCAID_ENV=${arcaidEnv()}): ${summary}`);
    return false;
}

/**
 * Raised by the edges whose callers already handle a thrown failure (an
 * iScored session that could not open). Its message says why, for the logs
 * and an admin's error toast.
 */
export class OutboundBlockedError extends Error {
    readonly edge: OutboundEdge;
    constructor(edge: OutboundEdge) {
        super(outboundBlockedMessage(edge));
        this.name = 'OutboundBlockedError';
        this.edge = edge;
    }
}

const EDGE_LABELS: Record<OutboundEdge, string> = {
    'discord-announce': 'Discord posts',
    'discord-dm': 'Discord DMs',
    'web-push': 'Browser notifications',
    'iscored-submit': 'iScored score writes',
    'iscored-session': 'iScored',
    'atgames': 'AtGames',
    'discord-gateway': 'The Discord bot (gateway login and slash-command registration)',
};

export function outboundBlockedMessage(edge: OutboundEdge): string {
    return `${EDGE_LABELS[edge]}: switched off on this copy of Arcaid (ARCAID_ENV=${arcaidEnv()}; ARCAID_OUTBOUND_ALLOW=${edge} lets it through)`;
}
