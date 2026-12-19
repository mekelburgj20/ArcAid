import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { vi } from 'vitest';
import Picks from '../Picks';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { ToastProvider } from '../../components/ToastProvider';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/**
 * A51.3 (Redesign B): the tournament rail is the page's ONE tournament switch.
 *
 * Before it, three choosers could disagree (the page selector, the Your Picks
 * tabs and the Pick dialog's own select), and a game could be queued for one
 * tournament from another's list. These lock the rail: it switches the header,
 * the list, the queue and `?t=` together; the page opens on your turn; one
 * tournament has no rail; a poll tournament offers no Pick; a guest gets the
 * login; the Pick window has no tournament select; and a reorder never carries
 * another tournament's ids (F3).
 */

const ROOM_ID = 'room-1';

function b64url(obj: object): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fakeJwt(payload: object): string {
  return `${b64url({ alg: 'none' })}.${b64url(payload)}.sig`;
}
function signIn(discordId = '123', username = 'Tester') {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', fakeJwt({ discordId, username, avatar: null, exp }));
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username, avatar: null }));
}

const game = (name: string, available = true) => ({
  name, available, daysUntilAvailable: available ? 0 : 5, lastPlayedDate: null, lastEndDate: null, lastStatus: null,
  winnerName: null, winnerScore: null, allTimeHigh: null, allTimeHighPlayer: null,
});

const AVAILABILITY: Record<string, object> = {
  't-1': { tournament: { id: 't-1', name: 'Daily Grind', type: 'DG', mode: 'pinball' }, eligibilityDays: 120, games: [game('Attack from Mars'), game('Medieval Madness'), game('Cyclone', false)] },
  't-2': { tournament: { id: 't-2', name: 'Weekly Grind', type: 'WG', mode: 'pinball' }, eligibilityDays: 7, games: [{ ...game('Fish Tales'), global_game_id: 'gg-fish' }] },
  't-3': { tournament: { id: 't-3', name: 'Poll Night', type: 'PN', mode: 'pinball' }, eligibilityDays: 30, games: [game('Twilight Zone')] },
  't-4': { tournament: { id: 't-4', name: 'Monthly Marathon', type: 'MM', mode: 'pinball' }, eligibilityDays: 30, games: [game('Scared Stiff')] },
  't-5': { tournament: { id: 't-5', name: 'Quiet League', type: 'QL', mode: 'pinball' }, eligibilityDays: 30, games: [game('Black Knight')] },
};

/** Paused rotations (`is_active = 0`: a pause, never "closed"). */
const PAUSED_WITH_QUEUE = { id: 't-4', name: 'Monthly Marathon', type: 'MM', mode: 'pinball', is_active: 0, max_active_games: 1, platform_rules: '{}' };
const PAUSED_EMPTY = { id: 't-5', name: 'Quiet League', type: 'QL', mode: 'pinball', is_active: 0, max_active_games: 1, platform_rules: '{}' };
const PAUSED_QUEUE = [
  { id: 'mm-1', game_name: 'MM First', tournament_id: 't-4', tournament_name: 'Monthly Marathon', queue_order: 1 },
  { id: 'mm-2', game_name: 'MM Second', tournament_id: 't-4', tournament_name: 'Monthly Marathon', queue_order: 2 },
];

const TOURNAMENTS = [
  { id: 't-1', name: 'Daily Grind', type: 'DG', mode: 'pinball', is_active: 1, max_active_games: 1, platform_rules: '{}' },
  { id: 't-2', name: 'Weekly Grind', type: 'WG', mode: 'pinball', is_active: 1, max_active_games: 1, platform_rules: '{}' },
];
const POLL_TOURNAMENT = { id: 't-3', name: 'Poll Night', type: 'PN', mode: 'pinball', is_active: 1, max_active_games: 1, platform_rules: '{}', poll_picks: 1 };

const statusTournaments = (list: Array<{ id: string; name: string; poll_picks?: number }>) => list.map(t => ({
  id: t.id, name: t.name, type: 'X', mode: 'pinball', max_active_games: 1, platform_rules: '{}',
  nextRotationAt: t.id === 't-1' ? '2026-09-01T22:00:00.000Z' : null, poll_picks: !!t.poll_picks,
  poll_status_line: t.poll_picks ? `${t.name} is picked by poll. Next up: Medieval Madness, from the week 5 poll.` : null,
}));

