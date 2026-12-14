import { useState } from 'react';
import { ApiError } from '../lib/api';
import { birthDecades, boardGroupLabel, decadeOfYear, readBoardGroup, type BoardGroupSlice } from '../lib/boardGroups';
import { COUNTRIES, SUBDIVISIONS } from '../lib/places';
import { playerApi } from '../lib/playerApi';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { useScrollToHash } from '../hooks/useScrollToHash';
import { isShownOn, useStandingsProfile, type StandingsProfile } from '../hooks/useStandingsProfile';
import LoadFailedNotice from './LoadFailedNotice';
import Button from './parts/Button';
import { ConfirmDialog } from './parts/Dialog';
import { Select, TextInput } from './parts/Field';
import Panel from './parts/Panel';
import { SkeletonRows } from './parts/Skeleton';

type Facts = Pick<StandingsProfile, 'country' | 'state' | 'birth_decade'>;
type Fact = keyof Facts;
type Switch = 'show_country' | 'show_state' | 'show_decade';
type Patch = Partial<StandingsProfile>;

const byName = (record: Readonly<Record<string, string>>) => Object.entries(record).sort((a, b) => a[1].localeCompare(b[1]));
const COUNTRY_CHOICES = byName(COUNTRIES);
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

const SWITCHES: ReadonlyArray<{ key: Switch; kind: string; unset: string; note?: string }> = [
  { key: 'show_country', kind: 'country-', unset: "my country's board" },
  { key: 'show_state', kind: 'state-', unset: "my state's board", note: 'This board also tells people which country you are in.' },
  { key: 'show_decade', kind: 'born-', unset: "my birth decade's board" },
];
const CLEAR: ReadonlyArray<{ fact: Fact; text: string; title: string }> = [
  { fact: 'country', text: 'Clear country', title: 'Clear your country?' },
  { fact: 'state', text: 'Clear state', title: 'Clear your state?' },
  { fact: 'birth_decade', text: 'Clear birth decade', title: 'Clear your birth decade?' },
];

const boardName = (board: BoardGroupSlice) => boardGroupLabel(readBoardGroup(board)!);

/**
 * B32.5 - country, state and birth decade, and a switch for each that puts the
 * player on that board (ADR 0044 decision 6). All optional, every switch off.
 *
 * A typed birth year stays in this component: it picks a decade in the list above
 * it and is dropped. Only the decade is ever sent. The 30-day limit is the
 * server's; the dates shown here are the ones it gave.
 */
