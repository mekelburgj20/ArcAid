import { useState } from 'react';
import { Select, TextInput } from './parts/Field';
import { ANNOUNCE_KINDS, ANNOUNCE_NONE, SNOWFLAKE_RE, type AnnounceKind, type TournamentAnnounceRoutes as Routes } from '../lib/announceRoutes';
import { useGuildChannels, channelOptionLabel } from '../hooks/useGuildChannels';

/**
 * Tournament form -> Announcements -> **Customize per category** (v2.226.0, E16).
 *
 * One row per announcement kind; each picks Room default / Don't post / a
 * guild channel. Stored as `tournaments.discord_announce_routes` (the
 * server's `parseTournamentAnnounceRoutes` is the only reader); a per-kind
 * entry beats the tournament's catch-all `discord_channel_id`, which beats
 * the room's own routes (`resolveAnnouncementChannelId`).
 *
 * When the channel list cannot load (bot not in the guild, Discord off) each
 * row offers "A specific channel ID…" with a text input, so a stored raw id
 * still renders and stays editable. A raw id is never shown when a channel
 * name is available.
 */

const ID_OPTION = '__id__';

interface Props {
  roomId?: string;
  /** The tournament's catch-all `discord_channel_id` ('' / a snowflake; never 'none' here). */
  catchAll: string;
  routes: Routes;
  onChange: (routes: Routes) => void;
}

export default function TournamentAnnounceRoutes({ roomId, catchAll, routes, onChange }: Props) {
  const { channels, groups, error, loaded } = useGuildChannels(roomId);
  const listUnavailable = !!error || (loaded && channels.length === 0);
  // Rows the admin switched to "A specific channel ID…" (typing in progress).
  const [idRows, setIdRows] = useState<ReadonlySet<AnnounceKind>>(new Set());

  const setRow = (kind: AnnounceKind, value: string) => onChange({ ...routes, [kind]: value });
  const markId = (kind: AnnounceKind, on: boolean) => setIdRows(prev => {
    const next = new Set(prev);
    if (on) next.add(kind); else next.delete(kind);
    return next;
  });

  const legacyChannel = catchAll && catchAll !== ANNOUNCE_NONE ? catchAll : '';
  const legacyName = legacyChannel ? channels.find(c => c.id === legacyChannel)?.name : undefined;

  return (
    <div className="mt-5 rounded bg-raised/60 p-4" data-testid="tournament-announce-routes">
      <p className="mb-4 text-[13px] text-muted">
        Where each kind of post for this tournament goes. Room default follows the room&rsquo;s Announcement channels.
      </p>
      {error && <p className="mb-4 text-[13px] ink-danger">Could not load the server&rsquo;s channels ({error}). Paste channel IDs instead.</p>}
      <div className="grid gap-x-8 gap-y-5 md:grid-cols-2">
        {ANNOUNCE_KINDS.map(({ kind, label, description }) => {
          const value = routes[kind] ?? '';
          const known = channels.some(c => c.id === value);
          const isId = idRows.has(kind)
            || (!!value && value !== ANNOUNCE_NONE && !known && listUnavailable);
          const selectValue = isId ? ID_OPTION : value;
          const unknown = !isId && !!value && value !== ANNOUNCE_NONE && !known && loaded;
          const selectId = `tournament-announce-${kind}`;
          const badId = isId && value !== '' && !SNOWFLAKE_RE.test(value.trim());
          return (
            <div key={kind} className="min-w-0">
                <Select
                  id={selectId}
                  data-testid={selectId}
                  label={label}
                  hint={description}
                  value={selectValue}
                  onChange={e => {
                    const v = e.target.value;
                    if (v === ID_OPTION) {
                      markId(kind, true);
                      if (value === ANNOUNCE_NONE) setRow(kind, '');
                      return;
                    }
                    markId(kind, false);
                    setRow(kind, v);
                  }}
                >
                  <option value="">Room default</option>
                  <option value={ANNOUNCE_NONE}>Don&rsquo;t post</option>
                  {unknown && <option value={value}>Unknown channel (no longer in the server)</option>}
                  {groups.map((g, i) => g.parent ? (
                    <optgroup key={`${g.parent}-${i}`} label={g.parent}>
                      {g.channels.map(c => <option key={c.id} value={c.id}>{channelOptionLabel(c)}</option>)}
                    </optgroup>
                  ) : (
                    g.channels.map(c => <option key={c.id} value={c.id}>{channelOptionLabel(c)}</option>)
                  ))}
                  {(listUnavailable || isId) && <option value={ID_OPTION}>A specific channel ID…</option>}
                </Select>
                {isId && (
                  <TextInput
                    id={`${selectId}-id`}
                    className="mt-3"
                    label="Channel ID"
                    aria-label={`${label} channel ID`}
                    data-testid={`${selectId}-id`}
                    hint="In Discord, right-click the channel and choose Copy Channel ID."
                    error={badId ? 'That is not a channel ID (digits only); it will not be saved.' : undefined}
                    value={value === ANNOUNCE_NONE ? '' : value}
                    onChange={e => setRow(kind, e.target.value.trim())}
                  />
                )}
            </div>
          );
        })}
      </div>
      {legacyChannel && (
        <p className="mt-4 text-[13px] text-muted" data-testid="tournament-announce-legacy">
          All categories currently go to {legacyName ? `#${legacyName}` : `channel ${legacyChannel}`} (the tournament&rsquo;s
          channel). Pick a channel per row to override it, or choose Room defaults to clear it.
        </p>
      )}
    </div>
  );
}
