import { getDatabase } from '../database/database.js';
import { logInfo } from '../utils/logger.js';
import {
    SUPER_ADMIN_EDIT, editedFields, type EditableField, type ReleasableField,
} from '../utils/catalogueEdits.js';
import { catalogueTypeLabel, isCatalogueType, modeForCatalogueType, type CatalogueType } from '../utils/catalogueType.js';
import { trimCatalogueName } from '../utils/catalogueUtils.js';
import { parsePlatformsList, parseTournamentRules, resolveSubmittablePlatforms, variantQualifies } from '../utils/platformRules.js';
import { CANONICAL_ENGINES, getEngineDisplay } from '../utils/scoreProvenance.js';
import { CatalogueArtService } from './CatalogueArtService.js';
import { CatalogueRecordService } from './CatalogueRecordService.js';
import { resolveProposalPlatforms } from './GameProposalService.js';
import { GlobalGameService, type GlobalGame, type GlobalGameInput } from './GlobalGameService.js';
import { RoomGameTagsService } from './RoomGameTagsService.js';

/**
 * C20.2.2: a super admin edits one catalogue game (Super Admin -> Global
 * Catalogue -> Edit): name, maker, year, type, platforms and picture.
 *
 * - **Only what changed is written**, stamped `super_admin` in `field_sources`:
 *   no import writes over it (`utils/catalogueEdits.ts`), until `release` gives
 *   the field back.
 * - **Nothing a player sent is touched.** Scores, ratings and My Tables rows
 *   keep the engine they were filed under.
 * - **Refused**: a type its own source rules out (a VPS game is pinball, an
 *   IGDB, RetroAchievements or MAME game is not), and a name, type, maker and
 *   year another game already has (the identity index, ADR 0004).
 * - **Asked first** (`CONFIRM`, with the reasons in plain words): a change that
 *   takes the game out of a tournament it is in now, or a platform away that
 *   scores or a live tournament use.
 */

export interface CatalogueEdit {
    name?: string | undefined;
    manufacturer?: string | null | undefined;
    year?: number | null | undefined;
    type?: CatalogueType | undefined;
    /** Engine ids or names; the whole list, not additions. */
    platforms?: string[] | undefined;
    /** Take the picture off; the game then shows none until somebody adds one. */
    remove_picture?: boolean | undefined;
    /** Fields the next import may write again. */
    release?: ReleasableField[] | undefined;
}

export interface EditedGame {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    type: string;
    platforms: string[];
}

export interface EditChange { field: EditableField; from: unknown; to: unknown }

export interface EditResult {
    game: EditedGame;
    /** What was written, for the audit log and the page's message. Empty = nothing differed. */
    changes: EditChange[];
    released: ReleasableField[];
}

export class CatalogueEditError extends Error {
    constructor(
        readonly status: number,
        readonly code: 'NOT_FOUND' | 'INVALID' | 'TYPE_FIXED' | 'TAKEN' | 'CONFIRM',
        message: string,
        readonly extra: Record<string, unknown> = {},
    ) {
        super(message);
    }
}

/** Sources that list only pinball, and only games that are not. */
const PINBALL_SOURCES: Record<string, string> = { vps: 'VPS', opdb: 'OPDB', wizard: 'the VPXS Wizard' };
const VIDEO_SOURCES: Record<string, string> = { igdb: 'IGDB', ra: 'RetroAchievements', mame: 'the arcade list (MAME)' };

const isPinball = (type: string): boolean => modeForCatalogueType(type) === 'pinball';
const A_TYPE: Record<CatalogueType, string> = { pinball: 'a pinball table', arcade: 'an arcade game', video_game: 'a video game' };
const aType = (type: string): string => isCatalogueType(type) ? A_TYPE[type] : `a ${type} game`;
const isConstraintError = (e: unknown): boolean => (e as { code?: string })?.code === 'SQLITE_CONSTRAINT';
const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every(x => b.includes(x));

/** "Daily Grind", "Daily Grind and TRON Night", "Daily Grind, TRON Night and 3 more". */
function listOf(items: string[], max = 3): string {
    const shown = items.slice(0, max);
    const rest = items.length - shown.length;
    if (rest > 0) return `${shown.join(', ')} and ${rest} more`;
    return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0] ?? '';
}