const QUEUED = [
  { id: 'dg-2', game_name: 'DG Second', tournament_id: 't-1', tournament_name: 'Daily Grind', queue_order: 1 },
  { id: 'dg-1', game_name: 'DG First', tournament_id: 't-1', tournament_name: 'Daily Grind', queue_order: 2 },
  { id: 'wg-1', game_name: 'WG Only', tournament_id: 't-2', tournament_name: 'Weekly Grind', queue_order: 1 },
];

const ALERTS = { pendingPickCount: 0, emptyQueue: [], ineligible: [], count: 0, urgent: false };

function stubFetch({ tournaments = TOURNAMENTS as object[], pendingPicks = [] as object[], queuedGames = QUEUED as object[] } = {}) {
  let queue = [...queuedGames];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const j = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/api/portal')) {
      return j({ id: ROOM_ID, roomId: ROOM_ID, slug: 'rail_room', name: 'RTX Pinball', pick_award_enabled: true });
    }
    if (url.includes('/pick-alerts')) return j(ALERTS);
    if (url.includes('/pick-status')) {
      // Like the server, /pick-status lists only running tournaments; queued
      // games come back whatever their tournament's state.
      const running = (tournaments as Array<{ is_active?: number }>).filter(t => t.is_active);
      return j({ pendingPicks, queuedGames: queue, tournaments: statusTournaments(running as never), queueMax: 30 });
    }
    const del = url.match(/\/queue\/([^/]+)$/);
    if (del && init?.method === 'DELETE') {
      queue = queue.filter(q => (q as { id: string }).id !== del[1]);
      return j({ success: true });
    }
    const avail = url.match(/game-availability\/(t-\d)/);
    if (avail) return j(AVAILABILITY[avail[1]!]);
    if (url.includes('/queue/reorder')) return j({ success: true });
    if (url.includes('/pick-game') && init?.method === 'POST') {
      queue = [{ id: 'wg-new', game_name: 'Fish Tales', tournament_id: 't-2', tournament_name: 'Weekly Grind', queue_order: 1 }, ...queue];
      return j({ status: 'queued', gameName: 'Fish Tales', tournamentName: 'Weekly Grind' });
    }
    if (url.includes('/pick-disposition')) return j({ disposition: null });
    if (url.includes('/tournaments')) return j(tournaments);
    return j([]);
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return fetchMock;
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.search}</div>;
}

function renderPicks(entry = '/rail_room/picks') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <ViewerAuthProvider>
          <Routes>
            <Route path="/:slug/picks" element={<><Picks /><LocationProbe /></>} />
          </Routes>
        </ViewerAuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

const headerName = () => screen.getByTestId('picks-tournament-name');

