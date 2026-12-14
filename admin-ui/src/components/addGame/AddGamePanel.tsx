import { useEffect, useRef, useState, type FormEvent, type Ref } from 'react';
import { api } from '../../lib/api';
import { catalogueImageFor } from '../../lib/catalogueImage';
import Button from '../parts/Button';
import { SearchInput } from '../parts/Field';
import { ListRow, ListRows } from '../parts/ListRow';
import Panel from '../parts/Panel';
import ByHandForm from './ByHandForm';
import PictureField from './PictureField';
import SearchResults from './SearchResults';
import {
  canUse, describeGame, errorText, rowKey,
  type AddGameSource, type AddOutcome, type CatalogueGame, type SearchGroup, type SourceResult,
} from './types';

/**
 * C20.2.1 - the room admin's one way to add a game: type a title once, see where
 * it exists, pick it, use it. Replaces the Add New Game card and the separate
 * RetroAchievements section.
 *
 * The four places are asked in four requests, so a slow or failing one holds up
 * only its own list. What a pick does is the server's (`AddGameService`); what
 * comes next (activate, pin) is the page's own dialogs.
 */

const SOURCES: AddGameSource[] = ['catalogue', 'arcade', 'ra', 'igdb'];

export interface ReadyGame { id: string; name: string }

type Step =
  | { at: 'search' }
  | { at: 'by-hand' }
  | { at: 'ready'; result: AddOutcome; arcadeKey: string | null; arcadeTitle: string | null }
  | { at: 'sent'; name: string };

export default function AddGamePanel({ roomId, onReady, onSent, onActivate, onPin, onStartOver, onClose }: {
  roomId: string;
  /** A game can be used now: the page reads its library again and shows it. */
  onReady: (game: ReadyGame) => void;
  /** The room's own list (sent or added by hand) changed. */
  onSent: () => void;
  onActivate: (game: ReadyGame) => void;
  onPin: (game: ReadyGame) => void;
  onStartOver: () => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [searched, setSearched] = useState<string | null>(null);
  const [groups, setGroups] = useState<Partial<Record<AddGameSource, SearchGroup>>>({});
  const [step, setStep] = useState<Step>({ at: 'search' });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => { input.current?.focus(); }, []);
  // The answer replaces what had the focus; hand it to the new heading.
  useEffect(() => { if (step.at === 'ready' || step.at === 'sent') heading.current?.focus(); }, [step]);

  const search = (e: FormEvent) => {
    e.preventDefault();
    const q = title.trim();
    if (!q) { input.current?.focus(); return; }
    const mine = ++run.current;
    setSearched(q);
    setGroups({});
    setError(null);
    for (const source of SOURCES) {
      api.get<{ groups: SearchGroup[] }>(`/rooms/${roomId}/game_library/add/search?q=${encodeURIComponent(q)}&source=${source}`)
        .then(r => r.groups[0]!)
        .catch((err): SearchGroup => ({
          source, state: 'error', games: [], results: [],
          message: errorText(err, 'This list did not answer. Search again in a moment.'),
        }))
        .then(group => { if (run.current === mine) setGroups(prev => ({ ...prev, [source]: group })); });
    }
  };

  const ready = (result: AddOutcome, arcade: { key: string; title: string } | null = null) => {
    setStep({ at: 'ready', result, arcadeKey: arcade?.key ?? null, arcadeTitle: arcade?.title ?? null });
    onReady(result.game);
  };

  const pick = async (key: string, body: Record<string, unknown>, arcade: { key: string; title: string } | null = null) => {
    setBusyKey(key);
    setError(null);
    try {
      ready(await api.post<AddOutcome>(`/rooms/${roomId}/game_library/add`, body), arcade);
    } catch (err) {
      setError(errorText(err, 'The game could not be added. Try again.'));
    } finally {
      setBusyKey(null);
    }
  };

  /** A game Arcaid has. Usable already: nothing to write. Waiting: the server makes it usable. */
  const use = (game: { id: string; name: string; type: string; status?: string }) => {
    if (game.status === 'pending' && canUse(game)) {
      void pick(rowKey('catalogue', game.id), { source: 'catalogue', key: game.id }).then(onSent);
      return;
    }
    const full: CatalogueGame = {
      manufacturer: null, year: null, platforms: [], status: 'approved', in_review: false,
      image_url: null, local_image_path: null, wheel_image_path: null, ...game,
    };
    ready({ outcome: 'existing', game: full, picture: null });
  };

  const add = (source: AddGameSource, r: SourceResult) => void pick(
    rowKey(source, r.key),
    {
      source, key: r.key,
      ...(source === 'arcade' ? { title: r.title, ...(r.ra_picture ? { raPictureKey: r.ra_picture.key } : {}) } : {}),
    },
    source === 'arcade' ? { key: r.key, title: r.title } : null,
  );

  const startOver = () => {
    run.current++;
    setTitle('');
    setSearched(null);
    setGroups({});
    setError(null);
    setStep({ at: 'search' });
    onStartOver();
    // The search box is drawn by the same update.
    window.setTimeout(() => input.current?.focus(), 0);
  };

  return (
    <Panel title="Add a game" className="mb-6" testId="add-game">
      {step.at === 'search' && (
        <>
          <form onSubmit={search} className="flex flex-col sm:flex-row sm:items-end gap-3 max-w-2xl" role="search" aria-label="Find a game to add">
            <SearchInput
              ref={input}
              id="add-game-title"
              label="Game title"
              value={title}
              maxLength={200}
              onChange={e => setTitle(e.target.value)}
              className="flex-1"
            />
            <Button type="submit" className="min-h-11">Search</Button>
          </form>

          {error && <p role="alert" className="text-sm ink-danger mt-4">{error}</p>}

          {searched === null ? (
            <p className="text-sm text-muted mt-3">
              Looks in Arcaid, the arcade list (MAME), RetroAchievements and IGDB. Pick a game and it is ready to use in this room.
            </p>
          ) : (
            <div className="mt-6 grid grid-cols-1 xl:grid-cols-2 gap-x-10 gap-y-7" aria-label={`Results for ${searched}`} role="region">
              {SOURCES.map(s => (
                <SearchResults key={`${s}-${searched}`} source={s} group={groups[s] ?? null} busyKey={busyKey} onUse={use} onAdd={add} />
              ))}
            </div>
          )}

          <div className="mt-6 pt-4 border-t border-border flex flex-wrap items-center gap-x-4 gap-y-2">
            <p className="text-sm text-muted">Not in any list, or a pinball table Arcaid is missing?</p>
            <Button variant="secondary" size="sm" onClick={() => { setError(null); setStep({ at: 'by-hand' }); }}>Add it by hand</Button>
          </div>
        </>
      )}

      {step.at === 'by-hand' && (
        <ByHandForm
          roomId={roomId}
          initialName={title.trim()}
          onAdded={result => { ready(result); onSent(); }}
          onSent={name => { setStep({ at: 'sent', name }); onSent(); }}
          onUse={use}
          onBack={() => setStep({ at: 'search' })}
        />
      )}

      {step.at === 'ready' && (
        <Ready
          key={step.result.game.id}
          headingRef={heading}
          roomId={roomId}
          step={step}
          onActivate={onActivate}
          onPin={onPin}
          onStartOver={startOver}
          onClose={onClose}
        />
      )}

      {step.at === 'sent' && (
        <div>
          <h4 ref={heading} tabIndex={-1} className="font-display text-lg font-bold text-primary mb-1 outline-none break-words">{step.name} was sent for approval</h4>
          <p className="text-sm text-muted mb-4">
            It is listed under Games this room sent, below. Once an Arcaid admin approves it, it joins the library and you can activate or pin it.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={startOver}>Add another game</Button>
            <Button variant="secondary" onClick={onClose}>Close</Button>
          </div>
        </div>
      )}
    </Panel>
  );
}

