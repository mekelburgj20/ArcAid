import { useEffect, useMemo, useState } from 'react';
import { useViewerAuth } from '../../contexts/ViewerAuthContext';
import { useMyRooms } from '../../hooks/useMyRooms';
import { useRetryingLoad } from '../../hooks/useRetryingLoad';
import { catalogueImageFor, type CatalogueImageSource } from '../../lib/catalogueImage';
import { noteRefusal } from '../../lib/playerRefused';
import { roomFetch } from '../../lib/roomFetch';
import type { PublicRoom } from '../../lib/landingRooms';
import type { SubmissionTarget } from '../SubmissionSheet';
import GameArt from '../GameArt';
import LoadFailedNotice from '../LoadFailedNotice';
import { ButtonLink } from '../parts/Button';
import { SearchInput, Select } from '../parts/Field';
import { ListRow, ListRows } from '../parts/ListRow';
import { SkeletonRows } from '../parts/Skeleton';

/**
 * B19 - which room and which table a photo is for.
 *
 * Opens on the room the player last scored in (`GET /api/me/rooms` comes in
 * that order) with its open tables, the room board's own cards. A table that
 * takes no typed score stays in the list with the reason instead of a button,
 * last (`GET /api/rooms/:roomId/submit-targets` asks the submit routes' own
 * gates). Searching also finds tables the room is not playing right now, whose
 * scores go to Room Scores. The Global Scoreboard is one more place to send it.
 */

/** Where the score goes, ready for `SubmissionSheet`, and the page to open once it is in. */
export interface ChosenGame {
  target: SubmissionTarget;
  roomSlug?: string;
  donePath: (playerName: string) => string;
}

interface SubmitTable {
  gameId: string;
  gameName: string;
  displayName: string | null;
  tournamentName: string | null;
  globalGameId: string | null;
  imageUrl: string | null;
  takesTyped: boolean;
  reason: string | null;
}

interface SubmitTargets {
  requirePhoto: boolean;
  blocked: string | null;
  tables: SubmitTable[];
}

interface CatalogueHit extends CatalogueImageSource {
  id: string;
  name: string;
  display_name?: string | null;
  manufacturer: string | null;
  year: number | null;
}

interface Place { roomId: string; slug: string; name: string }

const GLOBAL = 'global';
const SEARCH_WAIT_MS = 300;
const NO_HITS: CatalogueHit[] = [];

const makerYear = (hit: CatalogueHit) =>
  [hit.manufacturer, hit.year].filter(Boolean).join(` ${String.fromCharCode(0xb7)} `) || undefined;

const roomGamePath = (slug: string, gameName: string) => (playerName: string) =>
  `/${slug}/games/${encodeURIComponent(gameName)}?highlight=${encodeURIComponent(playerName)}`;

