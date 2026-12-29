import { getDatabase } from '../database/database.js';

export interface LobbyFeedEvent {
    id: number;
    game_room_id: string;
    type: string;
    source: 'system' | 'admin';
    icon: string | null;
    title: string;
    subtitle: string | null;
    player_id: string | null;
    game_name: string | null;
    tournament_id: string | null;
    target_user_id: string | null;
    metadata: Record<string, any>;
    created_at: string;
    expires_at: string | null;
}

export interface LobbyFeedEmitParams {
    gameRoomId: string;
    type: string;
    source?: 'system' | 'admin';
    icon?: string;
    title: string;
    subtitle?: string;
    playerId?: string;
    gameName?: string;
    tournamentId?: string;
    targetUserId?: string;
    metadata?: Record<string, any>;
    expiresAt?: string;
}

export interface LobbyFeedQueryOptions {
    limit?: number;
    before?: string;
    types?: string[];
    viewerUserId?: string;
}

/** Feed lines that announce one score (`LobbyFeedGenerator`). */
const SCORE_LINES = new Set(['score_posted', 'new_high_score', 'rank_change', 'friend_score']);

/** The score a feed line can be about: who played it and the number. */
export interface AnnouncedScore {
    submitted_by_user_id: string | null;
    discord_user_id?: string | null;
    iscored_username: string;
    score: number;
}

const announcedKeys = (s: AnnouncedScore): string[] =>
    [s.submitted_by_user_id, s.discord_user_id, `name:${(s.iscored_username ?? '').toLowerCase()}`]
        .filter(Boolean).map(who => `${who}|${s.score}`);

/**
 * System posts whose switch (Room Admin -> Lobby, "What the feed posts") is
 * read here, once for every caller. The score posts and the quiet-game
 * challenge read theirs before they do the work that leads to a post.
 */
const SWITCHED_AT_EMIT: ReadonlySet<string> = new Set(['tournament_active', 'tournament_results', 'player_milestone']);

export class LobbyFeedService {
    /**
     * The lines on one table that announce a score in `gone` and none in `kept`
     * (B22, B47). Never an admin's post; a line that cannot be read stays.
     */
    static async linesAnnouncing(
        gameRoomId: string, gameName: string, gone: AnnouncedScore[], kept: AnnouncedScore[],
    ): Promise<number[]> {
        const db = await getDatabase();
        const lines = await db.all<Array<{ id: number; type: string; player_id: string | null; metadata: string | null }>>(
            `SELECT id, type, player_id, metadata FROM lobby_feed_events
             WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?) AND source <> 'admin'`, gameRoomId, gameName);
        const goneKeys = new Set(gone.flatMap(announcedKeys));
        const keptKeys = new Set(kept.flatMap(announcedKeys));
        return lines.filter(line => {
            if (!SCORE_LINES.has(line.type)) return false;
            let meta: { score?: number; username?: string } = {};
            try { meta = JSON.parse(line.metadata || '{}') ?? {}; } catch { /* an unreadable line stays */ }
            const key = `${line.player_id ?? `name:${(meta.username ?? '').toLowerCase()}`}|${meta.score}`;
            return goneKeys.has(key) && !keptKeys.has(key);
        }).map(line => line.id);
    }

