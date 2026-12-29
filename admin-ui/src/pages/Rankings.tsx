import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import { useToast } from '../components/Toast';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import Button from '../components/parts/Button';
import { Select, TextInput } from '../components/parts/Field';
import { ListRow, ListRows } from '../components/parts/ListRow';
import { SkeletonRows } from '../components/parts/Skeleton';
import { FormSwitch } from '../components/tournamentFormParts';
import ConfirmModal from '../components/ConfirmModal';
import { nameOrPlayer } from '../lib/nameOrId';
import { RANK_METHODS, type RankMethod } from '../lib/rankMethods';

interface RankingGroup {
  id: string;
  name: string;
  description: string;
  rank_method: RankMethod;
  best_n: number;
  min_games: number;
  is_active: boolean;
  tournament_ids: string[];
  /** Season format — 1st-place points for best_game_linear / Countdown (default 100). */
  points_top?: number;
  /** Season format — count ARCHIVED games too (default off). */
  include_archived?: boolean;
  /** Season format — the season tournament that owns this group; the server
   *  locks best_n to its table count. */
  managed_by_season?: { id: string; name: string } | null;
}

const BEST_N_MAX = 200;
const POINTS_TOP_DEFAULT = 100;

interface Tournament {
  id: string;
  name: string;
  type: string;
  is_active: number;
}

interface OverallRanking {
  rank: number;
  iscored_username: string;
  discord_user_id?: string;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  total_points: number;
  games_played: number;
  breakdown: Array<{ game_name: string; game_rank: number; points: number }>;
}

/** The form opens above the list, so opening it brings it into view. */
const scrollToForm = (el: HTMLDivElement | null) => el?.scrollIntoView?.({ block: 'nearest' });

/** v2.13.9 — ranking-card display styles. Persisted to game_room_settings
 *  under SCOREBOARD_RANKINGS_STYLE; the renderer in RankingGroupCard branches
 *  on this. Same option set is mirrored in components/displaySettings/model.ts. */
const RANKINGS_STYLE_OPTIONS: { value: 'match' | 'plaque' | 'compact' | 'sidebar' | 'ticker'; label: string; description: string }[] = [
  { value: 'match', label: 'Match Leaderboard', description: 'The same card style as the leaderboards.' },
  { value: 'plaque', label: 'Plaque', description: 'A tall, narrow hall-of-fame frame.' },
  { value: 'compact', label: 'Compact List', description: 'Text only, no card around it.' },
  { value: 'sidebar', label: 'Sidebar Block', description: 'A narrow column with short scores, best beside the cards.' },
  { value: 'ticker', label: 'Scrolling Ticker', description: 'A strip across the top of the scoreboard that cycles through every group’s leaders. The position setting does not apply.' },
];

