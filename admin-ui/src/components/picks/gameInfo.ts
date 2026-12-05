import { useCallback, useEffect, useRef, useState } from 'react';
import type { GameAvailabilityEntry } from './types';

/**
 * A51.4: what the Picks page's hover card, game pop-up and table chooser show
 * beyond the list row: the game's catalogue facts (`GET /api/global/games/:id`)
 * and its VPS tables (`GET /api/global/games/:id/tables`). Both are fetched
 * lazily, the first time a game's card, pop-up, Pick or queue row needs them,
 * and kept per game id for the visit: never one fetch per list row on load.
 */

/** One VPS table of a game (`/api/global/games/:id/tables`). */
export interface VpsTable {
  vpsTableId: string;
  name: string | null;
  authors: string[];
  version: string | null;
  tableFormat: string | null;
  features: string[];
  updatedAt: string | null;
  /** Our copy of VPS's picture (copied on first view), or null. */
  imageUrl: string | null;
  /** VPS's note, plain text. */
  note: string | null;
  downloadUrls: string[];
  downloadHost: string | null;
}

/** The catalogue facts the card and pop-up read (`/api/global/games/:id`). */
export interface GameMeta {
  manufacturer: string | null;
  year: number | null;
  platforms: string[];
  subtype: string | null;
  players: number | null;
  designers: string[];
  themes: string[];
  features: string[];
  wheelImage: boolean;
}

export interface GameTables {
  tables: VpsTable[];
  hasRom: boolean;
}

/** `undefined` = not asked yet, `'loading'`, `'failed'`, or the answer. */
type Slot<T> = T | 'loading' | 'failed' | undefined;

