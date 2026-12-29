import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDepsChanged } from '../hooks/useDepsChanged';
import Panel from './parts/Panel';
import { SearchInput, Select } from './parts/Field';
import ConfirmModal from './ConfirmModal';
import MemberAdminPicker, { type PickableMember } from './MemberAdminPicker';
import { PlayerAvatar } from './ScoreboardComponents';
import { useToast } from './Toast';
import { api, ApiError } from '../lib/api';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';
import { compareByRank } from '../lib/searchRank';
import { nameOrPlayer } from '../lib/nameOrId';

/**
 * Admin pick controls on behalf of a player (v2.121.0).
 *
 * Owner ask (2026-08-20): "admins should be able to override the winner pick
 * and do a table pick manually — 'I won't be around to pick but I want
 * Medieval Madness if I win', admins can make that selection for him."
 *
 * Two panels over one selected (tournament, player) pair:
 *   1. **Queue a game** — the on-behalf twin of the player's own Picks-page
 *      queue flow. POSTs to the admin queue endpoint, which runs the SAME
 *      eligibility pipeline (`PickQueueService`) the player path runs, so the
 *      server is the authority on cooldown/rules/cap; the cooldown labels
 *      here are advisory only.
 *   2. **If they win next…** — the disposition-on-behalf controls. The
 *      endpoints (`PUT/DELETE .../admin/tournaments/:id/pick-disposition`)
 *      and the `/nominate-picker set|clear` slash subcommands have existed
 *      since the next-win-disposition arc; until now they had NO web UI at
 *      all, so an admin relaying "give my pick to Dave" had to use Discord.
 */

export interface AdminPickTournament {
  id: string;
  name: string;
}

interface AvailabilityGame {
  name: string;
  available: boolean;
  daysUntilAvailable: number;
  /** A51.2: the catalogue game (names are not unique) and its label when another row shares the name. */
  global_game_id?: string | null;
  disambiguation?: string | null;
}

interface QueuedRow {
  id: string;
  name: string;
  global_game_id?: string | null;
  queue_order: number | null;
  tournament_id: string;
  /** v2.126.0 — the engine reached this pick during its cooldown and parked
   *  it at the front of the queue instead of dropping it. */
  held?: boolean;
  /** Days left on that cooldown, 0 once it is over; only sent for held rows. */
  daysUntilAvailable?: number | null;
  /** A6: where the pick stands with "allow it once". */
  exception?: { state: 'none' | 'pending' | 'allowed' | 'denied' } | null;
}

/** A held row's chip. */
function holdChip(row: QueuedRow): { text: string; cls: string } {
  const green = 'border-neon-green/40 bg-neon-green/10 text-neon-green';
  if (row.exception?.state === 'allowed') return { text: 'Allowed once', cls: green };
  if (row.daysUntilAvailable === 0) return { text: 'Cooldown over', cls: green };
  return {
    text: `${row.exception?.state === 'pending' ? 'Asks for an exception' : 'On hold'}: cooldown${row.daysUntilAvailable ? `, ${row.daysUntilAvailable}d` : ''}`,
    cls: 'border-neon-amber/40 bg-neon-amber/10 text-neon-amber',
  };
}

type Disposition = 'nominate' | 'forfeit' | 'auto';

interface DispositionState {
  disposition: Disposition;
  nomineeDiscordId: string | null;
}

interface Props {
  roomId: string;
  tournaments: AdminPickTournament[];
}

/** A room member id that Discord can actually DM / mention. */
const isDiscordSnowflake = (id: string) => /^\d{5,25}$/.test(id);

