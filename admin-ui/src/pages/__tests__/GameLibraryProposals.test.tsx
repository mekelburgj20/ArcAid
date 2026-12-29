import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { loadRealDialog } from '../../test/dialogTestUtils';

/**
 * C20.1: the room's Game Library with arcade games and the games the room sent.
 * The Add a game panel has its own tests (`AddGamePanel.test.tsx`); here, that
 * what it adds reaches the list, Activate and Pin.
 */

const { apiMock, toast } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  toast: vi.fn(),
}));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('../../components/Toast', () => ({ useToast: () => ({ toast }) }));

const { RoomContext } = await import('../../contexts/RoomContext');
const { default: GameLibrary } = await import('../GameLibrary');

const game = (id: string, name: string, type: string, platforms: string[]) => ({
  id, name, display_name: name, type, mode: type === 'pinball' ? 'pinball' : 'videogame', platforms: JSON.stringify(platforms),
});
const LIBRARY = [
  game('pac', 'Pac-Man', 'arcade', ['arcade']),
  game('smb', 'Super Mario Bros.', 'video_game', ['nes']),
  game('mm', 'Medieval Madness', 'pinball', ['vpx']),
];

beforeAll(async () => { await loadRealDialog(); });

let proposals: object[];
let library: object[];
let ratings: object;

beforeEach(() => {
  proposals = [];
  library = LIBRARY;
  ratings = { games: {}, userGames: {}, ratings: {}, userRatings: {} };
  toast.mockReset();
  apiMock.get.mockReset().mockImplementation((path: string) => {
    if (path.endsWith('/game_library')) return Promise.resolve(library);
    if (path.endsWith('/game_library/proposals')) return Promise.resolve({ proposals });
    if (path.includes('/game_library/add/search')) {
      const source = new URL(path, 'http://x').searchParams.get('source');
      return Promise.resolve({ groups: [{
        source, state: 'ok', message: null, games: [],
        results: source === 'arcade' ? [{ key: 'galaga', title: 'Galaga', type: 'arcade', maker: 'Namco', year: 1981, platforms: ['arcade'], image_url: null, match: null }] : [],
      }] });
    }
    if (path.endsWith('/tournaments')) return Promise.resolve([{ id: 't1', name: 'Weekly', is_active: 1 }]);
    if (path.endsWith('/ratings')) return Promise.resolve(ratings);
    return Promise.resolve([]);
  });
  apiMock.post.mockReset().mockResolvedValue({ exact: null, possible: [] });
});

async function open() {
  render(
    <MemoryRouter>
      <RoomContext.Provider value={{ roomId: 'r1', roomSlug: 'alpha', roomName: 'Alpha' }}>
        <GameLibrary />
      </RoomContext.Provider>
    </MemoryRouter>,
  );
  await screen.findByText('Pac-Man');
}

