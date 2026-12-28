import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { loadRealDialog } from '../../test/dialogTestUtils';
import EventRoundsPanel from '../EventRoundsPanel';
import SeasonPanel from '../SeasonPanel';
import type { Tournament } from '../../lib/tournamentFormPayload';

/** D24 - a voter or a checked-in player the server has no name for is never shown as their id. */

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('../../lib/websocket', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));

const ID = '123456789012345678';
const PEOPLE = [
  { user_id: ID, display_name: null },
  { user_id: 'google:sub', display_name: 'google:sub' },
  { user_id: 'DELETED-ab12', display_name: null },
  { user_id: 'u4', display_name: 'PinWizard' },
];
const tournament = {
  id: 't-1', name: 'Night', type: 'EV', mode: 'pinball', cadence: '{}', platform_rules: '{}', is_active: 1,
  format: 'event', season_table_count: 12, poll_picks: 1, poll_tie_rule: 'admin', rounds: [], atgames_tournament_id: 'ag',
} as unknown as Tournament;

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  apiMock.get.mockImplementation((path: string) => {
    if (path.endsWith('/participants')) return Promise.resolve(PEOPLE.map(p => ({ ...p, checked_in_at: '2026-12-01 00:00:00', source: 'checkin', added_by: null })));
    if (path.endsWith('/atgames-accounts')) return Promise.resolve([{ atgamesAccountId: 7, atgamesUsername: 'cab', userId: null, displayName: null, linkedUserId: null, scores: 1 }]);
    if (path.endsWith('/polls')) {
      return Promise.resolve({
        tournament_id: 't-1', poll_picks: true, table_count: 12, tables_done: 0, resolved_count: 1, bound_reached: false, paused: false, finished: false,
        polls: [{
          id: 'p', slot_no: 1, status: 'resolved', question: 'Q', question_custom: null, opens_at: null, closes_at: null, posted_at: null,
          discord_channel_id: null, discord_message_id: null, discord_url: null, tie_rule: null, effective_tie_rule: 'admin', result_game_name: null,
          result_queued_game_id: null, result_queued_status: null, tied: false, tied_positions: [], can_choose: false, resolved_at: null,
          created_at: '2026-10-01 00:00:00', beyond_bound: false, candidates: [{ position: 1, game_name: 'Funhouse', global_game_id: 'g', discord_answer_id: 1, votes: 4 }],
          total_votes: 4, voters: PEOPLE.map(p => ({ ...p, position: 1, source: 'web', voted_at: '2026-10-01 01:00:00' })),
        }],
      });
    }
    return Promise.resolve([]);
  });
});

const expectNames = () => {
  expect(screen.getAllByText('A player').length).toBeGreaterThanOrEqual(2);
  expect(screen.getAllByText('Deleted player').length).toBeGreaterThanOrEqual(1);
  for (const id of [ID, 'google:sub', 'DELETED-ab12']) expect(document.body.textContent).not.toContain(id);
};

describe('panels that list people', () => {
  it('the check-in list and the "Who is this?" picker', async () => {
    render(<EventRoundsPanel roomId="r" roomSlug="r" tournament={tournament} onClose={vi.fn()} onChanged={vi.fn()} toast={vi.fn()} />);
    await screen.findAllByText('PinWizard');
    expectNames();
  });

  it('the voters of a season poll', async () => {
    render(<SeasonPanel roomId="r" tournament={tournament} onClose={vi.fn()} onChanged={vi.fn()} toast={vi.fn()} />);
    fireEvent.click(await screen.findByText('Show voters (4)'));
    expect(screen.getByText('PinWizard')).toBeTruthy();
    expectNames();
  });
});