const makerYear = (g: { manufacturer: string | null; year: number | null }): string =>
    [g.manufacturer, g.year].filter(Boolean).join(' ') || 'maker and year unknown';

const toEdited = (g: GlobalGame): EditedGame => ({
    id: g.id, name: g.name, manufacturer: g.manufacturer ?? null, year: g.year ?? null, type: g.type,
    platforms: parsePlatformsList(g.platforms || '[]'),
});

export class CatalogueEditService {
    /**
     * Writes the fields that differ. `confirmed` goes on past the warnings a
     * first call answered with. A picture is looked at before anything is
     * written and dropped again when the write is refused.
     */
    static async save(id: string, edit: CatalogueEdit, opts: { confirmed?: boolean; picture?: Buffer | null } = {}): Promise<EditResult> {
        const game = await GlobalGameService.getById(id);
        if (!game) throw new CatalogueEditError(404, 'NOT_FOUND', 'Game not found');

        // A new picture takes the old one's place; there is nothing to take off first.
        if (opts.picture) edit = { ...edit, remove_picture: false };
        const before = toEdited(game);
        const { fields, changes, after } = this.diff(game, before, edit);
        if (opts.picture) changes.push({ field: 'artwork', from: game.local_image_path ?? game.image_url ?? null, to: 'uploaded' });

        const touched = new Set(changes.map(c => c.field));
        const kept = editedFields(game.field_sources);
        const released = [...new Set(edit.release ?? [])].filter(f => kept.has(f) && !touched.has(f));
        if (changes.length === 0 && released.length === 0) return { game: before, changes: [], released: [] };

        if (touched.has('type')) await this.assertTypeFits(game, after.type);
        if (['name', 'type', 'manufacturer', 'year'].some(f => touched.has(f as EditableField))) await this.assertNotTaken(game, after);
        if (!opts.confirmed && (touched.has('type') || touched.has('platforms'))) {
            const warnings = await this.warningsFor(game, before, after);
            if (warnings.length > 0) {
                throw new CatalogueEditError(409, 'CONFIRM', 'Check this before you save.', { warnings });
            }
        }

        // Last, so a refusal leaves no file behind. Throws when it is no picture.
        const stored = opts.picture ? await CatalogueArtService.save(opts.picture) : null;
        if (stored) fields.local_image_path = stored;
        try {
            const written = await GlobalGameService.update(id, fields, { source: SUPER_ADMIN_EDIT, release: released });
            if (!written) throw new CatalogueEditError(404, 'NOT_FOUND', 'Game not found');
        } catch (error) {
            await CatalogueArtService.discard(stored);
            if (isConstraintError(error)) await this.assertNotTaken(game, after, true);
            throw error;
        }
        if (stored || edit.remove_picture) await CatalogueArtService.discardIfUnused(game.local_image_path);
        logInfo(`Catalogue edit: "${before.name}" (${id}): ${[...touched, ...released.map(f => `${f} released`)].join(', ')}`);
        return { game: after, changes, released };
    }

