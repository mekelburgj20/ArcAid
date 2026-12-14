import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import RoomHistorySections from '../RoomHistorySections';

/** B7: the Stats page's Room tab below the records. */

const table = (n: number, name = `Table ${n}`) => ({ key: `k${n}`, name, disambiguation: null as string | null, image_url: null });
const STATS = {
  totals: { tables: 12, runs: 19, live: 1, players: 8, scores: 1234 },
  most_selected: [
    { ...table(1, 'Funhouse'), picks: 8, poll_picks: 2, pickers: [{ name: 'Pete', picks: 3 }, { name: 'Ann', picks: 1 }], more_pickers: 2 },
    { ...table(2, '50% Off'), picks: 1, poll_picks: 1, pickers: [], more_pickers: 0 },
  ],
  top_rated: [
    { ...table(1, 'Funhouse'), room_rating: { avg: 4.5, count: 4 }, global_rating: { id: 'g1', avg: 3.9, count: 30 } },
    { ...table(3, 'Homebrew'), room_rating: { avg: 4, count: 2 }, global_rating: null },
  ],
  tables: Array.from({ length: 12 }, (_, i) => ({ ...table(i + 1), runs: i === 0 ? 3 : 1, live: i === 0, last_run_at: '2026-03-04T12:00:00Z' })),
  tournaments: [
    { id: 't1', name: 'Weekly', format: 'rotation', status: 'paused', tables: 2, runs: 3, players: 1, scores: 40, first_run_at: '2026-01-02T12:00:00Z', last_run_at: null, season: null },
    { id: 't2', name: 'Season 5', format: 'rotation', status: 'finished', tables: 10, runs: 10, players: 6, scores: 90, first_run_at: '2026-01-02T12:00:00Z', last_run_at: '2026-03-04T12:00:00Z', season: { table_count: 10, winners: ['Pete', 'Ann'] } },
    { id: 'e1', name: 'Live night', format: 'event', status: 'finished', tables: 2, runs: 2, players: 6, scores: 20, first_run_at: null, last_run_at: null, season: null },
  ],
};

function renderWith(status: number, body: unknown) {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: status === 200, status, headers: new Headers(), json: () => Promise.resolve(body) }));
  vi.stubGlobal('fetch', fetchMock);
  const view = render(<MemoryRouter><RoomHistorySections roomId="room-1" slug="rtx" /></MemoryRouter>);
  return { fetchMock, ...view };
}
afterEach(() => { vi.unstubAllGlobals(); });

describe('RoomHistorySections', () => {
  it('shows the picks with who made them, linked to the game page', async () => {
    const { fetchMock } = renderWith(200, STATS);
    const panel = within(await screen.findByTestId('room-most-selected'));
    expect(fetchMock.mock.calls[0]).toContain('/api/rooms/room-1/stats/room');
    expect(panel.getByText('8 picks')).toBeInTheDocument();
    expect(panel.getByText('Picked by Pete (3), Ann and 2 more · 2 by vote')).toBeInTheDocument();
    expect(panel.getByText('Picked by vote')).toBeInTheDocument();
    expect(panel.getByRole('link', { name: '50% Off' })).toHaveAttribute('href', '/rtx/games/50%25%20Off');
  });

  it('puts the room rating beside the Global one, each a link to its ratings', async () => {
    renderWith(200, STATS);
    const [first, second] = within(await screen.findByTestId('room-top-rated')).getAllByRole('listitem');
    const badges = within(first!).getAllByTestId('rating-badge');
    expect(badges.map(b => [b.textContent, b.getAttribute('href')])).toEqual([
      ['4.5(4)', '/rtx/games/Funhouse#ratings'], ['3.9(30)', '/games/g1#ratings'],
    ]);
    expect(second).toHaveTextContent('Globalnone');
  });

  it('lists ten tables and the rest on request', async () => {
    renderWith(200, STATS);
    const panel = within(await screen.findByTestId('room-tables'));
    expect(panel.getAllByRole('listitem')).toHaveLength(10);
    expect(panel.getAllByRole('listitem')[0]).toHaveTextContent(/On the board now.*3 runs/);
    fireEvent.click(panel.getByRole('button', { name: 'Show all 12 tables' }));
    expect(panel.getAllByRole('listitem')).toHaveLength(12);
  });

  it('breaks the numbers down per tournament', async () => {
    renderWith(200, STATS);
    const [weekly, season, event] = within(await screen.findByTestId('room-tournaments')).getAllByRole('listitem');
    expect(weekly).toHaveTextContent('2 tables, 3 runs, 1 player, 40 scores');
    expect(weekly).toHaveTextContent(/Paused · since/);
    expect(season).toHaveTextContent('Season of 10 tables, won by Pete and Ann');
    expect(within(season!).getByRole('link')).toHaveAttribute('href', '/rtx/tournaments/t2');
    expect(within(event!).getByRole('link')).toHaveAttribute('href', '/rtx/events/e1');
  });

  it('a room that has played nothing says what will be here', async () => {
    renderWith(200, { ...STATS, totals: { tables: 0, runs: 0, live: 0, players: 0, scores: 0 }, tables: [] });
    expect(await screen.findByText('No tables played yet')).toBeInTheDocument();
  });

  it('a refusal shows nothing, a failure says so and offers another try', async () => {
    const refused = renderWith(403, {});
    await vi.waitFor(() => expect(refused.container).toBeEmptyDOMElement());
    refused.unmount();
    renderWith(500, {});
    expect(await screen.findByTestId('room-stats-load-failed')).toHaveTextContent("Couldn't load the room's numbers");
  });
});
