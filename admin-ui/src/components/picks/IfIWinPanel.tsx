import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import MemberAdminPicker, { type PickableMember } from '../MemberAdminPicker';
import { PlayerAvatar } from '../ScoreboardComponents';
import { useToast } from '../Toast';
import type { DispositionKind } from './types';

/**
 * "If I win here" (A51.3): the next-win choice for the selected tournament,
 * under My queue because it decides what the queue is used for. The rules are
 * the 2026-08-09 ones (docs/contracts/pick-delegation-contract.md §5 Q2):
 * "Give my pick to…" fires once and clears, while Forfeit and Roll the dice
 * stand until changed. Render it with `key={tournamentId}` so an open nominee
 * field never follows the player to another tournament.
 */

interface Disposition { disposition: DispositionKind; nomineeDiscordId: string | null }

/** `GET /:roomId/guild-members/search` result row (nominee typeahead, v2.99.0). */
interface NomineeSuggestion {
  discordUserId: string;
  displayName: string;
  username: string;
  avatarHash: string | null;
}

export default function IfIWinPanel({ roomId, playerToken, tournamentId, viewerDiscordId, onChange }: {
  roomId: string;
  playerToken: string;
  tournamentId: string;
  viewerDiscordId: string | null;
  /** Tells the page the current choice, for the rail's "If you win: ..." line. */
  onChange?: (kind: DispositionKind | null) => void;
}) {
  const { toast } = useToast();
  // Stored with the tournament it answers, so another tournament's answer
  // never shows here. Not the token: a token refresh asks again, and the
  // choice on screen stays until that answer arrives (no flicker to blank).
  const key = `${roomId}|${tournamentId}`;
  const [loaded, setLoaded] = useState<{ key: string; value: Disposition | null } | null>(null);
  const disposition = loaded?.key === key ? loaded.value : null;
  const [saving, setSaving] = useState(false);
  const [nomineeInput, setNomineeInput] = useState('');
  const [showNomineeInput, setShowNomineeInput] = useState(false);

  const onChangeRef = useRef(onChange);
  useEffect(() => { onChangeRef.current = onChange; });
  const store = useCallback((value: Disposition | null) => {
    setLoaded({ key, value });
    onChangeRef.current?.(value?.disposition ?? null);
  }, [key]);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/rooms/${roomId}/tournaments/${tournamentId}/pick-disposition`, {
      headers: { Authorization: `Bearer ${playerToken}` },
    })
      .then(r => (r.ok ? r.json() : null))
      .then(data => { if (!cancelled) store(data?.disposition ?? null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [roomId, tournamentId, playerToken, store]);

  /**
   * Nominee room-member picker (v2.97.0 follow-up). `GET /:roomId/members` is
   * the public roster `RoomMembers.tsx` reads, fetched once (first branch-open,
   * or when an existing 'nominate' choice needs a name) and kept. `null` = not
   * fetched, `[]` = empty or failed; both mean "free text only", silently.
   * The Bearer token matters on 'approval' rooms (roomVisibilityGate).
   */
  const [roomMembers, setRoomMembers] = useState<PickableMember[] | null>(null);
  const fetchRoomMembers = useCallback(() => {
    if (roomMembers !== null) return;
    fetch(`/api/rooms/${roomId}/members`, { headers: { Authorization: `Bearer ${playerToken}` } })
      .then(r => (r.ok ? r.json() : []))
      .then((data: unknown) => {
        const list: Array<Record<string, unknown>> = Array.isArray(data) ? data : [];
        setRoomMembers(list.map((m): PickableMember => ({
          userId: String(m.userId),
          displayName: (m.displayName as string | null) ?? (m.username as string | null) ?? null,
          username: (m.username as string | null) ?? null,
          avatarHash: (m.avatarHash as string | null) ?? null,
          avatarUrl: (m.avatarUrl as string | null) ?? null,
        })));
      })
      .catch(() => setRoomMembers([]));
  }, [roomId, roomMembers, playerToken]);

  // Discord-snowflake ids only (google:* identities can't be Discord-nominated)
  // and never the viewer (self-nomination is refused server-side).
  const nomineeCandidates = useMemo(() => {
    if (!roomMembers) return [];
    return roomMembers.filter(m => /^\d{5,25}$/.test(m.userId) && m.userId !== viewerDiscordId);
  }, [roomMembers, viewerDiscordId]);

  // Names the server resolved this session (`nomineeDisplayName` on the PUT),
  // so a guild member who is not a room member renders by name.
  const [resolvedNominees, setResolvedNominees] = useState<Record<string, string>>({});
  const resolveNominee = (id: string | null): PickableMember | null => {
    if (!id) return null;
    const fromRoster = roomMembers?.find(m => m.userId === id) ?? null;
    if (fromRoster) return fromRoster;
    const name = resolvedNominees[id];
    return name ? { userId: id, displayName: name, avatarHash: null, avatarUrl: null } : null;
  };

  // An existing 'nominate' choice needs the roster to show a name.
  useEffect(() => {
    if (disposition?.disposition === 'nominate') fetchRoomMembers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disposition?.disposition]);

  const saveDisposition = async (body: { disposition: DispositionKind; nomineeDiscordId?: string }) => {
    setSaving(true);
    try {
      const res = await fetch(`/api/rooms/${roomId}/tournaments/${tournamentId}/pick-disposition`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${playerToken}` },
        body: JSON.stringify(body),
      });
      const result = await res.json();
      if (!res.ok) { toast(result.error || 'Failed to save', 'error'); return; }
      store(result.disposition);
      if (result.disposition?.nomineeDiscordId && result.disposition?.nomineeDisplayName) {
        setResolvedNominees(prev => ({ ...prev, [result.disposition.nomineeDiscordId]: result.disposition.nomineeDisplayName }));
      }
      setShowNomineeInput(false);
      setNomineeInput('');
      toast('Saved — applies to your next win only.', 'success');
    } catch { toast('Failed to save', 'error'); } finally { setSaving(false); }
  };

  const clearDisposition = async () => {
    setSaving(true);
    try {
      const res = await fetch(`/api/rooms/${roomId}/tournaments/${tournamentId}/pick-disposition`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (!res.ok) { toast('Failed to clear', 'error'); return; }
      store(null);
      setShowNomineeInput(false);
      toast('Back to picking from your own queue.', 'success');
    } catch { toast('Failed to clear', 'error'); } finally { setSaving(false); }
  };

  const handleNomineeSubmit = () => {
    // A raw Discord id, a pasted <@id>/<@!id> mention, or a typed
    // username/@handle (the server resolves names against the room's guild).
    const match = nomineeInput.trim().match(/^<@!?(\d+)>$/);
    const value = (match ? match[1] : nomineeInput.trim());
    if (!value) return;
    saveDisposition({ disposition: 'nominate', nomineeDiscordId: value });
  };

  /**
   * Live suggestions for the free-text field (v2.99.0), debounced ~300 ms with
   * an AbortController so a slow earlier answer never replaces a later one.
   * Results are stored WITH their query and shown only while it is current.
   */
  const [debouncedNomineeQuery, setDebouncedNomineeQuery] = useState('');
  const [fetchedNomineeSuggestions, setFetchedNomineeSuggestions] = useState<{ query: string; list: NomineeSuggestion[] } | null>(null);
  const nomineeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedNomineeQuery(nomineeInput), 300);
    return () => window.clearTimeout(t);
  }, [nomineeInput]);

  const trimmedNomineeQuery = debouncedNomineeQuery.trim().replace(/^@/, '');
  const nomineeSearchActive = showNomineeInput && trimmedNomineeQuery.length >= 2;
  const nomineeSuggestions = nomineeSearchActive && fetchedNomineeSuggestions?.query === trimmedNomineeQuery
    ? fetchedNomineeSuggestions.list
    : null;

  useEffect(() => {
    if (!nomineeSearchActive) return;
    nomineeAbortRef.current?.abort();
    const controller = new AbortController();
    nomineeAbortRef.current = controller;
    fetch(`/api/rooms/${roomId}/guild-members/search?q=${encodeURIComponent(trimmedNomineeQuery)}`, {
      headers: { Authorization: `Bearer ${playerToken}` },
      signal: controller.signal,
    })
      .then(r => (r.ok ? r.json() : { members: [] }))
      .then((data: { members?: NomineeSuggestion[] }) => {
        if (controller.signal.aborted) return;
        const list = (data.members ?? []).filter(m => m.discordUserId !== viewerDiscordId);
        setFetchedNomineeSuggestions({ query: trimmedNomineeQuery, list });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFetchedNomineeSuggestions(null);
      });
    return () => controller.abort();
  }, [nomineeSearchActive, trimmedNomineeQuery, roomId, playerToken, viewerDiscordId]);

  const handleNomineeSuggestionSelect = (suggestion: NomineeSuggestion) => {
    setFetchedNomineeSuggestions(null);
    setNomineeInput('');
    setDebouncedNomineeQuery('');
    // The PUT answer carries no name for a numeric id: keep this one so the
    // "Currently set to hand off to" line shows a name, not <@id>.
    setResolvedNominees(prev => ({ ...prev, [suggestion.discordUserId]: suggestion.displayName }));
    saveDisposition({ disposition: 'nominate', nomineeDiscordId: suggestion.discordUserId });
  };

  const kind = disposition?.disposition ?? null;

  return (
    <div className="border-t border-border/50 mt-3.5 pt-3" data-testid="picks-if-i-win">
      <h4 className="pk-kicker">If I win here</h4>
      <p className="pk-line mt-1">
        Forfeit and Roll the dice stay set until you change them. Giving your pick away covers your next win only.
      </p>
      <div className="grid grid-cols-2 gap-1.5 mt-2.5">
        <button type="button" className="pk-opt" aria-pressed={kind === null} onClick={clearDisposition} disabled={saving || kind === null}>
          Pick from my queue
        </button>
        <button type="button" className="pk-opt" aria-pressed={kind === 'forfeit'} onClick={() => saveDisposition({ disposition: 'forfeit' })} disabled={saving}>
          Forfeit to runner-up
        </button>
        <button type="button" className="pk-opt" aria-pressed={kind === 'auto'} onClick={() => saveDisposition({ disposition: 'auto' })} disabled={saving}>
          Roll the dice
        </button>
        <button
          type="button"
          className="pk-opt"
          aria-pressed={kind === 'nominate'}
          aria-expanded={showNomineeInput}
          onClick={() => { setShowNomineeInput(v => !v); fetchRoomMembers(); }}
          disabled={saving}
        >
          Give my pick to…
        </button>
      </div>
      {kind === 'nominate' && !showNomineeInput && (() => {
        const resolved = resolveNominee(disposition!.nomineeDiscordId);
        return (
          <p className="pk-line mt-2 flex items-center flex-wrap gap-1.5">
            <span>Currently set to hand off to</span>
            {resolved ? (
              <span className="inline-flex items-center gap-1.5">
                <PlayerAvatar
                  username={resolved.displayName || resolved.username || resolved.userId}
                  discordUserId={resolved.userId}
                  avatarHash={resolved.avatarHash}
                  avatarUrl={resolved.avatarUrl}
                  size={16}
                />
                <span className="text-primary font-medium">{resolved.displayName || resolved.username || resolved.userId}</span>
              </span>
            ) : (
              <span className="text-primary font-medium">&lt;@{disposition!.nomineeDiscordId}&gt;</span>
            )}
            <span>.</span>
          </p>
        );
      })()}
      {showNomineeInput && (
        <div className="mt-3 space-y-3">
          {/* The room-member picker: only once the roster loaded with someone
              to choose; otherwise straight to the free-text field. */}
          {nomineeCandidates.length > 0 && (
            <MemberAdminPicker
              members={nomineeCandidates}
              excludeIds={new Set()}
              onSelect={(member) => saveDisposition({ disposition: 'nominate', nomineeDiscordId: member.userId })}
              label="Pick a room member"
            />
          )}
          <div>
            <p className="pk-line pk-line--faint mb-1">
              {nomineeCandidates.length > 0
                ? 'Not in the list? Enter their Discord username or ID'
                : 'Anyone in the Discord server: enter their Discord username or ID'}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={nomineeInput}
                onChange={(e) => setNomineeInput(e.target.value)}
                placeholder="Discord username or ID"
                aria-label="Nominee Discord username or ID"
                className="flex-1 min-w-0 bg-deep border border-border rounded-lg px-3 py-1.5 text-base sm:text-sm text-primary placeholder:text-faint focus:border-neon-purple/50"
              />
              <button
                type="button"
                onClick={handleNomineeSubmit}
                disabled={saving || !nomineeInput.trim()}
                className="px-3 py-1.5 rounded-lg text-xs font-medium border border-neon-purple/40 bg-neon-purple/10 text-neon-purple hover:bg-neon-purple/20 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Save
              </button>
            </div>
            {nomineeSuggestions !== null && (
              nomineeSuggestions.length > 0 ? (
                <div data-testid="nominee-typeahead" className="mt-2 max-h-56 overflow-y-auto border border-border rounded divide-y divide-border/40">
                  {nomineeSuggestions.map((s) => (
                    <button
                      key={s.discordUserId}
                      type="button"
                      onClick={() => handleNomineeSuggestionSelect(s)}
                      className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-border/20 transition-colors"
                    >
                      <PlayerAvatar username={s.displayName} discordUserId={s.discordUserId} avatarHash={s.avatarHash} size={24} />
                      <span className="text-sm text-primary break-words min-w-0 flex-1">{s.displayName}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="pk-line pk-line--faint mt-2" data-testid="nominee-typeahead-empty">No matching Discord members</p>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
