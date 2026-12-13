import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../../lib/api';
import { CATALOGUE_TYPES, CATALOGUE_TYPE_LABELS, isCatalogueType, type CatalogueType } from '../../lib/catalogueType';
import PlatformPicker from '../PlatformPicker';
import Button from '../parts/Button';
import { Select, TextInput } from '../parts/Field';
import { ListRow, ListRows } from '../parts/ListRow';
import PictureField from './PictureField';
import { canUse, describeGame, errorText, type AddOutcome, type GameMatch } from './types';

interface Form {
  name: string;
  type: CatalogueType | '';
  manufacturer: string;
  year: string;
  platforms: string[];
  picture: File | null;
}

/** What stands in the way: games that may be the same one, and what may be done about it. */
interface Found {
  heading: string;
  matches: GameMatch[];
  /** None of them: carry on. False when the game itself is already there. */
  mayGoOn: boolean;
}

/**
 * C20.2.1 - a game no list has. A video or arcade game is usable as soon as it
 * is added; an Arcaid admin looks at it afterwards. A pinball table is checked
 * against the catalogue and sent for approval, as before (ADR 0053).
 */
export default function ByHandForm({ roomId, initialName, onAdded, onSent, onUse, onBack }: {
  roomId: string;
  initialName: string;
  onAdded: (result: AddOutcome) => void;
  /** A pinball table went to the approvals queue. */
  onSent: (name: string) => void;
  onUse: (game: GameMatch) => void;
  onBack: () => void;
}) {
  const [form, setForm] = useState<Form>({ name: initialName, type: '', manufacturer: '', year: '', platforms: [], picture: null });
  const [errors, setErrors] = useState<{ name?: string; type?: string; year?: string; platforms?: string }>({});
  const [found, setFound] = useState<Found | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pinball = form.type === 'pinball';

  // Anything edited makes the last answer out of date.
  const set = (patch: Partial<Form>) => {
    setForm(prev => ({ ...prev, ...patch }));
    setErrors({});
    setFound(null);
    setError(null);
  };

  // An arcade game is played on Arcade unless the admin says otherwise.
  const changeType = (raw: string) => {
    const type = isCatalogueType(raw) ? raw : '';
    set({
      type,
      platforms: type === 'arcade' && form.platforms.length === 0 ? ['arcade']
        : form.type === 'arcade' && form.platforms.join() === 'arcade' ? []
        : form.platforms,
    });
  };

  const invalid = () => {
    const year = form.year.trim();
    const next: typeof errors = {
      ...(form.name.trim() ? {} : { name: 'Type the name of the game.' }),
      ...(form.type ? {} : { type: 'Say what kind of game it is.' }),
      ...(year === '' || (/^\d{4}$/.test(year) && Number(year) >= 1900 && Number(year) <= 2100) ? {} : { year: 'Four digits, like 1981, or leave it empty.' }),
      ...(form.type && !pinball && form.platforms.length === 0 ? { platforms: 'Pick at least one platform the game is played on.' } : {}),
    };
    setErrors(next);
    const first = Object.keys(next)[0];
    if (first) document.getElementById(`by-hand-${first}`)?.focus();
    return first !== undefined;
  };

  const addVideoGame = async (confirmed: boolean) => {
    const body = new FormData();
    body.append('name', form.name.trim());
    body.append('type', form.type);
    body.append('manufacturer', form.manufacturer.trim());
    body.append('year', form.year.trim());
    body.append('platforms', JSON.stringify(form.platforms));
    body.append('confirmed', String(confirmed));
    if (form.picture) body.append('picture', form.picture);
    try {
      onAdded(await api.upload<AddOutcome>(`/rooms/${roomId}/game_library/add/by-hand`, body));
    } catch (err) {
      const matches = err instanceof ApiError && Array.isArray(err.body.matches) ? err.body.matches as GameMatch[] : [];
      if (matches.length === 0) throw err;
      setFound({ heading: errorText(err, ''), matches, mayGoOn: (err as ApiError).body.code === 'CONFIRM' });
    }
  };

  const sendPinball = async (confirmed: boolean) => {
    const body = {
      name: form.name.trim(), type: 'pinball', platforms: form.platforms,
      ...(form.manufacturer.trim() ? { manufacturer: form.manufacturer.trim() } : {}),
      ...(form.year.trim() ? { year: Number(form.year) } : {}),
    };
    if (!confirmed) {
      const { exact, possible } = await api.post<{ exact: GameMatch | null; possible: GameMatch[] }>(`/rooms/${roomId}/game_library/proposals`, body);
      if (exact) {
        setFound({
          heading: exact.status === 'pending'
            ? `This table is waiting for approval. ${exact.from_this_room ? 'This room' : 'Another room'} sent it.`
            : exact.status === 'rejected'
              ? 'This table was sent before and an Arcaid admin turned it down.'
              : 'This table is already in Arcaid.',
          matches: [exact], mayGoOn: false,
        });
        return;
      }
      if (possible.length > 0) {
        setFound({ heading: 'Tables with a similar name are already in Arcaid. Is yours one of them?', matches: possible, mayGoOn: true });
        return;
      }
    }
    await api.post(`/rooms/${roomId}/game_library/submit_to_global`, body);
    onSent(body.name);
  };

  const run = async (confirmed: boolean) => {
    if (busy || invalid()) return;
    setBusy(true);
    setError(null);
    try {
      await (pinball ? sendPinball(confirmed) : addVideoGame(confirmed));
    } catch (err) {
      setError(errorText(err, 'The game could not be added. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => { e.preventDefault(); void run(false); };

  return (
    <form onSubmit={submit} noValidate>
      <p className="text-sm text-muted mb-4">
        {pinball
          ? 'A pinball table goes to an Arcaid admin first. It joins the library once it is approved.'
          : 'For a game none of the lists has. A video or arcade game is ready to use at once; an Arcaid admin looks at it afterwards. A pinball table is sent for approval first.'}
      </p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
        <TextInput id="by-hand-name" label="Name" value={form.name} maxLength={200} error={errors.name} autoComplete="off"
          onChange={e => set({ name: e.target.value })} />
        <Select id="by-hand-type" label="Type" value={form.type} error={errors.type} onChange={e => changeType(e.target.value)}>
          <option value="">Choose the type</option>
          {CATALOGUE_TYPES.map(t => <option key={t} value={t}>{CATALOGUE_TYPE_LABELS[t]}</option>)}
        </Select>
        <TextInput id="by-hand-maker" label="Maker" optional value={form.manufacturer} maxLength={100} autoComplete="off"
          onChange={e => set({ manufacturer: e.target.value })} />
        <TextInput id="by-hand-year" label="Year" optional inputMode="numeric" value={form.year} maxLength={4} error={errors.year} autoComplete="off"
          onChange={e => set({ year: e.target.value })} />
        <PlatformPicker id="by-hand-platforms" type={form.type || 'video_game'} value={form.platforms} required={!pinball}
          error={errors.platforms} onChange={platforms => set({ platforms })} />
        {!pinball && <PictureField id="by-hand-picture" file={form.picture} disabled={busy} onChange={picture => setForm(prev => ({ ...prev, picture }))} />}
      </div>

      {error && <p role="alert" className="text-sm ink-danger mb-4">{error}</p>}

      {found ? (
        <div role="alert" className="border-t border-border pt-4">
          <p className="text-sm text-primary mb-2">{found.heading}</p>
          <ListRows label="Games that may be the same">
            {found.matches.map(m => (
              <ListRow
                key={m.id}
                tile={m.name.trim().charAt(0).toUpperCase()}
                name={m.name}
                caption={describeGame(m)}
                below={m.status === 'pending' ? <span className="block text-xs text-muted">Waiting for approval</span>
                  : m.status === 'rejected' ? <span className="block text-xs ink-danger">Turned down</span> : undefined}
                trailing={canUse(m) && (
                  <Button size="sm" disabled={busy} onClick={() => onUse(m)} aria-label={`Use ${m.name} (${describeGame(m)})`}>Use it</Button>
                )}
              />
            ))}
          </ListRows>
          <div className="flex flex-wrap gap-2 mt-4">
            {found.mayGoOn && (
              <Button variant="secondary" disabled={busy} onClick={() => void run(true)}>
                {pinball ? 'None of these, send mine' : 'None of these, add mine'}
              </Button>
            )}
            <Button variant="secondary" disabled={busy} onClick={onBack}>Back to the search</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>
            {pinball ? (busy ? 'Checking' : 'Send for approval') : (busy ? 'Adding' : 'Add to the library')}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={onBack}>Back to the search</Button>
        </div>
      )}
    </form>
  );
}
