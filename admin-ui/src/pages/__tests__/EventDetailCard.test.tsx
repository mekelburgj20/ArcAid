import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { roundCardImages } from '../../components/event/eventRound';
import AttemptBalls from '../../components/event/AttemptBalls';
import { eventPageLink } from '../../components/scoreboard/eventLink';
import { stubResizeObserver } from '../../test/stubResizeObserver';

stubResizeObserver();

/**
 * B36 (owner 2026-12-01) — the event page: a readable address, and each round
 * drawn as a large version of its score card over the card's own art.
 */
const { getMock, postMock, roomRef } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  roomRef: { current: null as null | { roomId: string; roomSlug: string; roomName: string } },
}));

vi.mock('../../lib/playerApi', () => ({ playerApi: { get: getMock, post: postMock } }));
vi.mock('../../contexts/RoomContext', () => ({
  useOptionalRoom: () => roomRef.current,
  useRoom: () => roomRef.current,
}));
vi.mock('../../contexts/ViewerAuthContext', () => ({
  useViewerAuth: () => ({
    discordUser: { discordId: 'p-me' }, playerToken: 'tok',
    loginWithDiscord: vi.fn(), loginWithGoogle: vi.fn(),
  }),
}));

const { default: EventDetail } = await import('../EventDetail');

const row = (rank: number, id: string, who: string, score: number) => ({
  rank, identity_key: id, discord_user_id: id, iscored_username: who, display_name: who, score,
  created_at: null, elapsed_sec: null, flagged: false, participant: true, witness: null,
});

function round(over: Record<string, unknown> = {}) {
  return {
    roundNo: 1, gameId: 'g1', gameName: 'Congo', status: 'ACTIVE',
    scheduledStartAt: '2026-11-30T23:00:00.000Z', scheduledEndAt: '2099-12-02T02:00:00.000Z',
    scores: [row(1, 'p-a', 'Ace', 900), row(2, 'p-me', 'Me', 800), row(3, 'p-c', 'Cee', 700), row(4, 'p-d', 'Dee', 600)],
    art: { imageUrl: '/api/catalogue-images/congo.webp' },
    ...over,
  };
}

function payload(over: { event?: Record<string, unknown>; checkin?: Record<string, unknown>; viewer?: Record<string, unknown>; rounds?: unknown[] } = {}) {
  return {
    event: {
      id: 'ev-1', slug: 'last_call', tag: 'LC', name: 'Last Call', state: 'live', aggregateMethod: 'best',
      minElapsedSec: null, endGraceSec: null, startDate: null, endDate: null, finishedAt: null, ...over.event,
    },
    now: '2026-12-01T00:00:00.000Z',
    checkin: { opensAt: null, closesAt: null, required: false, count: 0, viewerCheckedIn: false, ...over.checkin },
    rounds: over.rounds ?? [round()],
    standings: null,
    viewer: { canCheckIn: false, reason: null, ...over.viewer },
  };
}

let answer: ReturnType<typeof payload>;
beforeEach(() => {
  roomRef.current = { roomId: 'room-1', roomSlug: 'wizard', roomName: 'The Wizard Room' };
  answer = payload();
  postMock.mockReset().mockResolvedValue({});
  getMock.mockReset().mockImplementation((path: string) => Promise.resolve(path.endsWith('/integrity') ? { maxAttempts: null } : answer));
});

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}
const renderAt = (url: string) => render(
  <MemoryRouter initialEntries={[url]}>
    <Where />
    <Routes>
      <Route path="/:slug/events/:id" element={<EventDetail />} />
      <Route path="/throwdown/:code" element={<EventDetail throwdownCode="ABC" />} />
    </Routes>
  </MemoryRouter>,
);

describe('event page address (B36)', () => {
  it('swaps an id link for the readable one, keeping the query', async () => {
    renderAt('/wizard/events/ev-1?from=discord');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/wizard/events/last_call?from=discord'));
    expect(screen.getByRole('heading', { level: 1, name: 'Last Call' })).toBeInTheDocument();
  });

  it('leaves the readable address alone, and one from an older server', async () => {
    const { unmount } = renderAt('/wizard/events/last_call');
    await screen.findByRole('heading', { level: 1, name: 'Last Call' });
    expect(screen.getByTestId('where')).toHaveTextContent('/wizard/events/last_call');
    expect(getMock.mock.calls.filter(([p]) => String(p).includes('/events/'))).toHaveLength(1);
    unmount();

    answer = payload({ event: { slug: undefined } });
    renderAt('/wizard/events/ev-1');
    await screen.findByRole('heading', { level: 1, name: 'Last Call' });
    expect(screen.getByTestId('where')).toHaveTextContent('/wizard/events/ev-1');
  });

  it('reads attempts and checks in by the event id, whatever the address says', async () => {
    answer = payload({ event: { state: 'checkin' }, checkin: { required: true }, viewer: { canCheckIn: true } });
    renderAt('/wizard/events/last_call');
    (await screen.findByRole('button', { name: 'Check in' })).click();
    await waitFor(() => expect(postMock.mock.calls[0]![0]).toBe('/rooms/room-1/events/ev-1/checkin'));
    expect(getMock.mock.calls.some(([p]) => p === '/rooms/room-1/tournaments/ev-1/integrity')).toBe(true);
  });

  it('a score card links to the readable address, and to the id without one', () => {
    const lb = { tournamentId: 'ev-1', gameStatus: 'ACTIVE', witnessFlagMode: 'prevent' as const };
    expect(eventPageLink('wizard')({ ...lb, eventSlug: 'last_call' })).toBe('/wizard/events/last_call');
    expect(eventPageLink('wizard')(lb)).toBe('/wizard/events/ev-1');
  });
});

