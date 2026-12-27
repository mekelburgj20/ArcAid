import { getDatabase } from '../database/database.js';
import { utcMs } from '../utils/activityPresentation.js';
import { boardOwnerExpr } from '../utils/globalBoardSlice.js';
import { notBannedSql } from '../utils/globalBans.js';
import { friendsBoardUrl, globalBoardUrl } from '../utils/publicLinks.js';
import { serverTimezone } from '../utils/roomTimezone.js';
import { abbrevScore, escapeMd } from '../utils/runRecapText.js';
import { logError } from '../utils/logger.js';
import { FriendsService } from './FriendsService.js';
import { CARD_CATEGORY_EXPR } from './GlobalLeaderboardService.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { NotificationService } from './NotificationService.js';
import { resolveUserLabels } from './PlayerProfileResolver.js';

/**
 * "You've been passed" (B32.4): one message a day at most, about players you
 * follow who went above you on a Global Scoreboard table.
 *
 * Nothing happens when a score is submitted. `global_scores` already says when
 * each score arrived and when a deleted one left, so once a day the board is
 * replayed from the follower's last digest to now (`passOn`). Every writer is
 * covered because the table is the one source, and a pass that is no longer
 * true (score deleted, corrected, taken off Global, unfollowed) is never found.
 *
 * `friend_passed_digests` holds where that replay starts: one row per player
 * with the alert on, made the first time the sweep sees them, so nothing from
 * before the alert was switched on (or shipped) is ever news. `last_day` is
 * claimed BEFORE sending and `since` moves only once the message went out: a
 * restart in between sends nothing twice, and the next digest picks it up.
 */

/**
 * Noon on the server's clock (US Central). A player has no time zone here, and
 * noon Central is daytime from California (10:00) to Central Europe (19:00),
 * with the evening ahead to play in.
 */
const SEND_HOUR = 12;
const MAX_LINES = 5;
/** How far back an undelivered digest may reach (closed DMs). */
const MAX_LOOKBACK_MS = 7 * 86_400_000;

/** One score on one board, with the time it was there: from its arrival until it was deleted. */
export interface BoardRow { score: number; from: number; until: number | null }

/**
 * Did one of THEIR scores put them above me after `since`, and are they still
 * there? Returns that score and how far ahead they are now, else null. Already
 * above at `since`, above only because my score was deleted, or first on the
 * table before me: not a pass. A better score while above changes nothing.
 */
export function passOn(mine: BoardRow[], theirs: BoardRow[], since: number, now: number):
    { score: number; at: number; margin: number } | null {
    const best = (rows: BoardRow[], t: number) => rows.reduce<number | null>(
        (top, r) => (r.from <= t && (r.until === null || r.until > t) && (top === null || r.score > top) ? r.score : top), null);
    const above = (t: number) => {
        const [me, them] = [best(mine, t), best(theirs, t)];
        return me !== null && them !== null && them > me;
    };
    const times = [...new Set([...mine, ...theirs].flatMap(r => [r.from, r.until ?? now]))]
        .filter(t => t > since && t <= now).sort((a, b) => a - b);
    let wasAbove = above(since);
    let pass: { score: number; at: number } | null = null;
    for (const t of times) {
        const isAbove = above(t);
        if (isAbove && !wasAbove) {
            const top = best(theirs, t)!;
            pass = theirs.some(r => r.from === t && r.score === top) ? { score: top, at: t } : null;
        } else if (!isAbove) pass = null;
        wasAbove = isAbove;
    }
    return pass && { ...pass, margin: best(theirs, now)! - best(mine, now)! };
}

interface ScoreRow {
    game: string; name: string; category: string; owner: string;
    score: number; arrived: string; deleted_at: string | null;
}

interface Pass { friend: string; game: string; name: string; category: string; score: number; at: number; margin: number }

interface DigestRow { user_id: string; since: string; last_day: string | null; told_scores: string }

