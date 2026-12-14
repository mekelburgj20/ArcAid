import { getDatabase } from '../database/database.js';
import { v4 as uuidv4 } from 'uuid';
import { logError, logInfo, logWarn } from '../utils/logger.js';
import { catalogueLinkFor } from '../services/CatalogueEntryResolver.js';
import { IScoredSessionRegistry } from './IScoredSessionRegistry.js';
import { createIScoredGame } from './iscoredGameCreate.js';
import { getIScoredCredsForRoom } from '../utils/iscoredCreds.js';
import { MANUAL_SOURCE } from '../utils/catalogueSource.js';
import { isCatalogueType } from '../utils/catalogueType.js';
import { settleRoomRatings } from '../utils/ratingTarget.js';

/**
 * Result of a pin-to-scoreboard operation. iScored mirroring is best-effort —
 * a failure there leaves the local row in place so the admin can retry rather
 * than losing the pin. Callers surface `iscoredStatus` to the UI.
 */
export interface PinGameResult {
    gameId: string;
    name: string;
    iscoredStatus: 'created' | 'failed' | 'skipped';
    iscoredId: string | null;
}

export interface PinGameOptions {
    roomId: string;
    gameName: string;
    /**
     * C20.2.1: WHICH game of that name, when the page knows it. Pinball
     * "Galaga" and arcade "Galaga" share a name; without this the pin follows
     * `catalogueLinkFor`, which links a shared name to nothing unless the room's
     * game list settles it. Ignored unless it is an approved row of that very name.
     */
    globalGameId?: string | null;
    /**
     * When true and the room has usable iScored creds, also create the game on
     * iScored and store the returned `iscored_id`. False leaves the pin local-
     * only. Default false (caller should be explicit).
     */
    createOnIScored?: boolean;
    /**
     * Additional iScored tags to apply after creation. Pinned games typically
     * want something like `['MG']` (manual/library games), but callers can
     * pass whatever their taxonomy expects.
     */
    iScoredTags?: string[];
}

/**
 * Creates a standalone (non-tournament) game row for the given room, optionally
 * mirrored to iScored. Used by the pin-to-scoreboard endpoint.
 *
 * Data-model invariants:
 *   - `tournament_id` is NULL — pinned games live outside tournament state.
 *   - `game_room_id` is authoritative for pinned rows (v2.4.0 column; for
 *     tournament games it's the denormalized tournament.game_room_id).
 *   - `global_game_id` is the game the page named, else the one chain
 *     (`catalogueLinkFor`): a name several games share stays unlinked. A name no
 *     game has is created (`GlobalGameService.upsert`).
 *
 * Per-game style overlays are pulled from `game_room_game_library` at insert
 * time. Custom platforms / display-name overlays were dropped in step 2c.
 *
 * iScored mirroring:
 *   - creds resolved via `getIScoredCredsForRoom` (per-room → env fallback).
 *   - When creds absent or `createOnIScored=false`, status=`skipped`.
 *   - When creds present but the client throws, status=`failed` and the local
 *     row is KEPT — the admin can retry via the UI without losing the pin.
 */
