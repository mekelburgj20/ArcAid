import { getDatabase } from '../database/database.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { containsBlockedTerm } from '../utils/contentBlocklist.js';
import { MANUAL_SOURCE } from '../utils/catalogueSource.js';
import { CATALOGUE_TYPES, modeForCatalogueType, type CatalogueType } from '../utils/catalogueType.js';
import { normalizeGameName, trimCatalogueName } from '../utils/catalogueUtils.js';
import { RA_CONSOLE_ENGINE_MAP, raCatalogueType } from '../utils/scoreProvenance.js';
import { NO_TITLE_MATCH, rankTitle, titleContainsSql, titleKey, titleLikes, titleTokens } from '../utils/titleMatch.js';
import { ARCADE_LIST_SOURCE, ArcadeListService, type ArcadeGame } from './ArcadeListService.js';
import { CatalogueArtService, imageExtension, NotAnImageError } from './CatalogueArtService.js';
import { CatalogueRecordService } from './CatalogueRecordService.js';
import { GameProposalService, insertTypedGame, resolveProposalPlatforms, type ProposalMatch } from './GameProposalService.js';
import { GlobalGameService, type GlobalGame } from './GlobalGameService.js';
import { IGDBGameNotFoundError, IGDBImportService } from './IGDBImportService.js';
import { RAApiClient } from './RAApiClient.js';
import { RAGameNotFoundError, RAImportService, RAUnsupportedConsoleError } from './RAImportService.js';
import { RAMasterListService } from './RAMasterListService.js';

/**
 * Add a game (C20.2.1): a room admin types a title once, sees where it exists
 * and picks it; a video or arcade game is then usable in the room at once.
 *
 * - **Search** asks four places (`ADD_GAME_GROUPS`), each on its own: one that
 *   is not set up, slow or failing says so in its own group and never holds up
 *   or empties the others.
 * - **A pick from a source** (`addFromSource`) needs no review: the source's
 *   own id is the game's identity, filed in `catalogue_records`, so the same
 *   pick from another room lands on the same game.
 * - **By hand** (`addByHand`), the last resort: usable at once, and listed in
 *   the super admin's review queue (`provisional_since`, ADR 0053's idea).
 *
 * PINBALL is not added here. Its identity is the VPS game (ADR 0053), so a
 * missing table stays a proposal that waits (`GameProposalService`).
 */

export const ADD_GAME_GROUPS = ['catalogue', 'arcade', 'ra', 'igdb'] as const;
export type AddGameGroup = typeof ADD_GAME_GROUPS[number];

/** Games one room may add by hand in 24 hours. A pick from a source is not counted. */
export const HAND_ADDED_PER_DAY = 10;

/** How long one group may take before the page is told it did not answer. */
const GROUP_TIMEOUT_MS = 8_000;
const GROUP_LIMIT = 12;

/** A game already in the catalogue, as the search and the add answer it. */
export interface CatalogueGameCard {
    id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    type: string;
    platforms: string[];
    /** `approved` is usable; `pending` waits for approval. */
    status: string;
    /** Usable, added by hand, and not checked by an Arcaid admin yet. */
    in_review: boolean;
    image_url: string | null;
    local_image_path: string | null;
    wheel_image_path: string | null;
}

/** The game in the catalogue a result matches. `sure` false: the same name, and nothing that settles it. */
export interface CatalogueMatch {
    game: CatalogueGameCard;
    sure: boolean;
}

export interface SourceResult {
    /** What `addFromSource` takes: a MAME parent set, an RA game id, an IGDB id. */
    key: string;
    title: string;
    type: 'arcade' | 'video_game';
    maker: string | null;
    year: number | null;
    platforms: string[];
    image_url: string | null;
    /** The arcade list only: the game's first name, when the matched one is another. */
    known_as?: string | null;
    /** The arcade list only: RetroAchievements has a picture for this title. */
    ra_picture?: { key: string; image_url: string } | null;
    match: CatalogueMatch | null;
}

