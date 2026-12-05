import { useState } from 'react';
import { ChevronDown, Star } from 'lucide-react';
import { comesWith, shortAuthors, tableCountLabel, updatedLabel, versionLabel, type GameMeta, type VpsTable } from './gameInfo';

/**
 * A51.4: what the game pop-up (`GameQuickView`) adds when the Picks page opens
 * it: the status, rating and owners beside the All-Time High, the themes and
 * what comes with the game, and the game's VPS tables. Each table row opens to
 * its picture, full authors, features, VPS's note, its download page and
 * "Pick this table". The pop-up stays on the Picks page.
 */

export interface QuickViewPickDetails {
  /** The A51.2 label when another game shares the name ("Original · 2022 · Balutito and team"). */
  label?: string | null;
  status: { text: string; cls: string };
  /** "4.4 from 3 ratings", or null when nobody has rated it. */
  rating: string | null;
  /** "3 players on Arcaid have it": a count, never names. */
  owners: string;
  meta: GameMeta | null;
  /** null while loading. */
  tables: VpsTable[] | null;
  hasRom: boolean;
  tablesFailed: boolean;
  /** "Pick this game" / "Pick and start": set only when the viewer can pick it here. */
  pickLabel?: string;
  /** The footer's Pick; gets the table that is open in the list, if any. */
  onPickGame?: (openTableId: string | null) => void;
  /** A table's own "Pick this table". */
  onPickTable?: (vpsTableId: string) => void;
}

/** The status, rating and owners column beside the All-Time High. */
export function QuickViewPickFacts({ details }: { details: QuickViewPickDetails }) {
  return (
    <div className="text-xs text-muted flex flex-col gap-0.5 sm:text-right" data-testid="quickview-pick-facts">
      <span className={details.status.cls}>{details.status.text}</span>
      <span>
        {details.rating ? (
          <><Star size={11} fill="currentColor" className="inline-block align-[-1px] text-neon-amber" aria-hidden="true" /> {details.rating}</>
        ) : 'Not rated yet'}
      </span>
      <span>{details.owners}</span>
    </div>
  );
}

/** Themes and "Comes with", when the catalogue knows them. */
export function QuickViewPickAbout({ details }: { details: QuickViewPickDetails }) {
  const themes = details.meta?.themes.filter(t => t.trim()) ?? [];
  const extras = comesWith(details.meta, details.hasRom);
  if (themes.length === 0 && !extras) return null;
  return (
    <div className="text-xs text-muted flex flex-col gap-1">
      {themes.length > 0 && <p className="break-words"><span className="text-faint">Themes</span> {themes.join(', ')}</p>}
      {extras && <p className="break-words"><span className="text-faint">Comes with</span> {extras}</p>}
    </div>
  );
}

/** A table's picture, or a plain placeholder when VPS has none (or it would not load). */
function TablePicture({ table, className, alt }: { table: VpsTable; className: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (!table.imageUrl || failed) {
    return <span className={`${className} pk-vt__none`} role="img" aria-label={`No picture of ${alt.toLowerCase()}`}>No picture</span>;
  }
  return <img className={className} src={table.imageUrl} alt={alt} loading="lazy" onError={() => setFailed(true)} />;
}

export function QuickViewTables({ details, openId, onToggle }: {
  details: QuickViewPickDetails;
  openId: string | null;
  onToggle: (id: string) => void;
}) {
  const { tables } = details;
  if (tables === null) {
    return <p className="text-xs text-faint pt-2.5 border-t border-border/50">Looking up its tables on VPS</p>;
  }
  if (details.tablesFailed) {
    return <p className="text-xs text-faint pt-2.5 border-t border-border/50">Its VPS tables could not be loaded just now.</p>;
  }
  if (tables.length === 0) return null;
  return (
    <div className="border-t border-border/50 pt-2.5" data-testid="quickview-tables">
      <p className="text-xs uppercase tracking-wider text-faint mb-1">
        {tableCountLabel(tables.length)} <span className="normal-case tracking-normal">· open one for its picture and details</span>
      </p>
      <ul className="m-0 p-0 list-none">
        {tables.map(t => {
          const open = openId === t.vpsTableId;
          const when = updatedLabel(t.updatedAt);
          const panelId = `pk-vt-${t.vpsTableId}`;
          const v = versionLabel(t);
          return (
            <li key={t.vpsTableId} className="pk-vt" data-testid={`quickview-table-${t.vpsTableId}`}>
              <button
                type="button"
                className="pk-vt__row"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => onToggle(t.vpsTableId)}
              >
                <TablePicture table={t} className="pk-vt__mini" alt={`The ${v} table`} />
                <span className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <span className="text-sm text-primary">
                    <span className="font-display font-bold">{v}</span>
                    {when && <span className="text-xs text-faint"> · updated {when}</span>}
                  </span>
                  <span className="text-xs text-muted break-words">{shortAuthors(t.authors)}</span>
                </span>
                <ChevronDown size={16} className="pk-vt__chev" aria-hidden="true" />
              </button>
              {open && (
                <div id={panelId} className="pk-vt__open">
                  <TablePicture table={t} className="pk-shot rounded-md" alt={`The ${v} table`} />
                  {t.authors.length > 0 && (
                    <p className="text-xs text-primary break-words"><span className="text-faint">By</span> {t.authors.join(', ')}</p>
                  )}
                  {(t.tableFormat || t.features.length > 0) && (
                    <div className="flex gap-1 flex-wrap">
                      {t.tableFormat && <span className="pk-feat">{t.tableFormat}</span>}
                      {t.features.map(f => <span key={f} className="pk-feat">{f}</span>)}
                    </div>
                  )}
                  {t.note && <p className="text-xs text-muted break-words whitespace-pre-line">{t.note}</p>}
                  <div className="flex justify-between items-center gap-2 flex-wrap">
                    {t.downloadUrls[0] ? (
                      <a className="pk-dl" href={t.downloadUrls[0]} target="_blank" rel="noopener noreferrer">
                        Download page on {t.downloadHost ?? 'the web'} <span aria-hidden="true">&#8599;</span>
                        <span className="sr-only"> (opens in a new tab)</span>
                      </a>
                    ) : (
                      <span className="text-xs text-faint">No download page listed on VPS</span>
                    )}
                    {details.onPickTable && (
                      <button type="button" className="pk-pick" onClick={() => details.onPickTable!(t.vpsTableId)}>
                        Pick this table
                      </button>
                    )}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
