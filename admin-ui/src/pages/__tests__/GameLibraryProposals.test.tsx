import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * C20.1: the room's Game Library with arcade games, the Add Game form (type,
 * platform picker) and the room's own proposals.
 */

const { apiMock, toast } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  toast: vi.fn(),
}));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('../../components/Toast', () => ({ useToast: () => ({ toast }) }));
vi.mock('../../components/RAGameSearch', () => ({ default: () => <div data-testid="ra-search" /> }));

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

let proposals: object[];
let suggestions: object[];

beforeEach(() => {
  proposals = [];
  suggestions = [];
  toast.mockReset();
  apiMock.get.mockReset().mockImplementation((path: string) => {
    if (path.endsWith('/game_library')) return Promise.resolve(LIBRARY);
    if (path.endsWith('/game_library/proposals')) return Promise.resolve({ proposals });
    if (path.includes('/game_library/search')) return Promise.resolve(suggestions);
    if (path.endsWith('/ratings')) return Promise.resolve({ ratings: {}, userRatings: {} });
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

async function openForm() {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Add Game' }));
}

describe('Game Library list', () => {
  it('shows an arcade game under Video Games with its own type, and hides it from Pinball', async () => {
    await open();
    const row = screen.getByText('Pac-Man').closest('tr')!;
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

describe('Add Game', () => {
  it('proposes an arcade game with platforms picked from the known list', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Game name'), { target: { value: ' Galaga ' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'arcade' } });
    expect(screen.getByTestId('ra-search')).toBeTruthy();
    // Arcade is chosen for an arcade game; more can be added, and any removed.
    const picker = screen.getByLabelText(/Platforms/);
    fireEvent.change(picker, { target: { value: 'nes' } });
    fireEvent.change(picker, { target: { value: 'snes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove SNES' }));
    expect(within(picker).queryByRole('option', { name: 'Arcade' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Check catalogue' }));
    const body = { name: 'Galaga', type: 'arcade', platforms: ['arcade', 'nes'] };
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/rooms/r1/game_library/proposals', body));

    proposals = [{ id: 'g', name: 'Galaga', type: 'arcade', platforms: ['arcade'], status: 'pending', submitted_at: '2026-12-01T10:00:00.000Z', manufacturer: null, year: null }];
    fireEvent.click(await screen.findByRole('button', { name: 'Submit to global catalogue' }));
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith('/rooms/r1/game_library/submit_to_global', body));
    // The room's list reads again and shows it.
    const list = await screen.findByRole('list', { name: 'Games this room proposed' });
    expect(within(list).getByText('Galaga')).toBeTruthy();
    expect(within(list).getByText('Waiting for approval')).toBeTruthy();
  });

  it('takes the chosen Arcade platform back when the type changes again', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'arcade' } });
    expect(screen.getByRole('button', { name: 'Remove Arcade' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'pinball' } });
    expect(screen.queryByRole('button', { name: 'Remove Arcade' })).toBeNull();
  });

  it('says a match is waiting for approval, not in the catalogue', async () => {
    apiMock.post.mockResolvedValue({ exact: { id: 'g', name: 'Galaga', type: 'arcade', status: 'pending', from_this_room: true }, possible: [] });
    await openForm();
    fireEvent.change(screen.getByLabelText('Game name'), { target: { value: 'Galaga' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check catalogue' }));
    expect(await screen.findByText(/is waiting for approval. This room proposed it/)).toBeTruthy();
    expect(screen.queryByText(/already in the catalogue/i)).toBeNull();
    expect(screen.queryByText(/pin or activate it/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit to global catalogue' })).toBeNull();
  });

  // The note used to appear only when a press elsewhere closed the list, which
  // pushed the button being pressed out from under the pointer.
  it('keeps the "Similar game found" note in place while the list of matches opens and closes', async () => {
    suggestions = [{ name: 'Galaga Pinball', mode: 'pinball', platforms: '["vpx"]' }];
    await openForm();
    fireEvent.change(screen.getByLabelText('Game name'), { target: { value: 'Galaga' } });
    const match = await screen.findByRole('button', { name: /Galaga Pinball/ });
    expect(screen.getByText(/Similar game found: Galaga Pinball/)).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Check catalogue' }));
    expect(match.isConnected).toBe(false);
    expect(screen.getByText(/Similar game found: Galaga Pinball/)).toBeTruthy();
  });
});

describe('Games this room proposed', () => {
  it('shows waiting and turned-down games with their state, and nothing for a room with none', async () => {
    proposals = [
      { id: 'a', name: 'Robotron: 2084', type: 'arcade', platforms: ['arcade'], status: 'pending', submitted_at: null, manufacturer: 'Williams', year: 1982 },
      { id: 'b', name: 'Test Game', type: 'pinball', platforms: [], status: 'rejected', submitted_at: null, manufacturer: null, year: null },
    ];
    await open();
    const rows = within(await screen.findByRole('list', { name: 'Games this room proposed' })).getAllByRole('listitem');
    expect(rows.map(r => r.textContent)).toEqual([
      expect.stringMatching(/Robotron: 2084.*Arcade · Williams 1982Waiting for approval/),
      expect.stringMatching(/Test Game.*Pinball.*Turned down/),
    ]);
  });

  it('draws nothing for a room with no proposals', async () => {
    await open();
    expect(screen.queryByText('Games this room proposed')).toBeNull();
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