const OUTCOME_TEXT: Record<AddOutcome['outcome'], string> = {
  added: 'It was added to the Game Library.',
  existing: 'It is in the Game Library already.',
  released: 'It was waiting for approval and is now in the Game Library.',
};

/** Where the game is now, and what comes next. */
function Ready({ headingRef, roomId, step, onActivate, onPin, onStartOver, onClose }: {
  headingRef: Ref<HTMLHeadingElement>;
  roomId: string;
  step: Extract<Step, { at: 'ready' }>;
  onActivate: (game: ReadyGame) => void;
  onPin: (game: ReadyGame) => void;
  onStartOver: () => void;
  onClose: () => void;
}) {
  const [game, setGame] = useState(step.result.game);
  const [picture, setPicture] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const image = catalogueImageFor(game);

  const savePicture = async () => {
    if (!picture || !step.arcadeKey) return;
    setBusy(true);
    setNote(null);
    const body = new FormData();
    body.append('source', 'arcade');
    body.append('key', step.arcadeKey);
    body.append('title', step.arcadeTitle ?? '');
    body.append('picture', picture);
    try {
      const result = await api.upload<AddOutcome>(`/rooms/${roomId}/game_library/add`, body);
      setGame(result.game);
      setPicture(null);
      setNote({ ok: true, text: result.picture === 'used' ? 'The picture was saved.' : 'This game has a picture already, so yours was not used.' });
    } catch (err) {
      setNote({ ok: false, text: errorText(err, 'The picture could not be saved. Try again.') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <h4 ref={headingRef} tabIndex={-1} className="font-display text-lg font-bold text-primary mb-2 outline-none break-words">{game.name} is ready to use</h4>
      <ListRows label="The game">
        <ListRow
          tile={image ? <img src={image} alt="" /> : game.name.trim().charAt(0).toUpperCase()}
          name={game.name}
          caption={describeGame(game)}
        />
      </ListRows>
      <p className="text-sm text-muted mt-2 mb-4">
        {OUTCOME_TEXT[step.result.outcome]} The list below shows it. Players see it once you activate it in a tournament or pin it to the scoreboard.
        {game.in_review && ' An Arcaid admin looks at it later; you can use it meanwhile.'}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => onActivate(game)}>Activate in a tournament</Button>
        <Button variant="secondary" onClick={() => onPin(game)}>Pin to the scoreboard</Button>
        <Button variant="secondary" onClick={onStartOver}>Add another game</Button>
        <Button variant="secondary" onClick={onClose}>Close</Button>
      </div>

      {step.arcadeKey && !image && (
        <div className="mt-6 pt-4 border-t border-border">
          <p className="text-sm text-muted mb-3">The arcade list has no pictures. Add one if you have it.</p>
          <PictureField id="add-game-picture" file={picture} onChange={setPicture} disabled={busy} />
          {picture && (
            <Button className="mt-3" size="sm" onClick={() => void savePicture()} disabled={busy}>{busy ? 'Saving' : 'Save the picture'}</Button>
          )}
        </div>
      )}
      {note && <p role={note.ok ? 'status' : 'alert'} className={`mt-3 text-sm ${note.ok ? 'text-muted' : 'ink-danger'}`}>{note.text}</p>}
    </div>
  );
}
