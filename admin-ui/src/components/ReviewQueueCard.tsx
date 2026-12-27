import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useConfirm } from '../hooks/useConfirm';
import NeonCard from './NeonCard';
import NeonButton from './NeonButton';
import { ArrowRight, Check, GitMerge, RefreshCw, Search } from 'lucide-react';
import { catalogueImageFor } from '../lib/catalogueImage';
import { catalogueTypeLabel } from '../lib/catalogueType';
import { getLegacyPlatformLabel } from '../lib/scoreProvenance';
import type { SameNameGame } from '../lib/sameName';
import SameNameNote from './SameNameNote';

/**
 * C23.3.3 (ADR 0053 decision 3) — Super Admin -> Global Catalogue -> New games
 * to review.
 *
 * When Steam, AtGames, the Wizard or FX brings a pinball table the catalogue
 * cannot place on a game it already has, and no VPS id anchors it, the import
 * makes a PROVISIONAL game: players can use it at once, and it waits here.
 * The owner keeps it (a game VPS really lacks) or merges it into the right
 * game; a merge moves its scores, ratings and room links, and the next import
 * of that table lands on the survivor. Real machines only OPDB lists are never
 * queued (owner 2026-12-03).
 *
 * C20.2.1: video and arcade games a room admin typed in by hand wait here too,
 * usable meanwhile. Their card names the room, and merges only into another
 * video or arcade game; a pinball card only into pinball.
 */

interface Candidate {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  vps_id: string | null;
  imported_from: string | null;
  type: string;
  platforms: string[];
}

interface ReviewItem {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  imported_from: string | null;
  provisional_since: string;
  records: Array<{ source: string; key: string; name: string | null }>;
  candidates: Candidate[];
  globalScores: number;
  type: string;
  platforms: string[];
  image_url: string | null;
  local_image_path: string | null;
  wheel_image_path: string | null;
  /** The room that typed it in; null for a game an import made. */
  added_by_room: { name: string; slug: string } | null;
  /** The same name on the other side of the pinball line. A note, never a merge target. */
  same_name?: SameNameGame[];
}

interface MergeResult {
  merged: Array<{ sourceId: string; targetId: string; scoresMoved: number }>;
  failed: Array<{ sourceId: string; targetId: string; error: string }>;
}

const SOURCE_NAME: Record<string, string> = {
  'steam-pinball': 'Steam',
  atgames: 'AtGames',
  wizard: 'Wizard',
  'fx-vr': 'Pinball FX VR',
  'fx-classic-vr': 'Pinball FX Classic VR',
  steam: 'Steam',
  mame: 'Arcade list (MAME)',
  ra: 'RetroAchievements',
  igdb: 'IGDB',
};

/** "Arcade · Namco 1981 · NES": what tells two games apart. A Set, so an arcade game on Arcade says it once. */
function facts(g: { type: string; manufacturer: string | null; year: number | null; platforms: string[] }): string {
  return [...new Set([catalogueTypeLabel(g.type), makerYear(g), ...g.platforms.map(p => getLegacyPlatformLabel(p))])].join(' · ');
}

function makerYear(g: { manufacturer: string | null; year: number | null }): string {
  const parts = [g.manufacturer, g.year ? String(g.year) : null].filter(Boolean);
  return parts.length ? parts.join(' ') : 'maker and year unknown';
}

function since(iso: string): string {
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
}

