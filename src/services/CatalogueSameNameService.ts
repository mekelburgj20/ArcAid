import { getDatabase } from '../database/database.js';
import { normalizeGameName } from '../utils/catalogueUtils.js';

/**
 * C20.2.2: the other approved games that carry a game's name, for the note a
 * super admin sees where they approve, edit or keep one ("Arcade 'Galaga' also
 * exists as a pinball table"). A note, never a refusal: pinball Galaga and
 * arcade Galaga are two games (ADR 0053), and telling them apart is the point.
 *
 * - **Another type**: the same normalized name, and a pinball table's name with
 *   "Pinball" after it ("Galaga Pinball", "Galaga (Pinball)"), which is how the
 *   pinball lists tell theirs apart.
 * - **The same type**: only the very same name (any letter case). The
 *   normalized name drops "Pro" and "Premium", so it would call every edition
 *   of a machine a namesake.
 *
 * Reads the stored `normalized_name` (indexed), a page of games at a time.
 */

export interface SameNameGame {
    id: string;
    name: string;
    type: string;
    manufacturer: string | null;
    year: number | null;
}

const PER_GAME = 4;
const CHUNK = 300;
const PINBALL_SUFFIX = / pinball$/;

/** Every key a game answers to: its own, and for a pinball table the one without "pinball". */
function keysOf(normalized: string, type: string): string[] {
    const bare = type === 'pinball' ? normalized.replace(PINBALL_SUFFIX, '') : normalized;
    return [...new Set([normalized, bare])].filter(Boolean);
}

export class CatalogueSameNameService {
    /** The namesakes of each game, in the order given. `id` null is a name being typed. */
    static async forGames(games: Array<{ id: string | null; name: string; type: string }>): Promise<SameNameGame[][]> {
        const wanted = games.map(g => ({ ...g, keys: keysOf(normalizeGameName(g.name), g.type) }));
        const all = [...new Set(wanted.flatMap(w => w.keys))];
        const byKey = new Map<string, SameNameGame[]>();
        const db = await getDatabase();
        for (let i = 0; i < all.length; i += CHUNK) {
            const chunk = all.slice(i, i + CHUNK);
            const asked = [...new Set(chunk.flatMap(k => [k, `${k} pinball`]))];
            const rows = await db.all<Array<SameNameGame & { key: string }>>(
                `SELECT id, name, type, manufacturer, year, normalized_name AS key FROM global_games
                  WHERE status = 'approved' AND normalized_name IN (${asked.map(() => '?').join(', ')})
                  ORDER BY type, year, name, id`,
                ...asked,
            );
            for (const { key, ...row } of rows) {
                for (const k of keysOf(key, row.type)) {
                    const held = byKey.get(k) ?? [];
                    if (!held.some(h => h.id === row.id)) byKey.set(k, [...held, row]);
                }
            }
        }
        return wanted.map(w => {
            const found = new Map(w.keys.flatMap(k => byKey.get(k) ?? []).map(r => [r.id, r]));
            return [...found.values()]
                .filter(r => r.id !== w.id
                    && (r.type !== w.type || r.name.trim().toLowerCase() === w.name.trim().toLowerCase()))
                // Another type first: that is the one a person mixes up.
                .sort((a, b) => Number(a.type === w.type) - Number(b.type === w.type))
                .slice(0, PER_GAME);
        });
    }

    static async forGame(game: { id: string | null; name: string; type: string }): Promise<SameNameGame[]> {
        return (await this.forGames([game]))[0] ?? [];
    }
}