describe('round card (B36)', () => {
  it('is an art-filled dark card: the art behind the whole round, the tag, the title and the clock', async () => {
    renderAt('/wizard/events/last_call');
    const card = await screen.findByTestId('event-round-card');
    expect(card).toHaveClass('sb-theme-scope', 'sb-on-art');
    expect(card).toHaveAttribute('data-tone', 'live');
    const art = within(card).getByTestId('event-round-art').firstElementChild as HTMLElement;
    expect(art.style.backgroundImage).toContain('/api/catalogue-images/congo.webp');
    expect(within(card).getByText('LC')).toBeInTheDocument();
    expect(within(card).getByRole('heading', { level: 2, name: 'Congo' })).toBeInTheDocument();
    expect(within(card).getByText(/ left$/)).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: /Full Leaderboard/ })).toHaveAttribute('href', '/wizard/games/Congo');
    // One round: the page title already says it is live.
    expect(within(card).queryByText('Round 1')).toBeNull();
    expect(within(card).queryByText('Live')).toBeNull();
  });

  it('gives the top three medals and everyone else a number, links each player, and marks the viewer', async () => {
    renderAt('/wizard/events/last_call');
    const rows = await screen.findAllByTestId('event-score-row');
    expect(within(rows[0]!).getByLabelText('1st place')).toBeInTheDocument();
    expect(within(rows[2]!).getByLabelText('3rd place')).toBeInTheDocument();
    expect(rows[3]).toHaveTextContent('#4');
    expect(within(rows[0]!).getByRole('link', { name: 'Ace' })).toHaveAttribute('href', expect.stringContaining('/wizard/players/Ace'));
    expect(rows[1]!.style.getPropertyValue('--ev-row-tint')).toBe('var(--sb-row-you-bg)');
  });

  it('with several rounds, each card says its number and state, and only the live one has the clock', async () => {
    answer = payload({
      rounds: [
        round({ status: 'COMPLETED' }),
        round({ roundNo: 2, gameId: 'g2', gameName: 'TNA', scores: [] }),
        round({ roundNo: 3, gameId: 'g3', gameName: 'Taxi', status: 'SCHEDULED', scores: [], art: null }),
      ],
    });
    renderAt('/wizard/events/last_call');
    const [done, live, soon] = await screen.findAllByTestId('event-round-card');
    expect(within(done!).getByText('Finished')).toBeInTheDocument();
    expect(within(live!).getByText('Round 2')).toBeInTheDocument();
    expect(within(live!).getByText('Live')).toBeInTheDocument();
    expect(within(live!).getByText('No scores yet. First place is open.')).toBeInTheDocument();
    expect(within(soon!).getByText('This round has not started yet.')).toBeInTheDocument();
    expect(within(soon!).queryByRole('link')).toBeNull();
    expect(within(soon!).queryByTestId('event-round-art')).toBeNull();
    expect(screen.getAllByText(/\d+:\d\d:\d\d left$/)).toHaveLength(1);
    expect(screen.getByText(/Round 2 of 3/)).toHaveTextContent('Round 2 of 3: TNA is live');
  });

  it('a Throwdown (no room, no art) is the same card with no links and no address change', async () => {
    roomRef.current = null;
    answer = payload({ event: { slug: undefined, tag: undefined }, rounds: [round({ art: undefined })] });
    renderAt('/throwdown/ABC');
    const card = await screen.findByTestId('event-round-card');
    expect(within(card).getByText('Ace')).toBeInTheDocument();
    expect(within(card).queryByRole('link')).toBeNull();
    expect(screen.getByTestId('where')).toHaveTextContent('/throwdown/ABC');
  });
});