export default function StandingsProfileSection() {
  const { playerToken } = useViewerAuth();
  const { profile, setProfile, failed, retry } = useStandingsProfile();
  /** What has been picked and not saved. */
  const [draft, setDraft] = useState<Partial<Facts>>({});
  const [year, setYear] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [clearing, setClearing] = useState<Fact | null>(null);
  useScrollToHash(profile !== null);

  const send = async (patch: Patch, saved: string, optimistic?: StandingsProfile) => {
    const before = profile!;
    if (optimistic) setProfile(optimistic);
    setSaving(true);
    setMessage(null);
    try {
      setProfile(await playerApi.patch<StandingsProfile>('/me/standings-profile', patch, { token: playerToken }));
      setMessage({ ok: true, text: saved });
      return true;
    } catch (err) {
      // A switch must never show a state the server did not save.
      if (optimistic) setProfile(before);
      const changeAt = err instanceof ApiError ? (err.body as { change_at?: string } | undefined)?.change_at : undefined;
      setMessage({ ok: false, text: `${(err as Error)?.message || 'That was not saved. Try again.'}${changeAt ? ` You can change it from ${day(changeAt)}.` : ''}` });
      // It may have been changed in another tab: show what is really there.
      if (changeAt) { setDraft({}); retry(); }
      return false;
    } finally {
      setSaving(false);
    }
  };

  if (!profile) {
    return (
      <Panel id="standings-profile" title="Standings profile">
        {failed ? <LoadFailedNotice what="your Standings profile" onRetry={retry} className="py-4" /> : <SkeletonRows count={3} label="Loading your Standings profile" />}
      </Panel>
    );
  }

  const now: Facts = { country: profile.country, state: profile.state, birth_decade: profile.birth_decade, ...draft };
  const states = now.country ? SUBDIVISIONS[now.country] : undefined;
  const pick = (next: Partial<Facts>) => { setMessage(null); setDraft(prev => ({ ...prev, ...next })); };

  const changed: Patch = {};
  if (now.country !== profile.country) changed.country = now.country;
  if (now.state !== null && (now.state !== profile.state || changed.country)) changed.state = now.state;
  if (now.birth_decade !== profile.birth_decade) changed.birth_decade = now.birth_decade;
  const hasChange = Object.keys(changed).length > 0;

  const typed = year.length === 4 ? decadeOfYear(Number(year)) : null;
  const typeYear = (text: string) => {
    const digits = text.replace(/\D/g, '').slice(0, 4);
    setYear(digits);
    const decade = digits.length === 4 ? decadeOfYear(Number(digits)) : null;
    if (decade !== null) pick({ birth_decade: decade });
  };

  const save = async () => {
    if (await send(changed, 'Saved.')) { setDraft({}); setYear(''); }
  };
  const clear = async () => {
    const fact = clearing!;
    setClearing(null);
    if (await send({ [fact]: null }, 'Cleared.')) { setDraft({}); setYear(''); }
  };
  const held = (at: string | null) => at && `You can change this from ${day(at)}.`;
  const cleared = CLEAR.find(c => c.fact === clearing);
  const clearedUntil = clearing && { country: profile.country_change_at, state: profile.state_change_at, birth_decade: profile.decade_change_at }[clearing];

  return (
    <Panel id="standings-profile" title="Standings profile" testId="standings-profile">
      <p className="text-sm text-primary">
        Get ranked on the Global boards for your country, your state and your birth decade. All of it is optional.
      </p>

      <div className="mt-4 flex flex-col gap-4">
        <Select
          id="sp-country" label="Country" optional value={now.country ?? ''} disabled={saving || Boolean(profile.country_change_at)}
          hint={held(profile.country_change_at)}
          onChange={e => {
            const country = e.target.value || null;
            pick({ country, state: country === profile.country ? profile.state : null });
          }}
        >
          {!profile.country && <option value="">Not set</option>}
          {COUNTRY_CHOICES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </Select>

        {states && (
          <Select
            id="sp-state" label="State, province or region" optional value={now.state ?? ''} disabled={saving || Boolean(profile.state_change_at)}
            hint={held(profile.state_change_at)}
            onChange={e => pick({ state: e.target.value || null })}
          >
            {(!profile.state || now.country !== profile.country) && <option value="">Not set</option>}
            {byName(states).map(([code, name]) => <option key={code} value={`${now.country}-${code}`}>{name}</option>)}
          </Select>
        )}

        <Select
          id="sp-decade" label="Birth decade" optional value={now.birth_decade ?? ''} disabled={saving || Boolean(profile.decade_change_at)}
          hint={held(profile.decade_change_at)}
          onChange={e => { setYear(''); pick({ birth_decade: e.target.value ? Number(e.target.value) : null }); }}
        >
          {profile.birth_decade === null && <option value="">Not set</option>}
          {birthDecades().map(decade => <option key={decade} value={decade}>{decade}s</option>)}
        </Select>

        {!profile.decade_change_at && (
          <TextInput
            id="sp-year" label="Or type the year you were born" value={year} inputMode="numeric" autoComplete="off" maxLength={4}
            className="max-w-xs" disabled={saving}
            onChange={e => typeYear(e.target.value)}
            hint={typed !== null
              ? `That is the ${typed}s. Only the decade is sent; the year is not sent or stored.`
              : 'This page turns it into a decade. The year itself is not sent or stored.'}
            error={year.length === 4 && typed === null ? 'Check the year.' : undefined}
          />
        )}
      </div>

      {hasChange && <p className="mt-4 text-sm text-primary">Once saved, you can change these only every 30 days. You can clear them at any time.</p>}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button onClick={() => void save()} disabled={!hasChange || saving}>Save</Button>
        {CLEAR.filter(c => profile[c.fact] !== null).map(c => (
          <Button key={c.fact} variant="secondary" size="sm" className="min-h-11" disabled={saving} onClick={() => setClearing(c.fact)}>{c.text}</Button>
        ))}
      </div>

      <fieldset className="mt-6 flex flex-col gap-3 border-0 p-0">
        <legend className="mb-2 text-sm font-semibold text-primary">Show me on these boards</legend>
        {SWITCHES.map(({ key, kind, unset, note }) => {
          const board = profile.boards.find(b => b.startsWith(kind));
          return (
            <label key={key} className={`flex items-start gap-2 text-sm ${board ? 'cursor-pointer' : 'text-muted'}`}>
              <input
                type="checkbox" className="accent-neon-cyan mt-0.5" data-testid={key}
                checked={Boolean(board) && isShownOn(profile, board!)} disabled={!board || saving}
                onChange={e => void send(
                  { [key]: e.target.checked },
                  e.target.checked ? `You are on this board now: ${boardName(board!)}.` : `You are off this board now: ${boardName(board!)}.`,
                  { ...profile, [key]: e.target.checked },
                )}
              />
              <span>
                <span className={board ? 'text-primary' : undefined}>{board ? boardName(board) : `Show me on ${unset}`}</span>
                {board && note && <span className="mt-1 block text-xs text-muted">{note}</span>}
                {!board && <span className="mt-1 block text-xs text-muted">Save it above first.</span>}
              </span>
            </label>
          );
        })}
      </fieldset>
      <p className="mt-3 text-xs text-muted">
        Every switch starts off. Anyone can open these boards, logged in or not, and see the name of every player on them.
        Nothing is shown beside your name on any other board.
      </p>

      <p role="status" className={`mt-3 text-sm ${message && !message.ok ? 'text-neon-coral' : 'text-primary'}`}>{message?.text}</p>

      <ConfirmDialog
        open={clearing !== null}
        onCancel={() => setClearing(null)}
        onConfirm={() => void clear()}
        title={cleared?.title ?? ''}
        message={`${clearing === 'country' && profile.state ? 'Your state is cleared with it, and you come off both boards at once.' : 'You come off its board at once.'}${clearedUntil ? ` You can set it again from ${day(clearedUntil)}.` : ''}`}
        confirmLabel="Clear"
      />
    </Panel>
  );
}
