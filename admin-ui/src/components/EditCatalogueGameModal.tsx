import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { catalogueImageFor } from '../lib/catalogueImage';
import { CATALOGUE_TYPES, CATALOGUE_TYPE_LABELS, isCatalogueType, type CatalogueType } from '../lib/catalogueType';
import PictureField from './addGame/PictureField';
import { describeGame, errorText } from './addGame/types';
import PlatformPicker from './PlatformPicker';
import Button from './parts/Button';
import Dialog from './parts/Dialog';
import { Select, TextInput } from './parts/Field';
import { SkeletonRows } from './parts/Skeleton';
import { SameNameCheck } from './SameNameNote';
import { useConfirm } from '../hooks/useConfirm';

/** What `GET /admin/catalogue/games/:id` says that this form shows. */
interface StoredGame {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  type: string;
  platforms: string | null;
  image_url: string | null;
  local_image_path: string | null;
  wheel_image_path: string | null;
  edited_fields: string[];
}

interface Form {
  name: string;
  manufacturer: string;
  year: string;
  type: string;
  platforms: string[];
  picture: File | null;
  removePicture: boolean;
  release: string[];
}

/** What an import may be given back; it never writes a name or a type. */
const RELEASABLE: Record<string, string> = { manufacturer: 'Maker', year: 'Year', platforms: 'Platforms', artwork: 'Picture' };

