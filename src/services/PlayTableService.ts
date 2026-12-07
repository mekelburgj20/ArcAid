import { getDatabase } from '../database/database.js';

/**
 * A51.5: the VPS table a pick named (`games.picked_vps_table_id`, A51.2), as
 * the scoreboard card and the "Now Active" posts say it: "Play: <authors>
 * v<version>" with the table's first download link. A suggestion, never a
 * rule (owner 2026-12-04): nothing here gates a score.
 *
 * The label is built here once, so the card and Discord say the same words.
 */
export interface PlayTable {
    vpsTableId: string;
    /** "JPSalas, Tom Tower v1.2"; the table's name when VPS lists no author or version. */
    label: string;
    /** The first download page VPS lists (http/https only), or null. */
    downloadUrl: string | null;
    /** That page's host without `www.` ("vpuniverse.com"), or null. */
    downloadHost: string | null;
}

interface TableRow {
    vps_table_id: string;
    name: string | null;
    authors: string | null;
    version: string | null;
    download_urls: string | null;
}

function parseStrings(s: string | null): string[] {
    try {
        const v = JSON.parse(s ?? '[]');
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
    } catch {
        return [];
    }
}

function webUrl(u: string): URL | null {
    try {
        const url = new URL(u);
        return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
    } catch {
        return null;
    }
}

/** "1.2" and "v1.2" both read "v1.2"; a version that is not a number ("Mod") stays as VPS wrote it. */
export function versionText(version: string | null | undefined): string | null {
    const v = (version ?? '').trim();
    if (!v) return null;
    return /^\d/.test(v) ? `v${v}` : v;
}

export function playTableFromRow(row: TableRow): PlayTable {
    const authors = parseStrings(row.authors).map(a => a.trim());
    const version = versionText(row.version);
    const who = authors.join(', ');
    const label = [who, version].filter(Boolean).join(' ')
        || (row.name ?? '').trim()
        || 'the chosen table';
    const first = parseStrings(row.download_urls).map(webUrl).find((u): u is URL => !!u) ?? null;
    return {
        vpsTableId: row.vps_table_id,
        label,
        downloadUrl: first ? first.toString() : null,
        downloadHost: first ? first.hostname.replace(/^www\./, '') : null,
    };
}

export class PlayTableService {
    /** The tables these VPS table ids name, in one read. An id with no row is left out. */
    static async forTableIds(ids: Array<string | null | undefined>): Promise<Map<string, PlayTable>> {
        const unique = [...new Set(ids.filter((x): x is string => !!x))];
        const out = new Map<string, PlayTable>();
        if (unique.length === 0) return out;
        const db = await getDatabase();
        const rows = await db.all<TableRow[]>(
            `SELECT vps_table_id, name, authors, version, download_urls
               FROM global_game_tables WHERE vps_table_id IN (${unique.map(() => '?').join(',')})`,
            ...unique,
        );
        for (const r of rows) out.set(r.vps_table_id, playTableFromRow(r));
        return out;
    }

    /** The table one game's pick named, or null (no pick of a table, or VPS no longer lists it). */
    static async forGame(gameId: string | null | undefined): Promise<PlayTable | null> {
        if (!gameId) return null;
        const db = await getDatabase();
        const game = await db.get<{ picked_vps_table_id: string | null }>(
            'SELECT picked_vps_table_id FROM games WHERE id = ?', gameId,
        );
        if (!game?.picked_vps_table_id) return null;
        return (await this.forTableIds([game.picked_vps_table_id])).get(game.picked_vps_table_id) ?? null;
    }

    /**
     * The line a "Now Active" post adds: `Play: **JPSalas v1.2** · [Download](url)`.
     * Null when the game names no table. Never throws: a post goes out without it.
     */
    static async discordLineForGame(gameId: string | null | undefined): Promise<string | null> {
        try {
            const t = await this.forGame(gameId);
            return t ? discordPlayLine(t) : null;
        } catch {
            return null;
        }
    }

    /** `desc` with the game's play line under it, or `desc` unchanged. */
    static async withPlayLine(desc: string, gameId: string | null | undefined): Promise<string> {
        const line = await this.discordLineForGame(gameId);
        return line ? `${desc}\n\n${line}` : desc;
    }
}

/** Discord markdown for one table. A link's `(` `)` are escaped so Discord does not end it early. */
export function discordPlayLine(t: PlayTable): string {
    const label = t.label.replace(/([*_~`|\\[\]])/g, '\\$1');
    if (!t.downloadUrl) return `Play: **${label}**`;
    const href = t.downloadUrl.replace(/\(/g, '%28').replace(/\)/g, '%29');
    return `Play: **${label}** · [Download${t.downloadHost ? ` (${t.downloadHost})` : ''}](${href})`;
}
