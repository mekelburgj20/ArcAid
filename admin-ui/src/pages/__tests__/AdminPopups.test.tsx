import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Backups from '../Backups';
import GameRoomManager from '../GameRoomManager';
import GameStates from '../GameStates';
import Identity from '../Identity';
import Reports from '../Reports';
import RoomAdminMembers from '../RoomAdminMembers';
import { ToastProvider } from '../../components/ToastProvider';
import { loadRealDialog } from '../../test/dialogTestUtils';

/** G23 - the admin pop-ups on the Arcaid dialog: closing sends nothing, confirming sends once. */

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn(), download: vi.fn() } }));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('../../lib/portal', () => ({ getPortal: () => Promise.resolve({ join_policy: 'open' }) }));
vi.mock('../../contexts/RoomContext', () => ({ useRoom: () => ({ roomId: 'r', roomSlug: 'room', roomName: 'Room' }) }));

const show = (page: React.ReactNode) => render(<MemoryRouter><ToastProvider>{page}</ToastProvider></MemoryRouter>);
/** GETs by the end of the path, query dropped; anything else is an empty list. */
const answers = (byPath: Record<string, unknown>) => apiMock.get.mockImplementation((path: string) => {
  const key = Object.keys(byPath).find(k => path.endsWith(k));
  return Promise.resolve(key ? byPath[key] : []);
});
const dialog = (name: string | RegExp) => screen.findByRole('dialog', { name });
const press = (inside: HTMLElement, name: string | RegExp) => fireEvent.click(within(inside).getByRole('button', { name }));
const gone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
const escape = (inside: HTMLElement) => fireEvent.keyDown(inside, { key: 'Escape' });
const pending = () => {
  let finish!: (value: unknown) => void;
  const promise = new Promise(resolve => { finish = resolve; });
  return { promise, finish };
};

/** G53: while the action runs, a second press, Cancel, the × and Escape all do nothing. */
const locked = async (box: HTMLElement, busyName: string) => {
  const action = await within(box).findByRole('button', { name: busyName });
  expect(action).toBeDisabled();
  fireEvent.click(action);
  press(box, 'Cancel');
  press(box, 'Close');
  escape(box);
  expect(screen.getByRole('dialog')).toBe(box);
};

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  vi.resetAllMocks();
  for (const m of [apiMock.post, apiMock.patch, apiMock.put, apiMock.delete]) m.mockResolvedValue({});
});