    /**
     * Insert a feed event. Also emits via WebSocket if available.
     * Returns the new row's id, or 0 when the room switched this kind off.
     */
    static async emit(params: LobbyFeedEmitParams): Promise<number> {
        if (params.source !== 'admin' && SWITCHED_AT_EMIT.has(params.type)) {
            const enabled = await this.getEnabledTypes(params.gameRoomId);
            if (enabled && !enabled.includes(params.type)) return 0;
        }
        const db = await getDatabase();
        const result = await db.run(
            `INSERT INTO lobby_feed_events
                (game_room_id, type, source, icon, title, subtitle, player_id, game_name, tournament_id, target_user_id, metadata, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params.gameRoomId,
            params.type,
            params.source || 'system',
            params.icon || null,
            params.title,
            params.subtitle || null,
            params.playerId || null,
            params.gameName || null,
            params.tournamentId || null,
            params.targetUserId || null,
            JSON.stringify(params.metadata || {}),
            params.expiresAt || null,
        );

        const insertedId = result.lastID!;

        // Fire-and-forget WebSocket emit
        try {
            const { emitLobbyEvent } = await import('../api/websocket.js');
            emitLobbyEvent(params.gameRoomId, {
                id: insertedId,
                game_room_id: params.gameRoomId,
                type: params.type,
                source: (params.source || 'system') as 'system' | 'admin',
                icon: params.icon || null,
                title: params.title,
                subtitle: params.subtitle || null,
                player_id: params.playerId || null,
                game_name: params.gameName || null,
                tournament_id: params.tournamentId || null,
                target_user_id: params.targetUserId || null,
                metadata: params.metadata || {},
                created_at: new Date().toISOString(),
                expires_at: params.expiresAt || null,
            });
        } catch {
            // WebSocket not initialized yet — safe to ignore
        }

        return insertedId;
    }

    /**
     * Get paginated feed for a game room.
     * Cursor-based pagination using created_at. Filters out targeted events
     * unless they match the viewer. Respects room feed settings.
     */
    static async getFeed(gameRoomId: string, options: LobbyFeedQueryOptions = {}): Promise<LobbyFeedEvent[]> {
        const db = await getDatabase();
        const limit = options.limit || 20;
        const params: any[] = [gameRoomId];
        const conditions: string[] = ['game_room_id = ?'];

        // Cursor-based pagination
        if (options.before) {
            conditions.push('created_at < ?');
            params.push(options.before);
        }

        // Filter by event types
        if (options.types && options.types.length > 0) {
            const placeholders = options.types.map(() => '?').join(',');
            conditions.push(`type IN (${placeholders})`);
            params.push(...options.types);
        }

        // Target user filter: show events with no target, or targeted at the viewer
        if (options.viewerUserId) {
            conditions.push('(target_user_id IS NULL OR target_user_id = ?)');
            params.push(options.viewerUserId);
        } else {
            conditions.push('target_user_id IS NULL');
        }

        // Exclude expired events
        conditions.push("(expires_at IS NULL OR datetime(expires_at) > datetime('now'))");

        params.push(limit);

        const rows = await db.all(
            `SELECT * FROM lobby_feed_events
             WHERE ${conditions.join(' AND ')}
             ORDER BY created_at DESC
             LIMIT ?`,
            ...params
        );

        const events: LobbyFeedEvent[] = rows.map((r: any) => ({
            ...r,
            metadata: JSON.parse(r.metadata || '{}'),
        }));

        return this.coalesceScoreEvents(events);
    }

    /**
     * Collapse 3+ score_posted events from the same player within 1 hour into a summary.
     * Preserves non-score events and score events that don't meet the threshold.
     */
    private static coalesceScoreEvents(events: LobbyFeedEvent[]): LobbyFeedEvent[] {
        const ONE_HOUR = 3600000;
        const result: LobbyFeedEvent[] = [];
        let i = 0;

        while (i < events.length) {
            const ev = events[i]!;

            // Only coalesce score_posted events
            if (ev.type !== 'score_posted' || !ev.player_id) {
                result.push(ev);
                i++;
                continue;
            }

            // Collect consecutive score_posted from same player within 1 hour of the first
            const cluster: LobbyFeedEvent[] = [ev];
            let j = i + 1;
            while (j < events.length) {
                const next = events[j]!;
                if (
                    next.type === 'score_posted' &&
                    next.player_id === ev.player_id &&
                    Math.abs(new Date(ev.created_at).getTime() - new Date(next.created_at).getTime()) < ONE_HOUR
                ) {
                    cluster.push(next);
                    j++;
                } else {
                    break;
                }
            }

            if (cluster.length >= 3) {
                // Collapse into summary event
                const first = cluster[0]!;
                const username = first.metadata?.username || 'A player';
                const games = [...new Set(cluster.map(e => e.game_name).filter(Boolean))];
                const gameList = games.length <= 2 ? games.join(' and ') : `${games.length} games`;
                result.push({
                    ...first,
                    title: `${username} submitted ${cluster.length} scores across ${gameList}`,
                    subtitle: null,
                    metadata: { ...first.metadata, coalescedCount: cluster.length, coalescedIds: cluster.map(e => e.id) },
                });
            } else {
                result.push(...cluster);
            }

            i = j;
        }

        return result;
    }

    /**
     * Check room feed settings for enabled event types.
     * Returns null if all types are enabled (no filtering).
     */
    static async getEnabledTypes(gameRoomId: string): Promise<string[] | null> {
        try {
            const { GameRoomSettingsService } = await import('./GameRoomSettingsService.js');
            const raw = await GameRoomSettingsService.get(gameRoomId, 'LOBBY_FEED_SETTINGS');
            if (!raw) return null;
            const settings = JSON.parse(raw);
            if (settings.enabledTypes && Array.isArray(settings.enabledTypes) && settings.enabledTypes.length > 0) {
                return settings.enabledTypes;
            }
            return null;
        } catch {
            return null;
        }
    }

    /**
     * Delete old feed events and expired events.
     */
    static async cleanup(retentionDays: number = 90): Promise<number> {
        const db = await getDatabase();
        const result = await db.run(
            `DELETE FROM lobby_feed_events
             WHERE created_at < datetime('now', ?)
                OR (expires_at IS NOT NULL AND datetime(expires_at) < datetime('now'))`,
            `-${retentionDays} days`
        );
        return result.changes || 0;
    }

    /**
     * Delete all feed events for a game room.
     */
    static async deleteByRoom(gameRoomId: string): Promise<void> {
        const db = await getDatabase();
        await db.run('DELETE FROM lobby_feed_events WHERE game_room_id = ?', gameRoomId);
    }
}
