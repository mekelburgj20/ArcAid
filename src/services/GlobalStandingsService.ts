import { getDatabase } from '../database/database.js';
import { logInfo } from '../utils/logger.js';
import { CARD_CATEGORY_ORDER } from '../utils/scoreProvenance.js';
import { isMachineReportedScore } from '../utils/scoreCorrectionPolicy.js';
import { evaluateSanctioned, integrityEvidenceOf, normalizeSanctionedRules, standardWords, type Verdict } from '../utils/sanctionedRules.js';
import { competitionRanks } from '../utils/globalBoardSlice.js';
import { globalBanStamp, notBannedSql } from '../utils/globalBans.js';
import { arcaidPoints, standingPlaces, POINTS_BEST_TABLES, type TablePoints } from '../utils/arcaidPoints.js';
import { CARD_CATEGORY_EXPR, cardId, playerPartitionExpr } from './GlobalLeaderboardService.js';
import { normalizeSubmitterUserId } from './SubmissionContextService.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { presentableName, resolveProfiles, resolveUserLabels } from './PlayerProfileResolver.js';
import { rowToEvidence, type EvidenceRow } from './WitnessEvidenceService.js';
import type { StandingsNote } from './StandingsAppealService.js';

/**
 * Global Standings: Arcaid Points (B32.2, ADR 0044, `.claude/rules/standings.md`).
 *
 * Every table on the Global Scoreboard is ranked as its own board ranks it, each
 * player earns `arcaidPoints(rank, players)` there, and their best 20 tables are
 * their total. Computed once per (window, view) for all categories together, and
 * cached as ids and numbers; a slice (friends) filters that list and numbers it
 * again, so it can never disagree with the global points.
 */

export const STANDINGS_VIEWS = ['all', 'witness'] as const;
/** `all` = every score on the Global Scoreboard. `witness` = machine-reported scores that pass the Arcaid standard. */
export type StandingsView = typeof STANDINGS_VIEWS[number];

/** Unknown values read as the default, as the board parameters do. */
export function parseStandingsView(raw: unknown): StandingsView {
    return raw === 'witness' ? 'witness' : 'all';
}

/** The whole Global Scoreboard, in the cache's category column. */
const EVERY_CATEGORY = 'all';

export function parseStandingsCategory(raw: unknown): string | null {
    return typeof raw === 'string' && CARD_CATEGORY_ORDER.includes(raw) ? raw : null;
}

export interface StandingsQuery {
    /** `boardWindowBounds`' answer; null = all time. */
    window: { from: string; to: string } | null;
    view: StandingsView;
    /** A card category, or null for every table. */
    category: string | null;
}

/** One ranked player, identity-stable: what the cache holds. */
interface RankedPlayer {
    /** Canonical account id. */
    id: string;
    points: number;
    /** Every table they have a counting score on. */
    tables: number;
}

/** What the page draws for a player. The id is for links and Follow; `name` is never one. */
export interface StandingsPlayer {
    user_id: string;
    name: string;
    avatar_hash: string | null;
    avatar_url: string | null;
}

export interface StandingsRow extends StandingsPlayer {
    place: number;
    points: number;
    /** How many tables make up the points: at most 20. */
    tables_counted: number;
    tables_played: number;
    is_me: boolean;
}

export interface StandingsTable extends TablePoints {
    global_game_id: string;
    name: string;
    manufacturer: string | null;
    year: number | null;
    category: string;
    rank: number;
    /** Players on this table's board in this window and view. */
    field: number;
    score: number;
    /** One of the best 20. */
    counts: boolean;
}

/** A score of the viewer's own that Witness only leaves out, with why, as facts. */
export interface NotVerifiedScore {
    global_game_id: string;
    name: string;
    category: string;
    score: number;
    reasons: string[];
    /** B32.3 - the score's id and where its appeal stands. */
    score_id: string;
    appeal: StandingsNote['appeal'];
    appeal_until: string | null;
}

/** One machine-reported score on the Global Scoreboard that fails the Arcaid standard, whatever was decided on it. */
export interface FailedScore {
    id: string;
    global_game_id: string;
    /** Canonical account id, or null when the score belongs to no account. */
    player_id: string | null;
    name: string;
    score: number;
    reasons: string[];
}

export interface StandingsBreakdown {
    player: StandingsPlayer;
    /** Null when the player has no points in this window, view and category. */
    standing: { place: number; players: number; points: number; tables_counted: number; tables_played: number } | null;
    best_tables: number;
    tables: StandingsTable[];
    /** The viewer's own breakdown in Witness only; absent from anyone else's. */
    not_verified?: NotVerifiedScore[];
}

