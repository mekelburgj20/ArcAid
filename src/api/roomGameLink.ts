import type { Request, Response } from 'express';
import { AuditService } from '../services/AuditService.js';
import { RoomGameLinkService, RoomGameLinkError } from '../services/RoomGameLinkService.js';
import { logError } from '../utils/logger.js';

/**
 * C23.4.3 / C23.4.8: "Which game is this?" - say which catalogue game a room's
 * game is, or change a wrong link (`from` names the one it has). Rules in
 * `RoomGameLinkService`. The super admin's route names the room in the body;
 * the room admin's passes `roomId` from its own path, and the body's is ignored.
 */
export async function handleRoomGameLink(req: Request, res: Response, roomId?: string): Promise<void> {
    const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
    try {
        const game = {
            roomId: roomId ?? text(req.body?.roomId),
            tournamentId: roomId ? null : text(req.body?.tournamentId),
            name: text(req.body?.name) ?? '',
        };
        const from = text(req.body?.from);
        const globalGameId = text(req.body?.globalGameId);
        if (!globalGameId) {
            res.status(400).json({ error: 'Say which catalogue game it is' });
            return;
        }
        const { gameIds, ...result } = await RoomGameLinkService.link(game, from, globalGameId, req.user!.discordId ?? null);
        await AuditService.log({
            actor: req.user!.discordId || req.user!.username || req.user!.localAdminId || 'admin',
            action: 'catalogue.room_game_link',
            target_type: 'game_room',
            target_id: game.roomId ?? game.tournamentId ?? '',
            details: JSON.stringify({ ...game, from, gameIds, ...result }),
            ip_address: (req.ip || req.socket?.remoteAddress || 'unknown') as string,
            correlation_id: req.correlationId || '',
        });
        if (game.roomId) {
            try {
                const { emitLeaderboardUpdated } = await import('./websocket.js');
                for (const gameId of gameIds) emitLeaderboardUpdated(game.roomId, { gameId });
            } catch { /* socket optional */ }
        }
        res.json({ success: true, games: gameIds.length, ...result });
    } catch (error) {
        if (error instanceof RoomGameLinkError) {
            res.status(error.status).json({ error: error.message });
            return;
        }
        logError('API Error (room game link):', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
}