/** What the Global Scoreboard ranks, deleted scores included, under the account each belongs to. */
const BOARD_ROWS = `
    SELECT gs.global_game_id AS game, COALESCE(NULLIF(gg.display_name, ''), gg.name) AS name,
           ${CARD_CATEGORY_EXPR} AS category,
           COALESCE(l.canonical_user_id, ${boardOwnerExpr('gs')}) AS owner,
           gs.score, COALESCE(gs.on_global_since, gs.submitted_at) AS arrived, gs.deleted_at
      FROM global_scores gs
      JOIN global_games gg ON gg.id = gs.global_game_id AND gg.status = 'approved' AND gg.global_leaderboard = 1
      LEFT JOIN user_identity_links l ON l.provider_user_id = ${boardOwnerExpr('gs')}
     WHERE gs.exclude_from_global = 0 AND gs.orphaned_at IS NULL AND ${notBannedSql('gs')}`;

/** A bare date sorts before both shapes a stored time has (`boardWindowBounds`); the exact test is in `passOn`. */
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class FriendPassedService {
    /** Called every 15 minutes; sends once a day. Never throws. */
    static async sweep(now: Date = new Date()): Promise<void> {
        try {
            const db = await getDatabase();
            const on = await FriendPassedService.optedIn();
            await db.run(
                'DELETE FROM friend_passed_digests WHERE user_id NOT IN (SELECT value FROM json_each(?))', JSON.stringify([...on.keys()]));
            if (on.size === 0) return;

            const local = new Intl.DateTimeFormat('en-CA', {
                timeZone: serverTimezone(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
            }).formatToParts(now);
            const part = (type: string) => local.find(p => p.type === type)!.value;
            const today = `${part('year')}-${part('month')}-${part('day')}`;
            const isTime = Number(part('hour')) >= SEND_HOUR;

            for (const userId of on.keys()) {
                await db.run('INSERT OR IGNORE INTO friend_passed_digests (user_id, since, last_day) VALUES (?, ?, ?)',
                    userId, now.toISOString(), isTime ? today : null);
            }
            if (!isTime) return;

            const due = await db.all<DigestRow[]>('SELECT * FROM friend_passed_digests WHERE last_day IS NOT ?', today);
            if (due.length === 0) return;
            const start = (row: DigestRow) => Math.max(utcMs(row.since) ?? 0, now.getTime() - MAX_LOOKBACK_MS);
            const oldest = dateOf(Math.min(...due.map(start)));
            const arrivals = await db.all<ScoreRow[]>(
                `${BOARD_ROWS} AND gs.deleted_at IS NULL AND (gs.submitted_at >= ? OR gs.on_global_since >= ?)`, oldest, oldest);

            for (const row of due) {
                try {
                    await FriendPassedService.digest(row, start(row), today, now, arrivals, on.get(row.user_id) === true);
                } catch (error) {
                    logError(`FriendPassedService digest for ${row.user_id} failed:`, error);
                }
            }
        } catch (error) {
            logError('FriendPassedService.sweep error:', error);
        }
    }

    /**
     * This player was just told, in another message, that this score beat theirs
     * (`rankDethroned`): the digest leaves it out. Only the score is kept, so no
     * second person is named. Nothing to do for a player without the alert.
     */
    static async alreadyTold(userId: string, score: number): Promise<void> {
        const db = await getDatabase();
        await db.run(`UPDATE friend_passed_digests SET told_scores = json_insert(told_scores, '$[#]', ?) WHERE user_id = ?`,
            score, await IdentityLinkService.resolveCanonical(userId));
    }

    /** Everyone with the alert on, and whether their browser gets notifications too. */
    private static async optedIn(): Promise<Map<string, boolean>> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ discord_user_id: string; notification_prefs: string }>>(
            `SELECT discord_user_id, notification_prefs FROM user_preferences WHERE notification_prefs LIKE '%friendPassed%'`);
        const on = new Map<string, boolean>();
        for (const row of rows) {
            try {
                const prefs = JSON.parse(row.notification_prefs);
                if (prefs.friendPassed === true) on.set(row.discord_user_id, prefs.webPush === true);
            } catch { /* unreadable prefs: not switched on */ }
        }
        return on;
    }

    private static async digest(
        row: DigestRow, since: number, today: string, now: Date, arrivals: ScoreRow[], webPush: boolean,
    ): Promise<void> {
        const db = await getDatabase();
        const claim = await db.run(
            'UPDATE friend_passed_digests SET last_day = ? WHERE user_id = ? AND last_day IS NOT ?', today, row.user_id, today);
        if (claim.changes !== 1) return;

        const told = new Set<number>(JSON.parse(row.told_scores));
        const passes = (await FriendPassedService.passesFor(row.user_id, since, now.getTime(), arrivals))
            .filter(p => !told.has(p.score));
        if (passes.length > 0) {
            const sent = await NotificationService.notify({
                userId: row.user_id, type: 'friendPassed', ...await FriendPassedService.compose(passes),
            });
            // Not delivered: tomorrow's digest starts from the same place. A player
            // with web push on got it there, whatever became of the Discord message.
            if (!sent && !webPush) return;
        }
        await db.run(`UPDATE friend_passed_digests SET since = ?, told_scores = '[]' WHERE user_id = ?`, now.toISOString(), row.user_id);
    }

    /** Every player this one follows who passed them after `since` and is still above, newest first. */
    private static async passesFor(userId: string, since: number, now: number, arrivals: ScoreRow[]): Promise<Pass[]> {
        // A pass from before the follow is not news from somebody you follow.
        const follows = new Map((await FriendsService.getFriends(userId))
            .map(f => [f.friend_user_id, Math.max(since, utcMs(f.created_at) ?? 0)]));
        const games = new Set(arrivals.filter(a => (utcMs(a.arrived) ?? 0) > (follows.get(a.owner) ?? Infinity)).map(a => a.game));
        if (games.size === 0) return [];

        const me = await IdentityLinkService.resolveCanonical(userId);
        const db = await getDatabase();
        const rows = await db.all<ScoreRow[]>(
            `SELECT * FROM (${BOARD_ROWS}
                AND gs.global_game_id IN (SELECT value FROM json_each(?))
                AND (gs.deleted_at IS NULL OR gs.deleted_at >= ?))
              WHERE owner IN (SELECT value FROM json_each(?))`,
            JSON.stringify([...games]), dateOf(since), JSON.stringify([me, ...follows.keys()]),
        );
        const boards = new Map<string, Map<string, ScoreRow[]>>();
        for (const r of rows) {
            const key = `${r.game}|${r.category}`;
            const board = boards.get(key) ?? boards.set(key, new Map()).get(key)!;
            (board.get(r.owner) ?? board.set(r.owner, []).get(r.owner)!).push(r);
        }
        const times = (list: ScoreRow[]): BoardRow[] => list.map(r => (
            { score: r.score, from: utcMs(r.arrived) ?? 0, until: utcMs(r.deleted_at) }));

        const passes: Pass[] = [];
        for (const board of boards.values()) {
            const mine = board.get(me);
            if (!mine) continue;
            for (const [friend, theirs] of board) {
                if (friend === me) continue;
                const pass = passOn(times(mine), times(theirs), follows.get(friend)!, now);
                if (pass) passes.push({ friend, game: theirs[0]!.game, name: theirs[0]!.name, category: theirs[0]!.category, ...pass });
            }
        }
        return passes.sort((a, b) => b.at - a.at);
    }

    private static async compose(passes: Pass[]): Promise<{ message: string; pushBody: string; pushUrl: string }> {
        const labels = await resolveUserLabels(passes.map(p => p.friend));
        const nameOf = (p: Pass) => labels[p.friend] ?? 'A player you follow';
        const first = passes[0]!;
        const firstLine = `${nameOf(first)} beat your ${first.name} score by ${abbrevScore(first.margin)}`;
        if (passes.length === 1) {
            const url = globalBoardUrl(first.game, first.category);
            return {
                message: `**${escapeMd(nameOf(first))}** beat your **${escapeMd(first.name)}** score by ${abbrevScore(first.margin)}.\n${url}`,
                pushBody: `${firstLine}.`, pushUrl: url,
            };
        }
        const url = friendsBoardUrl();
        const more = passes.length - MAX_LINES;
        const lines = passes.slice(0, MAX_LINES).map(p =>
            `• **${escapeMd(nameOf(p))}** beat your [${escapeMd(p.name)}](<${globalBoardUrl(p.game, p.category)}>) score by ${abbrevScore(p.margin)}`);
        return {
            message: `Players you follow passed you on the Global Scoreboard:\n${lines.join('\n')}`
                + `${more > 0 ? `\nand ${more} more` : ''}\n${url}`,
            pushBody: `${firstLine}, and ${passes.length - 1} more.`, pushUrl: url,
        };
    }
}
