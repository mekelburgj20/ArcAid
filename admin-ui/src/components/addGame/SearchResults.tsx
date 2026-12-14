import { useState, type ReactNode } from 'react';
import { catalogueImageFor } from '../../lib/catalogueImage';
import Button from '../parts/Button';
import { ListRow, ListRows } from '../parts/ListRow';
import { SkeletonRows } from '../parts/Skeleton';
import { canUse, describeGame, rowKey, type AddGameSource, type CatalogueGame, type SearchGroup, type SourceResult } from './types';

/** How many rows a list shows before "Show more": four lists share the page. */
const SHOWN = 4;

const GROUP_TEXT: Record<AddGameSource, { title: string; none: string }> = {
  catalogue: { title: 'Already in Arcaid', none: 'Arcaid has no game with this name yet.' },
  arcade: { title: 'Arcade list (MAME)', none: 'No arcade game has this name.' },
  ra: { title: 'RetroAchievements', none: 'Nothing on RetroAchievements has this name.' },
  igdb: { title: 'IGDB', none: 'Nothing on IGDB has this name.' },
};

function Tile({ src, name }: { src: string | null; name: string }) {
  return src ? <img src={src} alt="" loading="lazy" /> : <>{name.trim().charAt(0).toUpperCase()}</>;
}

/** One place's answer: its heading, then rows, a skeleton, or the plain reason there are none. */
export default function SearchResults({ source, group, busyKey, onUse, onAdd }: {
  source: AddGameSource;
  /** Null while the place is still being asked. */
  group: SearchGroup | null;
  /** The row being added (`rowKey`); every button waits for it. */
  busyKey: string | null;
  onUse: (game: CatalogueGame) => void;
  onAdd: (source: AddGameSource, result: SourceResult) => void;
}) {
  const [all, setAll] = useState(false);
  const text = GROUP_TEXT[source];
  const rows: Array<{ key: string; node: ReactNode }> = !group ? [] : source === 'catalogue'
    ? group.games.map(g => ({ key: g.id, node: <GameRow key={g.id} game={g} busyKey={busyKey} onUse={onUse} /> }))
    : group.results.map(r => ({ key: r.key, node: <ResultRow key={r.key} source={source} result={r} busyKey={busyKey} onUse={onUse} onAdd={onAdd} /> }));

  return (
    <section aria-label={text.title} data-testid={`add-game-${source}`}>
      <h4 className="font-display text-sm font-bold text-primary mb-1">{text.title}</h4>
      {!group ? (
        <SkeletonRows count={2} label={`Searching ${text.title}`} />
      ) : group.state !== 'ok' ? (
        <p className={`text-sm ${group.state === 'error' ? 'ink-danger' : 'text-muted'}`}>{group.message}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">{text.none}</p>
      ) : (
        <>
          <ListRows label={text.title}>{(all ? rows : rows.slice(0, SHOWN)).map(r => r.node)}</ListRows>
          {!all && rows.length > SHOWN && (
            <Button variant="secondary" size="xs" className="mt-2" onClick={() => setAll(true)}>
              Show {rows.length - SHOWN} more
            </Button>
          )}
        </>
      )}
      {source === 'ra' && rows.length > 0 && (
        <p className="mt-2 text-xs text-faint">
          <a href="https://retroachievements.org" target="_blank" rel="noopener noreferrer" className="hover:text-muted hover:underline">
            Data from RetroAchievements
          </a>
        </p>
      )}
    </section>
  );
}

function GameRow({ game, busyKey, onUse }: { game: CatalogueGame; busyKey: string | null; onUse: (g: CatalogueGame) => void }) {
  const waiting = game.status !== 'approved';
  const note = !waiting ? null : canUse(game)
    ? 'Sent in before and not approved yet. Use it and it is ready at once.'
    : 'Waiting for approval by an Arcaid admin.';
  return (
    <ListRow
      testId="add-game-row"
      tile={<Tile src={catalogueImageFor(game)} name={game.name} />}
      name={game.name}
      caption={describeGame(game)}
      below={note && <span className="block text-xs text-muted">{note}</span>}
      trailing={canUse(game) && (
        <Button size="sm" disabled={busyKey !== null} onClick={() => onUse(game)} aria-label={`Use ${game.name} (${describeGame(game)})`}>
          {busyKey === rowKey('catalogue', game.id) ? 'One moment' : 'Use it'}
        </Button>
      )}
    />
  );
}

function ResultRow({ source, result, busyKey, onUse, onAdd }: {
  source: AddGameSource;
  result: SourceResult;
  busyKey: string | null;
  onUse: (g: CatalogueGame) => void;
  onAdd: (source: AddGameSource, r: SourceResult) => void;
}) {
  const { match } = result;
  const caption = describeGame({ type: result.type, manufacturer: result.maker, year: result.year, platforms: result.platforms });
  const usable = !!match && canUse(match.game);
  const sameName = match && match.game.name.toLowerCase() === result.title.toLowerCase();
  const note = match?.sure
    ? (sameName ? 'Already in Arcaid.' : `Already in Arcaid as "${match.game.name}".`)
    : match
      ? `Arcaid already has a game with this name: ${match.game.name}, ${describeGame(match.game)}.`
      : null;
  return (
    <ListRow
      testId="add-game-row"
      tile={<Tile src={result.image_url ?? result.ra_picture?.image_url ?? null} name={result.title} />}
      name={result.title}
      caption={caption}
      below={(result.known_as || note) && (
        <span className="block text-xs text-muted">
          {result.known_as && <span className="block">Also known as {result.known_as}.</span>}
          {note && <span className="block">{note}</span>}
        </span>
      )}
      trailing={(
        <span className="inline-flex flex-wrap gap-2">
          {usable && (
            <Button size="sm" disabled={busyKey !== null} onClick={() => onUse(match!.game)} aria-label={`Use ${match!.game.name}, already in Arcaid`}>
              {match!.sure ? 'Use it' : 'Use that one'}
            </Button>
          )}
          {!(usable && match!.sure) && (
            <Button
              size="sm"
              variant={usable ? 'secondary' : 'primary'}
              disabled={busyKey !== null}
              onClick={() => onAdd(source, result)}
              aria-label={`Add ${result.title} (${caption})`}
            >
              {busyKey === rowKey(source, result.key) ? 'Adding' : 'Add'}
            </Button>
          )}
        </span>
      )}
    />
  );
}