export default function AdminPickOnBehalf({ roomId, tournaments }: Props) {
  const { toast } = useToast();

  const [tournamentId, setTournamentId] = useState<string>('');
  const [members, setMembers] = useState<PickableMember[]>([]);
  const [player, setPlayer] = useState<PickableMember | null>(null);

  const [games, setGames] = useState<AvailabilityGame[]>([]);
  const [gameQuery, setGameQuery] = useState('');
  const [queue, setQueue] = useState<QueuedRow[]>([]);
  const [queueing, setQueueing] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<QueuedRow | null>(null);
  // The server owns the cap (PICK_QUEUE_MAX); 30 is only the pre-response
  // placeholder so the header never renders 'n/undefined'.
  const [queueMax, setQueueMax] = useState(30);
  /** A6: the tournament lets admins allow a pick once before its cooldown ends. */
  const [exceptionsOn, setExceptionsOn] = useState(false);
  /** The game in cooldown being queued: wait, or allow it once. */
  const [waitGame, setWaitGame] = useState<{ game: AvailabilityGame; daysLeft: number; canAllow: boolean } | null>(null);
  const [allowing, setAllowing] = useState<string | null>(null);

  const [disposition, setDisposition] = useState<DispositionState | null>(null);
  const [dispositionBusy, setDispositionBusy] = useState(false);
  const [showNomineePicker, setShowNomineePicker] = useState(false);

  // Default to the first tournament (set during render: no extra commit with none chosen).
  if (tournaments.length > 0 && !tournamentId) setTournamentId(tournaments[0]!.id);

  useEffect(() => {
    api.get<PickableMember[]>(`/rooms/${roomId}/admin/members`)
      .then(rows => setMembers(rows.map(m => ({
        userId: String(m.userId),
        displayName: m.displayName ?? null,
        avatarHash: m.avatarHash ?? null,
        avatarUrl: m.avatarUrl ?? null,
      }))))
      .catch(() => setMembers([]));
  }, [roomId]);

  // The tournament's pick list — same payload the public Picks page reads, so
  // an admin sees exactly the games the player would see.
  // Without a tournament there is no list; cleared in the render that drops it.
  const gamesKeyChanged = useDepsChanged([roomId, tournamentId]);
  if (gamesKeyChanged && !tournamentId) setGames([]);
  useEffect(() => {
    if (!tournamentId) return;
    api.get<{ games: AvailabilityGame[] }>(`/rooms/${roomId}/game-availability/${tournamentId}`)
      .then(data => setGames(data.games ?? []))
      .catch(() => setGames([]));
  }, [roomId, tournamentId]);

  // Without a tournament and a player there is no queue (and no disposition
  // below); both clear in the render that drops either.
  const queueKeyChanged = useDepsChanged([roomId, tournamentId, player]);
  if (queueKeyChanged && (!tournamentId || !player)) {
    setQueue([]);
    setDisposition(null);
  }

  const refreshQueue = useCallback(() => {
    if (!tournamentId || !player) return;
    api.get<{ queue: QueuedRow[]; queueMax?: number; exceptionsOn?: boolean }>(`/rooms/${roomId}/admin/tournaments/${tournamentId}/queue/${encodeURIComponent(player.userId)}`)
      .then(data => {
        setQueue(data.queue ?? []);
        setExceptionsOn(!!data.exceptionsOn);
        if (data.queueMax) setQueueMax(data.queueMax);
      })
      .catch(() => setQueue([]));
  }, [roomId, tournamentId, player]);

  useEffect(() => { refreshQueue(); }, [refreshQueue]);

  const refreshDisposition = useCallback(() => {
    if (!tournamentId || !player) return;
    api.get<{ disposition: DispositionState | null }>(
      `/rooms/${roomId}/admin/tournaments/${tournamentId}/pick-disposition/${encodeURIComponent(player.userId)}`,
    )
      .then(data => setDisposition(data.disposition ?? null))
      // A read failure must not block the WRITE controls below — start from
      // "no disposition" and let the admin set one.
      .catch(() => setDisposition(null));
  }, [roomId, tournamentId, player]);

  useEffect(() => { refreshDisposition(); }, [refreshDisposition]);

  const filteredGames = useMemo(() => {
    const q = gameQuery.trim().toLowerCase();
    // A51.2: a queued row linked to one game of a shared name hides only that game.
    const queuedIds = new Set(queue.map(g => g.global_game_id).filter(Boolean));
    const queuedNames = new Set(queue.filter(g => !g.global_game_id).map(g => g.name.toLowerCase()));
    const isQueued = (g: AvailabilityGame) =>
      (!!g.global_game_id && queuedIds.has(g.global_game_id)) || queuedNames.has(g.name.toLowerCase());
    const list = games.filter(g => !isQueued(g) && (!q || g.name.toLowerCase().includes(q)));
    if (q) list.sort(compareByRank(q, g => g.name));
    return list.slice(0, 12);
  }, [games, gameQuery, queue]);

  const nomineeCandidates = useMemo(
    () => members.filter(m => isDiscordSnowflake(m.userId) && m.userId !== player?.userId),
    [members, player],
  );

  const playerLabel = player ? nameOrPlayer(player.displayName || player.username, player.userId) : '';

  const handleQueue = async (game: AvailabilityGame, onCooldown?: 'wait' | 'allow') => {
    if (!player || !tournamentId) return;
    setQueueing(game.global_game_id ?? game.name);
    try {
      const res = await api.post<{
        game: { name: string }; tournament: { name: string }; queue: QueuedRow[]; queueMax?: number;
        waiting?: boolean; allowed?: boolean; started?: boolean; allowError?: string | null;
      }>(
        `/rooms/${roomId}/admin/tournaments/${tournamentId}/queue`,
        {
          forUserId: player.userId, gameName: game.name,
          ...(game.global_game_id ? { globalGameId: game.global_game_id } : {}), ...(onCooldown ? { onCooldown } : {}),
        },
      );
      setWaitGame(null);
      setQueue(res.queue ?? []);
      if (res.queueMax) setQueueMax(res.queueMax);
      setGameQuery('');
      const queued = `Queued ${res.game.name} for ${playerLabel} in ${res.tournament.name}`;
      if (res.allowError) toast(`${queued}, on hold. ${res.allowError}`, 'info');
      else toast(res.started ? `${res.game.name} is live now in ${res.tournament.name}`
        : res.allowed ? `${queued} and allowed it once` : res.waiting ? `${queued}, waiting for its cooldown` : queued, 'success');
    } catch (err) {
      if (!onCooldown && err instanceof ApiError && err.body.code === 'COOLDOWN') {
        setWaitGame({ game, daysLeft: Number(err.body.daysLeft) || game.daysUntilAvailable || 1, canAllow: err.body.canAllow === true });
        return;
      }
      toast(err instanceof Error ? err.message : 'Failed to queue that game', 'error');
    } finally {
      setQueueing(null);
    }
  };

  const allowOnce = async (row: QueuedRow) => {
    setAllowing(row.id);
    try {
      const res = await api.post<{ started: boolean }>(`/rooms/${roomId}/admin/queued-picks/${row.id}/allow-once`, {});
      toast(res.started ? `${row.name} is live now` : `Allowed once. ${row.name} plays at their next turn.`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to allow that game', 'error');
    }
    setAllowing(null);
    refreshQueue();
  };

  const handleRemove = async (row: QueuedRow) => {
    setRemoveTarget(null);
    try {
      const res = await api.delete<{ queue?: QueuedRow[]; queueMax?: number }>(
        `/rooms/${roomId}/admin/tournaments/${tournamentId}/queue/${row.id}`,
      );
      setQueue(res.queue ?? []);
      if (res.queueMax) setQueueMax(res.queueMax);
      toast(`Removed ${row.name} from ${playerLabel}'s queue`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to remove that game', 'error');
      refreshQueue();
    }
  };

  const saveDisposition = async (next: Disposition, nomineeDiscordId?: string) => {
    if (!player || !tournamentId) return;
    setDispositionBusy(true);
    try {
      const res = await api.put<{ disposition: DispositionState }>(
        `/rooms/${roomId}/admin/tournaments/${tournamentId}/pick-disposition`,
        { forUserId: player.userId, disposition: next, ...(nomineeDiscordId ? { nomineeDiscordId } : {}) },
      );
      setDisposition(res.disposition);
      setShowNomineePicker(false);
      toast('Saved.', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to save', 'error');
    } finally {
      setDispositionBusy(false);
    }
  };

  const clearDisposition = async () => {
    if (!player || !tournamentId) return;
    setDispositionBusy(true);
    try {
      await api.delete(`/rooms/${roomId}/admin/tournaments/${tournamentId}/pick-disposition/${encodeURIComponent(player.userId)}`);
      setDisposition(null);
      setShowNomineePicker(false);
      toast('Back to using their own queue.', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to clear', 'error');
    } finally {
      setDispositionBusy(false);
    }
  };

  if (tournaments.length === 0) return null;

  return (
    <Panel wide title="Pick on behalf of a player">
      <p className="mb-4 text-sm text-muted">
        For the player who says "I won't be around to pick, but I want Medieval Madness if I win."
        Queued games only activate if that player wins a round; nothing starts immediately.
      </p>

      <Select
        id="on-behalf-tournament"
        label="Tournament"
        className="mb-5 sm:max-w-md"
        value={tournamentId}
        onChange={e => setTournamentId(e.target.value)}
      >
        {tournaments.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </Select>

      {!player ? (
        <MemberAdminPicker
          members={members}
          excludeIds={new Set()}
          onSelect={setPlayer}
          label="Choose a player"
          emptyMembersText="No room members yet — nobody to pick for."
          allExcludedText="No room members yet — nobody to pick for."
        />
      ) : (
        <>
          <div className="flex items-center gap-3 mb-4 rounded bg-raised/60 px-3 py-2">
            <PlayerAvatar
              username={playerLabel}
              discordUserId={player.userId}
              avatarHash={player.avatarHash}
              avatarUrl={player.avatarUrl}
              size={28}
            />
            <span className="min-w-0 flex-1 text-sm font-semibold text-primary wrap-anywhere" data-testid="on-behalf-player">{playerLabel}</span>
            <Button variant="secondary" size="sm" className="shrink-0" onClick={() => { setPlayer(null); setGameQuery(''); }} aria-label="Choose a different player">Change</Button>
          </div>

          {/* --- Queue a game --- */}
          <div className="mb-6">
            <h4 className="mb-2 text-sm font-semibold text-primary">Queue a game</h4>
            <SearchInput
              id="on-behalf-search"
              label="Search games"
              className="mb-3"
              value={gameQuery}
              onChange={e => setGameQuery(e.target.value)}
              onClear={() => setGameQuery('')}
              placeholder="Search the pick list…"
            />
            <div className="max-h-64 divide-y divide-border/40 overflow-y-auto rounded bg-raised/60" data-testid="on-behalf-game-list">
              {filteredGames.length === 0 ? (
                <p className="px-3 py-3 text-sm text-muted">
                  {games.length === 0 ? 'No games in this tournament’s pick list.' : 'No games match that search.'}
                </p>
              ) : filteredGames.map(g => (
                <button
                  key={g.global_game_id ?? g.name}
                  type="button"
                  onClick={() => handleQueue(g)}
                  disabled={queueing !== null}
                  className="part-focus w-full min-h-11 flex items-center gap-3 px-3 py-2 text-left hover:bg-border/20 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
                >
                  <span className="text-sm text-primary break-words min-w-0 flex-1">
                    {g.name}{g.disambiguation && <span className="text-muted"> ({g.disambiguation})</span>}
                  </span>
                  {!g.available && (
                    <span className="text-[13px] text-neon-amber flex-shrink-0">
                      cooldown {g.daysUntilAvailable}d
                    </span>
                  )}
                  {queueing === (g.global_game_id ?? g.name) && <span className="text-[13px] text-muted flex-shrink-0">Queueing…</span>}
                </button>
              ))}
            </div>
          </div>

          {/* --- Their current queue --- */}
          <div className="mb-6">
            <h4 className="mb-2 text-sm font-semibold text-primary">
              {playerLabel}&rsquo;s queue ({queue.length}/{queueMax})
            </h4>
            {queue.length === 0 ? (
              <p className="text-sm text-muted">Nothing queued for this tournament.</p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0" data-testid="on-behalf-queue">
                {queue.map((row, i) => (
                  <li key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded bg-raised/60 px-3 py-2">
                    <span className="text-[13px] text-muted flex-shrink-0">{i + 1}.</span>
                    <div className="flex-1 min-w-40 flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm text-primary break-words min-w-0">{row.name}</span>
                      {row.held && (
                        <span
                          data-testid={`on-behalf-hold-chip-${row.id}`}
                          className={`px-1.5 py-0.5 rounded text-xs font-medium border ${holdChip(row).cls}`}
                        >
                          {holdChip(row).text}
                        </span>
                      )}
                    </div>
                    {exceptionsOn && row.held && row.daysUntilAvailable !== 0 && row.exception?.state !== 'allowed' && (
                      <Button size="xs" variant="secondary" className="flex-shrink-0" disabled={allowing !== null}
                        onClick={() => allowOnce(row)} aria-label={`Allow ${row.name} once`}>
                        Allow once
                      </Button>
                    )}
                    <Button variant="danger" size="xs" className="shrink-0" onClick={() => setRemoveTarget(row)} aria-label={`Remove ${row.name} from the queue`}>Remove</Button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* --- Disposition on behalf --- */}
          <div>
            <h4 className="mb-2 text-sm font-semibold text-primary">If they win next…</h4>
            <p className="mb-3 text-sm text-muted">
              {disposition === null
                ? 'Currently: use their own queue (the default).'
                : disposition.disposition === 'nominate'
                  ? `Currently: their pick goes to ${nameOrPlayer(members.find(m => m.userId === disposition.nomineeDiscordId)?.displayName, disposition.nomineeDiscordId ?? '')}.`
                  : disposition.disposition === 'forfeit'
                    ? 'Currently: their pick is forfeited to the runner-up.'
                    : 'Currently: Arcaid rolls the dice and picks for them.'}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={dispositionBusy}
                onClick={() => setShowNomineePicker(v => !v)}
              >
                Give their pick to…
              </Button>
              <Button variant="secondary" size="sm" disabled={dispositionBusy} onClick={() => saveDisposition('forfeit')}>
                Forfeit to runner-up
              </Button>
              <Button variant="secondary" size="sm" disabled={dispositionBusy} onClick={() => saveDisposition('auto')}>
                Roll the dice
              </Button>
              {disposition !== null && (
                <Button variant="secondary" size="sm" disabled={dispositionBusy} onClick={clearDisposition}>
                  Back to their queue
                </Button>
              )}
            </div>

            {showNomineePicker && (
              <div className="mt-3">
                <MemberAdminPicker
                  members={nomineeCandidates}
                  excludeIds={new Set()}
                  onSelect={m => saveDisposition('nominate', m.userId)}
                  label="Hand their pick to"
                  emptyMembersText="No other Discord members in this room yet."
                  allExcludedText="No other Discord members in this room yet."
                />
              </div>
            )}
          </div>
        </>
      )}

      {/* A6: the game is in cooldown. */}
      {waitGame && (
        <Dialog
          open
          onOpenChange={o => { if (!o) setWaitGame(null); }}
          label={`In cooldown · for ${playerLabel}`}
          title={waitGame.game.name}
          sheet
          footer={(
            <>
              <Button variant="secondary" onClick={() => setWaitGame(null)}>Cancel</Button>
              {waitGame.canAllow && (
                <Button variant="secondary" disabled={queueing !== null} onClick={() => handleQueue(waitGame.game, 'allow')}>Queue and allow once</Button>
              )}
              <Button disabled={queueing !== null} onClick={() => handleQueue(waitGame.game, 'wait')}>Queue and wait</Button>
            </>
          )}
        >
          <div className="space-y-3 text-sm text-muted">
            <p>Played here recently. It can play again in {waitGame.daysLeft} day{waitGame.daysLeft === 1 ? '' : 's'}.</p>
            <p><strong className="text-primary">Queue and wait:</strong> it waits at the front of their queue and plays at their first turn after the cooldown.</p>
            {waitGame.canAllow && (
              <p><strong className="text-primary">Queue and allow once:</strong> it plays at their next turn, or at once if they hold an open pick now.</p>
            )}
          </div>
        </Dialog>
      )}

      {removeTarget && (
        <ConfirmModal
          title="Remove from queue"
          message={`Remove "${removeTarget.name}" from ${playerLabel}'s queue for this tournament?`}
          confirmLabel="Remove"
          onConfirm={() => handleRemove(removeTarget)}
          onCancel={() => setRemoveTarget(null)}
        />
      )}
    </Panel>
  );
}
