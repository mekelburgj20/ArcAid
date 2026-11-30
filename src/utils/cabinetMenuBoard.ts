/**
 * W132.8 (docs/cabinet-frames-plan.md "The launcher menu") - the list the
 * AtGames launcher (CE) shows on the backglass while the Witness tile is
 * highlighted: the SDK's `data/leaderboard.json`, which the cabinet writes
 * verbatim from `GET /api/witness/menu-board`.
 *
 * CE draws it in its own fixed style and never cuts a line: a long name runs
 * under the score, a long `accountName` runs left under the name. So every
 * line is cut here, by an estimate of its WIDTH in CE's font, measured on the
 * owner's 4KP (firmware 6.1.30, 2026-11-29): about 10 ordinary capitals beside
 * a 7-digit score, about 8 W or M, 16 narrow I; fewer beside a longer score;
 * about 12 capitals in the small line under the score. Cut, never an ellipsis.
 */

/** Rows CE shows (it accepts up to 100 and draws 10). */
export const MENU_BOARD_ROWS = 10;

const NARROW = new Set([...'I1.,:;!\'|il ']);
const WIDE = new Set([...'WM@']);

/** Width of `text` in average capitals. */
export function menuTextWidth(text: string): number {
    let w = 0;
    for (const c of text) w += NARROW.has(c) ? 0.45 : WIDE.has(c) ? 1.3 : 1;
    return w;
}

/** Cut `text` to `budget` average capitals (no ellipsis; a trailing space is trimmed). */
export function fitMenuText(text: string, budget: number): string {
    let w = 0;
    let out = '';
    for (const c of text) {
        const cw = menuTextWidth(c);
        if (w + cw > budget + 1e-9) break;
        w += cw;
        out += c;
    }
    return out.trimEnd();
}

/** The name's room beside `score`: 10 capitals up to 7 digits, about 0.85 less for each digit more. */
export function nameBudget(score: number): number {
    const digits = String(Math.max(0, Math.trunc(score))).length;
    return 10 - Math.max(0, digits - 7) * 0.85;
}

/** The small line under the score. */
export const ACCOUNT_BUDGET = 12;

export interface MenuBoardRow {
    name: string;
    score: number;
    /** The small line under the score; omitted when empty. */
    accountName?: string;
}

/**
 * The file the cabinet writes as-is: the SDK format (`version` 1, `scores`
 * with `name`, integer `score`, optional `accountName`), printable ASCII only,
 * no quote or backslash in any value, at most MENU_BOARD_ROWS rows. An empty
 * list is a valid file CE shows nothing for.
 */
export function menuBoardJson(rows: readonly MenuBoardRow[]): string {
    const clean = (s: string) => s.replace(/[^\x20-\x7E]|["\\]/g, '').replace(/ {2,}/g, ' ').trim();
    const scores = rows.slice(0, MENU_BOARD_ROWS).flatMap(r => {
        const name = fitMenuText(clean(r.name), nameBudget(r.score));
        const score = Math.trunc(r.score);
        if (!name || !Number.isSafeInteger(score) || score < 0) return [];
        const account = r.accountName ? fitMenuText(clean(r.accountName), ACCOUNT_BUDGET) : '';
        return [account ? { name, score, accountName: account } : { name, score }];
    });
    return JSON.stringify({ version: 1, scores });
}