describe('Game Library list', () => {
  it('shows an arcade game under Video Games with its own type, and hides it from Pinball', async () => {
    await open();
    const row = screen.getByText('Pac-Man').closest('li')!;
    expect(within(row).getAllByText('Arcade').length).toBe(2); // type and platform
    fireEvent.click(screen.getByLabelText('Pinball'));
    expect(screen.queryByText('Medieval Madness')).toBeNull();
    expect(screen.getByText('Pac-Man')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Pinball'));
    fireEvent.click(screen.getByLabelText('Video Games'));
    expect(screen.queryByText('Pac-Man')).toBeNull();
    expect(screen.getByText('Medieval Madness')).toBeTruthy();
  });
});

describe('ratings (C23.4.2)', () => {
  it('two games of one name each show and take their own', async () => {
    const domino = (id: string, manufacturer: string, year: number) => ({ ...game(id, 'Domino', 'pinball', ['vpx']), manufacturer, year });
    library = [...LIBRARY, domino('dg', 'Gottlieb', 1968), domino('dw', 'Williams', 1952)];
    ratings = { games: { dg: { avg_rating: 4.5, rating_count: 2 } }, userGames: { dg: 4 }, ratings: {}, userRatings: {} };
    apiMock.post.mockResolvedValue({ avg_rating: 3, rating_count: 1, user_rating: 3 });
    await open();
    const [williams, gottlieb] = screen.getAllByText('Domino').map(n => n.closest('li')!); // by year
    expect(gottlieb.querySelector('a[href="/games/dg#ratings"]')).toHaveTextContent('4.5');
    expect(williams.querySelector('a[href*="#ratings"]')).toBeNull();

    fireEvent.click(within(williams).getByRole('button', { name: 'Rate 3 stars' }));
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/global/games/dw/rating', { rating: 3 }));
    await waitFor(() => expect(williams.querySelector('a[href="/games/dw#ratings"]')).toHaveTextContent('3'));
    expect(gottlieb.querySelector('a[href="/games/dg#ratings"]')).toHaveTextContent('4.5');
  });
});

describe('Add Game', () => {
  it('adds a game, finds it in the list, and activates and pins that very game', async () => {
    const added = { id: 'gal', name: 'Galaga', manufacturer: 'Namco', year: 1981, type: 'arcade', platforms: ['arcade'], status: 'approved', in_review: false, image_url: 'https://x/i.png', local_image_path: null, wheel_image_path: null };
    apiMock.post.mockResolvedValue({ outcome: 'added', game: added, picture: null });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Add Game' }));
    fireEvent.change(screen.getByLabelText('Game title'), { target: { value: 'galaga' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Add Galaga/ }));
    expect(await screen.findByText('Galaga is ready to use')).toBeTruthy();
    expect(apiMock.get.mock.calls.filter(c => c[0] === '/rooms/r1/game_library')).toHaveLength(2);
    expect(screen.getByDisplayValue('Galaga')).toBeTruthy(); // the list's own search

    fireEvent.click(screen.getByRole('button', { name: 'Activate in a tournament' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Weekly' }));
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/rooms/r1/tournaments/t1/activate-game', { gameName: 'Galaga', globalGameId: 'gal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pin without a tournament' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/rooms/r1/games/pin', { gameName: 'Galaga', globalGameId: 'gal', createOnIScored: true }));
  });
});

describe('Bulk untag', () => {
  it('cancel removes nothing; Untag asks once and cannot be closed while it runs', async () => {
    library = LIBRARY.map(g => ({ ...g, room_tags: ['WMS'] }));
    await open();
    fireEvent.click(within(screen.getByText('Pac-Man').closest('li')!).getByRole('checkbox'));
    const openUntag = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Untag…' }));
      return screen.findByRole('dialog', { name: 'Bulk Untag' });
    };
    let dialog = await openUntag();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.post).not.toHaveBeenCalled();

    let done!: (v: object) => void;
    apiMock.post.mockReturnValue(new Promise(r => { done = r; }));
    dialog = await openUntag();
    fireEvent.change(within(dialog).getByLabelText('Tag'), { target: { value: 'WMS' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Untag 1' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Applying…' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('dialog', { name: 'Bulk Untag' })).toBeInTheDocument();
    done({ removed: 1 });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.post.mock.calls).toEqual([['/rooms/r1/games/bulk-untag', { globalGameIds: ['pac'], tag: 'WMS' }]]);
  });
});

describe('Games this room sent', () => {
  it('shows unchecked, waiting and turned-down games with their state', async () => {
    proposals = [
      { id: 'c', name: 'Office Classic', type: 'arcade', platforms: ['arcade'], status: 'review', submitted_at: null, manufacturer: null, year: null },
      { id: 'a', name: 'Robotron: 2084', type: 'arcade', platforms: ['arcade'], status: 'pending', submitted_at: null, manufacturer: 'Williams', year: 1982 },
      { id: 'b', name: 'Test Game', type: 'pinball', platforms: [], status: 'rejected', submitted_at: null, manufacturer: null, year: null },
    ];
    await open();
    const rows = within(await screen.findByRole('list', { name: 'Games this room sent' })).getAllByRole('listitem');
    expect(rows.map(r => r.textContent)).toEqual([
      expect.stringMatching(/Office Classic.*Arcade.*Ready to use, not checked yet/),
      expect.stringMatching(/Robotron: 2084.*Arcade · Williams 1982Waiting for approval/),
      expect.stringMatching(/Test Game.*Pinball.*Turned down/),
    ]);
  });

  it('draws nothing for a room with no proposals', async () => {
    await open();
    expect(screen.queryByText('Games this room sent')).toBeNull();
  });
});

describe('CSV import', () => {
  const upload = (csv: string) => {
    const input = document.getElementById('csv-upload') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([csv], 'games.csv', { type: 'text/csv' })] } });
  };

  it('reads arcade from the mode column, and says why a row is refused', async () => {
    apiMock.post.mockResolvedValue({
      rows: [{ index: 0, input: { name: 'Galaga', type: 'arcade' }, candidates: { exact: null, possible: [] }, bucket: 'refused', suggestedDecision: null, error: 'Arcaid does not know the platform "ZX Spectrum".' }],
      summary: { auto_link: 0, auto_submit: 0, needs_review: 0, waiting: 0, refused: 1, total: 1 },
    });
    await open();
    upload('name,mode,platforms\nGalaga,Arcade,ZX Spectrum\nContra,Video Game,nes\nTaxi,,vpx\n');
    await waitFor(() => expect(apiMock.post).toHaveBeenCalled());
    expect(apiMock.post.mock.calls[0][1].games.map((g: { type: string }) => g.type)).toEqual(['arcade', 'video_game', 'pinball']);
    expect(await screen.findByText(/does not know the platform "ZX Spectrum"/)).toBeTruthy();
  });

  it('refuses a mode it does not know instead of filing the game as pinball', async () => {
    await open();
    upload('name,mode\nGalaga,console\n');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('console'), 'error'));
    expect(apiMock.post).not.toHaveBeenCalled();
  });
});

describe('bulk actions (G53)', () => {
  it.each([
    ['Activate…', 'Bulk Activate', 'Weekly', 'Activating...', '/tournaments/t1/activate-game'],
    ['Pin', 'Bulk Pin', 'Pin 2', 'Pinning...', '/games/pin'],
  ])('%s sends each game once and stays open until the summary', async (opener, title, action, busy, path) => {
    let finish!: () => void;
    const done = new Promise<object>(resolve => { finish = () => resolve({}); });
    apiMock.post.mockReturnValue(done);
    await open();
    for (const name of ['Pac-Man', 'Medieval Madness']) {
      fireEvent.click(within(screen.getByText(name).closest('li')!).getByRole('checkbox'));
    }
    const bar = screen.getByText('2 selected').parentElement!;
    fireEvent.click(within(bar).getByRole('button', { name: opener }));
    const box = await screen.findByRole('dialog', { name: title });
    fireEvent.click(within(box).getByRole('button', { name: action }));
    const running = await within(box).findByRole('button', { name: busy });
    fireEvent.click(running);
    fireEvent.click(within(box).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(box).getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(box);
    finish();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const sent = apiMock.post.mock.calls.filter(([url]) => String(url).endsWith(path));
    expect(sent.map(([, body]) => body.globalGameId).sort()).toEqual(['mm', 'pac']);
  });
});