describe('roundCardImages — the score card\'s own rule', () => {
  it('style background, else the catalogue style, else the table art; a style without one is skipped', () => {
    expect(roundCardImages({ bgStyleId: 'b', catalogueStyleId: 'c', imageUrl: '/x' }).bgImage).toBe('/api/styles/images/backgrounds/b.png');
    expect(roundCardImages({ bgStyleId: 'b', bgHasBg: 0, catalogueStyleId: 'c' }).bgImage).toBe('/api/styles/images/backgrounds/c.png');
    expect(roundCardImages({ bgStyleId: 'b', bgHasBg: 0, imageUrl: '/x' }).bgImage).toBe('/x');
    expect(roundCardImages({ logoStyleId: 'l' }).headerImage).toBe('/api/styles/images/headers/l.png');
    expect(roundCardImages({ logoStyleId: 'l', styleHeaderDisabled: true }).headerImage).toBeNull();
    expect(roundCardImages(null)).toEqual({ bgImage: null, headerImage: null });
  });
});

describe('AttemptBalls', () => {
  it('draws one ball per attempt, filled for each one left, hidden from screen readers', () => {
    const { container } = render(<AttemptBalls left={2} limit={5} />);
    expect(container.querySelectorAll('.ev-ball')).toHaveLength(5);
    expect(container.querySelectorAll('.ev-ball--used')).toHaveLength(3);
    expect(container.querySelector('.ev-balls__tray')).toHaveAttribute('aria-hidden', 'true');
    expect(container).toHaveTextContent('2 of 5 left');
  });

  it('keeps to words past ten', () => {
    const { container } = render(<AttemptBalls left={12} limit={20} />);
    expect(container.querySelectorAll('.ev-ball')).toHaveLength(0);
    expect(container).toHaveTextContent('12 of 20 left');
  });
});

describe('event standings names (D29)', () => {
  it('shows "A player" for someone with no name, in the table and in the not-ranked line', async () => {
    const nameless = { identity_key: 'k1', discord_user_id: '222222222222222222', iscored_username: '222222222222222222', display_name: null };
    answer = {
      ...payload(),
      standings: {
        aggregateMethod: 'average', roundNumbers: [1, 2],
        standings: [{ ...nameless, rank: 1, roundScores: [5, 6], total: 5.5, roundsPlayed: 2, flagged: false }],
        incomplete: [{ ...nameless, identity_key: 'k2', rank: 0, roundScores: [5, null], total: 5, roundsPlayed: 1, flagged: false }],
      },
    } as unknown as typeof answer;
    renderAt('/wizard/events/last_call');
    await screen.findByText(/^Not ranked/);
    expect(screen.queryByText(/222222222222222222/)).toBeNull();
    expect(screen.getByText('A player (1/2)')).toBeInTheDocument();
  });
});

