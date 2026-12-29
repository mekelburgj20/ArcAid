import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import type { Tournament } from '../../lib/tournamentFormPayload';
import { answerConfirm, loadRealDialog } from '../../test/dialogTestUtils';

/**
 * G23: the Tournaments page's pop-ups are the Arcaid dialog. A press that would
 * destroy something happens once, only on its own button, and nothing closes a
 * pop-up while its request runs.
 */

const { apiMock } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

vi.mock('../../lib/api', () => ({ api: apiMock, getToken: () => 'token' }));
vi.mock('../../contexts/RoomContext', () => ({
  useRoom: () => ({ roomId: 'room-1', roomSlug: 'room', roomName: 'Room' }),
}));
vi.mock('../../components/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

const { default: Tournaments } = await import('../Tournaments');

const EVENT: Tournament = {
  id: 'ev', name: 'Cabinet Night', type: 'CN', mode: 'pinball',
  cadence: JSON.stringify({ timezone: 'America/Chicago' }),
  platform_rules: '{}', is_active: 1, display_order: 0, max_active_games: 1,
  cleanup_rule: JSON.stringify({ mode: 'retain', count: 0 }), winner_picks: 1, auto_pick: 1,
  eligibility_days: 120, winner_pick_window_min: 60, runnerup_pick_window_min: 30, format: 'event',
  rounds: [{
    id: 'r1', name: 'TNA', status: 'SCHEDULED', round_no: 1,
    scheduled_start_at: '2099-01-01T01:00:00.000Z', scheduled_end_at: '2099-01-01T02:00:00.000Z',
  }] as Tournament['rounds'],
};
const GAME = {
  id: 'g1', name: 'Taxi', display_name: null, tournament_id: 'ev', tournament_name: 'Cabinet Night',
  tournament_type: 'CN', iscored_id: null, start_date: '2026-12-01T00:00:00.000Z', catalogue_style_id: null,
  style_header_disabled: 0, bg_zoom: null, bg_pos_x: null, bg_pos_y: null,
};

beforeAll(async () => { await loadRealDialog(); });

beforeEach(() => {
  for (const fn of Object.values(apiMock)) fn.mockReset().mockResolvedValue({});
  apiMock.get.mockImplementation((path: string) => {
    if (path.endsWith('/tournaments')) return Promise.resolve([EVENT]);
    if (path.endsWith('/platforms/available')) return Promise.resolve({ platforms: [] });
    if (/active/i.test(path)) return Promise.resolve([GAME]);
    return Promise.resolve([]);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

/** Opens the pop-up the `button` in `rowText`'s row leads to. */
async function openFrom(rowText: string, button: string, dialogName: string) {
  render(<Tournaments />);
  const row = (await screen.findAllByText(rowText)).map(el => el.closest('li')).find(li => li && within(li).queryByRole('button', { name: button }))!;
  fireEvent.click(within(row).getByRole('button', { name: button }));
  return screen.findByRole('dialog', { name: dialogName });
}
const press = (dialog: HTMLElement, name: string) => fireEvent.click(within(dialog).getByRole('button', { name }));
const gone = (name: string) => waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull());

describe('Delete Game', () => {
  it('waits for the exact name, deletes once, and cannot be closed while it runs', async () => {
    let done!: (v: object) => void;
    apiMock.delete.mockReturnValue(new Promise(r => { done = r; }));
    const dialog = await openFrom('Taxi', 'Delete', 'Delete Game');
    const field = within(dialog).getByLabelText('Game name');
    await waitFor(() => expect(field).toHaveFocus());

    fireEvent.change(field, { target: { value: 'taxi' } });
    expect(within(dialog).getByRole('button', { name: 'Delete game permanently' })).toBeDisabled();
    fireEvent.change(field, { target: { value: 'Taxi' } });
    press(dialog, 'Delete game permanently');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Deleting...' }));
    press(dialog, 'Close');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Delete Game' })).toBeInTheDocument();

    done({ success: true });
    await gone('Delete Game');
    expect(apiMock.delete).toHaveBeenCalledTimes(1);
    expect(apiMock.delete).toHaveBeenCalledWith('/rooms/room-1/games/g1');
  });

  it('cancel deletes nothing', async () => {
    press(await openFrom('Taxi', 'Delete', 'Delete Game'), 'Cancel');
    await gone('Delete Game');
    expect(apiMock.delete).not.toHaveBeenCalled();
  });
});

describe('Deactivate Game', () => {
  it('starts on Cancel, which does nothing', async () => {
    const dialog = await openFrom('Taxi', 'Deactivate', 'Deactivate Game');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    press(dialog, 'Cancel');
    await gone('Deactivate Game');
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it.each([['Deactivate', false], ["DB Only (don't touch iScored)", true]])('%s sends dbOnly %s once', async (button, dbOnly) => {
    press(await openFrom('Taxi', 'Deactivate', 'Deactivate Game'), button);
    await gone('Deactivate Game');
    expect(apiMock.post.mock.calls).toEqual([['/rooms/room-1/games/g1/deactivate', { dbOnly }]]);
  });
});

describe('Delete Tournament', () => {
  it('cancel deletes nothing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    press(await openFrom('Cabinet Night', 'Delete', 'Delete Tournament'), 'Cancel');
    await gone('Delete Tournament');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists the live games that block it, and deletes only once they are ticked off', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'live', games: [{ id: 'g1', name: 'Taxi', status: 'ACTIVE' }] }) })
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const dialog = await openFrom('Cabinet Night', 'Delete', 'Delete Tournament');
    press(dialog, 'Delete tournament');
    const tick = await within(dialog).findByRole('checkbox');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Delete tournament' })).toBeDisabled());
    fireEvent.click(tick);
    press(dialog, 'Delete tournament');
    await gone('Delete Tournament');
    expect(fetchMock.mock.calls.map(c => JSON.parse(c[1].body))).toEqual([{ autoDeactivate: false }, { autoDeactivate: true }]);
  });
});

describe('Edit Tournament', () => {
  it("keeps the form when Escape closes a table search's open list", async () => {
    const dialog = await openFrom('Cabinet Night', 'Edit', 'Edit Tournament');
    const search = within(dialog).getAllByRole('combobox').find(el => el.tagName === 'INPUT')!;
    // The list is open: what the search itself sets once it has results.
    search.setAttribute('aria-expanded', 'true');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Edit Tournament' })).toBeInTheDocument();
    search.setAttribute('aria-expanded', 'false');
    fireEvent.keyDown(search, { key: 'Escape' });
    await gone('Edit Tournament');
    expect(apiMock.put).not.toHaveBeenCalled();
  });

  const QUESTION = 'Discard your changes?';
  const nameField = (dialog: HTMLElement) => within(dialog).getByDisplayValue('Cabinet Night');

  it('a changed form asks before it closes: Cancel keeps the typed value, Discard closes and sends nothing', async () => {
    const dialog = await openFrom('Cabinet Night', 'Edit', 'Edit Tournament');
    const field = nameField(dialog);
    fireEvent.change(field, { target: { value: 'Cabinet Finals' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    await answerConfirm(QUESTION, 'Cancel');
    await gone(QUESTION);
    expect(screen.getByRole('dialog', { name: 'Edit Tournament' })).toBeInTheDocument();
    expect(field).toHaveValue('Cabinet Finals');

    for (const button of ['Close', 'Cancel']) {
      press(dialog, button);
      await answerConfirm(QUESTION, 'Cancel');
      await gone(QUESTION);
    }
    press(dialog, 'Cancel');
    await answerConfirm(QUESTION, 'Discard changes');
    await gone('Edit Tournament');
    expect(apiMock.put).not.toHaveBeenCalled();
  });

  it('an unchanged form closes at once, though the schedule builder rewrote its cron on opening', async () => {
    const rotation = { ...EVENT, format: 'rotation', rounds: undefined, cadence: JSON.stringify({ cron: '00 09 * * *', timezone: 'America/Chicago' }) };
    apiMock.get.mockImplementation((path: string) => Promise.resolve(
      path.endsWith('/tournaments') ? [rotation] : path.endsWith('/platforms/available') ? { platforms: [] } : []));
    const dialog = await openFrom('Cabinet Night', 'Edit', 'Edit Tournament');
    fireEvent.click(nameField(dialog));
    press(dialog, 'Cancel');
    await gone('Edit Tournament');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('saving a changed form does not ask', async () => {
    const dialog = await openFrom('Cabinet Night', 'Edit', 'Edit Tournament');
    fireEvent.change(nameField(dialog), { target: { value: 'Cabinet Finals' } });
    press(dialog, 'Save Changes');
    await gone('Edit Tournament');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(apiMock.put).toHaveBeenCalledTimes(1);
    expect(apiMock.put.mock.calls[0][1]).toMatchObject({ name: 'Cabinet Finals' });
  });
});
