import crypto from 'crypto';
import type { Database } from 'sqlite';
import { fieldSourcesForInsert } from '../../services/GlobalGameService.js';
import { steamRecordKey } from '../../services/CatalogueRecordService.js';
import { editedFields } from '../../utils/catalogueEdits.js';
import { normalizeGameName } from '../../utils/catalogueUtils.js';
import { parseLinks } from '../../utils/catalogueLinks.js';
import { logInfo, logWarn } from '../../utils/logger.js';
import { parseTournamentRules } from '../../utils/platformRules.js';
import { settleRoomRatings } from '../../utils/ratingTarget.js';

const ZACCARIA_STEAM_APP = 444930;
/** What a Zaccaria Pinball table is played on: AtGames' own machine, or the game itself. */
const ZACCARIA_ENGINES = ['atgames_native', 'zaccaria'];

interface HeldBy {
    id: string;
    /** Proves the row is still the machine the list means. */
    vpsId: string | null;
    /** The machine's own OPDB id. */
    opdbId: string;
    /** VPS's picture of it; null = none, OPDB's fills it on its next run. */
    art: string | null;
    /** Features only the Zaccaria table brought. */
    drop?: string[];
}

interface Mixup {
    name: string;
    atgamesId: number;
    /** Sold on Steam too. */
    steam: boolean;
    /** Zaccaria's real machine of this name; Magic Pixel's own tables have none. */
    machine: { opdbId: string; ipdb: number; year: number; subtype: string; players: number; display: string } | null;
    /** The rows of other makers it was filed on. */
    heldBy: HeldBy[];
}

const vpsImg = (file: string) => `https://virtualpinballspreadsheet.github.io/vps-db/img/${file}.webp`;

export const ZACCARIA_MIXUPS: readonly Mixup[] = [
    {
        name: 'Space Shuttle', atgamesId: 50238, steam: true,
        machine: { opdbId: 'G4jyz-MDyYE', ipdb: 3263, year: 1980, subtype: 'SS', players: 4, display: 'alphanumeric' },
        heldBy: [
            // Williams 1984 held AtGames' copy, Taito do Brasil 1985 held Steam's.
            { id: '4c5707f8-42ba-4fcc-8e86-2220c04800eb', vpsId: 'b3ADIOaj', opdbId: 'G4q3L-MKN50', art: vpsImg('b3ADIOaj_table_1651827158528') },
            { id: '9bedd651-cc6f-4573-ad8e-73ac78c96414', vpsId: 'nsuhjPvo0f', opdbId: 'G4q3L-MKN50-A1lJo', art: vpsImg('6-rVDdqqPM_1737253400336'), drop: ['vr'] },
        ],
    },
    {
        name: 'Nautilus', atgamesId: 50220, steam: true,
        machine: { opdbId: 'G5np6-MOEor', ipdb: 3381, year: 1977, subtype: 'EM', players: 1, display: 'reels' },
        // Playmatic 1984
        heldBy: [{ id: '8bf19b05-3c31-4dce-a5f4-47ecff33db3e', vpsId: '9TmDcS8-', opdbId: 'GRKYx-MD067', art: vpsImg('4XAH2PgWQP_1793197655449'), drop: ['display_reels'] }],
    },
    {
        name: 'Clown', atgamesId: 50180, steam: true,
        machine: { opdbId: 'G5Wjo-MJ9ll', ipdb: 3024, year: 1985, subtype: 'SS', players: 4, display: 'alphanumeric' },
        // Playmatic 1971
        heldBy: [{ id: '94386412-2dcb-4c03-8e76-8274c5bc81c3', vpsId: 'a8L40CbIyS', opdbId: 'GPB9y-M2Yb0', art: vpsImg('mHkcuZiDrP_1748856585164'), drop: ['display_alphanumeric'] }],
    },
    {
        name: 'Supersonic', atgamesId: 50251, steam: true,
        machine: { opdbId: 'G4xyV-MJK7V', ipdb: 3419, year: 1977, subtype: 'EM', players: 1, display: 'reels' },
        // Bally 1979
        heldBy: [{ id: 'b5b64889-59cb-4ced-8598-cacbae51ee11', vpsId: 'CptTUpen', opdbId: 'GRLXd-ME07p', art: vpsImg('uvUgo9AF7I_1740392039292'), drop: ['display_reels'] }],
    },
    {
        name: 'Top Hand', atgamesId: 50259, steam: true,
        machine: { opdbId: 'Gd28q-M5R6K', ipdb: 5288, year: 1973, subtype: 'EM', players: 1, display: 'reels' },
        // Gottlieb 1973
        heldBy: [{ id: 'c38cdbcf-b9a5-44c7-bb13-076e37c69330', vpsId: 'eGwKwPtQ', opdbId: 'GRYbJ-MQo4P', art: vpsImg('a12059ecd56afee0f9d0230699ac1a0b_cover_1639036512045') }],
    },
    // Magic Pixel's own tables, in AtGames' Zaccaria packs 1 and 6; no such Zaccaria machine.
    {
        name: 'Caveman', atgamesId: 50175, steam: false, machine: null,
        // Gottlieb 1982
        heldBy: [{ id: 'fb6056a4-9301-4882-844d-97061484d472', vpsId: 'LI1vpeCD', opdbId: 'GR768-MLErr', art: vpsImg('LI1vpeCD_table_1687039098736') }],
    },
    {
        name: 'Wizard', atgamesId: 50267, steam: false, machine: null,
        // Gottlieb 1971
        heldBy: [{ id: 'e241b0af-476e-4d73-830b-3ea5e2f8fb0d', vpsId: null, opdbId: 'G5W6N-MLe6V-A9Y63', art: null }],
    },
];