describe('Backups', () => {
  const NAME = 'arcaid-2026-12-27.db';
  const SNAP = { gameroom: 'rtx', name: 'snap.json', capturedAt: '2026-12-27T00:00:00Z', reason: 'nightly', games: 2, scores: 9, size: 1, gamesCaptured: true, scoresCaptured: true };
  const PLAN = {
    alreadyPresent: [],
    toCreate: ['Taxi', 'Firepower'].map((name, i) => ({ id: `s${i}`, name, hidden: false, locked: false, tags: [], scoreCount: 1, localGameRows: [] })),
  };
  beforeEach(() => { answers({
    '/admin/backups': [{ name: NAME, size: 5, createdAt: '2026-12-27T00:00:00Z' }],
    '/admin/backups/config': { enabled: false, cron: '', retentionCount: null, retentionDays: null },
    '/admin/iscored-snapshots': [SNAP],
  }); });
  const rowOf = async (text: string) => (await screen.findByText(text)).closest('tr') as HTMLElement;

  it('restores only once the backup name is typed', async () => {
    show(<Backups />);
    press(await rowOf(NAME), 'Restore');
    let box = await dialog('Restore Backup');
    const typed = () => within(box).getByRole('textbox', { name: 'Backup name' });
    await waitFor(() => expect(typed()).toHaveFocus());
    expect(within(box).getByRole('button', { name: 'Restore' })).toBeDisabled();
    fireEvent.change(typed(), { target: { value: NAME.slice(0, -1) } });
    press(box, 'Restore');
    fireEvent.change(typed(), { target: { value: NAME } });
    press(box, 'Cancel');
    await gone();
    expect(apiMock.post).not.toHaveBeenCalled();

    press(await rowOf(NAME), 'Restore');
    box = await dialog('Restore Backup');
    expect(typed()).toHaveValue('');
    fireEvent.change(typed(), { target: { value: NAME } });
    press(box, 'Restore');
    await gone();
    expect(apiMock.post.mock.calls).toEqual([[`/admin/backups/${NAME}/restore`, {}]]);
  });

  it.each([
    ['backup', NAME, 'Delete Backup', `/admin/backups/${NAME}`],
    ['snapshot', 'rtx', 'Delete Snapshot', '/admin/iscored-snapshots/rtx/snap.json'],
  ])('deletes a %s once, and Cancel deletes nothing', async (_what, row, title, path) => {
    show(<Backups />);
    press(await rowOf(row), 'Delete');
    press(await dialog(title), 'Cancel');
    await gone();
    expect(apiMock.delete).not.toHaveBeenCalled();
    press(await rowOf(row), 'Delete');
    press(await dialog(title), 'Delete');
    await gone();
    expect(apiMock.delete.mock.calls).toEqual([[path]]);
  });

  it('restores only the ticked games of a snapshot', async () => {
    const run = pending();
    apiMock.post.mockImplementation((_path: string, body: { dryRun: boolean }) => body.dryRun ? Promise.resolve({ plan: PLAN }) : run.promise);
    const RESULT = { results: [{ snapshotId: 's1', newId: '7', name: 'Firepower', scoresSubmitted: 1, scoresRejected: 0, relinkedLocalGames: 1 }] };
    show(<Backups />);
    press(await rowOf('rtx'), 'Restore');
    const box = await dialog('Restore from snapshot');
    fireEvent.click(await within(box).findByRole('checkbox', { name: /Taxi/ }));
    expect(apiMock.post).toHaveBeenCalledTimes(1);
    press(box, 'Restore 1 game');
    await locked(box, 'Restoring…');
    run.finish(RESULT);
    expect(await within(box).findByText(/new iScored id/)).toBeTruthy();
    expect(apiMock.post.mock.calls.slice(1)).toEqual([['/admin/iscored-snapshots/rtx/snap.json/restore', { dryRun: false, gameIds: ['s1'] }]]);
    expect(within(box).queryByRole('button', { name: /Restore/ })).toBeNull();
    fireEvent.click(within(box).getByText('Close'));
    await gone();
  });
});