describe('several tables in one round (A21)', () => {
  const standingRow = (id: string, who: string, over: Record<string, unknown>) => ({
    identity_key: id, discord_user_id: id, iscored_username: who, display_name: who, flagged: false, ...over,
  });

  it('counts ROUNDS in the header line and names every live table; each table is its own card with the clock', async () => {
    answer = payload({
      rounds: [
        round({ gameName: 'Dune' }),
        round({ gameId: 'g1b', gameName: 'Avengers, The (Stern 2012)', scores: [] }),
        round({ roundNo: 2, gameId: 'g2', gameName: 'Taxi', status: 'SCHEDULED', scores: [], art: null }),
      ],
    });
    renderAt('/wizard/events/last_call');
    const cards = await screen.findAllByTestId('event-round-card');
    expect(cards).toHaveLength(3);
    expect(screen.getByTestId('event-round-line')).toHaveTextContent('Round 1 of 2: Dune, Avengers, The (Stern 2012) are live');
    expect(within(cards[0]!).getByText('Round 1')).toBeInTheDocument();
    expect(within(cards[1]!).getByText('Round 1')).toBeInTheDocument();
    expect(screen.getAllByText(/\d+:\d\d:\d\d left$/)).toHaveLength(2);
  });

  it('a one-round event of two tables shows no round numbers, and the standings head each column with the table', async () => {
    answer = {
      ...payload({
        event: { aggregateMethod: 'best_game_papa' },
        rounds: [round({ gameName: 'Dune' }), round({ gameId: 'g1b', gameName: 'Avengers, The (Stern 2012)' })],
      }),
      standings: {
        aggregateMethod: 'best_game_papa', checkinRequired: false, roundNumbers: [1, 1],
        columns: [{ roundNo: 1, gameId: 'g1', gameName: 'Dune' }, { roundNo: 1, gameId: 'g1b', gameName: 'Avengers, The (Stern 2012)' }],
        bestN: null, tieBreak: 'none',
        standings: [
          standingRow('p-a', 'Ace', { rank: 1, roundScores: [900, 500], columnPlaces: [1, 2], columnPoints: [100, 90], counted: [true, true], total: 190, roundsPlayed: 2 }),
          standingRow('p-b', 'Bee', { rank: 2, roundScores: [800, 600], columnPlaces: [2, 1], columnPoints: [90, 100], counted: [true, true], total: 190, roundsPlayed: 2 }),
        ],
        incomplete: [],
      },
    } as unknown as typeof answer;
    renderAt('/wizard/events/last_call');
    const table = await screen.findByTestId('event-standings');
    expect(screen.queryByText('Round 1')).toBeNull();
    expect(within(table).getByRole('columnheader', { name: 'Dune' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Avengers, The (Stern 2012)' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Points' })).toBeInTheDocument();
    const cells = within(table).getAllByTestId('standings-cell');
    expect(cells[0]).toHaveTextContent('1st · 100');
    expect(cells[0]).toHaveTextContent('900');
    expect(cells[0]).toHaveAttribute('title', 'Score: 900');
  });

  it('heads columns "R1 · Dune" with several rounds, mutes a table left out of the best N, and names the method when finished', async () => {
    answer = {
      ...payload({ event: { state: 'finished', aggregateMethod: 'max_10' }, rounds: [round({ status: 'COMPLETED' })] }),
      standings: {
        aggregateMethod: 'max_10', checkinRequired: false, roundNumbers: [1, 2, 2],
        columns: [
          { roundNo: 1, gameId: 'g1', gameName: 'Dune' },
          { roundNo: 2, gameId: 'g2', gameName: 'Taxi' },
          { roundNo: 2, gameId: 'g3', gameName: 'Jaws' },
        ],
        bestN: 2, tieBreak: 'best_finish',
        standings: [
          standingRow('p-a', 'Ace', { rank: 1, roundScores: [900, 10, 70], columnPlaces: [1, 3, 2], columnPoints: [100, 65, 80], counted: [true, false, true], total: 180, roundsPlayed: 3 }),
        ],
        incomplete: [],
      },
    } as unknown as typeof answer;
    renderAt('/wizard/events/last_call');
    const table = await screen.findByTestId('event-standings');
    expect(within(table).getByRole('columnheader', { name: 'R2 · Taxi' })).toBeInTheDocument();
    const cells = within(table).getAllByTestId('standings-cell');
    expect(cells[1]).toHaveAttribute('data-counted', 'false');
    expect(cells[1]).toHaveTextContent('(not counted)');
    expect(cells[2]).toHaveAttribute('data-counted', 'true');
    expect(screen.getByText(/Final standings — ranked by Max 10 points .*best 2 tables count/)).toBeInTheDocument();
  });

  it('falls back to "R{n}" headers on a result frozen before tables were named', async () => {
    answer = {
      ...payload(),
      standings: {
        aggregateMethod: 'sum', checkinRequired: false, roundNumbers: [1, 2],
        standings: [standingRow('p-a', 'Ace', { rank: 1, roundScores: [5, 6], total: 11, roundsPlayed: 2 })],
        incomplete: [],
      },
    } as unknown as typeof answer;
    renderAt('/wizard/events/last_call');
    const table = await screen.findByTestId('event-standings');
    expect(within(table).getByRole('columnheader', { name: 'R1' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Total' })).toBeInTheDocument();
  });

  it('Average Rank shows the place as a fraction and explains who is not ranked', async () => {
    answer = {
      ...payload({ event: { aggregateMethod: 'average_rank' } }),
      standings: {
        aggregateMethod: 'average_rank', checkinRequired: false, roundNumbers: [1, 1, 1],
        columns: [
          { roundNo: 1, gameId: 'g1', gameName: 'Dune' },
          { roundNo: 1, gameId: 'g2', gameName: 'Taxi' },
          { roundNo: 1, gameId: 'g3', gameName: 'Jaws' },
        ],
        minTables: 2,
        standings: [standingRow('p-a', 'Ace', { rank: 1, roundScores: [9, 8, null], columnPlaces: [1, 2, null], columnPoints: [1, 2, null], counted: [true, true, false], total: 1.5, roundsPlayed: 2 })],
        incomplete: [standingRow('p-b', 'Bee', { rank: 0, roundScores: [1, null, null], total: 3, roundsPlayed: 1 })],
      },
    } as unknown as typeof answer;
    renderAt('/wizard/events/last_call');
    const table = await screen.findByTestId('event-standings');
    expect(within(table).getByRole('columnheader', { name: 'Avg place' })).toBeInTheDocument();
    expect(within(table).getByText('1.5')).toBeInTheDocument();
    expect(within(table).getAllByTestId('standings-cell')[1]).toHaveTextContent('2nd');
    expect(screen.getByText(/Not ranked — Average Rank needs at least 2 tables/)).toBeInTheDocument();
    expect(screen.getByText('Bee (1/3)')).toBeInTheDocument();
  });
});
