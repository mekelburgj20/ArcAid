/**
 * W132.8 (docs/cabinet-frames-plan.md "The launcher menu") - which board the
 * AtGames launcher shows on the backglass while the Witness tile is
 * highlighted (owner 2026-11-29: "last tournament played").
 *
 * For the device's CURRENT player (`WitnessPlaySessionService.playingAs`, as
 * the cabinet screens): of the cards open to this device for that player
 * (`openGamesForDevice`, the ingest's own filters), the one this device last
 * landed a score of theirs on (`witness_evidence`, outcome `ingested`). Its top
 * MENU_BOARD_ROWS from `LeaderboardService.getForGame`, names through
 * `boardName` (never an id), the player's own row marked YOU, every other row
 * carrying the table. Nothing (an empty list) when the device is unknown, no
 * one is playing, or none of their last landings is on a card still open:
 * never a stale or closed board. Reads only.
 */
import { getDatabase } from '../database/database.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { MENU_BOARD_ROWS, type MenuBoardRow } from '../utils/cabinetMenuBoard.js';
import type { WitnessDeviceType } from './WitnessService.js';

export class CabinetMenuBoardService {
    static async forDevice(deviceId: string, opts: { nowSec?: number } = {}): Promise<MenuBoardRow[]> {
        const db = await getDatabase();
        const device = await db.get<{ device_type: string | null; revoked_at: string | null }>(
            'SELECT device_type, revoked_at FROM witness_devices WHERE atgames_unique_id = ?', deviceId,
        );
        if (!device || device.revoked_at) return [];
        const deviceType: WitnessDeviceType = device.device_type === 'desktop' ? 'desktop' : 'atgames';
        const nowSec = Math.floor(opts.nowSec ?? Date.now() / 1000);

        const { WitnessPlaySessionService } = await import('./WitnessPlaySessionService.js');
        const playing = await WitnessPlaySessionService.playingAs(deviceId);
        if (!playing) return [];
        const playerId = await IdentityLinkService.resolveCanonical(playing.userId);

        const { WitnessService } = await import('./WitnessService.js');
        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const target = await WitnessService.getDeviceTarget(deviceId, playerId);
        const open = await VpxScoreIngestService.openGamesForDevice({ canonicalUserId: playerId, target, deviceType, nowTs: nowSec });
        if (open.length === 0) return [];

        const ids = [...new Set(open.map(g => g.gameId))];
        const last = await db.get<{ game_id: string }>(
            `SELECT e.game_id
               FROM witness_evidence e
              WHERE e.device_id = ? AND e.canonical_user_id = ? AND e.outcome = 'ingested'
                AND e.game_id IN (${ids.map(() => '?').join(',')})
              ORDER BY e.created_at DESC, e.id DESC
              LIMIT 1`,
            deviceId, playerId, ...ids,
        );
        const game = last ? open.find(g => g.gameId === last.game_id) : undefined;
        if (!game) return [];

        const { LeaderboardService } = await import('./LeaderboardService.js');
        const { boardName, shout } = await import('./CabinetFrameService.js');
        const board = await LeaderboardService.getForGame(game.gameId);
        const table = shout(game.gameName);
        return board.slice(0, MENU_BOARD_ROWS).map(r => {
            const mine = r.submitted_by_user_id === playerId || r.discord_user_id === playerId;
            return { name: boardName(r.display_name, r.iscored_username), score: Number(r.score), accountName: mine ? 'YOU' : table };
        });
    }
}
