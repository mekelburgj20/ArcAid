import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

/**
 * B35 (owner 2026-11-30) — anyone watching a Limited-attempts event sees how
 * many attempts each player has left: beside their score, and in a list for
 * players with no score (including one who has only pressed Start attempts).
 */
const { getMock, roomRef } = vi.hoisted(() => ({
  getMock: vi.fn(),
  roomRef: { current: null as null | { roomId: string; roomSlug: string; roomName: string } },
}));

vi.mock('../../lib/playerApi', () => ({ playerApi: { get: getMock, post: vi.fn() } }));
vi.mock('../../contexts/RoomContext', () => ({
  useOptionalRoom: () => roomRef.current,
  useRoom: () => roomRef.current,
}));
vi.mock('../../contexts/ViewerAuthContext', () => ({
  useViewerAuth: () => ({
    discordUser: null, playerToken: null,
    loginWithDiscord: vi.fn(), loginWithGoogle: vi.fn(),
  }),
}));

const { default: EventDetail } = await import('../EventDetail');

const row = (id: string, who: string, score: number) => ({
  identity_key: id, iscored_username: who, display_name: who, score,
  created_at: null, elapsed_sec: null, flagged: false, participant: true, witness: null,
});

const EVENT = {
  event: {
    id: 'ev1', name: 'Last Call', state: 'live', aggregateMethod: 'best',
    minElapsedSec: null, endGraceSec: null, startDate: null, endDate: null, finishedAt: null,
  },
  now: '2026-12-01T00:00:00.000Z',
  checkin: { opensAt: null, closesAt: null, required: false, count: 0, viewerCheckedIn: false },
  rounds: [{
    roundNo: 1, gameId: 'g1', gameName: 'Congo', status: 'ACTIVE',
    scheduledStartAt: '2026-11-30T23:00:00.000Z', scheduledEndAt: '2026-12-02T02:00:00.000Z',
    scores: [{ rank: 1, ...row('p-krobs', 'Krobs', 900) }, { rank: 2, ...row('p-typed', 'Typed', 100) }],
    notCounted: [row('p-krobs', 'Krobs', 950), row('p-early', 'Early', 800)],
  }],
  standings: null,
  viewer: { canCheckIn: false, reason: null },
};

const INTEGRITY = {
  maxAttempts: 5 as number | null,
  attempts: { g1: { 'p-krobs': 3, 'p-early': 1, 'p-none': 5, 'p-pressed': 0, '987654321098765432': 2 } as Record<string, number> },
  attemptPlayers: { 'p-krobs': 'Krobs', 'p-early': 'Early', 'p-none': 'Nada', 'p-pressed': 'Mox' },
};

let integrity: () => Promise<unknown>;

beforeEach(() => {
  roomRef.current = { roomId: 'room-1', roomSlug: 'wizard', roomName: 'The Wizard Room' };
  integrity = () => Promise.resolve(INTEGRITY);
  getMock.mockReset().mockImplementation((path: string) =>
    path.endsWith('/integrity') ? integrity() : Promise.resolve(EVENT));
});
afterEach(() => { vi.useRealTimers(); });

const renderEvent = () => render(
  <MemoryRouter initialEntries={['/wizard/events/ev1']}>
    <Routes><Route path="/:slug/events/:id" element={<EventDetail />} /></Routes>
  </MemoryRouter>,
);

describe('EventDetail — attempts left for everyone (B35)', () => {
  it('shows the limit, and each player\'s attempts left once beside their score', async () => {
    renderEvent();
    expect(await screen.findByTestId('event-attempts-limit')).toHaveTextContent('5 attempts per player');
    const krobs = screen.getAllByTestId('event-score-row').find(r => r.textContent!.includes('Krobs'))!;
    expect(within(krobs).getByTestId('event-attempts-left')).toHaveTextContent('2 of 5 left');
    // A row with no attempts on record says nothing rather than guess.
    const typed = screen.getAllByTestId('event-score-row').find(r => r.textContent!.includes('Typed'))!;
    expect(within(typed).queryByTestId('event-attempts-left')).toBeNull();
    // A player whose only score is not counted still shows theirs; Krobs is not repeated there.
    const aside = within(screen.getByTestId('not-counted')).getAllByTestId('event-attempts-left');
    expect(aside.map(e => e.textContent)).toEqual(['4 of 5 left']);
  });

  it('lists players with no score, fewest left first, and never a raw id', async () => {
    renderEvent();
    const list = await screen.findByTestId('event-attempts-no-score');
    expect(within(list).getAllByTestId('event-attempts-no-score-player').map(e => e.textContent))
      .toEqual(['Nada 0 of 5 left', 'Mox 5 of 5 left']);
    expect(document.body.textContent).not.toMatch(/\d{17,}/);
  });

  it('shows nothing about attempts when the event has no limit', async () => {
    integrity = () => Promise.resolve({ ...INTEGRITY, maxAttempts: null, attempts: {} });
    renderEvent();
    await screen.findByText('Typed');
    expect(screen.queryByTestId('event-attempts-limit')).toBeNull();
    expect(screen.queryByTestId('event-attempts-left')).toBeNull();
    expect(screen.queryByTestId('event-attempts-no-score')).toBeNull();
  });

  it('the counts follow the page\'s 20 s poll, and a failed read keeps the last ones and the board', async () => {
    vi.useFakeTimers();
    renderEvent();
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const krobs = () => within(screen.getAllByTestId('event-score-row').find(r => r.textContent!.includes('Krobs'))!);
    await tick(0);
    expect(krobs().getByTestId('event-attempts-left')).toHaveTextContent('2 of 5 left');

    integrity = () => Promise.resolve({ ...INTEGRITY, attempts: { g1: { 'p-krobs': 4 } } });
    await tick(20_000);
    expect(krobs().getByTestId('event-attempts-left')).toHaveTextContent('1 of 5 left');

    integrity = () => Promise.reject(new Error('offline'));
    await tick(20_000);
    expect(krobs().getByTestId('event-attempts-left')).toHaveTextContent('1 of 5 left');
  });

  it('a Throwdown never asks for attempts', async () => {
    roomRef.current = null;
    render(
      <MemoryRouter initialEntries={['/throwdown/ABC']}>
        <Routes><Route path="/throwdown/:code" element={<EventDetail throwdownCode="ABC" />} /></Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Typed');
    expect(getMock.mock.calls.some(([path]) => String(path).endsWith('/integrity'))).toBe(false);
  });
});