describe('Picks — the tournament rail', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('shows one card per tournament, marks the selected one, and names it in the header', async () => {
    signIn();
    stubFetch();
    renderPicks();

    const rail = await screen.findByTestId('picks-rail');
    const daily = within(rail).getByTestId('picks-rail-t-1');
    const weekly = within(rail).getByTestId('picks-rail-t-2');
    await waitFor(() => expect(daily).toHaveAttribute('aria-current', 'true'));
    expect(weekly).not.toHaveAttribute('aria-current');
    expect(headerName()).toHaveTextContent('Daily Grind');
    // Each card says its own state.
    expect(daily).toHaveTextContent('2 queued');
    expect(daily).toHaveTextContent('Next: DG Second');
    expect(weekly).toHaveTextContent('1 queued');
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('?t=daily_grind'));
  });

  it('switching the rail switches the header, the list, the queue and ?t= together', async () => {
    signIn();
    const fetchMock = stubFetch();
    renderPicks();

    await screen.findByText('DG Second');
    expect(screen.queryByText('WG Only')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('picks-rail-t-2'));

    await screen.findByText('WG Only');
    expect(screen.queryByText('DG Second')).not.toBeInTheDocument();
    expect(headerName()).toHaveTextContent('Weekly Grind');
    expect(screen.getByTestId('picks-rail-t-2')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('picks-rail-t-1')).not.toHaveAttribute('aria-current');
    expect(await screen.findAllByText('Fish Tales')).not.toHaveLength(0);
    expect(screen.queryByText('Attack from Mars')).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('?t=weekly_grind');
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/game-availability/t-2'))).toBe(true);
  });

  it('opens on the tournament ?t= names', async () => {
    signIn();
    stubFetch();
    renderPicks('/rail_room/picks?t=weekly_grind');

    await screen.findByText('WG Only');
    expect(headerName()).toHaveTextContent('Weekly Grind');
    expect(screen.getByTestId('picks-rail-t-2')).toHaveAttribute('aria-current', 'true');
  });

  it('with no ?t=, opens where it is the viewer\'s turn and shows the time left', async () => {
    signIn();
    const deadline = new Date(Date.now() + 38 * 60000 + 30000).toISOString();
    stubFetch({
      pendingPicks: [{
        pick_slot_id: 'p-1', tournament_id: 't-2', tournament_name: 'Weekly Grind', picker_type: 'winner',
        picker_designated_at: '2026-09-01T00:00:00.000Z', won_game_name: 'Space Shuttle', pick_deadline: deadline,
      }],
    });
    renderPicks();

    const banner = await screen.findByTestId('picks-your-turn');
    expect(headerName()).toHaveTextContent('Weekly Grind');
    expect(banner).toHaveTextContent('You won Space Shuttle.');
    expect(banner).toHaveTextContent('You have 38 minutes to choose');
    const card = screen.getByTestId('picks-rail-t-2');
    expect(card).toHaveTextContent('Your turn to pick');
    expect(card).toHaveTextContent('You won Space Shuttle · 38 minutes left');
    // Rail order stays the room's: Daily Grind is still first.
    const cards = within(screen.getByTestId('picks-rail')).getAllByRole('button');
    expect(cards[0]).toHaveTextContent('Daily Grind');
    // Pick reads "Pick and start" on your turn.
    expect((await screen.findAllByRole('button', { name: 'Pick and start Fish Tales' })).length).toBeGreaterThan(0);
  });

  it('says nothing about time when the server sends no deadline', async () => {
    signIn();
    stubFetch({
      pendingPicks: [{
        pick_slot_id: 'p-1', tournament_id: 't-1', tournament_name: 'Daily Grind', picker_type: 'winner',
        picker_designated_at: '2026-09-01T00:00:00.000Z', won_game_name: 'Space Shuttle',
      }],
    });
    renderPicks();

    const banner = await screen.findByTestId('picks-your-turn');
    expect(banner).not.toHaveTextContent(/left|You have/);
    expect(screen.getByTestId('picks-rail-t-1')).not.toHaveTextContent('left');
  });

  it('hides the rail when the room runs one tournament', async () => {
    signIn();
    stubFetch({ tournaments: [TOURNAMENTS[0]!] });
    renderPicks();

    await screen.findByText('DG Second');
    expect(headerName()).toHaveTextContent('Daily Grind');
    expect(screen.queryByTestId('picks-rail')).not.toBeInTheDocument();
  });

  it('offers no Pick in a poll tournament, and points at the Lobby instead', async () => {
    signIn();
    stubFetch({ tournaments: [...TOURNAMENTS, POLL_TOURNAMENT], queuedGames: [] });
    renderPicks('/rail_room/picks?t=poll_night');

    expect(await screen.findAllByText('Twilight Zone')).not.toHaveLength(0);
    expect(headerName()).toHaveTextContent('Poll Night');
    expect(screen.getByTestId('poll-picked-notice')).toHaveTextContent('Vote in the Lobby');
    expect(screen.getByTestId('poll-status-line')).toHaveTextContent('Poll Night is picked by poll. Next up: Medieval Madness, from the week 5 poll.');
    expect(screen.queryByTestId('picks-pick-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('picks-if-i-win')).not.toBeInTheDocument();
    expect(screen.getByTestId('picks-rail-t-3')).toHaveTextContent('Picked by poll');
    expect(screen.getByTestId('picks-rail-t-1')).toHaveTextContent('Nothing queued');

    // A rotation tournament still has Pick.
    fireEvent.click(screen.getByTestId('picks-rail-t-2'));
    expect((await screen.findAllByTestId('picks-pick-button')).length).toBeGreaterThan(0);
  });

  it('a guest sees the games and the login, with no Pick and no queue', async () => {
    const fetchMock = stubFetch({ tournaments: [...TOURNAMENTS, POLL_TOURNAMENT] });
    renderPicks();

    expect(await screen.findAllByText('Attack from Mars')).not.toHaveLength(0);
    const guest = screen.getByTestId('picks-guest');
    expect(guest).toHaveTextContent('Log in to pick games');
    expect(guest).not.toHaveTextContent(/spin/i);
    expect(screen.queryByTestId('picks-pick-button')).not.toBeInTheDocument();
    // The rail shows only what is public.
    expect(screen.getByTestId('picks-rail-t-1')).not.toHaveTextContent('queued');
    expect(screen.getByTestId('picks-rail-t-3')).toHaveTextContent('Picked by poll');
    // Guests can still spin.
    expect(screen.getByRole('button', { name: /Spin the Mystery Award/ })).toBeEnabled();
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/pick-status'))).toBe(false);
  });

  it('the Pick window has no tournament select and picks for the selected tournament', async () => {
    signIn();
    const fetchMock = stubFetch();
    renderPicks('/rail_room/picks?t=weekly_grind');

    const [pick] = await screen.findAllByRole('button', { name: 'Pick Fish Tales' });
    fireEvent.click(pick!);
    await waitForRealDialog();
    const dialog = screen.getByRole('dialog', { name: 'Pick a game' });
    expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent('Picking for Weekly Grind');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Queue game' }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(c => String(c[0]).includes('/pick-game'));
      expect(post).toBeDefined();
      const body = JSON.parse(String((post![1] as RequestInit).body));
      expect(body.tournamentId).toBe('t-2');
      // A51.2: the pick names its catalogue game, not only its name.
      expect(body).toMatchObject({ gameName: 'Fish Tales', globalGameId: 'gg-fish' });
    });
    expect(await screen.findByTestId('picks-confirmation')).toHaveTextContent('Queued #1 for Weekly Grind: Fish Tales.');
  });
});