export interface SearchGroup {
    source: AddGameGroup;
    /** `off` not set up here; `building` its list is still loading; `error` it did not answer. */
    state: 'ok' | 'off' | 'building' | 'error';
    /** A plain sentence for the page when `state` is not `ok`. */
    message: string | null;
    games: CatalogueGameCard[];
    results: SourceResult[];
}

export class AddGameError extends Error {
    constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
        super(message);
    }
}

export interface AddOutcome {
    /** `added` new in the catalogue; `existing` it was there; `released` it was waiting and is usable now. */
    outcome: 'added' | 'existing' | 'released';
    game: CatalogueGameCard;
    /** What became of the picture sent along; null when none was. */
    picture: 'used' | 'kept_existing' | null;
}

const isPinball = (type: string): boolean => modeForCatalogueType(type) === 'pinball';

const parseList = (json: string | null | undefined): string[] => {
    try {
        const v: unknown = JSON.parse(json || '[]');
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
        return [];
    }
};

export function toGameCard(g: GlobalGame): CatalogueGameCard {
    return {
        id: g.id, name: g.name, manufacturer: g.manufacturer ?? null, year: g.year ?? null, type: g.type,
        platforms: parseList(g.platforms), status: g.status, in_review: !!g.provisional_since,
        image_url: g.image_url ?? null, local_image_path: g.local_image_path ?? null, wheel_image_path: g.wheel_image_path ?? null,
    };
}

const MAKER_NOISE = new Set([
    'corporation', 'corp', 'company', 'co', 'ltd', 'inc', 'of', 'america', 'the', 'and', 'games', 'game',
    'electronics', 'entertainment', 'interactive', 'manufacturing', 'mfg', 'japan', 'usa', 'license', 'licence',
]);

/** Two maker names that share a telling word: "Atari Games" and "Atari", "Midway / General Computer" and "Bally Midway". */
export function makersAgree(a: string | null | undefined, others: Array<string | null | undefined>): boolean {
    const words = (s: string | null | undefined) => titleTokens(s ?? '').filter(w => !MAKER_NOISE.has(w));
    const mine = new Set(words(a));
    return others.some(o => words(o).some(w => mine.has(w)));
}

