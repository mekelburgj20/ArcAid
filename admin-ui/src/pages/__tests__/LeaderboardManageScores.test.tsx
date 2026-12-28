import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Leaderboard from '../Leaderboard';
import { RoomContext } from '../../contexts/RoomContext';
import { ToastProvider } from '../../components/ToastProvider';
import { stubResizeObserver } from '../../test/stubResizeObserver';
import { answerConfirm, loadRealDialog } from '../../test/dialogTestUtils';

stubResizeObserver();

/**
 * G23: Manage Scores is the Arcaid dialog and its question opens inside it, so
 * answering the question leaves the list open, and only "Delete" deletes.
 */

vi.mock('../../lib/websocket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

const BOARD = {
  gameId: 'game-1', gameName: 'Medieval Madness', displayName: null, tournamentName: 'Daily Grind', tournamentType: 'DG',
  imageUrl: null, gameStatus: 'ACTIVE', catalogueStyleId: null, logoStyleId: null, bgStyleId: null,
  styleHeaderDisabled: false, notes: null, rankings: [],
};
const SUBMISSION = { id: 's-1', iscored_username: 'Krobs', score: 1000, timestamp: '2026-12-01 10:00:00', photo_url: null, history_id: 5, history_source: 'tournament' };

let fetchMock: ReturnType<typeof vi.fn>;
const writes = () => fetchMock.mock.calls.filter(c => ['DELETE', 'PATCH'].includes((c[1] as RequestInit)?.method ?? '')).map(c => `${(c[1] as RequestInit).method} ${String(c[0])}`);

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  localStorage.clear();
  fetchMock = vi.fn((url: string) => {
    const j = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.includes('/submissions')) return j([SUBMISSION]);
    if (url.includes('/suppressions')) return j({ suppressions: [] });
    if (url.includes('/card-order')) return j({ active: false, savedAt: null });
    if (url.includes('/scoreboard-config')) return j({});
    if (url.includes('/portal')) return j({ id: 'room-1', roomId: 'room-1', slug: 'test-room', name: 'Test Room', public_theme: null });
    if (url.includes('/rankings')) return j([]);
    if (url.includes('/leaderboard')) return j([BOARD]);
    return j([]);
  });
  vi.stubGlobal('fetch', fetchMock);
});

async function open(control: string, name: string) {
  render(
    <MemoryRouter>
      <ToastProvider>
        <RoomContext.Provider value={{ roomId: 'room-1', roomSlug: 'test-room', roomName: 'Test Room' }}>
          <Leaderboard />
        </RoomContext.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
  fireEvent.click(within(await screen.findByTestId('admin-card-controls')).getByRole('button', { name: control }));
  return screen.findByRole('dialog', { name });
}

describe('Manage Scores', () => {
  it('cancelling the question deletes nothing and leaves the list; Delete deletes once', async () => {
    const dialog = await open('Scores', 'Manage Scores');
    const trash = await within(dialog).findByRole('button', { name: /^Delete score/ });

    fireEvent.click(trash);
    await answerConfirm('Delete score', 'Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete score' })).toBeNull());
    expect(writes()).toEqual([]);
    expect(within(dialog).getByText('Krobs')).toBeInTheDocument();

    fireEvent.click(trash);
    await answerConfirm('Delete score', 'Delete');
    await waitFor(() => expect(within(dialog).queryByText('Krobs')).toBeNull());
    expect(writes()).toEqual([expect.stringMatching(/^DELETE .*\/admin\/games\/game-1\/submissions\/s-1$/)]);
    expect(screen.getByRole('dialog', { name: 'Manage Scores' })).toBeInTheDocument();
  });
});

describe('Edit Game Notes', () => {
  it('saves the typed note and closes', async () => {
    const dialog = await open('Notes', 'Edit Game Notes');
    fireEvent.change(within(dialog).getByLabelText('Notes'), { target: { value: 'VPW v1.2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Game Notes' })).toBeNull());
    expect(writes()).toEqual([expect.stringMatching(/^PATCH .*\/admin\/games\/game-1\/notes$/)]);
  });
});
