/**
 * Pacing for Discord direct messages (E26).
 *
 * Discord refuses a bot that opens DM channels in a burst with
 * `40003 You are opening direct messages too fast`. The 03:00 UTC
 * "tournament starting" run fired about twenty DMs at once and lost a few of
 * them every few nights. `sendDirectMessage` (utils/discord.ts) uses the
 * pieces here so every DM caller gets the same treatment:
 *
 *   - one queue for every DM in the process, worked one message at a time,
 *     so a player's messages leave in the order they were asked for and a
 *     burst is spread out instead of fired at once;
 *   - two pacers: opening a DM channel (the thing Discord limits) and posting
 *     a message (a modest overall pace);
 *   - a bounded cache of each player's DM channel id, so a second message to
 *     the same player does not open the channel again;
 *   - the one rule for which refusals are worth another try (40003 and rate
 *     limits) and how long to wait before it.
 *
 * Nothing here talks to Discord; it is plain timing and bookkeeping.
 */

export const DM_PACING = {
    /** One new DM channel per second once the burst allowance is used. */
    openIntervalMs: 1_000,
    /** New DM channels that may open back to back after a quiet spell. */
    openBurst: 3,
    /** At most four messages a second overall once the burst allowance is used. */
    sendIntervalMs: 250,
    /** Messages that may go back to back after a quiet spell. */
    sendBurst: 5,
    /** Waits before each retry of a "too fast" refusal; its length is the retry count. */
    retryBackoffMs: [5_000, 10_000, 20_000] as readonly number[],
    /** Longest wait honoured from a retry-after Discord sends with a refusal. */
    retryAfterCapMs: 30_000,
    /** Longest a caller waits for its DM's outcome before it goes on in the background. */
    callerWaitMs: 25_000,
    /** Players whose DM channel id is remembered. */
    channelCacheMax: 5_000,
    /** DMs waiting at once; beyond this a new one is refused (logged) rather than queued. */
    queueMax: 1_000,
};

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
        const t = setTimeout(resolve, ms);
        (t as { unref?: () => void }).unref?.();
    });
}

/**
 * A pacer (the generic cell rate algorithm): `burst` takes may go back to back
 * after a quiet spell, then one per `intervalMs`. `take()` resolves when the
 * caller may go. Used from the one serial DM worker, so a single take never
 * needs to wait more than one interval; the wait is capped there, which also
 * keeps it finite when a test freezes `Date`.
 */
export interface Pacer {
    take(): Promise<void>;
    /** Use up the burst allowance: after Discord says "too fast", resume at the steady pace. */
    drain(): void;
    reset(): void;
}

export function createPacer(intervalMs: number, burst: number): Pacer {
    let tat = 0; // the theoretical arrival time of the next take
    return {
        async take() {
            const now = Date.now();
            tat = Math.max(tat, now) + intervalMs;
            const wait = Math.min(intervalMs, tat - now - burst * intervalMs);
            if (wait > 0) await sleep(wait);
        },
        drain() {
            // The next take goes at once (it is the retry that just waited);
            // the one after it waits a full interval.
            tat = Math.max(tat, Date.now() + (burst - 1) * intervalMs);
        },
        reset() { tat = 0; },
    };
}

/** A Map that keeps at most `max` entries, dropping the least recently used. */
export class BoundedCache<K, V> {
    private readonly map = new Map<K, V>();
    constructor(private readonly max: number) {}
    get(key: K): V | undefined {
        const value = this.map.get(key);
        if (value !== undefined) {
            this.map.delete(key);
            this.map.set(key, value);
        }
        return value;
    }
    set(key: K, value: V): void {
        this.map.delete(key);
        this.map.set(key, value);
        while (this.map.size > this.max) {
            const oldest = this.map.keys().next().value as K;
            this.map.delete(oldest);
        }
    }
    delete(key: K): void { this.map.delete(key); }
    clear(): void { this.map.clear(); }
    get size(): number { return this.map.size; }
}

/** Runs queued tasks one at a time, in the order they were queued. */
export class SerialQueue {
    private readonly tasks: Array<() => Promise<void>> = [];
    private running = false;
    constructor(private readonly max: number) {}

    get length(): number { return this.tasks.length; }

    /** Null when the queue is full (the task is not queued). */
    push<T>(task: () => Promise<T>): Promise<T> | null {
        if (this.tasks.length >= this.max) return null;
        const result = new Promise<T>((resolve, reject) => {
            this.tasks.push(() => task().then(resolve, reject));
        });
        if (!this.running) void this.pump();
        return result;
    }

    private async pump(): Promise<void> {
        this.running = true;
        try {
            while (this.tasks.length > 0) {
                const next = this.tasks.shift()!;
                try { await next(); } catch { /* the task's own promise carries it */ }
            }
        } finally {
            this.running = false;
        }
    }

    clear(): void { this.tasks.length = 0; }
}

/** 40003 You are opening direct messages too fast. */
export const DM_TOO_FAST_CODE = 40003;

function numberField(obj: unknown, key: string): number | null {
    const v = (obj as Record<string, unknown> | null | undefined)?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** A retry-after carried by the refusal, in ms, if it has one. */
function retryAfterMs(err: unknown): number | null {
    // discord.js RateLimitError (only thrown when rejectOnRateLimit is set): ms.
    const ms = numberField(err, 'retryAfter');
    if (ms !== null) return ms;
    // Discord's JSON body (`retry_after`, seconds), on a DiscordAPIError.
    const s = numberField((err as { rawError?: unknown })?.rawError, 'retry_after');
    return s !== null ? Math.ceil(s * 1000) : null;
}

/**
 * True for a refusal that means "slow down", never "no": Discord's 40003, an
 * HTTP 429, or a discord.js rate-limit error. 50007 (cannot DM this user),
 * 50013 and every other refusal or transport error is not retried here.
 */
export function isDmSlowDown(err: unknown): boolean {
    const code = numberField(err, 'code') ?? numberField((err as { rawError?: unknown })?.rawError, 'code');
    if (code === DM_TOO_FAST_CODE) return true;
    if (numberField(err, 'status') === 429) return true;
    return numberField(err, 'retryAfter') !== null && numberField(err, 'timeToReset') !== null;
}

/**
 * How long to wait before retry number `retriesSoFar + 1`, or null when the
 * refusal is not worth another try or the retries are used up. The wait is
 * the backoff step, or Discord's retry-after when that is longer (capped).
 */
export function dmRetryDelayMs(err: unknown, retriesSoFar: number): number | null {
    if (!isDmSlowDown(err)) return null;
    const step = DM_PACING.retryBackoffMs[retriesSoFar];
    if (step === undefined) return null;
    const asked = retryAfterMs(err);
    return Math.min(DM_PACING.retryAfterCapMs, Math.max(step, asked ?? 0));
}

export { sleep as dmSleep };