    /** What the edit changes: the columns to write, the log of it, and the game as it will be. */
    private static diff(game: GlobalGame, before: EditedGame, edit: CatalogueEdit): {
        fields: Partial<GlobalGameInput>; changes: EditChange[]; after: EditedGame;
    } {
        const fields: Partial<GlobalGameInput> = {};
        const changes: EditChange[] = [];
        const after: EditedGame = { ...before };

        if (edit.name !== undefined) {
            const name = trimCatalogueName(edit.name);
            if (!name) throw new CatalogueEditError(400, 'INVALID', 'A game needs a name');
            if (name !== game.name) { fields.name = after.name = name; changes.push({ field: 'name', from: game.name, to: name }); }
        }
        if (edit.manufacturer !== undefined) {
            const maker = edit.manufacturer?.trim() || null;
            if (maker !== (before.manufacturer || null)) {
                fields.manufacturer = after.manufacturer = maker;
                changes.push({ field: 'manufacturer', from: before.manufacturer, to: maker });
            }
        }
        if (edit.year !== undefined && edit.year !== before.year) {
            fields.year = after.year = edit.year;
            changes.push({ field: 'year', from: before.year, to: edit.year });
        }
        if (edit.type !== undefined && edit.type !== game.type) {
            fields.type = after.type = edit.type;
            changes.push({ field: 'type', from: game.type, to: edit.type });
        }
        if (edit.platforms !== undefined) {
            const resolved = resolveProposalPlatforms(edit.platforms, isCatalogueType(after.type) ? after.type : 'pinball');
            if (!resolved.ok) throw new CatalogueEditError(400, 'INVALID', resolved.error);
            if (!sameList(resolved.platforms, before.platforms)) {
                if (resolved.platforms.length === 0) {
                    throw new CatalogueEditError(400, 'INVALID', 'Pick at least one platform. A game with none cannot take a score.');
                }
                fields.platforms = after.platforms = resolved.platforms;
                if (resolved.features.length > 0) {
                    fields.features = [...new Set([...parsePlatformsList(game.features || '[]'), ...resolved.features])];
                }
                changes.push({ field: 'platforms', from: before.platforms, to: resolved.platforms });
            }
        }
        if (edit.remove_picture && (game.local_image_path || game.wheel_image_path || game.image_url)) {
            fields.local_image_path = fields.wheel_image_path = fields.image_url = null;
            changes.push({ field: 'artwork', from: game.local_image_path ?? game.wheel_image_path ?? game.image_url, to: null });
        }
        return { fields, changes, after };
    }

    /**
     * A type on the other side of the pinball line is refused when a source
     * that lists only the one kind names this game: VPS is what a pinball game
     * IS (ADR 0053), and its next import would be filling in an arcade game.
     * Arcade and video game change freely; both play in the same tournaments.
     */
    private static async assertTypeFits(game: GlobalGame, type: string): Promise<void> {
        if (isPinball(game.type) === isPinball(type)) return;
        const wrong = isPinball(game.type) ? PINBALL_SOURCES : VIDEO_SOURCES;
        const held = new Set((await CatalogueRecordService.forGame(game.id)).map(r => r.source));
        if (game.vps_id) held.add('vps');
        if (game.opdb_id) held.add('opdb');
        if (game.igdb_id) held.add('igdb');
        if (game.ra_id) held.add('ra');
        const source = Object.keys(wrong).find(s => held.has(s));
        if (!source) return;
        throw new CatalogueEditError(409, 'TYPE_FIXED', isPinball(game.type)
            ? `"${game.name}" is on ${wrong[source]}, which lists only pinball tables, so it stays Pinball. If you mean ${aType(type)} of the same name, add that as its own game.`
            : `"${game.name}" comes from ${wrong[source]}, which lists no pinball tables, so it cannot be Pinball. If you mean a pinball table of the same name, that is its own game.`);
    }

    /** The identity index, asked first so the answer can name the other game. */
    private static async assertNotTaken(game: GlobalGame, after: EditedGame, force = false): Promise<void> {
        const db = await getDatabase();
        const other = await db.get<{ id: string; name: string; manufacturer: string | null; year: number | null; type: string; status: string }>(
            `SELECT id, name, manufacturer, year, type, status FROM global_games
              WHERE LOWER(name) = LOWER(?) AND type = ? AND LOWER(COALESCE(manufacturer, '')) = LOWER(?)
                AND COALESCE(year, 0) = ? AND COALESCE(vps_id, '') = ? AND id <> ?`,
            after.name, after.type, after.manufacturer ?? '', after.year ?? 0, game.vps_id ?? '', game.id,
        );
        if (!other && !force) return;
        const where = other?.status === 'pending' ? ' It is waiting for approval.' : other?.status === 'rejected' ? ' It was turned down.' : '';
        throw new CatalogueEditError(409, 'TAKEN', other
            ? `"${other.name}" (${catalogueTypeLabel(other.type)}, ${makerYear(other)}) is already in the catalogue with this name, type, maker and year.${where} If they are the same game, use Merge instead.`
            : 'Another game already has this name, type, maker and year. If they are the same game, use Merge instead.',
        other ? { other } : {});
    }