function platformList(json: string | null): string[] {
  try {
    const v: unknown = JSON.parse(json || '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));

const formOf = (g: StoredGame): Form => ({
  name: g.name, manufacturer: g.manufacturer ?? '', year: g.year ? String(g.year) : '', type: g.type,
  platforms: platformList(g.platforms), picture: null, removePicture: false, release: [],
});

/** Only the fields that differ from what is stored. */
function changesOf(game: StoredGame, form: Form): Record<string, unknown> {
  const maker = form.manufacturer.trim() || null;
  const year = form.year.trim() ? Number(form.year) : null;
  return {
    ...(form.name.trim() !== game.name ? { name: form.name.trim() } : {}),
    ...(maker !== (game.manufacturer || null) ? { manufacturer: maker } : {}),
    ...(year !== (game.year ?? null) ? { year } : {}),
    ...(form.type !== game.type ? { type: form.type } : {}),
    ...(sameSet(form.platforms, platformList(game.platforms)) ? {} : { platforms: form.platforms }),
    ...(form.removePicture && !form.picture ? { remove_picture: true } : {}),
    ...(form.release.length > 0 ? { release: form.release } : {}),
  };
}

/**
 * C20.2.2 - edit one catalogue game (Super Admin -> Global Catalogue, and
 * Approvals). Opens on what is stored, sends only what changed. The server
 * keeps every field set here from the next import, refuses what cannot be
 * (a VPS game that is not pinball, a second copy of another game) in a
 * sentence shown as it is, and asks first (`CONFIRM`) when the change touches
 * games being played: then Save becomes "Save anyway".
 */
export default function EditCatalogueGameModal({ gameId, name, onClose, onSaved }: {
  gameId: string;
  /** Shown while the game loads. */
  name: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const formId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  const [game, setGame] = useState<StoredGame | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [errors, setErrors] = useState<{ name?: string; year?: string; platforms?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [askDiscard, discardDialog] = useConfirm();

  useEffect(() => {
    let live = true;
    api.get<StoredGame>(`/admin/catalogue/games/${encodeURIComponent(gameId)}`)
      .then(g => { if (live) { setGame(g); setForm(formOf(g)); } })
      .catch(err => { if (live) setError(errorText(err, 'The game could not be loaded.')); });
    return () => { live = false; };
  }, [gameId]);

  const loaded = game !== null;
  useEffect(() => { if (loaded) nameRef.current?.focus(); }, [loaded]);
  // The answer is above the fields, which a phone may have scrolled past.
  useEffect(() => { if (error || warnings.length > 0) answerRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [error, warnings]);

  // Anything edited makes the last answer out of date.
  const set = (patch: Partial<Form>) => {
    setForm(prev => prev && ({ ...prev, ...patch }));
    setErrors({});
    setError(null);
    setWarnings([]);
  };

  const changes = game && form ? changesOf(game, form) : {};
  const dirty = Object.keys(changes).length > 0 || !!form?.picture;

  // Escape, a press outside, the × and Cancel all come here; saving does not.
  const requestClose = async () => {
    if (saving) return;
    if (dirty && !await askDiscard({
      title: 'Discard your changes?', message: 'Your edits to this game are not saved.', confirmLabel: 'Discard changes', tone: 'pink',
    })) return;
    onClose();
  };

  const save = async (confirmed: boolean) => {
    if (!form || !dirty || saving) return;
    const year = form.year.trim();
    const next = {
      ...(form.name.trim() ? {} : { name: 'A game needs a name.' }),
      ...(year === '' || (/^\d{4}$/.test(year) && Number(year) >= 1900 && Number(year) <= 2100) ? {} : { year: 'Four digits, like 1981, or leave it empty.' }),
      ...('platforms' in changes && form.platforms.length === 0 ? { platforms: 'Pick at least one platform. A game with none cannot take a score.' } : {}),
    };
    setErrors(next);
    const first = Object.keys(next)[0];
    if (first) { document.getElementById(`edit-game-${first}`)?.focus(); return; }

    setSaving(true);
    setError(null);
    try {
      const path = `/admin/catalogue/games/${encodeURIComponent(gameId)}`;
      const body = { ...changes, ...(confirmed ? { confirmed: true } : {}) };
      if (form.picture) {
        const data = new FormData();
        for (const [k, v] of Object.entries(body)) data.append(k, v === null ? '' : Array.isArray(v) ? JSON.stringify(v) : String(v));
        data.append('picture', form.picture);
        await api.upload(path, data, 'PUT');
      } else {
        await api.put(path, body);
      }
      onSaved();
    } catch (err) {
      const asks = err instanceof ApiError && err.body.code === 'CONFIRM' && Array.isArray(err.body.warnings);
      if (asks) setWarnings((err as ApiError).body.warnings as string[]);
      else setError(errorText(err, 'The change could not be saved. Try again.'));
      setSaving(false);
    }
  };

  const submit = (e: FormEvent) => { e.preventDefault(); void save(warnings.length > 0); };
  const image = game ? catalogueImageFor(game) : null;
  const kept = game ? game.edited_fields.filter(f => f in RELEASABLE && !(f in changes) && !(f === 'artwork' && (form?.picture || form?.removePicture))) : [];

  return (
    <Dialog
      open
      onOpenChange={open => { if (!open) void requestClose(); }}
      sheet
      size="md"
      label="Edit game"
      title={game?.name ?? name}
      description={game ? describeGame({ ...game, platforms: platformList(game.platforms) }) : undefined}
      initialFocusRef={nameRef}
      footer={(
        <>
          <Button variant="secondary" onClick={() => void requestClose()} disabled={saving}>Cancel</Button>
          <Button type="submit" form={formId} disabled={!dirty || saving} aria-busy={saving || undefined}>
            {saving ? 'Saving' : warnings.length > 0 ? 'Save anyway' : 'Save'}
          </Button>
        </>
      )}
    >
      <div ref={answerRef}>
        {error && <p role="alert" className="text-sm ink-danger mb-4">{error}</p>}
        {warnings.length > 0 && (
          <div role="alert" className="border-l-2 border-neon-amber pl-3 mb-4 text-sm">
            <p className="font-medium text-primary m-0">Check this before you save</p>
            <ul className="mt-1.5 space-y-1.5 text-primary list-disc pl-4">
              {warnings.map(w => <li key={w}>{w}</li>)}
            </ul>
          </div>
        )}
      </div>
      {!game || !form ? (!error && <SkeletonRows count={4} label="Loading the game" />) : (
        <form id={formId} onSubmit={submit} noValidate>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <TextInput ref={nameRef} id="edit-game-name" className="sm:col-span-2" label="Name" value={form.name} maxLength={200} error={errors.name} autoComplete="off"
              onChange={e => set({ name: e.target.value })} />
            <SameNameCheck id={game.id} name={form.name} type={form.type} className="sm:col-span-2" />
            {form.name.trim() !== '' && form.name.trim() !== game.name && (
              <ul className="sm:col-span-2 text-sm text-muted space-y-1 list-disc pl-5">
                <li>The old name is remembered, so a source that still uses it updates this game.</li>
                <li>A cabinet score is matched to the catalogue by this name.</li>
                <li>Room games and past scores saved under the old name are not renamed. Move them in Game Names.</li>
              </ul>
            )}
            <Select id="edit-game-type" label="Type" value={form.type} onChange={e => set({ type: e.target.value })}>
              {!isCatalogueType(game.type) && <option value={game.type}>{game.type}</option>}
              {CATALOGUE_TYPES.map(t => <option key={t} value={t}>{CATALOGUE_TYPE_LABELS[t]}</option>)}
            </Select>
            <TextInput id="edit-game-year" label="Year" optional inputMode="numeric" value={form.year} maxLength={4} error={errors.year} autoComplete="off"
              onChange={e => set({ year: e.target.value })} />
            <TextInput id="edit-game-maker" className="sm:col-span-2" label="Maker" optional value={form.manufacturer} maxLength={100} autoComplete="off"
              onChange={e => set({ manufacturer: e.target.value })} />
            <div className="sm:col-span-2">
              <PlatformPicker id="edit-game-platforms" type={(isCatalogueType(form.type) ? form.type : 'pinball') as CatalogueType} value={form.platforms} required
                error={errors.platforms} onChange={platforms => set({ platforms })} />
            </div>
            <div className="sm:col-span-2 space-y-3">
              {image && !form.picture && (
                <div className="flex flex-wrap items-center gap-3">
                  {form.removePicture
                    ? <p className="text-sm text-primary m-0">The picture comes off when you save.</p>
                    : <img src={image} alt={`The picture ${game.name} has now`} className="h-20 w-20 rounded object-cover border border-border" />}
                  <Button variant="secondary" size="sm" disabled={saving} onClick={() => set({ removePicture: !form.removePicture })}>
                    {form.removePicture ? 'Keep the picture' : 'Take the picture off'}
                  </Button>
                </div>
              )}
              <PictureField id="edit-game-picture" label={image ? 'New picture' : 'Picture'} file={form.picture} disabled={saving} onChange={picture => set({ picture })} />
            </div>
            {kept.length > 0 && (
              <fieldset className="sm:col-span-2 border-0 p-0 m-0 min-w-0">
                <legend className="text-sm text-primary p-0">Set by hand. Imports leave these alone; tick one to let the next import set it again.</legend>
                <div className="flex flex-wrap gap-x-5 gap-y-1 mt-1">
                  {kept.map(f => (
                    <label key={f} className="inline-flex items-center gap-2 min-h-11 text-sm text-muted cursor-pointer">
                      <input type="checkbox" checked={form.release.includes(f)} disabled={saving}
                        onChange={() => set({ release: form.release.includes(f) ? form.release.filter(x => x !== f) : [...form.release, f] })} />
                      {RELEASABLE[f]}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
          </div>
          <p className="text-sm text-muted mt-4 mb-0">What you change here stays when the imports run. Scores are never changed or moved.</p>
        </form>
      )}
      {discardDialog}
    </Dialog>
  );
}