export default function ReviewQueueCard() {
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloads, setReloads] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [ask, confirmDialog] = useConfirm();

  useEffect(() => {
    let live = true;
    api.get<{ items: ReviewItem[] }>('/admin/catalogue/review')
      .then(data => { if (live) setItems(data.items); })
      .catch(err => { if (live) setError(err instanceof Error ? err.message : 'Could not load the games to review'); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [reloads]);

  const load = () => {
    setLoading(true);
    setError(null);
    setReloads(n => n + 1);
  };

  const keep = async (item: ReviewItem) => {
    setBusy(item.id);
    setError(null);
    try {
      await api.post('/admin/catalogue/review/keep', { ids: [item.id] });
      setNote(`Kept "${item.name}" as a new game.`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not keep the game');
    } finally {
      setBusy(null);
    }
  };

  const merge = async (item: ReviewItem, target: Candidate) => {
    if (!await ask({
      title: `Merge "${item.name}" into "${target.name}"?`,
      message: `Its scores, ratings and room links move to "${target.name}", and its name becomes a search alias. This cannot be undone.`,
      confirmLabel: 'Merge',
    })) return;
    setBusy(item.id);
    setError(null);
    try {
      const res = await api.post<MergeResult>('/admin/catalogue/review/merge', { pairs: [{ sourceId: item.id, targetId: target.id }] });
      setNote(res.failed.length > 0 ? res.failed[0]!.error : `Merged "${item.name}" into "${target.name}".`);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Merge failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <NeonCard glowColor="cyan" className="mb-6" title="New games to review">
      {confirmDialog}
      <p className="text-sm text-muted mb-3">
        Pinball tables an import (Steam, AtGames, the Wizard, FX) could not match to a game already in the catalogue,
        and video or arcade games a room admin added by hand. Players can use them already. Keep one if it really is
        a new game, or merge it into the right game: its scores, ratings and room links move there, and the next
        import of a merged table lands there too.
      </p>
      <div className="flex items-center gap-3 flex-wrap mb-3">
        <NeonButton variant="secondary" onClick={load} disabled={loading || !!busy} className="flex items-center gap-2">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          Reload
        </NeonButton>
        {items && <span className="text-sm text-muted" data-testid="review-count">{items.length} waiting</span>}
      </div>

      {error && (
        <div role="alert" className="mb-3 p-3 rounded bg-red-900/30 border border-red-700 text-red-300 text-sm">{error}</div>
      )}
      {note && <div className="mb-3 p-3 rounded bg-raised border border-border text-sm" role="status">{note}</div>}

      {items && items.length === 0 && (
        <div className="text-muted text-center py-6 text-sm">Nothing waiting. New tables an import cannot match, and games rooms add by hand, show up here.</div>
      )}

      {items && items.length > 0 && (
        <ul className="space-y-2">
          {items.map(item => (
            <ReviewRow
              key={item.id}
              item={item}
              busy={busy === item.id}
              disabled={!!busy}
              onKeep={() => keep(item)}
              onMerge={t => merge(item, t)}
            />
          ))}
        </ul>
      )}
    </NeonCard>
  );
}

function ReviewRow({ item, busy, disabled, onKeep, onMerge }: {
  item: ReviewItem;
  busy: boolean;
  disabled: boolean;
  onKeep: () => void;
  onMerge: (t: Candidate) => void;
}) {
  const [searching, setSearching] = useState(false);
  const from = item.added_by_room
    ? `added by hand in ${item.added_by_room.name}`
    : item.imported_from === 'manual' ? 'added by hand' : `from ${SOURCE_NAME[item.imported_from ?? ''] ?? item.imported_from ?? 'an import'}`;
  const picture = catalogueImageFor(item);

  return (
    <li className="border border-border rounded p-3 bg-raised" data-testid={`review-${item.id}`}>
      <div className="flex flex-col sm:flex-row items-start gap-3">
        {picture && <img src={picture} alt="" className="h-16 w-16 shrink-0 rounded object-cover border border-border" />}
        <div className="min-w-0 flex-1">
          <div className="font-medium break-words">{item.name}</div>
          <div className="text-xs text-muted">{facts(item)}</div>
          <div className="text-xs text-muted">
            {from}, {since(item.provisional_since)}
            {item.globalScores > 0 ? ` · ${item.globalScores} Global score${item.globalScores === 1 ? '' : 's'}` : ''}
          </div>
          {item.records.length > 0 && (
            <div className="text-xs text-faint break-all">
              {item.records.map(r => `${SOURCE_NAME[r.source] ?? r.source} ${r.key}`).join(' · ')}
            </div>
          )}
          <SameNameNote game={item} others={item.same_name} className="mt-1.5" />
          <NeonButton
            variant="secondary"
            onClick={onKeep}
            disabled={disabled}
            className="mt-2 text-xs py-1 px-3 inline-flex items-center gap-1.5"
          >
            <Check size={13} aria-hidden="true" /> {busy ? 'Working…' : 'Keep as a new game'}
          </NeonButton>
        </div>
        <ArrowRight size={16} className="mt-1 shrink-0 text-muted hidden sm:block" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          {item.candidates.length > 0 ? (
            <div className="text-xs text-muted">
              <div className="mb-1">Games with this name:</div>
              <div className="flex flex-col gap-1.5">
                {item.candidates.map(c => (
                  <button
                    key={c.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => onMerge(c)}
                    className="px-2 py-1 rounded border border-border hover:border-neon-cyan text-primary text-left inline-flex items-start gap-1.5"
                  >
                    <GitMerge size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>
                      Merge into <span className="break-words">{c.name}</span>
                      <span className="text-muted"> · {facts(c)}{c.vps_id ? ` · VPS ${c.vps_id}` : ''}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="text-xs text-muted">No other {item.type === 'pinball' ? 'pinball table' : 'video or arcade game'} in the catalogue has this name. Search if it is one under another name.</div>
          )}
          <button
            type="button"
            onClick={() => setSearching(v => !v)}
            className="text-xs text-neon-cyan hover:underline mt-1 inline-flex items-center gap-1"
          >
            <Search size={12} aria-hidden="true" /> {searching ? 'Close search' : 'Find another game'}
          </button>
          {searching && (
            <GameSearch
              initial={item.name}
              excludeId={item.id}
              type={item.type}
              disabled={disabled}
              onPick={t => { setSearching(false); onMerge(t); }}
            />
          )}
        </div>
      </div>
    </li>
  );
}

function GameSearch({ initial, excludeId, type, disabled, onPick }: {
  initial: string;
  excludeId: string;
  /** The reviewed game's type: only its own kind is offered. */
  type: string;
  disabled: boolean;
  onPick: (t: Candidate) => void;
}) {
  const [q, setQ] = useState(initial.replace(/\s*[-,(].*$/, ''));
  const [found, setFound] = useState<Candidate[] | null>(null);
  const hits = q.trim().length >= 2 ? found?.filter(h => h.id !== excludeId) ?? null : null;

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    let live = true;
    const t = setTimeout(() => {
      api.get<{ games: Candidate[] }>(`/admin/catalogue/review/targets?q=${encodeURIComponent(term)}&type=${encodeURIComponent(type)}`)
        .then(res => { if (live) setFound(res.games); })
        .catch(() => { if (live) setFound([]); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q, type]);

  return (
    <div className="mt-2">
      <input
        type="text"
        value={q}
        onChange={e => setQ(e.target.value)}
        placeholder="Search the catalogue…"
        aria-label="Search the catalogue for the game to merge into"
        className="w-full px-3 py-1.5 bg-surface border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan"
      />
      {hits && hits.length === 0 && <div className="text-xs text-muted mt-1">No catalogue game matches.</div>}
      {hits && hits.length > 0 && (
        <ul className="mt-1 space-y-1">
          {hits.map(h => (
            <li key={h.id}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPick(h)}
                className="w-full text-left text-xs px-2 py-1 rounded border border-border hover:border-neon-cyan"
              >
                <span className="text-primary break-words">Merge into {h.name}</span>
                <span className="text-muted"> · {facts(h)}{h.vps_id ? ` · VPS ${h.vps_id}` : h.type === 'pinball' ? ' · no VPS id' : ''}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
