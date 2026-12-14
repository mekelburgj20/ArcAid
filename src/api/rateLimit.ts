import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

/**
 * Rate limiters for API endpoints.
 * Protects against brute-force login, spam submissions, and general DoS.
 */

/** Auth endpoints: 5 requests per minute per IP */
export const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please try again in a minute.' },
});

/** Score submission / write endpoints: 30 requests per minute per IP */
export const writeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down.' },
});

/**
 * Live room messages (B2.2): 5 per minute per ROOM, whichever admin sends, so
 * a room's screens can never be buried. Mounted after `requireRoomAccess`, so
 * a stranger's refused tries never use up the room's count.
 */
export const roomMessageLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => `room-message:${req.params.roomId}`,
    message: { error: 'This room has had 5 messages in the last minute. Wait a moment, then send it again.' },
});

/** Pick/queue game: 5 requests per minute per IP */
export const pickLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many pick attempts. Please wait a moment.' },
});

/**
 * Picks nav-badge probe: 60 requests per minute per Discord user.
 *
 * Fired once per client-side navigation (no interval) by every signed-in
 * viewer on a room page, so the realistic ceiling is a handful per minute even
 * for someone clicking around fast. Keyed per-user rather than per-IP so a
 * shared cabinet/household doesn't throttle one player because another is
 * browsing; falls back to the normalized IP if requireDiscordUser hasn't run
 * (see globalSubmitLimiter for the IPv6/ipKeyGenerator rationale). Sits well
 * under generalLimiter so the probe can never be the thing that 429s a page.
 */
export const pickAlertsLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => req.user?.discordId || ipKeyGenerator(req.ip),
    message: { error: 'Too many requests. Please slow down.' },
});

/**
 * S16 — OG meta injection on the SPA catch-all: 60 requests per minute per IP.
 * The catch-all isn't under the /api generalLimiter, and a spoofed bot UA now
 * triggers DB lookups there; this caps that surface. Applied ONLY to requests
 * whose UA matches the preview-bot list — humans never hit it.
 */
export const ogPreviewLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many preview requests. Please try again later.',
});

/**
 * The Castcade join page (`/castcade/join/<invite>`, W96): 60 requests per minute per IP.
 * A public, server-rendered page outside the /api generalLimiter. It reads no database, so the cap is only
 * there to bound the work one address can ask for. Same number as `ogPreviewLimiter`, its neighbour on the
 * non-API surface. The 429 body is a constant: nothing of the request is in it.
 */
export const castcadeJoinLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => ipKeyGenerator(req.ip),
    message: 'Too many requests. Please try again in a minute.',
});

/**
 * Public room creation: 3 per hour per Discord user.
 *
 * Cloned from globalSubmitLimiter's per-discordId pattern (see its comment
 * for the ipKeyGenerator/IPv6 rationale) — must be mounted AFTER
 * requireDiscordUser so `req.user.discordId` is populated; falls back to IP
 * only if that middleware hasn't run.
 */
export const roomCreateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 3,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => req.user?.discordId || ipKeyGenerator(req.ip),
    message: { error: 'Room creation limit reached (3 per hour). Please try again later.' },
});

/**
 * General API: 300 requests per minute per visitor address (v2.265.1; was 100).
 *
 * `req.ip` is the visitor since `realClientIp` (clientIp.ts). Before that it was a Cloudflare
 * edge address, so one visitor was spread over several counters and shared each of them with
 * everybody else. Counted per visitor, 100 was too low: one room page load is about 15 to 25
 * API calls (images are served before this limiter and do not count), so a player moving
 * between four pages in a minute reached it alone, and an arcade (phones, a kiosk TV and
 * cabinets behind one address) reached it at once. This is a backstop against abuse, not a
 * throttle on browsing; the write, login and pick limiters below it stay as they were.
 */
export const generalLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please try again later.' },
});

/**
 * Direct global score submission: 10 per hour per Discord user.
 *
 * Keys on `req.user.discordId` so legitimate cross-room writes from the same
 * IP (e.g. a kiosk used by multiple players) aren't lumped together. Falls
 * back to IP if requireDiscordUser hasn't run yet — this limiter must be
 * mounted AFTER requireDiscordUser to take effect per-user.
 *
 * IP fallback runs through `ipKeyGenerator` so IPv6 addresses are normalized
 * to a subnet prefix (matching the library's built-in keyGenerator). Without
 * it, each IPv6 address looked unique and could bypass the limit;
 * express-rate-limit v8+ logs ERR_ERL_KEY_GEN_IPV6 at boot when a custom
 * keyGenerator references `req.ip` directly.
 */