export default function Rankings() {
  const room = useRoom();
  const { toast } = useToast();
  const [groups, setGroups] = useState<RankingGroup[]>([]);
  const [tournaments, setTournaments] = useState<Tournament[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RankingGroup | null>(null);
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [rankings, setRankings] = useState<Record<string, OverallRanking[]>>({});
  const [recomputing, setRecomputing] = useState<string | null>(null);
  // v2.13.9 — display-style picker state. Persists to room settings.
  const [rankingsStyle, setRankingsStyle] = useState<string>('match');
  const [styleSaving, setStyleSaving] = useState(false);

  // Form state
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formMethod, setFormMethod] = useState<RankMethod>('best_game_papa');
  const [formBestN, setFormBestN] = useState(25);
  const [formMinGames, setFormMinGames] = useState(1);
  const [formTournamentIds, setFormTournamentIds] = useState<string[]>([]);
  const [formPointsTop, setFormPointsTop] = useState(POINTS_TOP_DEFAULT);
  const [formIncludeArchived, setFormIncludeArchived] = useState(false);
  const [formManagedBy, setFormManagedBy] = useState<{ id: string; name: string } | null>(null);
  const [saving, setSaving] = useState(false);

  // State is set in the promise callbacks, after the reads answer (X8.2).
  const loadData = () => Promise.all([
    api.get<RankingGroup[]>(`/rooms/${room.roomId}/ranking-groups`),
    api.get<Tournament[]>(`/rooms/${room.roomId}/tournaments`),
    api.get<Record<string, string>>(`/rooms/${room.roomId}/settings`).catch(() => ({} as Record<string, string>)),
  ])
    .then(([groupsData, tournamentsData, settingsData]) => {
      setGroups(groupsData);
      setFailed(false);
      setTournaments(tournamentsData);
      const persistedStyle = settingsData.SCOREBOARD_RANKINGS_STYLE;
      if (persistedStyle && RANKINGS_STYLE_OPTIONS.some(o => o.value === persistedStyle)) {
        setRankingsStyle(persistedStyle);
      }
    })
    .catch(() => setFailed(true))
    .finally(() => setLoading(false));

  useEffect(() => {
    loadData();
  }, []);

  const handleSetStyle = async (value: string) => {
    if (value === rankingsStyle || styleSaving) return;
    const prev = rankingsStyle;
    setRankingsStyle(value); // optimistic
    setStyleSaving(true);
    try {
      await api.post(`/rooms/${room.roomId}/settings`, { SCOREBOARD_RANKINGS_STYLE: value });
      const label = RANKINGS_STYLE_OPTIONS.find(o => o.value === value)?.label ?? value;
      toast(`Ranking style: ${label}`, 'success');
    } catch {
      setRankingsStyle(prev); // revert on failure
      toast('Failed to save ranking style', 'error');
    } finally {
      setStyleSaving(false);
    }
  };

  const resetForm = () => {
    setFormName('');
    setFormDescription('');
    setFormMethod('best_game_papa');
    setFormBestN(25);
    setFormMinGames(1);
    setFormTournamentIds([]);
    setFormPointsTop(POINTS_TOP_DEFAULT);
    setFormIncludeArchived(false);
    setFormManagedBy(null);
    setEditingId(null);
    setShowForm(false);
  };

  const startEdit = (group: RankingGroup) => {
    setFormName(group.name);
    setFormDescription(group.description);
    setFormMethod(group.rank_method);
    setFormBestN(group.best_n);
    setFormMinGames(group.min_games);
    setFormTournamentIds(group.tournament_ids);
    setFormPointsTop(group.points_top ?? POINTS_TOP_DEFAULT);
    setFormIncludeArchived(!!group.include_archived);
    setFormManagedBy(group.managed_by_season ?? null);
    setEditingId(group.id);
    setShowForm(true);
  };

  const handleSave = async () => {
    if (!formName.trim() || formTournamentIds.length === 0) {
      toast('Name and at least one tournament are required', 'error');
      return;
    }
    if (!formManagedBy && (!Number.isInteger(formBestN) || formBestN < 1 || formBestN > BEST_N_MAX)) {
      toast(`Best N Games must be between 1 and ${BEST_N_MAX}`, 'error');
      return;
    }
    if (formMethod === 'best_game_linear'
      && (!Number.isInteger(formPointsTop) || formPointsTop < 1 || formPointsTop > 1000)) {
      toast('Points for 1st must be between 1 and 1000', 'error');
      return;
    }
    setSaving(true);
    // A season-managed group's best_n is locked server-side to the season's
    // table count (the input is disabled; best_n still goes along because the
    // update schema defaults an omitted one). Its scoring — method and
    // points_top — is edited here like any other group's (v2.161.1).
    // points_top only means something for best_game_linear (Countdown).
    const payload: Record<string, unknown> = {
      name: formName.trim(),
      description: formDescription.trim(),
      rank_method: formMethod,
      best_n: formBestN,
      min_games: formMinGames,
      include_archived: formIncludeArchived,
      tournament_ids: formTournamentIds,
    };
    if (formMethod === 'best_game_linear') payload.points_top = formPointsTop;
    try {
      if (editingId) {
        await api.put(`/rooms/${room.roomId}/ranking-groups/${editingId}`, payload);
        toast('Ranking group updated', 'success');
      } else {
        await api.post(`/rooms/${room.roomId}/ranking-groups`, {
          id: crypto.randomUUID(),
          ...payload,
        });
        toast('Ranking group created', 'success');
      }
      resetForm();
      loadData();
    } catch {
      toast('Failed to save ranking group', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.delete(`/rooms/${room.roomId}/ranking-groups/${deleteTarget.id}`);
      toast('Ranking group deleted', 'success');
      setDeleteTarget(null);
      loadData();
    } catch {
      toast('Failed to delete ranking group', 'error');
    }
  };

  const loadRankings = async (groupId: string) => {
    if (expandedGroup === groupId) {
      setExpandedGroup(null);
      return;
    }
    try {
      const data = await api.get<{ group: RankingGroup; rankings: OverallRanking[] }>(`/rooms/${room.roomId}/ranking-groups/${groupId}/rankings`);
      setRankings(prev => ({ ...prev, [groupId]: data.rankings }));
      setExpandedGroup(groupId);
    } catch {
      toast('Failed to load rankings', 'error');
    }
  };

  const handleRecompute = async (groupId: string) => {
    setRecomputing(groupId);
    try {
      await api.post(`/rooms/${room.roomId}/ranking-groups/${groupId}/recompute`, {});
      const data = await api.get<{ group: RankingGroup; rankings: OverallRanking[] }>(`/rooms/${room.roomId}/ranking-groups/${groupId}/rankings`);
      setRankings(prev => ({ ...prev, [groupId]: data.rankings }));
      toast('Rankings recomputed', 'success');
    } catch {
      toast('Failed to recompute rankings', 'error');
    } finally {
      setRecomputing(null);
    }
  };

  const toggleTournament = (id: string) => {
    setFormTournamentIds(prev =>
      prev.includes(id) ? prev.filter(t => t !== id) : [...prev, id]
    );
  };

  const heading = (
    <PageTitle
      title="Overall Rankings"
      sub="Player standings across several tournaments, shown on the scoreboard."
      actions={!loading && !failed && <Button size="sm" onClick={() => { resetForm(); setShowForm(true); }}>+ New Ranking Group</Button>}
    />
  );
  if (loading || failed) {
    return (
      <PageShell width="admin">
        {heading}
        <div className="mt-6">
          {loading
            ? <SkeletonRows count={4} label="Loading ranking groups" />
            : <p className="text-sm ink-danger" role="alert">Could not load the ranking groups. Reload the page to try again.</p>}
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      {heading}
      <div className="mt-6 grid gap-5">
      {showForm && (
        <div key={editingId ?? 'new'} ref={scrollToForm} className="scroll-mt-24">
        <Panel title={editingId ? 'Edit ranking group' : 'New ranking group'}>
          <div className="space-y-5">
            <div className="grid gap-x-6 gap-y-5 md:grid-cols-2">
              <TextInput id="ranking-name" label="Name" value={formName} onChange={e => setFormName(e.target.value)} placeholder="e.g. Daily Grind Overall" />
              <TextInput id="ranking-description" label="Description" optional value={formDescription} onChange={e => setFormDescription(e.target.value)} placeholder="Overall standings across all Daily Grind tournaments" />
            </div>
            <Select id="ranking-method" label="Ranking Method" hint={RANK_METHODS[formMethod].description} value={formMethod} onChange={e => setFormMethod(e.target.value as RankMethod)}>
              {Object.entries(RANK_METHODS).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
            </Select>

            {formManagedBy && (
              <p className="rounded bg-raised/60 px-3 py-2 text-sm text-neon-amber" data-testid="ranking-managed-by">
                Managed by {formManagedBy.name}. Best N games follows the season's table count; change it on the tournament.
              </p>
            )}

            <div className="grid gap-x-6 gap-y-5 md:grid-cols-2">
              <TextInput
                id="ranking-best-n" label="Best N Games" type="number" min={1} max={BEST_N_MAX}
                value={formBestN} onChange={e => setFormBestN(Number(e.target.value))} disabled={!!formManagedBy}
                hint="How many of a player's best games count toward their total."
              />
              {formMethod === 'best_game_linear' && (
                <TextInput
                  id="ranking-points-top" label="Points for 1st" type="number" min={1} max={1000}
                  value={formPointsTop} onChange={e => setFormPointsTop(Number(e.target.value))}
                  hint="1 to 1000. 2nd place earns one less, and so on."
                />
              )}
              {formMethod === 'average_rank' && (
                <TextInput
                  id="ranking-min-games" label="Minimum Games" type="number" min={1} max={100}
                  value={formMinGames} onChange={e => setFormMinGames(Number(e.target.value))}
                  hint="A player needs at least this many games to be ranked."
                />
              )}
            </div>

            <FormSwitch
              label="Include archived games"
              help="Count games that cleanup has archived too. Seasons turn this on so earlier weeks keep their points."
              checked={formIncludeArchived}
              onChange={setFormIncludeArchived}
            />

            <fieldset className="mx-0 min-w-0 border-0 p-0">
              <legend className="part-field__label mb-2 p-0">Included tournaments ({formTournamentIds.length})</legend>
              {tournaments.length === 0 ? (
                <p className="text-sm text-muted">This room has no tournaments yet.</p>
              ) : (
                <div className="grid max-h-80 gap-1 overflow-y-auto rounded bg-raised/60 p-2 md:grid-cols-2">
                  {tournaments.map(t => (
                    <label key={t.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded px-2 py-1.5 text-sm hover:bg-raised">
                      <input type="checkbox" checked={formTournamentIds.includes(t.id)} onChange={() => toggleTournament(t.id)} className="part-focus h-4 w-4 shrink-0 accent-neon-cyan" />
                      <span className="min-w-0 flex-1 text-primary wrap-anywhere">{t.name}</span>
                      {!t.is_active && <span className="text-[13px] text-neon-amber">Inactive</span>}
                      <span className="text-[13px] text-muted">{t.type}</span>
                    </label>
                  ))}
                </div>
              )}
            </fieldset>

            <div className="flex flex-wrap justify-end gap-3">
              <Button variant="secondary" size="sm" onClick={resetForm}>Cancel</Button>
              <Button size="sm" onClick={handleSave} disabled={saving}>{saving ? 'Saving...' : (editingId ? 'Update' : 'Create')}</Button>
            </div>
          </div>
        </Panel>
        </div>
      )}

      <Panel title={`Ranking groups (${groups.length})`}>
        {groups.length === 0 ? (
          <p className="text-sm text-muted">No ranking groups yet. Create one to rank players across tournaments.</p>
        ) : (
          <ul className="m-0 list-none space-y-2 p-0" aria-label="Ranking groups">
            {groups.map(group => {
              const open = expandedGroup === group.id;
              const facts = [
                RANK_METHODS[group.rank_method].label,
                `best ${group.best_n} game${group.best_n === 1 ? '' : 's'}`,
                group.rank_method === 'best_game_linear' && `1st = ${group.points_top ?? POINTS_TOP_DEFAULT} points`,
                group.rank_method === 'average_rank' && `at least ${group.min_games} game${group.min_games === 1 ? '' : 's'}`,
                `${group.tournament_ids.length} tournament${group.tournament_ids.length !== 1 ? 's' : ''}`,
                group.include_archived && 'archived games count',
              ].filter(Boolean).join(' · ');
              return (
                <li key={group.id} className="min-w-0 rounded bg-raised/60 px-3 py-3">
                  <div className="flex flex-col gap-3 2xl:flex-row 2xl:items-center 2xl:justify-between 2xl:gap-6">
                    <div className="min-w-0">
                      <h4 className="text-sm font-semibold text-primary wrap-anywhere">
                        {group.name}{!group.is_active && <span className="ml-2 text-[13px] font-normal text-neon-amber">Inactive</span>}
                      </h4>
                      {group.description && <p className="mt-0.5 text-sm text-muted wrap-anywhere">{group.description}</p>}
                      <p className="mt-1 text-[13px] text-muted">{facts}</p>
                      {group.managed_by_season && <p className="mt-1 text-[13px] text-neon-amber wrap-anywhere">Managed by {group.managed_by_season.name}</p>}
                    </div>
                    <div role="group" aria-label={`Actions for ${group.name}`} className="flex flex-wrap gap-2 2xl:shrink-0">
                      <Button variant="secondary" size="xs" aria-expanded={open} onClick={() => loadRankings(group.id)}>{open ? 'Hide' : 'View'}</Button>
                      <Button variant="secondary" size="xs" onClick={() => handleRecompute(group.id)} disabled={recomputing === group.id}>
                        {recomputing === group.id ? 'Recomputing...' : 'Recompute'}
                      </Button>
                      <Button variant="secondary" size="xs" onClick={() => startEdit(group)}>Edit</Button>
                      <Button variant="danger" size="xs" onClick={() => setDeleteTarget(group)}>Delete</Button>
                    </div>
                  </div>

                  {open && rankings[group.id] && (
                    <div className="mt-4 border-t border-border/60 pt-3">
                      {rankings[group.id].length === 0 ? (
                        <p className="text-sm text-muted">No rankings yet. They show once players post scores to the included tournaments.</p>
                      ) : (
                        <ListRows label={`Standings for ${group.name}`}>
                          {rankings[group.id].map(r => (
                            <ListRow
                              key={`${r.discord_user_id ?? ''}:${r.iscored_username}`}
                              lead={r.rank}
                              name={nameOrPlayer(r.display_name || r.iscored_username, r.discord_user_id ?? '')}
                              caption={`${r.games_played} game${r.games_played === 1 ? '' : 's'}`}
                              value={group.rank_method === 'average_rank' ? `${r.total_points.toFixed(2)} average` : `${r.total_points.toLocaleString()} points`}
                            />
                          ))}
                        </ListRows>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      <Panel title="On the scoreboard">
        <Select
          id="rankings-style" label="Display style" className="max-w-md"
          hint={RANKINGS_STYLE_OPTIONS.find(o => o.value === rankingsStyle)?.description}
          value={rankingsStyle} disabled={styleSaving} onChange={e => handleSetStyle(e.target.value)}
        >
          {RANKINGS_STYLE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
        <p className="mt-3 text-[13px] text-muted">Saved as you choose. Players can pick their own in Display Preferences.</p>
      </Panel>
      </div>

      {/* Delete Confirmation */}
      {deleteTarget && (
        <ConfirmModal
          title="Delete Ranking Group"
          message={`Are you sure you want to delete "${deleteTarget.name}"? This will remove the group and all cached rankings.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </PageShell>
  );
}