interface ScoreRow {
    id: string;
    global_game_id: string;
    category: string;
    /** The board's own collapse key (`playerPartitionExpr`). */
    player_key: string;
    score: number;
    source: string | null;
    device: string | null;
}

interface BestScore { row: ScoreRow; rank: number }
interface Card { gameId: string; category: string; field: number; best: BestScore[] }

/** Why a desktop score is left out of Witness only; null = it counts. */
type Judge = (row: Pick<ScoreRow, 'id' | 'source' | 'device'>) => string[] | null;

/** What the Global Scoreboard ranks: `s` = global_scores, `gg` = its global_games row. */
export const ON_GLOBAL_SQL = `s.deleted_at IS NULL AND s.orphaned_at IS NULL AND s.exclude_from_global = 0
                        AND gg.status = 'approved' AND gg.global_leaderboard = 1
                        AND ${notBannedSql('s')}`;

const NO_EVIDENCE_REASON = 'the settings check did not come with this score (Castcade 0.2.5 and newer send it)';

/**
 * A DESKTOP Witness score. `VpxScoreIngestService.provenanceFor` is the one place
 * a witness score gets its device, from the kind of machine that posted it: a
 * cabinet is always `atgames`, a desktop always `pc` or `vr_headset`.
 */
function isDesktopRow(row: { source: string | null; device: string | null }): boolean {
    return row.source === 'vpx' && (row.device === 'pc' || row.device === 'vr_headset');
}

export class GlobalStandingsService {
    private static inFlight = new Map<string, Promise<Map<string, RankedPlayer[]>>>();

    /**
     * One page of the standings. `playerIds` is the slice: every id the sliced
     * players may be known by (`FriendsService.getFriendCircle`,
     * `PlayerAttributesService.playersIn`), or null for everyone. `me` is the viewer's own row wherever it falls, off the page too.
     */
    static async getStandings(query: StandingsQuery, opts: {
        playerIds?: string[] | null;
        viewerId?: string | null;
        limit: number;
        offset: number;
    }): Promise<{ data: StandingsRow[]; me: StandingsRow | null; total: number; hasMore: boolean }> {
        const everyone = await GlobalStandingsService.ranked(query);
        const ids = opts.playerIds ? new Set(opts.playerIds) : null;
        const list = ids ? everyone.filter(p => ids.has(p.id)) : everyone;
        const places = standingPlaces(list);
        const myId = opts.viewerId ? await IdentityLinkService.resolveCanonical(opts.viewerId) : null;
        const myIndex = myId ? list.findIndex(p => p.id === myId) : -1;

        const lines = list.slice(opts.offset, opts.offset + opts.limit).map((_, i) => opts.offset + i);
        const wanted = myIndex >= 0 && !lines.includes(myIndex) ? [...lines, myIndex] : lines;
        const players = await GlobalStandingsService.players(wanted.map(i => list[i]!.id));
        const row = (i: number): StandingsRow => {
            const p = list[i]!;
            return {
                ...players.get(p.id)!,
                place: places[i]!,
                points: p.points,
                tables_counted: Math.min(p.tables, POINTS_BEST_TABLES),
                tables_played: p.tables,
                is_me: i === myIndex,
            };
        };
        return {
            data: lines.map(row),
            me: myIndex >= 0 ? row(myIndex) : null,
            total: list.length,
            hasMore: opts.offset + lines.length < list.length,
        };
    }