export const globalSubmitLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => req.user?.discordId || ipKeyGenerator(req.ip),
    message: { error: 'Global submission limit reached (10 per hour). Please try again later.' },
});

/**
 * RetroAchievements master-list search: 30 requests per minute per IP.
 *
 * The global twin of this endpoint is a PUBLIC read — it only exposes our
 * cached copy of RA's game lists, which RA publishes freely — so it needs no
 * auth. It does need a cap: it is an unauthenticated endpoint that runs a
 * double-LIKE over ~10-15k rows, and a search box fires it per keystroke, so
 * the limit is set above realistic typing (a debounced box makes a handful of
 * calls per query) and well below scripted abuse.
 */
export const raSearchLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => ipKeyGenerator(req.ip),
    message: { error: 'Too many searches. Please slow down.' },
});

/**
 * The Add a game search (C20.2.1): 80 requests per minute per IP. One search
 * is four requests, one per list, and the IGDB one is a live call to a service
 * that allows four a second for the whole server.
 */
export const addGameSearchLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 80,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => ipKeyGenerator(req.ip),
    message: { error: 'Too many searches. Please slow down.' },
});

/**
 * Player-triggered RetroAchievements import: 5 per hour per Discord user.
 *
 * Keyed on `req.user.discordId` (same pattern and IPv6 rationale as
 * `globalSubmitLimiter`) so a shared IP does not lump distinct players
 * together — must be mounted AFTER requireDiscordUser to take effect per-user.
 *
 * An import is cheap for us (2-4 API calls, 2 image fetches) but it is not
 * free for RA, and it WRITES to the shared catalogue. Two different abuses are
 * capped by the one number: hammering RA's fair-use budget, and bulk-adding
 * junk games that a super-admin then has to review by hand. Five per hour is
 * far above a real player adding the game they want to post a score on.
 */
export const raImportLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => req.user?.discordId || ipKeyGenerator(req.ip),
    message: { error: 'Import limit reached (5 per hour). Please try again later.' },
});

/**
 * Guest content (comments, ratings): 10 requests per minute per IP.
 *
 * Keys on the normalized IP via `ipKeyGenerator` (IPv6 addresses are
 * subnet-normalized — see globalSubmitLimiter for the ERR_ERL_KEY_GEN_IPV6
 * rationale). Deliberately NOT keyed on the `x-user-id` header: that value is
 * client-controlled, so a script rotating it per request would bypass the cap
 * entirely — and comment/rating spam is exactly what this guards against.
 */
export const guestContentLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => ipKeyGenerator(req.ip),
    message: { error: 'Too many requests. Please slow down.' },
});

/**
 * W132.2 (ADR 0046) - the public pair pictures an UNPAIRED cabinet fetches
 * (`/witness/pair-frames`, no token): 30 per minute per IP. A cabinet asks for
 * the manifest once a minute and two pictures once, so this is far above real
 * use; it bounds how many distinct codes one address can have the server draw.
 */
export const cabinetPairFramesLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => ipKeyGenerator(req.ip),
    message: { ok: false, error: 'Too many requests.' },
});

/**
 * Witness device ingest (P8): 120 report/pair GETs per minute per DEVICE.
 *
 * The Arcaid Witness reports over synchronous GETs (the AtGames SDK offers no
 * POST), unauthenticated except for a device token in the query string. Keyed
 * on the `device` query param (the stable `ATGAMES_UNIQUE_ID`) with an IP
 * fallback — one cabinet reports a handful of launches an hour, so 120/min is
 * far above real use and well below a token-guessing or replay flood. An
 * attacker rotating the device param only rate-limits themselves per fake id;
 * the token check behind it is what actually gates writes.
 */
export const witnessIngestLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => {
        const device = typeof req.query?.device === 'string' ? req.query.device : '';
        return device ? `wt:${device}` : ipKeyGenerator(req.ip);
    },
    message: { error: 'Too many requests.' },
});