type Row = Record<string, unknown> & {
    id: string; name: string; vps_id: string | null; opdb_id: string | null; atgames_id: number | null; studio: string | null;
    platforms: string | null; features: string | null; image_url: string | null; external_url: string | null;
    table_download_urls: string | null; merged_from_sources: string | null; dedup_aliases: string | null;
    field_sources: string | null; imported_from: string | null;
};

function strings(json: string | null | undefined): string[] {
    try {
        const v: unknown = JSON.parse(json || '[]');
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
        return [];
    }
}
const marks = (list: readonly unknown[]) => list.map(() => '?').join(', ');
const isAtGamesFeature = (f: string) => f === 'atgames' || f.startsWith('atgames_');
const isSteamUrl = (u: string | null | undefined) => /\/\/store\.steampowered\.com\//i.test(u || '');
const isStoreArt = (u: string | null | undefined) => /steamstatic\.com|assets\.atgames\.net/i.test(u || '');
/** "Top Hand Table": the name Steam sells it under, recorded by an old merge. */
const isSteamName = (alias: string, name: string) => alias.toLowerCase() === `${name} table`.toLowerCase();

/**
 * Migration 279 (C27): seven Zaccaria Pinball tables were filed on eight rows
 * of other makers' machines that share their names, because AtGames and Steam
 * tables were matched by name without saying who made them (`only_maker` stops
 * that now), and four of those rows began as OPDB's Zaccaria machine.
 *
 * Each table gets one row of its own (the one already holding its OPDB machine,
 * else a new one) with the AtGames id, the source records, the Steam link and
 * picture, and the machine's OPDB and IPDB ids. The old row keeps its id, its VPS game and
 * its files, and gets its own OPDB id and picture back.
 *
 * Scores and room games follow only when they are certainly the Zaccaria
 * table's: a score recorded on one of its engines, a room game in a tournament
 * that takes nothing else. The rest stay with the machine VPS lists.
 *
 * `audit_log` keeps each old row whole and the ids that moved. A row that no
 * longer is what the list says, or was split by hand, is left alone; one
 * failure is rolled back and does not stop the others or the start.
 */