    /** What the new type and platforms do to games being played, in words the page shows as they are. */
    private static async warningsFor(game: GlobalGame, before: EditedGame, after: EditedGame): Promise<string[]> {
        const warnings: string[] = [];
        const db = await getDatabase();
        const features = parsePlatformsList(game.features || '[]');
        const removed = before.platforms.filter(p => !after.platforms.includes(p));
        const crossed = isPinball(before.type) !== isPinball(after.type);

        const live = await db.all<Array<{
            tournament_id: string; tournament: string; mode: string | null; platform_rules: string | null;
            room_id: string | null; room: string | null; status: string;
        }>>(
            `SELECT t.id AS tournament_id, t.name AS tournament, t.mode, t.platform_rules, t.game_room_id AS room_id,
                    r.name AS room, MIN(g.status) AS status
               FROM games g
               JOIN tournaments t ON t.id = g.tournament_id
               LEFT JOIN game_rooms r ON r.id = t.game_room_id
              WHERE g.status IN ('ACTIVE', 'QUEUED', 'SCHEDULED')
                AND (g.global_game_id = ? OR (g.global_game_id IS NULL AND LOWER(TRIM(g.name)) = LOWER(?)))
              GROUP BY t.id ORDER BY t.name`,
            game.id, game.name,
        );
        const out: string[] = [];
        const noScores = new Map<string, string[]>();
        for (const t of live) {
            const where = `"${t.tournament}"${t.room ? ` (${t.room})` : ''}`;
            const rules = parseTournamentRules(t.platform_rules, t.tournament_id);
            const tags = t.room_id ? await RoomGameTagsService.getTagsForGameName(t.room_id, game.name) : [];
            const fits = (g: EditedGame) => variantQualifies(
                { mode: g.type, platforms: g.platforms, features }, t.mode, rules, tags, { requireSubmittable: true });
            const was = fits(before);
            if (was && !fits(after)) out.push(where);
            // A platform the room added itself (a tag) still takes scores.
            const gone = resolveSubmittablePlatforms(before.platforms, rules).filter(p => removed.includes(p) && !tags.includes(p));
            if (was && gone.length > 0) noScores.set(where, gone);
        }
        if (out.length > 0) {
            warnings.push(`It is in ${listOf(out)} now and would no longer fit the rules there. It stays until that game ends, but nobody can pick it there again.`);
        }
        if (noScores.size > 0) {
            const names = listOf([...new Set([...noScores.values()].flat())].map(getEngineDisplay), 4);
            warnings.push(`Players in ${listOf([...noScores.keys()])} could no longer send a score on ${names}.`);
        }

        const counted = removed.length > 0
            ? await db.get<{ n: number }>(
                `SELECT COUNT(DISTINCT COALESCE(same_play_of, id)) AS n FROM score_history WHERE global_game_id = ? AND engine IN (${removed.map(() => '?').join(', ')})`,
                game.id, ...removed)
            : crossed
                ? await db.get<{ n: number }>(`SELECT COUNT(DISTINCT COALESCE(same_play_of, id)) AS n FROM score_history WHERE global_game_id = ?`, game.id)
                : undefined;
        const scores = counted?.n ?? 0;
        if (scores > 0) {
            const many = scores === 1 ? '1 score' : `${scores.toLocaleString('en-US')} scores`;
            warnings.push(removed.length > 0
                ? `${many} ${scores === 1 ? 'was' : 'were'} played on ${listOf(removed.map(getEngineDisplay), 4)}. ${scores === 1 ? 'It stays' : 'They stay'} as they are; a new one there is refused.`
                : `${many} ${scores === 1 ? 'was' : 'were'} sent while it was ${aType(before.type)}. ${scores === 1 ? 'It stays on this game, on the platform it was' : 'They stay on this game, on the platforms they were'} played on.`);
        }
        if (crossed && after.platforms.length > 0
            && !after.platforms.some(p => (CANONICAL_ENGINES[p]?.category === 'video') !== isPinball(after.type))) {
            warnings.push(`It would be ${aType(after.type)} that is only on ${listOf(after.platforms.map(getEngineDisplay), 4)}. Check its platforms too.`);
        }
        return warnings;
    }
}