/** The catalogue's matches for what is typed; null until the answer to exactly that text is in. */
function useCatalogueSearch(typed: string): { hits: CatalogueHit[] | null; failed: boolean } {
  const q = typed.trim();
  const [answer, setAnswer] = useState<{ q: string; hits: CatalogueHit[] | null } | null>(null);
  useEffect(() => {
    if (q.length < 2) return;
    let live = true;
    const timer = setTimeout(() => {
      fetch(`/api/global/games?search=${encodeURIComponent(q)}&limit=20`)
        .then(res => { if (!res.ok) throw new Error('search'); return res.json(); })
        .then(body => { if (live) setAnswer({ q, hits: Array.isArray(body?.data) ? body.data : [] }); })
        .catch(() => { if (live) setAnswer({ q, hits: null }); });
    }, SEARCH_WAIT_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [q]);
  if (q.length < 2) return { hits: NO_HITS, failed: false };
  if (answer?.q !== q) return { hits: null, failed: false };
  return { hits: answer.hits, failed: answer.hits === null };
}

function Note({ children }: { children: string }) {
  return <p className="text-sm text-muted mt-3">{children}</p>;
}

export default function GameChooser({ onChoose }: { onChoose: (game: ChosenGame) => void }) {
  const { playerToken } = useViewerAuth();
  const { rooms: mine, phase: minePhase, refetch } = useMyRooms({ retry: true });
  const [picked, setPicked] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const search = useCatalogueSearch(query);

  // The other rooms are a convenience: while they don't load, the picker just has fewer rows.
  const [listed, setListed] = useState<PublicRoom[]>([]);
  const { load: loadListed } = useRetryingLoad(
    () => fetch('/api/rooms'),
    async res => {
      const json: unknown = await res.json();
      if (!Array.isArray(json)) throw new Error('shape');
      setListed(json as PublicRoom[]);
    },
    'rooms',
  );
  useEffect(() => { loadListed(); }, [loadListed]);

  const myPlaces = useMemo<Place[]>(
    () => mine.filter(r => r.slug).map(r => ({ roomId: r.roomId, slug: r.slug, name: r.name })),
    [mine],
  );
  const otherPlaces = useMemo<Place[]>(() => {
    const joined = new Set(mine.map(r => r.roomId));
    return listed
      // An approval room shows its tables to members only.
      .filter(r => r.is_public && r.join_policy !== 'approval' && !joined.has(r.id))
      .map(r => ({ roomId: r.id, slug: r.slug, name: r.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [listed, mine]);

  const place = picked ?? (minePhase === 'ready' ? myPlaces[0]?.roomId ?? GLOBAL : null);
  const room = place === null || place === GLOBAL
    ? null
    : [...myPlaces, ...otherPlaces].find(r => r.roomId === place) ?? null;
  const roomId = room?.roomId ?? null;

  const [answer, setAnswer] = useState<{ roomId: string; targets: SubmitTargets } | null>(null);
  const { load: loadTables, phase } = useRetryingLoad(
    async () => noteRefusal(await roomFetch(`/api/rooms/${roomId}/submit-targets`), playerToken),
    async res => {
      const json = await res.json() as SubmitTargets;
      if (!Array.isArray(json?.tables)) throw new Error('shape');
      setAnswer({ roomId: roomId!, targets: json });
    },
    roomId,
  );
  useEffect(() => { if (roomId) loadTables(); }, [roomId, loadTables]);
  const targets = answer && answer.roomId === roomId ? answer.targets : null;

  if (minePhase !== 'ready' && picked === null) {
    return minePhase === 'retrying'
      ? <LoadFailedNotice what="your rooms" onRetry={() => { void refetch(); }} className="py-8" />
      : <SkeletonRows count={4} label="Loading your rooms" />;
  }

  const globalRows = (hits: CatalogueHit[]) => hits.map(hit => {
    const name = hit.display_name || hit.name;
    return (
      <ListRow
        key={hit.id}
        name={name}
        tile={<GameArt src={catalogueImageFor(hit)} name={name} size={40} />}
        caption={makerYear(hit)}
        onClick={() => onChoose(room
          ? {
              target: { kind: 'freeplay', roomId: room.roomId, globalGameId: hit.id, gameName: name },
              roomSlug: room.slug,
              donePath: roomGamePath(room.slug, name),
            }
          : {
              target: { kind: 'global', globalGameId: hit.id, gameName: name },
              donePath: () => `/games/${hit.id}`,
            })}
      />
    );
  });

  const typed = query.trim();
  const searching = typed.length >= 2;

  const roomBody = () => {
    if (!room) return null;
    if (!targets) {
      if (phase === 'retrying') return <LoadFailedNotice what="this room's tables" onRetry={loadTables} className="py-8" />;
      if (phase === 'loading') return <SkeletonRows count={4} label="Loading the room's tables" />;
      return <Note>{`Arcaid can't show you the tables in ${room.name}. Pick another place for this score.`}</Note>;
    }
    if (targets.blocked) {
      return (
        <div className="mt-3">
          <p className="text-sm text-primary mb-3">{targets.blocked}</p>
          <ButtonLink to={`/${room.slug}`} variant="secondary" size="sm">{`Open ${room.name}`}</ButtonLink>
        </div>
      );
    }
    const wanted = typed.toLowerCase();
    const open = targets.tables
      .filter(t => !wanted || [t.displayName, t.gameName, t.tournamentName].some(v => v?.toLowerCase().includes(wanted)))
      .sort((a, b) => Number(b.takesTyped) - Number(a.takesTyped));
    // A table on the board is chosen from the board's own list, never a second time as "not playing now".
    const onBoard = new Set(targets.tables.flatMap(t => [t.globalGameId, t.gameName.toLowerCase()]));
    const others = search.hits?.filter(h => !onBoard.has(h.id) && !onBoard.has(h.name.toLowerCase())) ?? null;
    return (
      <>
        {open.length > 0 ? (
          <div className="mt-3">
            <ListRows label="Open tables" testId="share-open-tables">
              {open.map(t => {
                const name = t.displayName || t.gameName;
                return (
                  <ListRow
                    key={t.gameId}
                    testId={`share-table-${t.gameId}`}
                    name={name}
                    tile={<GameArt src={t.imageUrl} name={name} size={40} />}
                    caption={t.tournamentName ?? undefined}
                    below={t.takesTyped ? undefined : <p className="text-sm text-muted">{t.reason}</p>}
                    onClick={t.takesTyped ? () => onChoose({
                      target: {
                        kind: 'tournament', roomId: room.roomId, gameName: t.gameName, gameId: t.gameId,
                        gameStatus: 'ACTIVE', requirePhoto: targets.requirePhoto,
                      },
                      roomSlug: room.slug,
                      donePath: roomGamePath(room.slug, t.gameName),
                    }) : undefined}
                  />
                );
              })}
            </ListRows>
          </div>
        ) : !searching && (
          <Note>{targets.tables.length === 0
            ? `${room.name} has no open tables right now. Search for the table you played to add the score to its Room Scores.`
            : 'No open table matches.'}</Note>
        )}
        {searching && (others === null
          ? (search.failed
              ? <Note>The search did not answer. Change the text to try again.</Note>
              : <div className="mt-3"><SkeletonRows count={2} label="Searching" /></div>)
          : others.length > 0 ? (
              <div className="mt-5">
                <h4 className="text-sm font-semibold text-primary">Not in a tournament here right now</h4>
                <p className="text-sm text-muted mt-1 mb-3">{`These scores go to Room Scores in ${room.name}.`}</p>
                <ListRows label="Other tables" testId="share-other-tables">{globalRows(others)}</ListRows>
              </div>
            ) : open.length === 0 && <Note>{`Nothing matches "${typed}".`}</Note>)}
      </>
    );
  };

  const globalBody = () => {
    if (!searching) return <Note>Type the name of the table you played.</Note>;
    if (search.failed) return <Note>The search did not answer. Change the text to try again.</Note>;
    if (search.hits === null) return <div className="mt-3"><SkeletonRows count={3} label="Searching" /></div>;
    if (search.hits.length === 0) return <Note>{`Nothing matches "${typed}".`}</Note>;
    return (
      <div className="mt-3">
        <ListRows label="Tables" testId="share-global-tables">{globalRows(search.hits)}</ListRows>
      </div>
    );
  };

  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select
          id="share-place"
          label="Send it to"
          value={room ? room.roomId : GLOBAL}
          onChange={e => setPicked(e.target.value)}
        >
          {myPlaces.length > 0 && (
            <optgroup label="Your rooms">
              {myPlaces.map(r => <option key={r.roomId} value={r.roomId}>{r.name}</option>)}
            </optgroup>
          )}
          <optgroup label="Everyone">
            <option value={GLOBAL}>Global Scoreboard</option>
          </optgroup>
          {otherPlaces.length > 0 && (
            <optgroup label="Other rooms">
              {otherPlaces.map(r => <option key={r.roomId} value={r.roomId}>{r.name}</option>)}
            </optgroup>
          )}
        </Select>
        <SearchInput
          id="share-search"
          label="Find a table"
          placeholder="Table name"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      </div>
      {room ? roomBody() : globalBody()}
    </>
  );
}
