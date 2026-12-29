import { useState } from 'react';
import { api } from '../lib/api';
import Panel from './parts/Panel';
import Button from './parts/Button';
import RoomGameLinkChooser from './RoomGameLinkChooser';
import UnusedCatalogueRows from './UnusedCatalogueRows';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { CHECK_TEXT, type HealthCheckKey, type HealthReport, type HealthRow } from '../lib/catalogueHealth';

/**
 * C23.1 (ADR 0053 decision 7) — Super Admin -> Global Catalogue -> Catalogue health.
 *
 * Each line is one way the catalogue falls short of "one row per real
 * game, anchored on a source id", with how many rows it holds now and how that
 * compares with the last nightly snapshot. The nightly pass (after the catalogue
 * syncs) stores the counts and alerts the operator when one of them rose.
 * Read-only, but for two lists: the room games of a shared name (C23.4.3), where
 * a person says which catalogue game each one is (`RoomGameLinkChooser`), and the
 * rows nothing uses (C23.6), which can be ticked and deleted (`UnusedCatalogueRows`).
 */

function makerYear(r: { manufacturer: string | null; year: number | null }): string {
  const parts = [r.manufacturer, r.year ? String(r.year) : null].filter(Boolean);
  return parts.length ? parts.join(' ') : 'maker and year unknown';
}

function idsOf(r: HealthRow): string {
  const ids = [
    r.vps_id && `VPS ${r.vps_id}`,
    r.opdb_id && `OPDB ${r.opdb_id}`,
    r.igdb_id && `IGDB ${r.igdb_id}`,
    r.atgames_id && `AtGames ${r.atgames_id}`,
    r.ra_id && `RA ${r.ra_id}`,
    r.ipdb_url && 'IPDB',
  ].filter(Boolean);
  return ids.length ? ids.join(' · ') : 'no source id';
}

function Change({ now, before }: { now: number; before: number | undefined }) {
  if (before === undefined) return null;
  const d = now - before;
  if (d === 0) return <span className="text-[13px] text-muted">same as last night</span>;
  return (
    <span className={`text-[13px] ${d > 0 ? 'ink-danger' : 'text-neon-cyan'}`}>
      {d > 0 ? `+${d}` : `${d}`} since last night
    </span>
  );
}

export default function CatalogueHealthCard() {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<HealthCheckKey>>(new Set());

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await api.get<HealthReport>('/admin/catalogue/health'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check the catalogue');
    } finally {
      setLoading(false);
    }
  };

  const toggle = (key: HealthCheckKey) => setOpen(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  return (
    <Panel wide title="Catalogue health">
      <p className="mt-0 mb-3 max-w-[90ch] text-sm text-muted">
        Each line is one way the catalogue falls short of one row per real game, anchored on a source id
        (VPS first for pinball). All but the last should fall to zero. Every night after the catalogue syncs the
        counts are stored, and a rise sends the operator alert.
      </p>
      <div className="flex items-center gap-3 flex-wrap mb-3">
        <Button variant="secondary" size="sm" onClick={load} disabled={loading}>
          <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : ''} />
          {report ? 'Check again' : 'Check the catalogue'}
        </Button>
        {report && (
          <span className="text-sm text-muted">
            {report.approvedRows} approved rows ·{' '}
            {report.previous
              ? `compared with the night of ${new Date(report.previous.takenAt.replace(' ', 'T') + 'Z').toLocaleString()}`
              : 'no night stored yet'}
          </span>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-0 mb-3 text-sm ink-danger">{error}</p>
      )}

      {report && (
        <ul className="m-0 list-none space-y-2 p-0" data-testid="catalogue-health">
          {report.checks.map(c => {
            const text = CHECK_TEXT[c.key];
            const isOpen = open.has(c.key);
            const nothingInIt = c.count === 0 && !c.linked?.length;
            return (
              <li key={c.key} className="rounded bg-raised/60 px-3 py-3">
                <button
                  type="button"
                  onClick={() => toggle(c.key)}
                  aria-expanded={isOpen}
                  disabled={nothingInIt}
                  className="part-focus flex w-full cursor-pointer items-start gap-2 rounded text-left disabled:cursor-default pointer-coarse:min-h-11"
                >
                  {!nothingInIt
                    ? (isOpen ? <ChevronDown size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> : <ChevronRight size={16} className="mt-0.5 shrink-0" aria-hidden="true" />)
                    : <span className="w-4 shrink-0" />}
                  <span className="flex-1 min-w-0">
                    <span className="flex items-baseline gap-x-3 gap-y-1 flex-wrap">
                      <span className="font-medium">{text.label}</span>
                      <span className={`font-display font-bold ${c.count === 0 ? 'text-muted' : c.alerts ? 'ink-lead' : 'text-primary'}`}>
                        {c.count}
                      </span>
                      <Change now={c.count} before={report.previous?.counts[c.key]} />
                    </span>
                    <span className="mt-0.5 block text-[13px] text-muted">{text.about}</span>
                  </span>
                </button>
                {isOpen && (
                  <div className="mt-3 sm:pl-6">
                    {c.items.length < c.count && (
                      <p className="mt-0 mb-1 text-[13px] text-muted">The first {c.items.length} of {c.count}.</p>
                    )}
                    {c.key === 'room_games_tied' && (
                      <RoomGameLinkChooser tied={c.items} linked={c.linked ?? []} onChanged={load} />
                    )}
                    {c.key === 'no_id_unused' && (
                      <UnusedCatalogueRows items={c.items.flatMap(i => i.rows)} onChanged={load} />
                    )}
                    {c.key !== 'room_games_tied' && c.key !== 'no_id_unused' && <ul className="m-0 list-none space-y-1.5 p-0">
                      {c.items.map((item, i) => (
                        <li key={item.label ?? item.rows[0]?.id ?? i} className="text-sm">
                          {item.label && item.rows.length > 1 && (
                            <div className="text-[13px] text-muted">{item.label}</div>
                          )}
                          {item.rows.map(r => (
                            <div key={r.id} className="flex flex-wrap gap-x-2">
                              <a href={`/games/${r.id}`} target="_blank" rel="noreferrer" className="text-neon-cyan hover:underline wrap-anywhere">
                                {r.name}
                              </a>
                              <span className="text-muted">{makerYear(r)}</span>
                              <span className="self-center text-[13px] text-muted wrap-anywhere">
                                {idsOf(r)} · {r.imported_from ? `from ${r.imported_from}` : 'no source'}
                              </span>
                            </div>
                          ))}
                        </li>
                      ))}
                    </ul>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
