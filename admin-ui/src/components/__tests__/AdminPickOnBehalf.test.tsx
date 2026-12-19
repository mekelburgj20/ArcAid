import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import AdminPickOnBehalf from '../AdminPickOnBehalf';
import { ToastProvider } from '../ToastProvider';

/**
 * Admin queue-on-behalf panel (v2.121.0).
 *
 * The behaviours worth locking are the wire contract (does it POST the body
 * the server's `AdminQueueOnBehalfSchema` expects, to the room+tournament
 * scoped path?) and that it renders the queue the SERVER returned rather than
 * an optimistic local guess — the server is the authority on eligibility, so
 * a locally-assembled queue would drift the moment a pick is rejected.
 */

const ROOM = 'room-1';
const TOURNAMENT = 'tour-1';
const PLAYER = '111111111111111111';

function ok(body: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
}

/** Routes the four GETs the panel makes on mount, then delegates writes. */
function makeFetchMock(onWrite?: (url: string, init: RequestInit) => unknown, memberName: string | null = 'AbsentAl') {
  return vi.fn((url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      if (url.includes('/admin/members')) {
        return ok([{ userId: PLAYER, displayName: memberName, avatarHash: null, avatarUrl: null }]);
      }
      if (url.includes('/game-availability/')) {
        return ok({
          games: [
            { name: 'Medieval Madness', available: true, daysUntilAvailable: 0 },
            { name: 'Recently Played', available: false, daysUntilAvailable: 12 },
          ],
        });
      }
      if (url.includes('/pick-disposition/')) return ok({ disposition: null });
      if (url.includes('/queue/')) return ok({ queue: [] });
      return ok({});
    }
    return ok(onWrite ? onWrite(url, init!) : {});
  });
}

function renderPanel() {
  return render(
    <ToastProvider>
      <AdminPickOnBehalf roomId={ROOM} tournaments={[{ id: TOURNAMENT, name: 'Weekly Grind' }]} />
    </ToastProvider>,
  );
}

describe('AdminPickOnBehalf', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names a member with no name as "A player", never their id (D29)', async () => {
    vi.stubGlobal('fetch', makeFetchMock(undefined, null));

    renderPanel();

    await waitFor(() => expect(screen.getByText('A player')).toBeInTheDocument());
    expect(screen.queryByText(PLAYER)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('A player'));
    await waitFor(() => expect(screen.getByText('Medieval Madness')).toBeInTheDocument());
    expect(screen.queryByText(PLAYER)).not.toBeInTheDocument();
  });

  it('posts { forUserId, gameName } to the room+tournament scoped admin queue endpoint', async () => {
    const fetchMock = makeFetchMock(() => ({
      game: { id: 'g-1', name: 'Medieval Madness' },
      tournament: { id: TOURNAMENT, name: 'Weekly Grind' },
      queue: [{ id: 'g-1', name: 'Medieval Madness', queue_order: 1, tournament_id: TOURNAMENT }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    // Pick the player first — the queue controls only exist for a chosen player.
    await waitFor(() => expect(screen.getByText('AbsentAl')).toBeInTheDocument());
    fireEvent.click(screen.getByText('AbsentAl'));

    await waitFor(() => expect(screen.getByText('Medieval Madness')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Medieval Madness'));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(
        c => ((c[1] as RequestInit)?.method ?? '').toUpperCase() === 'POST',
      );
      expect(post).toBeDefined();
      expect(String(post![0])).toBe(`/api/rooms/${ROOM}/admin/tournaments/${TOURNAMENT}/queue`);
      expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({
        forUserId: PLAYER,
        gameName: 'Medieval Madness',
      });
    });
  });

  it('renders the queue the server returned', async () => {
    vi.stubGlobal('fetch', makeFetchMock(() => ({
      game: { id: 'g-1', name: 'Medieval Madness' },
      tournament: { id: TOURNAMENT, name: 'Weekly Grind' },
      queue: [
        { id: 'g-1', name: 'Medieval Madness', queue_order: 1, tournament_id: TOURNAMENT },
        { id: 'g-2', name: 'Server Added Table', queue_order: 2, tournament_id: TOURNAMENT },
      ],
    })));

    renderPanel();
    await waitFor(() => expect(screen.getByText('AbsentAl')).toBeInTheDocument());
    fireEvent.click(screen.getByText('AbsentAl'));
    await waitFor(() => expect(screen.getByText('Medieval Madness')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Medieval Madness'));

    // The second row came from the response only — proof the list is the
    // server's, not a local push of what was clicked.
    await waitFor(() => {
      const queue = screen.getByTestId('on-behalf-queue');
      expect(queue.textContent).toContain('Medieval Madness');
      expect(queue.textContent).toContain('Server Added Table');
    });
  });

  it('a game in cooldown: says how long, then queues it to wait or allows it once (A6)', async () => {
    const bodies: Record<string, unknown>[] = [];
    const held = { id: 'q-1', name: 'Recently Played', queue_order: 1, held: true, daysUntilAvailable: 12, exception: { state: 'none' } };
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return url.includes('/queue/') ? ok({ queue: [], exceptionsOn: true }) : makeFetchMock()(url, init);
      if (url.endsWith('/allow-once')) return ok({ started: false });
      const body = JSON.parse(String(init!.body));
      bodies.push(body);
      return body.onCooldown
        ? ok({ game: { name: 'Recently Played' }, tournament: { name: 'Weekly Grind' }, waiting: true, allowed: false, queue: [held] })
        : ok({ error: 'in cooldown', code: 'COOLDOWN', daysLeft: 12, canAllow: true }, 400);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();
    fireEvent.click(await screen.findByText('AbsentAl'));
    fireEvent.click(await screen.findByText('Recently Played'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('It can play again in 12 days');
    expect(within(dialog).getByRole('button', { name: 'Queue and allow once' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Queue and wait' }));

    expect(await screen.findByTestId('on-behalf-hold-chip-q-1')).toHaveTextContent('On hold: cooldown, 12d');
    expect(bodies.map(b => b.onCooldown)).toEqual([undefined, 'wait']);
    fireEvent.click(screen.getByRole('button', { name: 'Allow Recently Played once' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/admin/queued-picks/q-1/allow-once'), expect.anything()));
  });

  it('surfaces the server rejection instead of pretending the pick landed', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return makeFetchMock()(url, init);
      return Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'AbsentAl already has 30 games queued', code: 'QUEUE_FULL' }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();
    await waitFor(() => expect(screen.getByText('AbsentAl')).toBeInTheDocument());
    fireEvent.click(screen.getByText('AbsentAl'));
    await waitFor(() => expect(screen.getByText('Recently Played')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recently Played'));

    await waitFor(() => {
      expect(screen.getByText(/already has 30 games queued/)).toBeInTheDocument();
      expect(screen.queryByTestId('on-behalf-queue')).not.toBeInTheDocument();
    });
  });

  it('shows the cooldown label the availability payload carries', async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    renderPanel();
    await waitFor(() => expect(screen.getByText('AbsentAl')).toBeInTheDocument());
    fireEvent.click(screen.getByText('AbsentAl'));
    await waitFor(() => expect(screen.getByText('cooldown 12d')).toBeInTheDocument());
  });
});