describe('Picks — My queue reorder scoping (F3)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('a reorder PUT never includes another tournament\'s ids', async () => {
    signIn();
    const fetchMock = stubFetch();
    renderPicks();

    // Daily Grind: DG Second (1), DG First (2). Move DG First up: only t-1's ids.
    fireEvent.click(await screen.findByRole('button', { name: 'Move DG First up' }));

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(c => String(c[0]).includes('/queue/reorder'));
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as RequestInit).body));
      expect(body.gameIds).toEqual(['dg-1', 'dg-2']);
      expect(body.gameIds).not.toContain('wg-1');
    });
  });

  it('labels every queue control for a screen reader', async () => {
    signIn();
    stubFetch();
    renderPicks();

    await screen.findByText('DG First');
    expect(screen.getByRole('button', { name: 'Move DG First to the top' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move DG Second up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove DG First from the queue' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drag to reorder DG First' })).toBeInTheDocument();
  });
});

describe('Picks — a paused tournament you have games queued in', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  const PAUSED_SETUP = {
    tournaments: [PAUSED_WITH_QUEUE, ...TOURNAMENTS, PAUSED_EMPTY] as object[],
    queuedGames: [...QUEUED, ...PAUSED_QUEUE] as object[],
  };

  it('stays on the rail, marked Paused; one with nothing queued stays off; the page does not open on it', async () => {
    signIn();
    stubFetch(PAUSED_SETUP);
    renderPicks();

    const card = await screen.findByTestId('picks-rail-t-4');
    expect(card).toHaveTextContent('Paused');
    expect(card).toHaveTextContent('2 queued');
    expect(screen.queryByTestId('picks-rail-t-5')).not.toBeInTheDocument();
    // First on the rail, but the page opens on a running tournament.
    await waitFor(() => expect(headerName()).toHaveTextContent('Daily Grind'));
    expect(screen.getByTestId('picks-rail-t-1')).not.toHaveTextContent('Paused');
  });

  it('shows its list and its queue, offers no Pick, and lets you reorder and remove', async () => {
    signIn();
    const fetchMock = stubFetch(PAUSED_SETUP);
    renderPicks('/rail_room/picks?t=monthly_marathon');

    await screen.findByText('MM Second');
    expect(headerName()).toHaveTextContent('Monthly Marathon');
    expect(screen.getByTestId('picks-paused')).toHaveTextContent('This tournament is paused');
    expect(screen.getByTestId('picks-rail-t-4')).toHaveAttribute('aria-current', 'true');
    expect(await screen.findAllByText('Scared Stiff')).not.toHaveLength(0);
    expect(screen.queryByTestId('picks-pick-button')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Move MM Second to the top' }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(c => String(c[0]).includes('/queue/reorder'));
      expect(put).toBeDefined();
      expect(JSON.parse(String((put![1] as RequestInit).body)).gameIds).toEqual(['mm-2', 'mm-1']);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Remove MM First from the queue' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(c => String(c[0]).endsWith('/queue/mm-1') && (c[1] as RequestInit)?.method === 'DELETE')).toBe(true));
    await waitFor(() => expect(screen.queryByText('MM First')).not.toBeInTheDocument());

    // Emptying it does not pull the page out from under you.
    fireEvent.click(screen.getByRole('button', { name: 'Remove MM Second from the queue' }));
    await screen.findByTestId('picks-queue-empty');
    expect(headerName()).toHaveTextContent('Monthly Marathon');
    expect(screen.getByTestId('picks-rail-t-4')).toHaveTextContent('Paused');
  });
});
