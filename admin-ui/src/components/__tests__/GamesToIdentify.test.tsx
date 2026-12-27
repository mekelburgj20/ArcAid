import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import GamesToIdentify from '../GamesToIdentify';
import { api } from '../../lib/api';

/** C23.4.8: a room's own admins say which game theirs is. */
vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
const get = vi.mocked(api.get);
const post = vi.mocked(api.post);

const row = (id: string, year: number) => ({ id, name: 'Domino', type: 'pinball', manufacturer: 'M', year, platforms: ['vpx'], image_url: null, told_apart_by: `M ${year}` });
const item = (linkedTo: string | null) => ({
  label: 'Domino', rows: [row('a', 1952), row('b', 1968)],
  game: { roomId: 'r1', tournamentId: null, name: 'Domino', linkedTo, live: 1, finished: 0 },
});
const show = (summary?: { to: string }) => render(<MemoryRouter><GamesToIdentify roomId="r1" summary={summary} /></MemoryRouter>);

beforeEach(() => { get.mockReset(); post.mockReset(); });

describe('GamesToIdentify', () => {
  it('sends the answer to the room route and says what happened', async () => {
    get.mockResolvedValueOnce({ tied: [item(null)], linked: [] }).mockResolvedValue({ tied: [], linked: [item('b')] });
    post.mockResolvedValue({ to: { id: 'b', name: 'Domino' }, games: 1, scores: 0, globalScores: 0, ratings: 0 });
    show();
    expect(await screen.findByText('Which game is this?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Domino is Domino (M 1968)' }));
    expect(post).toHaveBeenCalledWith('/rooms/r1/admin/game-link', expect.objectContaining({ name: 'Domino', from: null, globalGameId: 'b' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Domino is now Domino (M 1968)');
  });

  it('on the Dashboard is a line with a link, only while something is unanswered', async () => {
    get.mockResolvedValue({ tied: [item(null)], linked: [] });
    const { unmount } = show({ to: '/x/admin/games' });
    expect(await screen.findByRole('link', { name: 'Choose on Game States' })).toHaveAttribute('href', '/x/admin/games');
    unmount();
    get.mockResolvedValue({ tied: [], linked: [item('b')] });
    const { container } = show({ to: '/x/admin/games' });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing when there is nothing to ask, or the read fails', async () => {
    get.mockResolvedValueOnce({ tied: [], linked: [] }).mockRejectedValueOnce(new Error('no'));
    const a = show();
    const b = show();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(a.container).toBeEmptyDOMElement();
    expect(b.container).toBeEmptyDOMElement();
  });
});