describe('Game States', () => {
  const GAME = {
    id: 'g', name: 'Taxi', status: 'COMPLETED', iscored_id: '5', picker_discord_id: null, picker_type: null, picker_name: null, picker_designated_at: null,
    reminder_count: 0, won_game_id: null, start_date: null, end_date: null, queue_order: null, tournament_name: 'Daily', tournament_type: 'DG', tournament_id: 't',
  };
  const entry = (id: string, name: string) => ({ id, name, tags: [], localStatuses: ['COMPLETED'] });
  const PLAN = { keep: [], orphans: [entry('o1', 'Taxi')], unmanaged: [entry('u1', 'My own board')] };
  beforeEach(() => { answers({ '/admin/game-states': [GAME], '/iscored-reconcile': PLAN }); });

  it('deletes a game once, with the ticked box, and Cancel deletes nothing', async () => {
    show(<GameStates />);
    const open = async () => { fireEvent.click(await screen.findByRole('button', { name: /^Delete/ })); return dialog('Delete: Taxi'); };
    press(await open(), 'Cancel');
    await gone();
    expect(apiMock.delete).not.toHaveBeenCalled();
    const box = await open();
    fireEvent.click(within(box).getByRole('checkbox', { name: 'Also delete from iScored' }));
    press(box, 'Confirm');
    await gone();
    expect(apiMock.delete.mock.calls).toEqual([['/rooms/r/admin/game-states/g', { deleteFromIScored: true, confirm: true, force: false }]]);
  });

  it('reconcile asks twice, and cannot be closed while it deletes', async () => {
    const run = pending();
    apiMock.post.mockReturnValue(run.promise);
    show(<GameStates />);
    fireEvent.click(await screen.findByRole('button', { name: /Reconcile iScored/ }));
    const box = await dialog('Reconcile iScored');
    expect(await within(box).findByRole('checkbox', { name: /My own board/ })).not.toBeChecked();
    press(box, 'Delete 1 from iScored…');

    // The second question closes on its own; the list under it stays.
    let sure = await dialog('Permanently delete this game from iScored?');
    expect(within(sure).getByText(/Taxi will be deleted from iScored/)).toBeTruthy();
    press(sure, 'Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Permanently delete/ })).toBeNull());
    expect(apiMock.post).not.toHaveBeenCalled();

    press(await dialog('Reconcile iScored'), 'Delete 1 from iScored…');
    sure = await dialog('Permanently delete this game from iScored?');
    press(sure, 'Yes, delete it');
    await waitFor(() => expect(within(sure).getByRole('button', { name: 'Deleting…' })).toBeDisabled());
    press(sure, 'Cancel');
    press(sure, 'Close');
    escape(sure);
    expect(await dialog(/Permanently delete/)).toBeTruthy();
    expect(apiMock.post.mock.calls).toEqual([['/rooms/r/admin/game-states/iscored-reconcile', { gameIds: ['o1'] }]]);
    run.finish({ deletedCount: 1 });
    await gone();
  });

  it('a reconcile closed while its list loads stays closed', async () => {
    const list = pending();
    apiMock.get.mockImplementation((path: string) => path.endsWith('/iscored-reconcile') ? list.promise : Promise.resolve([GAME]));
    show(<GameStates />);
    fireEvent.click(await screen.findByRole('button', { name: /Reconcile iScored/ }));
    press(await dialog('Reconcile iScored'), 'Cancel');
    await gone();
    list.finish(PLAN);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('bans and suspensions', () => {
  it('Reports: a score ban sends its days and reason once', async () => {
    answers({ '/admin/score-reports?status=pending': [{
      id: 's', score_id: '1', reporter_discord_id: '9', reason: null, created_at: '2026-12-27T00:00:00Z', resolved_at: null, resolved_by: null, resolved_by_name: null,
      resolution: null, global_game_id: 'gg', player_id: '8', iscored_username: 'Bob', score: 5, origin_type: null, score_deleted_at: null, game_name: 'Taxi',
      reporter_display_name: 'Ann', reporter_username: null, score_source: 'global', game_room_id: null, room_name: null,
    }] });
    show(<Reports />);
    fireEvent.click(await screen.findByRole('button', { name: /^Scores/ }));
    const open = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Ban Player' })); return dialog('Ban this player?'); };
    let box = await open();
    fireEvent.change(within(box).getByLabelText(/Reason/), { target: { value: 'old' } });
    press(box, 'Cancel');
    await gone();
    expect(apiMock.post).not.toHaveBeenCalled();
    box = await open();
    expect(within(box).getByLabelText(/Reason/)).toHaveValue('');
    fireEvent.change(within(box).getByLabelText(/Duration in days/), { target: { value: '3' } });
    fireEvent.change(within(box).getByLabelText(/Reason/), { target: { value: 'spam' } });
    const run = pending();
    apiMock.post.mockReturnValue(run.promise);
    press(box, 'Ban Player');
    await locked(box, 'Banning...');
    run.finish({});
    await gone();
    expect(apiMock.post).toHaveBeenCalledTimes(1);
    expect(apiMock.post.mock.calls[0]![1]).toMatchObject({ durationDays: 3, reason: 'spam' });
  });

  it.each([
    ['rooms', null, 'Suspend room', 'Suspend "Bad Room"?', 'Suspend Room', '/admin/rooms/gr/suspend', { reason: undefined }],
    ['names', /^Player Names/, 'Ban identity', 'Ban this identity?', 'Ban Identity', '/admin/bans', { discordUserId: '8', durationDays: null, reason: undefined }],
  ])('Reports, %s: the action is sent once', async (_tab, tab, opener, title, action, path, body) => {
    apiMock.get.mockImplementation((url: string) => Promise.resolve(url.includes('status=pending') ? [{
      id: 1, target_type: tab ? 'player_name' : 'room', target_key: 'k', game_room_id: 'gr', target_user_id: '8', target_name: 'Bob', reporter_user_id: '9', reason: null,
      created_at: '2026-12-27T00:00:00Z', resolved_at: null, resolved_by: null, resolved_by_name: null, resolution: null, room_name: 'Bad Room', room_slug: 'bad',
      room_suspended_at: null, reporter_display_name: 'Ann', reporter_username: null, target_display_name: null, target_username: null,
    }] : []));
    show(<Reports />);
    if (tab) fireEvent.click(await screen.findByRole('button', { name: tab }));
    const open = async () => { fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${opener}$`, 'i') })); return dialog(title); };
    press(await open(), 'Cancel');
    await gone();
    expect(apiMock.post).not.toHaveBeenCalled();
    const run = pending();
    apiMock.post.mockReturnValue(run.promise);
    const box = await open();
    press(box, action);
    await locked(box, tab ? 'Banning...' : 'Suspending...');
    run.finish({});
    await gone();
    expect(apiMock.post.mock.calls).toEqual([[path, body]]);
  });

  it('Members: a ban sends the chosen content action, and cannot be closed while it runs', async () => {
    answers({
      '/members': [{ userId: '8', displayName: 'Bob', username: null, iscoredUsername: null, avatarHash: null, avatarUrl: null }],
      '/auth/me': { discordId: 'me' }, '/admins': { discordAdmins: [] },
    });
    const run = pending();
    apiMock.post.mockReturnValue(run.promise);
    show(<RoomAdminMembers />);
    const open = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Ban Bob' })); return dialog('Ban Bob from this room?'); };
    press(await open(), 'Cancel');
    await gone();
    expect(apiMock.post).not.toHaveBeenCalled();
    const box = await open();
    expect(within(box).getByRole('radio', { name: /Hide their existing content/ })).toBeChecked();
    fireEvent.click(within(box).getByRole('radio', { name: /Leave visible/ }));
    press(box, 'Ban');
    expect(await within(box).findByRole('button', { name: 'Banning...' })).toBeDisabled();
    press(box, 'Close');
    escape(box);
    expect(screen.getByRole('dialog')).toBe(box);
    run.finish({});
    await gone();
    expect(apiMock.post.mock.calls).toEqual([['/rooms/r/admin/bans', { discordUserId: '8', durationDays: null, reason: undefined, contentAction: 'leave' }]]);
  });

  it('Game Rooms: a suspension is sent once with its reason', async () => {
    answers({ '/admin/rooms': [{ id: 'gr', slug: 'bad', name: 'Bad Room', description: '', is_public: true, short_tag: null }], '/bot-invite': {} });
    show(<GameRoomManager />);
    const open = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Suspend' })); return dialog('Suspend "Bad Room"?'); };
    press(await open(), 'Cancel');
    await gone();
    expect(apiMock.post).not.toHaveBeenCalled();
    const box = await open();
    fireEvent.change(within(box).getByLabelText(/Internal reason/), { target: { value: ' spam ' } });
    const run = pending();
    apiMock.post.mockReturnValue(run.promise);
    press(box, 'Suspend Room');
    await locked(box, 'Suspending...');
    run.finish({});
    await gone();
    expect(apiMock.post.mock.calls).toEqual([['/admin/rooms/gr/suspend', { reason: 'spam' }]]);
  });
});

describe('Identity', () => {
  it('commits a rename only from the preview, once, and cannot be closed while it runs', async () => {
    answers({});
    const counts = { submissions: 1, scores: 1, community_scores: 0, score_history: 1, user_mappings: 0, player_aliases: 0 };
    const run = pending();
    apiMock.post.mockImplementation((path: string) => path.includes('dryRun')
      ? Promise.resolve({ dryRun: true, rowsAffected: counts, total: 3, globalIdentityWillUpdate: true }) : run.promise);
    show(<Identity />);
    fireEvent.change(await screen.findByPlaceholderText('e.g. PinWizrd'), { target: { value: 'Bobb' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. PinWizard'), { target: { value: 'Bob' } });
    const open = async () => { fireEvent.click(await screen.findByRole('button', { name: /Preview rename/ })); return dialog('Rename "Bobb" → "Bob"'); };
    const commits = () => apiMock.post.mock.calls.filter(([path]) => !String(path).includes('dryRun'));
    press(await open(), 'Cancel');
    await gone();
    expect(commits()).toEqual([]);
    const box = await open();
    fireEvent.change(within(box).getByLabelText(/Reason/), { target: { value: 'typo' } });
    press(box, 'Confirm rename');
    expect(await within(box).findByRole('button', { name: 'Working…' })).toBeDisabled();
    press(box, 'Close');
    escape(box);
    expect(screen.getByRole('dialog')).toBe(box);
    run.finish({ success: true, submissionsUpdated: 1, scoresUpdated: 1, rowsAffected: counts, total: 3, globalIdentityUpdated: true });
    await gone();
    expect(commits()).toEqual([['/rooms/r/admin/merge-player', { fromUsername: 'Bobb', toUsername: 'Bob', reason: 'typo' }]]);
  });
});
