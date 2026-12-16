import { logInfo, logError, logDebug } from '../utils/logger.js';
import { outboundAllowed, OutboundBlockedError } from '../utils/outboundGuard.js';

export interface IScoredApiScore {
    name: string;
    date: string;
    rank: string;
    score: string;
}

export interface IScoredApiGameScores {
    gameName: string;
    GameID: string;
    scores: IScoredApiScore[];
}

export interface IScoredApiSubmitResult extends IScoredApiGameScores {
    submittedScore: {
        name: string;
        rank: string;
        score: string;
    };
}

/**
 * Lightweight HTTP client for the iScored REST API.
 * Replaces Playwright scraping for score reads and writes.
 *
 * API docs: https://www.iscored.info/api/iScoredAPI.docx
 * Requires "Enable API" in iScored gameroom settings.
 *
 * Constructor accepts either a gameroom name directly or an options object
 * with `{ publicUrl }` so callers can target different iScored accounts
 * per-room. With no argument, falls back to `process.env.ISCORED_PUBLIC_URL`.
 */
export class IScoredApiClient {
    private baseUrl = 'https://www.iscored.info/api';
    private gameroomName: string;

    constructor(opts?: string | { gameroomName?: string; publicUrl?: string }) {
        if (typeof opts === 'string') {
            this.gameroomName = opts;
            return;
        }
        if (opts?.gameroomName) {
            this.gameroomName = opts.gameroomName;
            return;
        }
        const sourceUrl = opts?.publicUrl || process.env.ISCORED_PUBLIC_URL || '';
        const parsed = IScoredApiClient.parseGameroomName(sourceUrl);
        if (!parsed) throw new Error('Cannot determine iScored gameroom name from public URL');
        this.gameroomName = parsed;
    }

    /** Extracts the gameroom slug (e.g. "mekelburgj") from an iScored public URL. */
    static parseGameroomName(publicUrl: string): string | null {
        const match = publicUrl.match(/iscored\.info\/(\w+)/i);
        return match ? match[1] as string : null;
    }

    /**
     * X4: every write (score, event) is refused on a non-production copy. A
     * throw, like any failed write: every caller already catches one. Reads
     * stay open (public data, written only to this copy's database).
     */
    private assertWriteAllowed(summary: string): void {
        if (!outboundAllowed('iscored-submit', summary)) throw new OutboundBlockedError('iscored-submit');
    }

    /** Check whether the iScored API is reachable and enabled for this gameroom. */
    async isAvailable(): Promise<boolean> {
        try {
            const url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
            return res.ok;
        } catch {
            return false;
        }
    }

    /** Get all games and gameroom settings. */
    async getGameroom(): Promise<any> {
        const url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}`;
        logDebug(`iScored API: GET ${url}`);
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`iScored API error: ${res.status} ${res.statusText}`);
        return res.json();
    }

    /** Get top scores for a specific game. Use max=0 for all scores. */
    async getGameScores(gameNameOrId: string, max?: number): Promise<IScoredApiGameScores> {
        let url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}/${encodeURIComponent(gameNameOrId)}`;
        if (max !== undefined) url += `?max=${max}`;
        logDebug(`iScored API: GET ${url}`);
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`iScored API error: ${res.status} ${res.statusText}`);
        return res.json();
    }

    /** Get all scores for all games in one call. Returns raw API response for caller normalization. */
    async getAllScores(): Promise<any> {
        const url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}/getAllScores`;
        logDebug(`iScored API: GET ${url}`);
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`iScored API error: ${res.status} ${res.statusText}`);
        const text = await res.text();
        try {
            const data = JSON.parse(text);
            // Return raw data — let caller handle normalization
            return data;
        } catch {
            logError(`iScored API: getAllScores returned non-JSON (first 200 chars): ${text.slice(0, 200)}`);
            return [];
        }
    }

    /**
     * Submit a score to iScored.
     * Note: The API does not support photo uploads.
     * iScored rejects scores lower than existing best for the same player.
     */
    async submitScore(gameNameOrId: string, playerName: string, score: number): Promise<IScoredApiSubmitResult> {
        this.assertWriteAllowed(`submitScore on ${this.gameroomName}`);
        const url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}/${encodeURIComponent(gameNameOrId)}/submitScore`;
        logDebug(`iScored API: POST ${url} (${playerName}: ${score})`);
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `playerName=${encodeURIComponent(playerName)}&score=${score}`,
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`iScored API submitScore error: ${res.status} — ${text}`);
        }
        // v2.2.1: iScored occasionally returns `200 OK` with a plain-text body like
        // "Access Denied" (seen when a score is rejected — e.g. suspicious magnitude,
        // rate limiting, etc.). Reading as text first lets us surface that cleanly as
        // an Error instead of throwing a raw SyntaxError from res.json(). The caller
        // (fire-and-forget sync in the route handler) catches and logs non-fatally.
        const text = await res.text();
        try {
            return JSON.parse(text) as IScoredApiSubmitResult;
        } catch {
            throw new Error(`iScored API submitScore rejected: ${text.slice(0, 200)}`);
        }
    }

    /**
     * Create an event on iScored.
     */
    async createEvent(eventName: string): Promise<{ eventId: string; eventName: string; eventStatus: string }> {
        this.assertWriteAllowed(`createEvent on ${this.gameroomName}`);
        const url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}/createEvent`;
        logDebug(`iScored API: POST ${url} (${eventName})`);
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `eventName=${encodeURIComponent(eventName)}`,
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`iScored API createEvent error: ${res.status} — ${text}`);
        }
        return res.json();
    }

    /** Start an event. */
    async startEvent(eventId: string): Promise<any> {
        this.assertWriteAllowed(`startEvent on ${this.gameroomName}`);
        const url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}/startEvent`;
        logDebug(`iScored API: POST ${url} (${eventId})`);
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `eventId=${encodeURIComponent(eventId)}`,
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error(`iScored API startEvent error: ${res.status}`);
        return res.json();
    }

    /** Stop an event. */
    async stopEvent(eventId: string): Promise<any> {
        this.assertWriteAllowed(`stopEvent on ${this.gameroomName}`);
        const url = `${this.baseUrl}/${encodeURIComponent(this.gameroomName)}/stopEvent`;
        logDebug(`iScored API: POST ${url} (${eventId})`);
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `eventId=${encodeURIComponent(eventId)}`,
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error(`iScored API stopEvent error: ${res.status}`);
        return res.json();
    }
}
