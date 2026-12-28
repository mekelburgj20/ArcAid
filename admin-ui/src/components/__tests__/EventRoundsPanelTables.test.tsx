import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { loadRealDialog } from '../../test/dialogTestUtils';
import EventRoundsPanel from '../EventRoundsPanel';
import type { Tournament } from '../../lib/tournamentFormPayload';

/** A21 — the run-an-event panel shows one row per ROUND; Start now / End now move all its tables. */

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('../../lib/websocket', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));

const later = new Date(Date.now() + 3_600_000).toISOString();
const muchLater = new Date(Date.now() + 7_200_000).toISOString();
const rounds = [
  { id: 'a', name: 'Dune', status: 'SCHEDULED', round_no: 1, scheduled_start_at: later, scheduled_end_at: muchLater },
  { id: 'b', name: 'Avengers, The (Stern 2012)', status: 'SCHEDULED', round_no: 1, scheduled_start_at: later, scheduled_end_at: muchLater },
];
const tournament = {
  id: 't-1', name: 'Dunesday', type: 'EV', mode: 'pinball', cadence: '{}', platform_rules: '{}', is_active: 1,
  format: 'event', rounds,
} as unknown as Tournament;

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  apiMock.get.mockReset().mockImplementation((path: string) => Promise.resolve(path.endsWith('/tournaments') ? [tournament] : []));
  apiMock.post.mockReset().mockResolvedValue({ rounds: rounds.map(r => ({ ...r, status: 'ACTIVE' })) });
});

describe('EventRoundsPanel with several tables in a round', () => {
  it('draws the round once, naming both tables, with one Start now', async () => {
    render(<EventRoundsPanel roomId="r" roomSlug="r" tournament={tournament} onClose={vi.fn()} onChanged={vi.fn()} toast={vi.fn()} />);
    const rows = await screen.findAllByTestId('event-panel-round');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Dune · Avengers, The (Stern 2012)');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Start now' }));
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/rooms/r/events/t-1/rounds/1/start-now', {}));
    expect(await within(screen.getByTestId('event-panel-round')).findByRole('button', { name: 'End now' })).toBeInTheDocument();
  });
});