export async function pinGameToScoreboard(opts: PinGameOptions): Promise<PinGameResult> {
    const db = await getDatabase();
    const gameId = uuidv4();
    const nowIso = new Date().toISOString();

    // --- 1) Resolve global_game_id + enrich from catalogue / room library ---
    const { GlobalGameService } = await import('../services/GlobalGameService.js');

    // Read catalogue entry — drives type/display defaults. The room's per-game
    // style overlay (game_room_game_library) survives until 2e drops the table.
    const chosen = opts.globalGameId
        ? await db.get<{ id: string }>(
            `SELECT id FROM global_games WHERE id = ? AND status = 'approved' AND LOWER(name) = LOWER(?)`,
            opts.globalGameId, opts.gameName,
        )
        : undefined;
    const link = chosen ?? await catalogueLinkFor({ name: opts.gameName, roomId: opts.roomId }, db);
    if (link === 'tie') logWarn(`Pin: "${opts.gameName}" is not linked: more than one catalogue game has that name (C23.4).`);
    const catEntry = link && link !== 'tie'
        ? await db.get(
            `SELECT id, type, display_name AS lib_display_name, external_url AS lib_external_url
             FROM global_games WHERE id = ?`,
            link.id,
        )
        : undefined;
    const styleOverlay = await db.get(
        `SELECT catalogue_style_id, logo_style_id, bg_style_id, style_header_disabled,
                bg_zoom, bg_pos_x, bg_pos_y
         FROM game_room_game_library
         WHERE game_name = ? COLLATE NOCASE AND game_room_id = ?`,
        opts.gameName, opts.roomId,
    );
    const libEntry = catEntry && styleOverlay ? { ...catEntry, ...styleOverlay } : (catEntry || styleOverlay);

    let globalGameId: string | null = catEntry?.id ?? null;
    if (!link) {
        // No approved row holds the name, but a room's waiting proposal may: its
        // own type lands the upsert on that row instead of minting a second,
        // pinball one beside it (C20.1).
        const held = await db.all<Array<{ type: string }>>(
            'SELECT DISTINCT type FROM global_games WHERE LOWER(name) = LOWER(TRIM(?))', opts.gameName,
        );
        const type = held.length === 1 && isCatalogueType(held[0]!.type) ? held[0]!.type : 'pinball';
        const { id } = await GlobalGameService.upsert({
            name: opts.gameName,
            type,
            status: 'approved',
            // C23.2: a pin of a name the catalogue lacked is a person's row.
            imported_from: MANUAL_SOURCE,
        });
        globalGameId = id;
    }

    // --- 2) Insert games row (tournament_id NULL, game_room_id set) ---
    const displayName = libEntry?.lib_display_name ?? null;
    const externalUrl = libEntry?.lib_external_url ?? null;
    const styleId: string | null = null;

    await db.run(
        `INSERT INTO games (
            id, tournament_id, game_room_id, name, global_game_id, status, start_date, created_at,
            style_id, catalogue_style_id, logo_style_id, bg_style_id, style_header_disabled,
            bg_zoom, bg_pos_x, bg_pos_y,
            display_name, external_url
         ) VALUES (?, NULL, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        gameId, opts.roomId, opts.gameName, globalGameId, nowIso, nowIso,
        styleId,
        libEntry?.catalogue_style_id ?? null,
        libEntry?.logo_style_id ?? null,
        libEntry?.bg_style_id ?? null,
        libEntry?.style_header_disabled ?? 0,
        // v2.115.0: background framing follows the library default onto the pin.
        libEntry?.bg_zoom ?? null,
        libEntry?.bg_pos_x ?? null,
        libEntry?.bg_pos_y ?? null,
        displayName,
        externalUrl,
    );

    // C23.4.2: what the room had rated under this name before it had a link.
    await settleRoomRatings(db, { roomId: opts.roomId, gameName: opts.gameName })
        .catch(err => logWarn(`Pin: moving the ratings of "${opts.gameName}" failed (they move when next read):`, err));

    logInfo(`Pinned "${opts.gameName}" as game ${gameId} in room ${opts.roomId}`);

    // --- 3) Optional iScored mirroring ---
    if (!opts.createOnIScored) {
        return { gameId, name: opts.gameName, iscoredStatus: 'skipped', iscoredId: null };
    }

    const creds = await getIScoredCredsForRoom(opts.roomId);
    if (!creds) {
        logWarn(`Pin: createOnIScored requested but no creds available for room ${opts.roomId}`);
        return { gameId, name: opts.gameName, iscoredStatus: 'skipped', iscoredId: null };
    }

    try {
        const iscoredId = await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
            const id = await createIScoredGame(client, {
                roomId: opts.roomId, name: opts.gameName, styleId: styleId ?? undefined,
                tag: opts.iScoredTags?.join(','), gameId,
            });
            if (opts.iScoredTags && opts.iScoredTags.length > 0) {
                try { await client.setGameTags(id, opts.iScoredTags.join(',')); } catch (tagErr) {
                    logWarn(`Pin: tag set failed for ${id} — pin kept, tags skipped`, tagErr);
                }
            }
            try { await client.setGameStatus(id, { locked: false, hidden: false }); } catch { /* non-fatal */ }
            return id;
        });
        await db.run('UPDATE games SET iscored_id = ? WHERE id = ?', iscoredId, gameId);
        logInfo(`Pin: iScored game created (${iscoredId}) for local game ${gameId}`);
        return { gameId, name: opts.gameName, iscoredStatus: 'created', iscoredId };
    } catch (err) {
        logError(`Pin: iScored mirroring failed for "${opts.gameName}" — local row kept`, err);
        return { gameId, name: opts.gameName, iscoredStatus: 'failed', iscoredId: null };
    }
}

/**
 * Removes a pinned game. The local row is always deleted; iScored deletion is
 * opt-in via `deleteOnIScored`. Before deleting, submission-bearing tables are
 * unlinked (`game_id = NULL`) so score history survives the removal.
 */
export async function unpinGameFromScoreboard(opts: {
    roomId: string;
    gameId: string;
    deleteOnIScored?: boolean;
}): Promise<{ deleted: boolean; iscoredStatus: 'deleted' | 'failed' | 'skipped' }> {
    const db = await getDatabase();

    const row = await db.get(
        `SELECT id, tournament_id, game_room_id, name, iscored_id
         FROM games
         WHERE id = ? AND game_room_id = ? AND tournament_id IS NULL`,
        opts.gameId, opts.roomId,
    );
    if (!row) return { deleted: false, iscoredStatus: 'skipped' };

    let iscoredStatus: 'deleted' | 'failed' | 'skipped' = 'skipped';
    if (opts.deleteOnIScored && row.iscored_id) {
        // Per-room delete kill-switch (ISCORED_ALLOW_DELETE=false). Checked
        // before creds/session so a refusal never logs in to iScored. The local
        // unpin still proceeds below; only the remote delete is skipped.
        const { iscoredDeletesAllowed, iscoredEntryInUse } = await import('../utils/iscoredCreds.js');
        const deletesAllowed = await iscoredDeletesAllowed(opts.roomId);
        const inUse = await iscoredEntryInUse(row.iscored_id, opts.gameId);
        const creds = deletesAllowed && !inUse ? await getIScoredCredsForRoom(opts.roomId) : null;
        if (!deletesAllowed) {
            logWarn(`Unpin: iScored deletes disabled for room ${opts.roomId} — "${row.name}" (${row.iscored_id}) stays on iScored; local pin removed anyway.`);
        } else if (inUse) {
            logInfo(`Unpin: "${row.name}" (${row.iscored_id}) stays on iScored, another live or queued game uses it; local pin removed.`);
        } else if (creds) {
            try {
                const deleted = await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                    // Rollback safety net (v2.117.0) — snapshot the iScored room
                    // before an unpin deletes the entity there. Never throws.
                    const { IScoredSnapshotService } = await import('../services/IScoredSnapshotService.js');
                    await IScoredSnapshotService.captureBeforeMutation(client, creds, 'unpin', [opts.roomId]);
                    return await client.deleteGame(row.iscored_id, row.name);
                });
                if (deleted) {
                    iscoredStatus = 'deleted';
                } else {
                    logWarn(`Unpin: iScored delete skipped for ${row.iscored_id} (not in dropdown). Local row will still be removed.`);
                    iscoredStatus = 'failed';
                }
            } catch (err) {
                logError(`Unpin: iScored delete failed for ${row.iscored_id}`, err);
                iscoredStatus = 'failed';
            }
        }
    }

    // Preserve score history: unlink FK to games.id before deleting the row.
    await db.run('UPDATE submissions SET game_id = NULL WHERE game_id = ?', opts.gameId);
    await db.run('UPDATE score_history SET game_id = NULL WHERE game_id = ?', opts.gameId);
    await db.run('UPDATE global_scores SET origin_game_id = NULL WHERE origin_game_id = ?', opts.gameId);
    await db.run('DELETE FROM games WHERE id = ?', opts.gameId);

    logInfo(`Unpinned game ${opts.gameId} ("${row.name}") from room ${opts.roomId} (iScored: ${iscoredStatus})`);
    return { deleted: true, iscoredStatus };
}