export async function splitZaccariaMixups(
    db: Database, list: readonly Mixup[] = ZACCARIA_MIXUPS,
): Promise<{ split: string[]; movedGames: number; failed: string[] }> {
    const split: string[] = [];
    const failed: string[] = [];
    let movedGames = 0;
    for (const mix of list) {
        await db.exec('BEGIN TRANSACTION');
        try {
            const n = await splitOne(db, mix);
            await db.exec('COMMIT');
            if (n === null) continue;
            split.push(mix.name);
            movedGames += n;
        } catch (err) {
            await db.exec('ROLLBACK');
            failed.push(`${mix.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (split.length > 0) {
        await settleRoomRatings(db);
        logInfo(`Zaccaria mix-ups (279): ${split.length} split off (${split.join(', ')}); ${movedGames} room game(s) moved`);
    }
    if (failed.length > 0) logWarn(`Zaccaria mix-ups (279): ${failed.length} failed: ${failed.join('; ')}`);
    return { split, movedGames, failed };
}

/** The room games moved, or null when there was nothing to split. */
async function splitOne(db: Database, mix: Mixup): Promise<number | null> {
    const records: Array<[source: string, key: string]> = [['atgames', String(mix.atgamesId)]];
    if (mix.steam) records.push(['steam', steamRecordKey(ZACCARIA_STEAM_APP, mix.name)]);
    if (mix.machine) records.push(['opdb', mix.machine.opdbId]);

    const old: Array<{ row: Row; spec: HeldBy }> = [];
    for (const spec of mix.heldBy) {
        const row = await db.get<Row>('SELECT * FROM global_games WHERE id = ?', spec.id);
        if (!row || (spec.vpsId ? row.vps_id !== spec.vpsId : row.opdb_id !== spec.opdbId)) continue;
        const holds = await db.get(
            `SELECT 1 FROM catalogue_records WHERE global_game_id = ? AND (${records.map(() => '(source = ? AND source_key = ?)').join(' OR ')})`,
            row.id, ...records.flat(),
        );
        if (holds || row.atgames_id === mix.atgamesId) old.push({ row, spec });
    }
    if (old.length === 0) return null;
    const oldIds = old.map(o => o.row.id);

    // What the table brought to those rows, gathered before they are cleaned.
    const features = [...new Set(old.flatMap(o => strings(o.row.features).filter(isAtGamesFeature)))];
    const steamUrl = old.flatMap(o => [o.row.external_url, ...parseLinks(o.row.table_download_urls).map(l => l.url)]).find(isSteamUrl) ?? null;
    const art = old.map(o => o.row.image_url).find(isStoreArt) ?? null;
    const steamNames = old.flatMap(o => strings(o.row.dedup_aliases)).filter(a => isSteamName(a, mix.name));
    const hadAtGames = old.some(o => o.row.atgames_id === mix.atgamesId);

    for (const { row, spec } of old) await cleanOldRow(db, mix, row, spec);

    const targetId = await zaccariaRow(db, mix, {
        features, steamUrl, art, steamNames, atgamesId: hadAtGames ? mix.atgamesId : null,
    });

    for (const [source, key] of records) {
        await db.run(
            `UPDATE catalogue_records SET global_game_id = ?, placed_by = 'id'
              WHERE source = ? AND source_key = ? AND global_game_id IN (${marks(oldIds)})`,
            targetId, source, key, ...oldIds,
        );
    }

    const moved: Record<string, unknown> = {};
    for (const table of ['global_scores', 'score_history'] as const) {
        const where = `global_game_id IN (${marks(oldIds)}) AND platform IN (${marks(ZACCARIA_ENGINES)})`;
        moved[table] = (await db.all<Array<{ id: string | number }>>(`SELECT id FROM ${table} WHERE ${where}`, ...oldIds, ...ZACCARIA_ENGINES)).map(r => r.id);
        await db.run(`UPDATE ${table} SET global_game_id = ? WHERE ${where}`, targetId, ...oldIds, ...ZACCARIA_ENGINES);
    }
    await db.run(`DELETE FROM global_leaderboard_cache WHERE global_game_id IN (${marks(oldIds)}, ?)`, ...oldIds, targetId);

    const games = await db.all<Array<{ id: string; platform_rules: string | null }>>(
        `SELECT g.id, t.platform_rules FROM games g JOIN tournaments t ON t.id = g.tournament_id
          WHERE g.global_game_id IN (${marks(oldIds)}) AND g.picked_vps_table_id IS NULL`, ...oldIds,
    );
    const mine = games.filter(g => {
        const required = parseTournamentRules(g.platform_rules).engines.required;
        return required.length > 0 && required.every(e => ZACCARIA_ENGINES.includes(e));
    }).map(g => g.id);
    for (const id of mine) await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', targetId, id);
    moved.games = mine;

    await db.run(
        `INSERT INTO audit_log (actor, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?)`,
        'migration 279', 'catalogue.split_zaccaria_mixup', 'global_game', targetId,
        JSON.stringify({ name: mix.name, from: old.map(o => o.row), moved }),
    );
    return mine.length;
}

/** Takes the Zaccaria table's facts off another maker's machine. */
async function cleanOldRow(db: Database, mix: Mixup, row: Row, spec: HeldBy): Promise<void> {
    // What a super admin set on the row stays as they set it.
    const edited = editedFields(row.field_sources);
    const stamps = JSON.parse(row.field_sources || '{}') as Record<string, string>;
    const owner = spec.vpsId ? 'vps' : 'opdb';

    let platforms = row.platforms;
    if (!edited.has('platforms')) {
        platforms = JSON.stringify(strings(row.platforms).filter(p => !ZACCARIA_ENGINES.includes(p)));
        stamps.platforms = owner;
    }
    let art = row.image_url;
    if (!edited.has('artwork') && isStoreArt(row.image_url)) {
        art = spec.art;
        if (art) stamps.artwork = owner; else delete stamps.artwork;
    }
    const drop = new Set(spec.drop ?? []);
    const downloads = parseLinks(row.table_download_urls);
    const kept = downloads.filter(l => !isSteamUrl(l.url));
    const aliases = strings(row.dedup_aliases);

    await db.run(
        `UPDATE global_games
            SET opdb_id = ?, atgames_id = NULL, studio = ?, platforms = ?, features = ?, image_url = ?,
                external_url = ?, table_download_urls = ?, merged_from_sources = ?, dedup_aliases = ?, field_sources = ?
          WHERE id = ?`,
        spec.opdbId,
        row.studio === 'Magic Pixel' ? null : row.studio,
        platforms,
        JSON.stringify(strings(row.features).filter(f => !isAtGamesFeature(f) && !drop.has(f))),
        art,
        isSteamUrl(row.external_url)
            ? (spec.vpsId ? `https://virtualpinballspreadsheet.github.io/games?game=${spec.vpsId}` : null)
            : row.external_url,
        kept.length === downloads.length ? row.table_download_urls : JSON.stringify(kept),
        JSON.stringify(strings(row.merged_from_sources).filter(s => s !== 'atgames' && s !== 'steam-pinball')),
        row.dedup_aliases === null ? null : JSON.stringify(aliases.filter(a => !isSteamName(a, mix.name))),
        JSON.stringify(stamps),
        row.id,
    );
}

/** The table's own row: the one already holding its OPDB machine, else a new one. */
async function zaccariaRow(db: Database, mix: Mixup, got: {
    features: string[]; steamUrl: string | null; art: string | null; steamNames: string[]; atgamesId: number | null;
}): Promise<string> {
    const m = mix.machine;
    const platforms = [...(m ? ['real'] : []), ...(got.atgamesId ? ['atgames_native'] : []), ...(mix.steam ? ['zaccaria'] : [])];
    const features = [...(m ? [`display_${m.display}`] : []), ...got.features, ...(mix.steam ? ['vr'] : [])];
    const from = m ? 'opdb' : 'atgames';
    const others = [...(m && got.atgamesId ? ['atgames'] : []), ...(mix.steam ? ['steam-pinball'] : [])];

    const existing = m && await db.get<Row>(
        `SELECT * FROM global_games WHERE opdb_id = ? AND type = 'pinball' AND status = 'approved'`, m.opdbId,
    );
    if (existing) {
        // OPDB's importer calls it "Top Hand (Zaccaria, 1973)": the plain name is
        // what a room types, and the shared-name choice asks which one it means.
        const former = existing.name === mix.name ? [] : [existing.name];
        await db.run(
            `UPDATE global_games
                SET name = ?, normalized_name = ?, dedup_aliases = ?, atgames_id = COALESCE(atgames_id, ?),
                    studio = COALESCE(studio, 'Magic Pixel'), platforms = ?, features = ?,
                    image_url = COALESCE(image_url, ?), external_url = COALESCE(external_url, ?), merged_from_sources = ?
              WHERE id = ?`,
            mix.name, normalizeGameName(mix.name),
            JSON.stringify([...new Set([...strings(existing.dedup_aliases), ...former, ...got.steamNames])]),
            got.atgamesId,
            JSON.stringify([...new Set([...strings(existing.platforms), ...platforms])]),
            JSON.stringify([...new Set([...strings(existing.features), ...features])]),
            got.art, got.steamUrl,
            JSON.stringify([...new Set([...strings(existing.merged_from_sources), ...others])]),
            existing.id,
        );
        return existing.id;
    }

    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (
            id, name, normalized_name, manufacturer, year, type, subtype, players, platforms, features, themes, designers, table_authors,
            image_url, external_url, opdb_id, ipdb_url, atgames_id, studio, status, global_leaderboard,
            imported_from, imported_at, merged_from_sources, dedup_aliases, field_sources
         ) VALUES (?, ?, ?, 'Zaccaria', ?, 'pinball', ?, ?, ?, ?, '[]', '[]', '[]', ?, ?, ?, ?, ?, 'Magic Pixel', 'approved', 1, ?, ?, ?, ?, ?)`,
        id, mix.name, normalizeGameName(mix.name), m?.year ?? null, m?.subtype ?? null, m?.players ?? null,
        JSON.stringify(platforms), JSON.stringify(features),
        got.art, got.steamUrl, m?.opdbId ?? null, m ? `https://www.ipdb.org/machine.cgi?id=${m.ipdb}` : null, got.atgamesId,
        from, new Date().toISOString(), JSON.stringify(others),
        got.steamNames.length > 0 ? JSON.stringify([...new Set(got.steamNames)]) : null,
        fieldSourcesForInsert({
            manufacturer: 'Zaccaria', year: m?.year, subtype: m?.subtype, players: m?.players, platforms, image_url: got.art,
        } as Parameters<typeof fieldSourcesForInsert>[0], from),
    );
    return id;
}