export interface GameInfoView {
  meta: GameMeta | null;
  /** null while loading (or never asked); [] when it failed or VPS lists none. */
  tables: VpsTable[] | null;
  hasRom: boolean;
  tablesFailed: boolean;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function parseTable(raw: Record<string, unknown>): VpsTable | null {
  if (typeof raw?.vpsTableId !== 'string') return null;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
  return {
    vpsTableId: raw.vpsTableId,
    name: str(raw.name),
    authors: strings(raw.authors),
    version: str(raw.version),
    tableFormat: str(raw.tableFormat),
    features: strings(raw.features),
    updatedAt: str(raw.updatedAt),
    imageUrl: str(raw.imageUrl),
    note: str(raw.note),
    downloadUrls: strings(raw.downloadUrls),
    downloadHost: str(raw.downloadHost),
  };
}

async function fetchTables(id: string): Promise<GameTables> {
  const res = await fetch(`/api/global/games/${encodeURIComponent(id)}/tables`);
  if (!res.ok) throw new Error(`tables ${res.status}`);
  const body = await res.json();
  const list = Array.isArray(body?.tables) ? (body.tables as Record<string, unknown>[]) : [];
  return {
    tables: list.map(parseTable).filter((t): t is VpsTable => t !== null),
    hasRom: body?.hasRom === true,
  };
}

async function fetchMeta(id: string): Promise<GameMeta> {
  const res = await fetch(`/api/global/games/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`game ${res.status}`);
  const g = await res.json();
  if (!g || typeof g !== 'object' || Array.isArray(g)) throw new Error('unexpected game body');
  return {
    manufacturer: typeof g.manufacturer === 'string' && g.manufacturer ? g.manufacturer : null,
    year: typeof g.year === 'number' && g.year ? g.year : null,
    platforms: strings(g.platforms),
    subtype: typeof g.subtype === 'string' && g.subtype ? g.subtype : null,
    players: typeof g.players === 'number' && g.players > 0 ? g.players : null,
    designers: strings(g.designers),
    themes: strings(g.themes),
    features: strings(g.features),
    wheelImage: typeof g.wheel_image_path === 'string' && g.wheel_image_path !== '',
  };
}

/**
 * The page's per-game cache. `ensure(id)` starts both fetches once;
 * `loadTables(id)` resolves with the tables (null when the fetch failed), for
 * the Pick button that must know how many there are before it opens anything.
 */
export function useGameInfo() {
  const [tables, setTables] = useState<Record<string, Slot<GameTables>>>({});
  const [meta, setMeta] = useState<Record<string, Slot<GameMeta>>>({});
  const tablePromises = useRef(new Map<string, Promise<GameTables | null>>());
  const metaStarted = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const loadTables = useCallback((id: string): Promise<GameTables | null> => {
    const known = tablePromises.current.get(id);
    if (known) return known;
    setTables(prev => ({ ...prev, [id]: 'loading' }));
    const p = fetchTables(id)
      .then(t => { if (alive.current) setTables(prev => ({ ...prev, [id]: t })); return t; })
      .catch(() => {
        if (alive.current) setTables(prev => ({ ...prev, [id]: 'failed' }));
        // A failure is not kept: the next ask tries again.
        tablePromises.current.delete(id);
        return null;
      });
    tablePromises.current.set(id, p);
    return p;
  }, []);

  const loadMeta = useCallback((id: string) => {
    if (metaStarted.current.has(id)) return;
    metaStarted.current.add(id);
    setMeta(prev => ({ ...prev, [id]: 'loading' }));
    fetchMeta(id)
      .then(m => { if (alive.current) setMeta(prev => ({ ...prev, [id]: m })); })
      .catch(() => {
        // Forgotten, like a failed tables fetch, so the next open asks again.
        metaStarted.current.delete(id);
        if (alive.current) setMeta(prev => ({ ...prev, [id]: 'failed' }));
      });
  }, []);

  const ensure = useCallback((id: string | null | undefined) => {
    if (!id) return;
    void loadTables(id);
    loadMeta(id);
  }, [loadTables, loadMeta]);

  const view = useCallback((id: string | null | undefined): GameInfoView => {
    const t = id ? tables[id] : undefined;
    const m = id ? meta[id] : undefined;
    const settled = t && t !== 'loading' && t !== 'failed' ? t : null;
    return {
      meta: m && m !== 'loading' && m !== 'failed' ? m : null,
      tables: settled ? settled.tables : t === 'failed' ? [] : null,
      hasRom: settled?.hasRom ?? false,
      tablesFailed: t === 'failed',
    };
  }, [tables, meta]);

  return { ensure, loadTables, view };
}

export type GameInfoStore = ReturnType<typeof useGameInfo>;

// --- Words ------------------------------------------------------------------

/** "Bord", "Bord and 1 other", "Balutito and 11 others". */
export function shortAuthors(authors: string[]): string {
  const list = authors.filter(a => a.trim());
  if (list.length === 0) return 'author not listed';
  if (list.length === 1) return list[0]!;
  const more = list.length - 1;
  return `${list[0]} and ${more} other${more === 1 ? '' : 's'}`;
}

/** "v1.8", or the table's name when VPS gives no version. */
export function versionLabel(t: VpsTable): string {
  if (t.version) return /^v/i.test(t.version) ? t.version : `v${t.version}`;
  return t.name ?? 'this table';
}

/** "table v2.0 by Bord and 1 other": the queue's line for a chosen table. */
export function tableLine(t: VpsTable): string {
  return t.authors.length ? `table ${versionLabel(t)} by ${shortAuthors(t.authors)}` : `table ${versionLabel(t)}`;
}

/** "29 Oct 2026", or null. */
export function updatedLabel(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // VPS dates are days (midnight UTC): read them in UTC so no time zone moves them a day.
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

const SUBTYPES: Record<string, string> = { SS: 'Solid state', EM: 'Electro-mechanical', PM: 'Pure mechanical' };

/** "Solid state, 4 players, designed by Barry Oursler". */
export function typeLine(meta: GameMeta | null): string | null {
  if (!meta) return null;
  const parts: string[] = [];
  const sub = meta.subtype ? SUBTYPES[meta.subtype.toUpperCase()] : undefined;
  if (sub) parts.push(sub);
  if (meta.players) parts.push(`${meta.players} player${meta.players === 1 ? '' : 's'}`);
  const ds = meta.designers.filter(d => d.trim());
  if (ds.length) parts.push(`designed by ${ds.length === 1 ? ds[0] : `${ds.slice(0, -1).join(', ')} and ${ds[ds.length - 1]}`}`);
  return parts.length ? parts.join(', ') : null;
}

/** "backglass, PuP pack, ROM, wheel art": what the catalogue knows comes with the game. */
export function comesWith(meta: GameMeta | null, hasRom: boolean): string | null {
  if (!meta) return null;
  const f = new Set(meta.features.map(x => x.toLowerCase()));
  const out: string[] = [];
  if (f.has('has_backglass')) out.push('backglass');
  if (f.has('has_puppack')) out.push('PuP pack');
  if (hasRom || f.has('requires_rom')) out.push('ROM');
  if (meta.wheelImage) out.push('wheel art');
  return out.length ? out.join(', ') : null;
}

/** "3 tables on VPS". */
export function tableCountLabel(n: number): string {
  return `${n} table${n === 1 ? '' : 's'} on VPS`;
}

/** The owners line: a count, never names (owner ruling 2026-08-24). */
export function ownersLine(n: number | undefined): string {
  const c = n ?? 0;
  if (c <= 0) return 'Nobody on Arcaid has it yet';
  return `${c} player${c === 1 ? '' : 's'} on Arcaid ${c === 1 ? 'has' : 'have'} it`;
}

/** "Bally · 1990", or the A51.2 label when another game shares the name. */
export function makerLine(g: GameAvailabilityEntry): string | null {
  if (g.disambiguation) return g.disambiguation;
  const parts = [g.manufacturer, g.year != null ? String(g.year) : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

export function statusLine(g: GameAvailabilityEntry): { text: string; cls: string } {
  if (g.available) return { text: 'Available to pick', cls: 'text-neon-green' };
  const d = g.daysUntilAvailable;
  return { text: `On cooldown, ${d} day${d === 1 ? '' : 's'} left`, cls: 'text-neon-amber' };
}

export function ratingLine(g: GameAvailabilityEntry): string | null {
  const n = g.rating_count ?? 0;
  if (n <= 0) return null;
  return `${(g.avg_rating ?? 0).toFixed(1)} from ${n} rating${n === 1 ? '' : 's'}`;
}