    /**
     * Where one player's points come from. Ranks every table they have a score on
     * exactly as the standings did, so the tables add up to the total. Null when
     * the id is nobody's account.
     */
    static async getBreakdown(query: StandingsQuery, playerId: string, viewerId: string | null): Promise<StandingsBreakdown | null> {
        if (!normalizeSubmitterUserId(playerId)) return null;
        const id = await IdentityLinkService.resolveCanonical(playerId);
        const db = await getDatabase();
        const ids = await IdentityLinkService.expandCandidatesMany([id]);
        const known = await db.get(
            `SELECT 1 FROM user_profiles WHERE discord_user_id IN (SELECT value FROM json_each(?))
             UNION SELECT 1 FROM global_scores WHERE submitted_by_user_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
            JSON.stringify(ids), JSON.stringify(ids),
        );
        if (!known) return null;

        const everyone = await GlobalStandingsService.ranked(query);
        const index = everyone.findIndex(p => p.id === id);

        const games = (await db.all<Array<{ id: string }>>(
            `SELECT DISTINCT global_game_id AS id FROM global_scores
              WHERE submitted_by_user_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids),
        )).map(r => r.id);
        const rows = games.length > 0 ? await GlobalStandingsService.loadScores(query.window, games) : [];
        const judge = query.view === 'witness' ? await GlobalStandingsService.witnessJudge(games) : null;
        const owns = new Set(ids);
        const inCategory = (category: string) => !query.category || category === query.category;

        const mine = rankTables(rows, judge).filter(card => inCategory(card.category)).flatMap(card => {
            const best = card.best.find(b => owns.has(b.row.player_key)); // best first
            return best ? [{ card, best }] : [];
        });
        const held = new Map(mine.map(m => [cardId(m.card.gameId, m.card.category), m.best.row.score]));
        const leftOut = judge && viewerId && (await IdentityLinkService.resolveCanonical(viewerId)) === id
            ? leftOutScores(rows.filter(r => owns.has(r.player_key) && inCategory(r.category)), judge, held)
            : null;

        const names = new Map((await db.all<Array<{ id: string; name: string; manufacturer: string | null; year: number | null }>>(
            `SELECT id, COALESCE(NULLIF(display_name, ''), name) AS name, manufacturer, year FROM global_games
              WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(games),
        )).map(g => [g.id, g]));
        const nameOf = (gameId: string) => names.get(gameId)?.name ?? 'Unknown table';

        const tables = mine
            .map(({ card, best }) => ({
                global_game_id: card.gameId,
                name: nameOf(card.gameId),
                manufacturer: names.get(card.gameId)?.manufacturer ?? null,
                year: names.get(card.gameId)?.year ?? null,
                category: card.category,
                rank: best.rank,
                field: card.field,
                score: best.row.score,
                ...arcaidPoints(best.rank, card.field),
            }))
            // Which of several equal tables is the 20th changes no total; bigger fields first, then by name.
            .sort((a, b) => b.points - a.points || b.field - a.field || a.name.localeCompare(b.name) || a.category.localeCompare(b.category))
            .map((t, i): StandingsTable => ({ ...t, counts: i < POINTS_BEST_TABLES }));

        const found = index >= 0 ? everyone[index]! : null;
        return {
            player: (await GlobalStandingsService.players([id])).get(id)!,
            standing: found ? {
                place: standingPlaces(everyone)[index]!,
                players: everyone.length,
                points: found.points,
                tables_counted: Math.min(found.tables, POINTS_BEST_TABLES),
                tables_played: found.tables,
            } : null,
            best_tables: POINTS_BEST_TABLES,
            tables,
            ...(leftOut ? { not_verified: await GlobalStandingsService.withAppeals(leftOut.map(s => ({ ...s, name: nameOf(s.global_game_id) }))) } : {}),
        };
    }

    /** B32.3 - where each left-out score's appeal stands. The player's own breakdown only. */
    private static async withAppeals(scores: Array<Omit<NotVerifiedScore, 'appeal' | 'appeal_until'>>): Promise<NotVerifiedScore[]> {
        const { StandingsAppealService } = await import('./StandingsAppealService.js');
        const states = await StandingsAppealService.appealStates(scores.map(s => s.score_id));
        return scores.map(s => ({ ...s, ...states.get(s.score_id)! }));
    }

    /**
     * Which of these scores fail the Arcaid standard NOW, and why, whatever an
     * appeal decided. Only scores the Global Scoreboard ranks and a machine
     * reported; every other id is absent. The alert, the player's lists and the
     * appeal all ask here, so none of them can disagree with the standings.
     */
    static async failedScores(scoreIds: string[]): Promise<Map<string, FailedScore>> {
        if (scoreIds.length === 0) return new Map();
        const db = await getDatabase();
        const rows = await db.all<Array<{
            id: string; global_game_id: string; name: string; score: number; source: string | null; device: string | null;
            submitted_by_user_id: string | null; player_id: string | null;
        }>>(
            `SELECT s.id, s.global_game_id, COALESCE(NULLIF(gg.display_name, ''), gg.name) AS name,
                    s.score, s.source, s.device, s.submitted_by_user_id, s.player_id
               FROM global_scores s JOIN global_games gg ON gg.id = s.global_game_id
              WHERE s.id IN (SELECT value FROM json_each(?)) AND ${ON_GLOBAL_SQL}`,
            JSON.stringify(scoreIds),
        );
        const judge = await GlobalStandingsService.standardJudge({ scores: rows.map(r => r.id) });
        const out = new Map<string, FailedScore>();
        for (const row of rows) {
            const reasons = isMachineReportedScore(row.source) ? judge(row) : null;
            if (!reasons) continue;
            const owner = normalizeSubmitterUserId(row.submitted_by_user_id ?? row.player_id);
            out.set(row.id, {
                id: row.id, global_game_id: row.global_game_id, name: row.name, score: row.score, reasons,
                player_id: owner ? await IdentityLinkService.resolveCanonical(owner) : null,
            });
        }
        return out;
    }

    /** What was measured for one score and what each rule of the Arcaid standard said: the operator's appeal page. */
    static async standardEvidence(scoreId: string): Promise<{ row: EvidenceRow; checks: Verdict['checks'] } | null> {
        const db = await getDatabase();
        const trail = (await db.all<any[]>('SELECT * FROM witness_evidence WHERE global_score_id = ? ORDER BY id', scoreId)).map(rowToEvidence);
        const row = trail.find(t => integrityEvidenceOf(t.evidence)) ?? trail[0];
        if (!row) return null;
        return { row, checks: integrityEvidenceOf(row.evidence) ? judgeStandard(row).checks : [] };
    }

    /** The full ranked list, best first: from the cache, or computed and stored. */
    private static async ranked(query: StandingsQuery): Promise<RankedPlayer[]> {
        const db = await getDatabase();
        const windowKey = query.window ? `${query.window.from}..${query.window.to}` : 'all';
        const category = query.category ?? EVERY_CATEGORY;
        // B51: a list is good for the bans it was computed under, and a ban can run out with no write.
        const bans = await globalBanStamp();
        const cached = await db.get<{ players: string }>(
            `SELECT c.players FROM global_standings_cache c JOIN global_standings_stamp s ON c.stamp = s.stamp || ?
              WHERE c.window_key = ? AND c.view = ? AND c.category = ?`,
            bans, windowKey, query.view, category,
        );
        if (cached) {
            return (JSON.parse(cached.players) as Array<[string, number, number]>)
                .map(([id, points, tables]) => ({ id, points, tables }));
        }

        // Read BEFORE the scores: a write during the compute leaves this stamp behind.
        const stamp = (await db.get<{ stamp: string }>('SELECT stamp FROM global_standings_stamp'))?.stamp ?? '';
        const job = `${stamp}|${bans}|${windowKey}|${query.view}`;
        let run = GlobalStandingsService.inFlight.get(job);
        if (!run) {
            run = GlobalStandingsService.compute(query.window, query.view, windowKey, stamp, bans)
                .finally(() => { GlobalStandingsService.inFlight.delete(job); });
            GlobalStandingsService.inFlight.set(job, run);
        }
        return (await run).get(category) ?? [];
    }

    /** Every category of one (window, view), from one read of the scores. */
    private static async compute(
        window: StandingsQuery['window'], view: StandingsView, windowKey: string, stamp: string, bans: string,
    ): Promise<Map<string, RankedPlayer[]>> {
        const started = Date.now();
        const db = await getDatabase();
        const rows = await GlobalStandingsService.loadScores(window, null);
        const sameBans = await globalBanStamp() === bans;
        const judge = view === 'witness' ? await GlobalStandingsService.witnessJudge(null) : null;
        const canonical = new Map((await db.all<Array<{ provider_user_id: string; canonical_user_id: string }>>(
            'SELECT provider_user_id, canonical_user_id FROM user_identity_links',
        )).map(l => [l.provider_user_id, l.canonical_user_id]));

        const points = new Map<string, Map<string, number[]>>([EVERY_CATEGORY, ...CARD_CATEGORY_ORDER].map(c => [c, new Map()]));
        for (const card of rankTables(rows, judge)) {
            const seen = new Set<string>();
            for (const { row, rank } of card.best) {
                // A name with no account is in the field, as it is on the table's board, and earns nothing.
                if (!normalizeSubmitterUserId(row.player_key)) continue;
                const id = canonical.get(row.player_key) ?? row.player_key;
                if (seen.has(id)) continue; // a second login of theirs, lower on the same board
                seen.add(id);
                const earned = arcaidPoints(rank, card.field).points;
                for (const category of [EVERY_CATEGORY, card.category]) {
                    const byPlayer = points.get(category)!;
                    const list = byPlayer.get(id);
                    if (list) list.push(earned); else byPlayer.set(id, [earned]);
                }
            }
        }

        const out = new Map<string, RankedPlayer[]>();
        for (const [category, byPlayer] of points) {
            const list = [...byPlayer].map(([id, earned]): RankedPlayer => ({
                id,
                points: earned.sort((a, b) => b - a).slice(0, POINTS_BEST_TABLES).reduce((sum, p) => sum + p, 0),
                tables: earned.length,
            }));
            // Players level on points share a place; the order between them only has to hold still from page to page.
            list.sort((a, b) => b.points - a.points || (a.id < b.id ? -1 : 1));
            out.set(category, list);
            // Stored only while the stamp still holds, so what a delete just dropped never comes back.
            if (sameBans) await db.run(
                `INSERT OR REPLACE INTO global_standings_cache (window_key, view, category, players, stamp, generated_at)
                 SELECT ?, ?, ?, ?, stamp || ?, ? FROM global_standings_stamp WHERE stamp = ?`,
                windowKey, view, category, JSON.stringify(list.map(p => [p.id, p.points, p.tables])),
                bans, new Date().toISOString(), stamp,
            );
        }
        logInfo(`Global standings computed (${windowKey}, ${view}): ${out.get(EVERY_CATEGORY)!.length} players, ${rows.length} scores, ${Date.now() - started} ms`);
        return out;
    }

    /** Every score the Global Scoreboard ranks in the window, best first; on these games only when `games` is given. */
    private static async loadScores(window: StandingsQuery['window'], games: string[] | null): Promise<ScoreRow[]> {
        const db = await getDatabase();
        return db.all<ScoreRow[]>(
            `SELECT gs.id, gs.global_game_id, ${CARD_CATEGORY_EXPR} AS category, ${playerPartitionExpr('gs')} AS player_key,
                    gs.score, gs.source, gs.device
               FROM (SELECT s.id, s.global_game_id, s.engine, s.device, s.source, s.score,
                            s.submitted_by_user_id, s.iscored_username, s.player_id AS discord_user_id
                       FROM global_scores s
                       JOIN global_games gg ON gg.id = s.global_game_id
                      WHERE ${ON_GLOBAL_SQL}
                        ${window ? 'AND s.submitted_at >= ? AND s.submitted_at < ?' : ''}
                        ${games ? 'AND s.global_game_id IN (SELECT value FROM json_each(?))' : ''}
                    ) gs
              ORDER BY gs.score DESC`,
            ...(window ? [window.from, window.to] : []),
            ...(games ? [JSON.stringify(games)] : []),
        );
    }

    /**
     * Witness only (plan 4.2): a machine reported the number, and a desktop's
     * score passes the Arcaid standard. Judged here, at compute time, from the
     * stored evidence, never from a verdict a tournament stored. A cabinet and an
     * AtGames pull send no evidence and pass; a desktop without any does not (R9).
     * B32.3: a score whose appeal was upheld counts whatever the standard says.
     */
    private static async witnessJudge(games: string[] | null): Promise<Judge> {
        const db = await getDatabase();
        const upheld = new Set((await db.all<Array<{ id: string }>>(
            "SELECT global_score_id AS id FROM standings_appeals WHERE status = 'upheld'",
        )).map(r => r.id));
        const standard = await GlobalStandingsService.standardJudge(games ? { games } : null);
        return row => upheld.has(row.id) ? null : standard(row);
    }

    /** The Arcaid standard alone, over every score, these games' or these scores'. */
    private static async standardJudge(only: { games: string[] } | { scores: string[] } | null): Promise<Judge> {
        const db = await getDatabase();
        const trail = await db.all<any[]>(
            `SELECT e.* FROM witness_evidence e JOIN global_scores gs ON gs.id = e.global_score_id
              WHERE gs.source = 'vpx' AND gs.device IN ('pc', 'vr_headset')
                ${only ? `AND ${'games' in only ? 'gs.global_game_id' : 'gs.id'} IN (SELECT value FROM json_each(?))` : ''}
              ORDER BY e.id`,
            ...(only ? [JSON.stringify('games' in only ? only.games : only.scores)] : []),
        );
        // A play can leave several trail rows on one score (a board each, a repeat):
        // they describe the same game, and the first that carries evidence speaks.
        const byScore = new Map<string, any[]>();
        for (const t of trail) {
            const list = byScore.get(t.global_score_id);
            if (list) list.push(t); else byScore.set(t.global_score_id, [t]);
        }
        return row => {
            if (!isDesktopRow(row)) return null;
            for (const t of byScore.get(row.id) ?? []) {
                const measured = rowToEvidence(t);
                if (!integrityEvidenceOf(measured.evidence)) continue;
                const verdict = judgeStandard(measured);
                return verdict.verdict === 'pass' ? null : verdict.reasons;
            }
            return [NO_EVIDENCE_REASON];
        };
    }

    private static async players(ids: string[]): Promise<Map<string, StandingsPlayer>> {
        const profiles = await resolveProfiles(ids.map(id => ({ submitted_by_user_id: id, discord_user_id: id })));
        const unnamed = ids.filter((_, i) => presentableName(profiles[i]!.display_name, profiles[i]!.username) === presentableName());
        const labels = await resolveUserLabels(unnamed);
        // No profile and no alias: the name their latest score is shown under on the boards.
        const db = await getDatabase();
        const fromScores = unnamed.length > 0 ? new Map((await db.all<Array<{ id: string; name: string | null }>>(
            `SELECT submitted_by_user_id AS id, iscored_username AS name, MAX(submitted_at) FROM global_scores
              WHERE submitted_by_user_id IN (SELECT value FROM json_each(?)) GROUP BY submitted_by_user_id`,
            JSON.stringify(unnamed),
        )).map(r => [r.id, r.name])) : new Map<string, string | null>();
        return new Map(ids.map((id, i) => [id, {
            user_id: id,
            name: presentableName(profiles[i]!.display_name, profiles[i]!.username, labels[id], fromScores.get(id)),
            avatar_hash: profiles[i]!.avatar_hash,
            avatar_url: profiles[i]!.avatar_url,
        }]));
    }
}

const STANDARD = {
    rules: normalizeSanctionedRules(null),
    requirements: { requiredVpsTableId: null, requiredRom: null, requiredFingerprint: null },
};

/** The Arcaid standard: the ONE evaluation with its default rules and nothing a tournament asks for. */
function judgeStandard({ evidence, rom }: Pick<EvidenceRow, 'evidence' | 'rom'>): Verdict {
    const verdict = evaluateSanctioned({ ...STANDARD, evidence, rom });
    return {
        ...verdict,
        reasons: verdict.reasons.map(standardWords),
        checks: verdict.checks.map(c => ({ ...c, detail: standardWords(c.detail) })),
    };
}

/**
 * Each table's board: every player's best counting score, ranked with competition
 * ranks. With a `judge`, a machine must have reported the score and the judge must
 * let it through BEFORE the best is taken, so a higher score that does not count
 * never hides a lower one that does. `rows` come best first.
 */
function rankTables(rows: ReadonlyArray<ScoreRow>, judge: Judge | null): Card[] {
    const tables = new Map<string, { gameId: string; category: string; best: Map<string, ScoreRow> }>();
    for (const row of rows) {
        const id = cardId(row.global_game_id, row.category);
        const table = tables.get(id);
        if (table?.best.has(row.player_key)) continue; // a better one is in, so this one need not be judged
        if (judge && (!isMachineReportedScore(row.source) || judge(row))) continue;
        if (table) table.best.set(row.player_key, row);
        else tables.set(id, { gameId: row.global_game_id, category: row.category, best: new Map([[row.player_key, row]]) });
    }
    return [...tables.values()].map(({ gameId, category, best }) => {
        const scores = [...best.values()];
        const ranks = competitionRanks(scores);
        return { gameId, category, field: scores.length, best: scores.map((row, i) => ({ row, rank: ranks[i]! })) };
    });
}

/** Per table, the player's best machine score that was left out, when it beats the one that counts. */
function leftOutScores(
    rows: ReadonlyArray<ScoreRow>, judge: Judge, held: ReadonlyMap<string, number>,
): Array<Omit<NotVerifiedScore, 'name' | 'appeal' | 'appeal_until'>> {
    const out = new Map<string, Omit<NotVerifiedScore, 'name' | 'appeal' | 'appeal_until'>>();
    for (const row of rows) { // best first
        const id = cardId(row.global_game_id, row.category);
        if (out.has(id) || row.score <= (held.get(id) ?? -1) || !isMachineReportedScore(row.source)) continue;
        const reasons = judge(row);
        if (reasons) out.set(id, { score_id: row.id, global_game_id: row.global_game_id, category: row.category, score: row.score, reasons });
    }
    return [...out.values()];
}