/** Rejects after `ms`, so one slow group cannot keep its own request open. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const isConstraintError = (e: unknown): boolean => (e as { code?: string })?.code === 'SQLITE_CONSTRAINT';

const GROUP_LABEL: Record<AddGameGroup, string> = {
    catalogue: 'The Arcaid library', arcade: 'The arcade list', ra: 'RetroAchievements', igdb: 'IGDB',
};

export class AddGameService {
    // --- Search -------------------------------------------------------------

    /** One place's answer. Never throws: a failure is the group's own state. */
    static async searchGroup(source: AddGameGroup, query: string, timeoutMs = GROUP_TIMEOUT_MS): Promise<SearchGroup> {
        const group = (state: SearchGroup['state'], message: string | null = null): SearchGroup =>
            ({ source, state, message, games: [], results: [] });
        const q = (query ?? '').trim().slice(0, 200);
        if (titleKey(q).length === 0) return group('ok');
        try {
            switch (source) {
                case 'catalogue':
                    return { ...group('ok'), games: await within(timeoutMs, this.searchCatalogue(q)) };
                case 'arcade':
                    return { ...group('ok'), results: await within(timeoutMs, this.searchArcade(q)) };
                case 'ra': {
                    if (!RAApiClient.isConfigured()) return group('off', 'RetroAchievements is not set up on this server.');
                    const list = await within(timeoutMs, RAMasterListService.ensureFresh());
                    if (list.total === 0) {
                        return list.syncing
                            ? group('building', 'The RetroAchievements list is still loading. Search again in a few minutes.')
                            : group('error', 'The RetroAchievements list is empty. An Arcaid admin has to load it.');
                    }
                    return { ...group('ok'), results: await within(timeoutMs, this.searchRa(q)) };
                }
                case 'igdb':
                    if (!IGDBImportService.isConfigured()) return group('off', 'IGDB is not set up on this server.');
                    return { ...group('ok'), results: await within(timeoutMs, this.searchIgdb(q)) };
            }
        } catch (error) {
            logWarn(`Add a game: the ${source} search failed:`, error);
            return group('error', `${GROUP_LABEL[source]} did not answer. Search again, or use one of the other lists.`);
        }
    }

    /** Every place at once, each with its own outcome. */
    static async search(query: string, timeoutMs = GROUP_TIMEOUT_MS): Promise<SearchGroup[]> {
        return Promise.all(ADD_GAME_GROUPS.map(s => this.searchGroup(s, query, timeoutMs)));
    }

    /**
     * The catalogue's own games of any type, approved or waiting, closest name
     * first. Games that share a name are separate results: pinball "Galaga"
     * and arcade "Galaga" are two games.
     */
    private static async searchCatalogue(q: string): Promise<CatalogueGameCard[]> {
        const db = await getDatabase();
        const tokens = titleTokens(q);
        const likes = titleLikes(q);
        const rows = await db.all<GlobalGame[]>(
            `SELECT * FROM global_games
              WHERE status IN ('approved', 'pending')
                AND (${titleContainsSql('name')} OR normalized_name = ?
                     OR ${titleContainsSql("COALESCE(dedup_aliases, '')")})
              ORDER BY LENGTH(name) LIMIT 300`,
            ...likes, normalizeGameName(q), ...likes,
        );
        return rows
            .map(g => ({
                g,
                rank: Math.min(...[g.name, ...parseList((g as { dedup_aliases?: string | null }).dedup_aliases)]
                    .map(n => rankTitle(titleTokens(n), tokens))),
            }))
            .filter(r => r.rank < NO_TITLE_MATCH)
            .sort((a, b) => a.rank - b.rank
                || Number(a.g.status !== 'approved') - Number(b.g.status !== 'approved')
                || a.g.name.localeCompare(b.g.name) || (a.g.year ?? 9999) - (b.g.year ?? 9999))
            .slice(0, GROUP_LIMIT)
            .map(r => toGameCard(r.g));
    }

    private static async searchArcade(q: string): Promise<SourceResult[]> {
        const out: SourceResult[] = [];
        for (const hit of ArcadeListService.search(q, GROUP_LIMIT)) {
            const found = await this.arcadeGameInCatalogue(hit, hit.title);
            const hasPicture = !!(found?.game.local_image_path || found?.game.image_url || found?.game.wheel_image_path);
            out.push({
                key: hit.set, title: hit.title, type: 'arcade', maker: hit.maker, year: hit.year, platforms: ['arcade'],
                image_url: null,
                known_as: hit.titles[0] !== hit.title ? hit.titles[0]! : null,
                ra_picture: hasPicture ? null : await this.raPictureFor(hit.title),
                match: found ? { game: toGameCard(found.game), sure: found.sure } : null,
            });
        }
        return out;
    }

    private static async searchRa(q: string): Promise<SourceResult[]> {
        const out: SourceResult[] = [];
        for (const r of await RAMasterListService.search(q, GROUP_LIMIT)) {
            const engine = RA_CONSOLE_ENGINE_MAP[r.consoleId];
            const kind = raCatalogueType(r.consoleId);
            if (!engine || !kind) continue;
            const type = kind.type === 'arcade' ? 'arcade' as const : 'video_game' as const;
            let match: CatalogueMatch | null = null;
            if (r.globalGameId) {
                const game = await GlobalGameService.getById(r.globalGameId);
                if (game && game.status !== 'rejected') match = { game: toGameCard(game), sure: true };
            }
            match ??= await this.matchByName({ name: r.title, type });
            out.push({
                key: String(r.raGameId), title: r.title, type, maker: null, year: null, platforms: [engine],
                image_url: r.iconUrl, match,
            });
        }
        return out;
    }

    private static async searchIgdb(q: string): Promise<SourceResult[]> {
        const out: SourceResult[] = [];
        for (const r of await IGDBImportService.searchByTitle(q, GROUP_LIMIT)) {
            const held = await GlobalGameService.findByExternalId('igdb', r.igdbId);
            const match = held
                ? (held.status === 'rejected' ? null : { game: toGameCard(held), sure: true })
                : await this.matchByName({ name: r.name, type: r.type, year: r.year });
            out.push({
                key: String(r.igdbId), title: r.name, type: r.type, maker: r.maker, year: r.year,
                platforms: r.platforms, image_url: r.coverUrl, match,
            });
        }
        return out;
    }

    /**
     * The game the repo's own match rules put this name on (the walk an import
     * takes). Sure only when the year says so too; a bare name may be another
     * game, so the page offers it beside the result instead of in its place.
     */
    private static async matchByName(input: { name: string; type: string; year?: number | null }): Promise<CatalogueMatch | null> {
        const { exact } = await GlobalGameService.findCandidates(input);
        if (!exact || exact.status === 'rejected') return null;
        return { game: toGameCard(exact), sure: input.year != null && exact.year === input.year };
    }

    // --- The arcade list ----------------------------------------------------

    /**
     * The catalogue row an arcade list game already is: by its `mame` record,
     * else an arcade row under one of its names with the maker (any licensee's,
     * "Midway" for Pac-Man) and year not disagreeing. A row that holds another
     * MAME parent is another game. A name only its clones use must also agree
     * on maker or year: Puck Man has bootlegs called "Titan" and "Barracuda".
     */
    private static async arcadeGameInCatalogue(entry: ArcadeGame, title: string): Promise<{ game: GlobalGame; sure: boolean } | null> {
        const recorded = await CatalogueRecordService.gameForKeys([{ source: ARCADE_LIST_SOURCE, key: entry.set }]);
        if (recorded) {
            const game = await GlobalGameService.getById(recorded);
            if (game) return game.status === 'rejected' ? null : { game, sure: true };
        }
        const db = await getDatabase();
        const names = [...new Set(entry.titles.map(normalizeGameName).filter(Boolean))];
        if (names.length === 0) return null;
        const rows = await db.all<GlobalGame[]>(
            `SELECT * FROM global_games g
              WHERE g.type = 'arcade' AND g.status <> 'rejected' AND g.normalized_name IN (${names.map(() => '?').join(', ')})
                AND NOT EXISTS (SELECT 1 FROM catalogue_records r
                                 WHERE r.global_game_id = g.id AND r.source = ? AND r.source_key <> ?)`,
            ...names, ARCADE_LIST_SOURCE, entry.set,
        );
        const main = new Set([normalizeGameName(title), normalizeGameName(entry.titles[0]!)]);
        const fits = rows.flatMap(game => {
            const maker = (game.manufacturer ?? '').trim();
            const makerKnown = maker !== '' && entry.maker !== null;
            const yearKnown = game.year != null && entry.year !== null;
            if (makerKnown && !makersAgree(maker, [entry.maker, ...entry.otherMakers])) return [];
            if (yearKnown && Math.abs(game.year! - entry.year!) > 1) return [];
            const sure = makerKnown || yearKnown;
            if (!sure && !main.has(normalizeGameName(game.name))) return [];
            return [{ game, sure }];
        });
        fits.sort((a, b) => Number(b.sure) - Number(a.sure)
            || Number(a.game.status !== 'approved') - Number(b.game.status !== 'approved')
            || (a.game.created_at ?? '').localeCompare(b.game.created_at ?? ''));
        return fits[0] ?? null;
    }

    /** RetroAchievements' picture of this very title, from the local list; its arcade set first. */
    private static async raPictureFor(title: string): Promise<{ key: string; image_url: string } | null> {
        const key = titleKey(title);
        const same = (await RAMasterListService.search(title, 25)).filter(r => r.iconUrl && titleKey(r.title) === key);
        const best = same.find(r => RA_CONSOLE_ENGINE_MAP[r.consoleId] === 'arcade') ?? same[0];
        return best ? { key: String(best.raGameId), image_url: best.iconUrl! } : null;
    }

    private static async addArcade(set: string, wantedTitle: string | null): Promise<{ id: string; action: string }> {
        const entry = ArcadeListService.get(set);
        if (!entry) throw new AddGameError(404, 'NOT_FOUND', 'That game is not on the arcade list. Search again.');
        const title = ArcadeListService.titleOf(entry, wantedTitle);
        const place = async () => {
            const held = await this.arcadeGameInCatalogue(entry, title);
            if (held) {
                // File the record first: the upsert below then lands on this row
                // by it (step 0), whatever the name walk would have said.
                await CatalogueRecordService.place(await getDatabase(), { source: ARCADE_LIST_SOURCE, key: set }, held.game.id, 'name',
                    { labels: { name: entry.titles[0]!, manufacturer: entry.maker, year: entry.year } });
            }
            return GlobalGameService.upsert({
                name: title,
                manufacturer: entry.maker,
                year: entry.year,
                type: 'arcade',
                subtype: 'arcade',
                platforms: ['arcade'],
                source_record: { source: ARCADE_LIST_SOURCE, key: set },
                record_is_identity: true,
                // A row another source made keeps its own maker, year and picture.
                fill_only: true,
                imported_from: ARCADE_LIST_SOURCE,
                status: 'approved',
            });
        };
        try {
            return await place();
        } catch (error) {
            // The identity index: another room picked the same game this instant.
            if (!isConstraintError(error)) throw error;
        }
        try {
            return await place();
        } catch (error) {
            if (!isConstraintError(error)) throw error;
            // Still taken: a different MAME game holds this name, maker and year.
            throw new AddGameError(409, 'MATCH',
                `Arcaid already has another arcade game called "${title}" by this maker from this year. Search again and pick it.`);
        }
    }

    // --- Adding -------------------------------------------------------------

    /**
     * Adds (or finds) the picked game and leaves it usable. The same pick from
     * two rooms is one game: each source's id is its record.
     */
    static async addFromSource(input: {
        source: AddGameGroup;
        key: string;
        title?: string | null;
        roomId: string;
        actor: string | null;
        /** A super admin is not counted against the room's daily limit. */
        unlimited?: boolean;
        /**
         * `arcade` only, that list having no pictures: one uploaded with the
         * pick, or RetroAchievements' own. Ignored for the other sources, so a
         * room cannot put a picture on any game in the shared catalogue.
         */
        picture?: Buffer | null;
        raPictureKey?: string | null;
    }): Promise<AddOutcome> {
        // Looked at before anything is written: a bad file must not leave the game half added.
        if (input.picture && !imageExtension(input.picture)) throw new NotAnImageError();
        let id: string;
        let inserted = false;
        switch (input.source) {
            case 'catalogue':
                id = input.key;
                break;
            case 'arcade': {
                const r = await this.addArcade(input.key, input.title ?? null);
                id = r.id;
                inserted = r.action === 'inserted';
                break;
            }
            case 'ra': {
                if (!RAApiClient.isConfigured()) throw new AddGameError(400, 'NOT_SET_UP', 'RetroAchievements is not set up on this server.');
                const raGameId = this.numericKey(input.key);
                try {
                    const r = await RAImportService.importGame(raGameId, { importedBy: input.actor });
                    id = r.game.id;
                    inserted = r.action === 'inserted';
                } catch (error) {
                    if (error instanceof RAGameNotFoundError || error instanceof RAUnsupportedConsoleError) {
                        throw new AddGameError(404, 'NOT_FOUND', error.message);
                    }
                    logWarn(`Add a game: RetroAchievements import of ${raGameId} failed:`, error);
                    throw new AddGameError(502, 'SOURCE_FAILED', 'RetroAchievements did not answer. Try again in a moment.');
                }
                break;
            }
            case 'igdb': {
                if (!IGDBImportService.isConfigured()) throw new AddGameError(400, 'NOT_SET_UP', 'IGDB is not set up on this server.');
                const igdbId = this.numericKey(input.key);
                try {
                    const r = await IGDBImportService.importById(igdbId);
                    id = r.id;
                    inserted = r.action === 'inserted';
                } catch (error) {
                    if (error instanceof IGDBGameNotFoundError) throw new AddGameError(404, 'NOT_FOUND', error.message);
                    logWarn(`Add a game: IGDB import of ${igdbId} failed:`, error);
                    throw new AddGameError(502, 'SOURCE_FAILED', 'IGDB did not answer. Try again in a moment.');
                }
                break;
            }
        }

        const released = await this.makeUsable(id, input.source !== 'catalogue', input.roomId, input.actor, !!input.unlimited);
        const picture = input.source === 'arcade' ? await this.addPicture(id, input) : null;
        return {
            outcome: inserted ? 'added' : released ? 'released' : 'existing',
            game: toGameCard((await GlobalGameService.getById(id))!),
            picture,
        };
    }

    private static numericKey(key: string): number {
        const n = Number(key);
        if (!Number.isSafeInteger(n) || n <= 0) throw new AddGameError(400, 'INVALID', 'That is not a game id.');
        return n;
    }

    private static async addPicture(gameId: string, input: { picture?: Buffer | null; raPictureKey?: string | null }): Promise<AddOutcome['picture']> {
        if (input.picture) {
            const stored = await CatalogueArtService.save(input.picture);
            if (await CatalogueArtService.fillMissing(gameId, stored)) return 'used';
            await CatalogueArtService.discard(stored);
            return 'kept_existing';
        }
        if (input.raPictureKey) {
            const db = await getDatabase();
            const row = await db.get<{ image_icon: string | null }>(
                'SELECT image_icon FROM ra_games WHERE ra_game_id = ?', this.numericKey(input.raPictureKey),
            );
            // The address comes from our own copy of the list, never from the request.
            const url = RAApiClient.mediaUrl(row?.image_icon);
            if (!url) return null;
            return await GlobalGameService.fillMissingArt(gameId, url, 'ra') ? 'used' : 'kept_existing';
        }
        return null;
    }

    /**
     * Makes a waiting video or arcade game usable (owner ruling for C20.2.1: a
     * game a room admin adds is usable at once). A row only a person typed in still
     * gets its look afterwards, in the review queue; one a source vouches for
     * needs none. A game that was turned down stays turned down, and a pinball
     * proposal keeps waiting (ADR 0053). True when it released the row.
     */
    private static async makeUsable(gameId: string, fromSource: boolean, roomId: string, actor: string | null, unlimited: boolean): Promise<boolean> {
        const game = await GlobalGameService.getById(gameId);
        if (!game) throw new AddGameError(404, 'NOT_FOUND', 'That game is no longer in the library. Search again.');
        if (game.status === 'approved') return false;
        if (game.status !== 'pending') {
            throw new AddGameError(409, 'TURNED_DOWN', `"${game.name}" was added before and an Arcaid admin turned it down.`);
        }
        if (isPinball(game.type)) {
            throw new AddGameError(409, 'WAITING', `"${game.name}" is a pinball table waiting for approval. It joins the library once an Arcaid admin approves it.`);
        }
        const typedIn = !fromSource && game.imported_from === MANUAL_SOURCE;
        if (typedIn && !unlimited) await this.assertWithinDailyLimit(roomId);
        const db = await getDatabase();
        const res = await db.run(
            `UPDATE global_games SET status = 'approved', reviewed_by = COALESCE(?, reviewed_by), provisional_since = ?
              WHERE id = ? AND status = 'pending'`,
            typedIn ? null : actor, typedIn ? new Date().toISOString() : null, gameId,
        );
        if ((res.changes ?? 0) === 0) return false;
        logInfo(`Add a game: "${game.name}" (${gameId}) was waiting and is usable now${typedIn ? ', listed for review' : ''}.`);
        return true;
    }

    // --- By hand ------------------------------------------------------------

    /** How many games the room added by hand in the last 24 hours. */
    static async handAddedToday(roomId: string): Promise<number> {
        const db = await getDatabase();
        const since = new Date(Date.now() - 86_400_000).toISOString();
        const row = await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM global_games
              WHERE submitted_by_room_id = ? AND imported_from = ? AND type <> 'pinball' AND status = 'approved'
                AND COALESCE(provisional_since, submitted_at) >= ?`,
            roomId, MANUAL_SOURCE, since,
        );
        return row?.n ?? 0;
    }

    private static async assertWithinDailyLimit(roomId: string): Promise<void> {
        if (await this.handAddedToday(roomId) >= HAND_ADDED_PER_DAY) {
            throw new AddGameError(429, 'DAILY_LIMIT',
                `This room has added ${HAND_ADDED_PER_DAY} games by hand in the last 24 hours, which is the limit. Games picked from a list are not counted.`);
        }
    }

    /** Games of ANY type this name could already be; `exact` is the one of its own type it would land on. */
    static async matchesForTyped(roomId: string, input: { name: string; type: CatalogueType; manufacturer?: string | null; year?: number | null }): Promise<{
        exact: ProposalMatch | null; possible: ProposalMatch[];
    }> {
        const { exact, possible } = await GameProposalService.check(roomId, {
            name: input.name, type: input.type, manufacturer: input.manufacturer, year: input.year,
        });
        const all = [...possible];
        for (const type of CATALOGUE_TYPES) {
            if (type === input.type) continue;
            const other = await GlobalGameService.findCandidates({ name: input.name, type });
            for (const g of [other.exact, ...other.possible]) {
                if (g && !all.some(m => m.id === g.id)) all.push(GameProposalService.toMatch(roomId, g));
            }
        }
        return { exact, possible: all.filter(m => m.status !== 'rejected') };
    }

    /**
     * Adds a game no list has, typed in by a room admin: usable at once and
     * listed for review. Refused when it is already there; a name something
     * else holds is shown first and goes through only with `confirmed`.
     */
    static async addByHand(input: {
        roomId: string;
        actor: string | null;
        name: string;
        type: CatalogueType;
        manufacturer?: string | null;
        year?: number | null;
        platforms?: string[];
        picture?: Buffer | null;
        confirmed?: boolean;
        unlimited?: boolean;
    }): Promise<AddOutcome> {
        const name = trimCatalogueName(input.name);
        const manufacturer = input.manufacturer?.trim() || null;
        if (!name || titleKey(name).length === 0) throw new AddGameError(400, 'INVALID', 'Type the name of the game.');
        if (isPinball(input.type)) {
            throw new AddGameError(400, 'PINBALL', 'A pinball table is sent to an Arcaid admin for approval, not added by hand.');
        }
        if (containsBlockedTerm(name) || containsBlockedTerm(manufacturer)) {
            throw new AddGameError(400, 'NAME_NOT_ALLOWED', "This name isn't allowed.");
        }
        const resolved = resolveProposalPlatforms(input.platforms, input.type);
        if (!resolved.ok) throw new AddGameError(400, 'INVALID', resolved.error);
        if (resolved.platforms.length === 0) throw new AddGameError(400, 'INVALID', 'Pick at least one platform the game is played on.');
        if (input.picture && !imageExtension(input.picture)) throw new NotAnImageError();

        const { exact, possible } = await this.matchesForTyped(input.roomId, { name, type: input.type, manufacturer, year: input.year ?? null });
        if (exact) {
            throw exact.status === 'rejected'
                ? new AddGameError(409, 'TURNED_DOWN', `"${exact.name}" was added before and an Arcaid admin turned it down.`)
                : new AddGameError(409, 'MATCH', 'This game is already in Arcaid. If yours is a different game, fill in its maker and year.', { matches: [exact, ...possible] });
        }
        if (possible.length > 0 && !input.confirmed) {
            throw new AddGameError(409, 'CONFIRM', 'Games with this name are already in Arcaid. Is yours one of them?', { matches: possible });
        }
        if (!input.unlimited) await this.assertWithinDailyLimit(input.roomId);

        const localImagePath = input.picture ? await CatalogueArtService.save(input.picture) : null;
        let id: string;
        try {
            id = await insertTypedGame(input.roomId, input.actor, {
                name, type: input.type, manufacturer, year: input.year ?? null,
                platforms: resolved.platforms, features: resolved.features, as: 'review', localImagePath,
            });
        } catch (error) {
            await CatalogueArtService.discard(localImagePath);
            // The catalogue's own identity index: another admin was quicker.
            if (isConstraintError(error)) throw new AddGameError(409, 'MATCH', 'This game is already in Arcaid. Search again and pick it.');
            throw error;
        }
        logInfo(`Add a game: "${name}" (${id}) added by hand in room ${input.roomId}, listed for review.`);
        return {
            outcome: 'added',
            game: toGameCard((await GlobalGameService.getById(id))!),
            picture: localImagePath ? 'used' : null,
        };
    }
}
