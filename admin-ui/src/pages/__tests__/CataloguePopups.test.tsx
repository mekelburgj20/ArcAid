import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import GlobalCatalogue from '../GlobalCatalogue';
import StyleCatalogue from '../StyleCatalogue';
import GameInfoModal from '../../components/GameInfoModal';
import GamePickerModal from '../../components/GamePickerModal';
import { Dialog } from '../../components/parts/Dialog';
import { ToastProvider } from '../../components/ToastProvider';
import { RoomContext, type RoomContextType } from '../../contexts/RoomContext';
import { answerConfirm, loadRealDialog } from '../../test/dialogTestUtils';

/** G23 - the catalogue and style pop-ups on the Arcaid dialog. */

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), upload: vi.fn() } }));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('react-easy-crop', () => ({ default: () => <div data-testid="cropper" /> }));

const ROOM = { roomId: 'r', roomSlug: 'room', roomName: 'Room' } as RoomContextType;
const show = (page: React.ReactNode, room: RoomContextType | null = null) => render(
  <MemoryRouter><ToastProvider><RoomContext.Provider value={room}>{page}</RoomContext.Provider></ToastProvider></MemoryRouter>);
const dialog = (name: string) => screen.findByRole('dialog', { name });
const press = (inside: HTMLElement, name: string | RegExp) => fireEvent.click(within(inside).getByRole('button', { name }));
const gone = (name: string) => waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull());
const escape = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Escape' });
/** GETs by the end of the path, query dropped; anything else is an empty list. */
const answers = (byPath: Record<string, unknown>) => apiMock.get.mockImplementation((path: string) => {
  const key = Object.keys(byPath).find(k => path.split('?')[0]!.endsWith(k));
  return Promise.resolve(key ? byPath[key] : []);
});

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  vi.resetAllMocks();
  for (const m of [apiMock.post, apiMock.put, apiMock.delete, apiMock.upload]) m.mockResolvedValue({});
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});

describe('Merge into', () => {
  const row = (id: string, name: string) => ({ id, name, manufacturer: 'Williams', year: 1988, type: 'pinball', status: 'approved', platforms: '[]', features: '[]' });
  const openConfirm = async () => {
    answers({
      '/admin/catalogue/games': { data: [row('a', 'Taxi'), row('b', 'Taxi (LE)')], total: 2, hasMore: false },
      '/admin/catalogue/counts': { total: 2, approved: 2, pending: 0, rejected: 0 },
      '/same-name': { games: [] },
      '/review': { items: [] },
    });
    show(<GlobalCatalogue />);
    fireEvent.click((await screen.findByText('Taxi')).closest('button')!);
    fireEvent.click(await screen.findByRole('button', { name: /Merge into…/ }));
    const box = await dialog('Merge into…');
    fireEvent.click(await within(box).findByRole('button', { name: /^Taxi \(LE\)/ }));
    return dialog('Confirm merge');
  };

  it('Escape and Cancel close the question only, and nothing is merged', async () => {
    let ask = await openConfirm();
    await waitFor(() => expect(within(ask).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    escape(ask);
    await gone('Confirm merge');
    const box = await dialog('Merge into…');
    fireEvent.click(within(box).getByRole('button', { name: /^Taxi \(LE\)/ }));
    ask = await dialog('Confirm merge');
    press(ask, 'Cancel');
    await gone('Confirm merge');
    expect(screen.getByRole('dialog', { name: 'Merge into…' })).toBeInTheDocument();
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it('merges once, cannot be closed while it runs, and says why it failed', async () => {
    const ask = await openConfirm();
    let fail!: (e: Error) => void;
    apiMock.post.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    press(ask, 'Merge');
    expect(within(ask).getByRole('button', { name: 'Merging…' })).toBeDisabled();
    escape(ask);
    press(ask, 'Close');
    expect(screen.getByRole('dialog', { name: 'Confirm merge' })).toBeInTheDocument();
    fail(new Error('Target is gone'));
    expect(await within(ask).findByRole('alert')).toHaveTextContent('Target is gone');
    expect(apiMock.post.mock.calls).toEqual([['/admin/catalogue/games/merge', { targetId: 'b', sourceId: 'a' }]]);
  });
});

describe('Upload Art Pack', () => {
  const QUESTION = 'Discard your changes?';
  const open = async () => {
    answers({ '/styles': { styles: [], total: 0 } });
    show(<StyleCatalogue />);
    fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    return dialog('Upload Art Pack');
  };

  it('closes at once untouched, and asks once something is typed', async () => {
    press(await open(), 'Cancel');
    await gone('Upload Art Pack');
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    const box = await dialog('Upload Art Pack');
    const name = within(box).getByLabelText('Style Name *');
    fireEvent.change(name, { target: { value: 'Taxi' } });
    escape(name);
    await answerConfirm(QUESTION, 'Cancel');
    await gone(QUESTION);
    expect(name).toHaveValue('Taxi');
    press(box, 'Cancel');
    await answerConfirm(QUESTION, 'Discard changes');
    await gone('Upload Art Pack');
    expect(apiMock.upload).not.toHaveBeenCalled();
  });

  it('Escape while cropping leaves the crop, not the form', async () => {
    const box = await open();
    fireEvent.change(within(box).getByLabelText('Style Name *'), { target: { value: 'Taxi' } });
    const files = box.querySelectorAll('input[type="file"]');
    fireEvent.change(files[1]!, { target: { files: [new File(['x'], 'logo.png', { type: 'image/png' })] } });
    expect(within(box).getByTestId('cropper')).toBeInTheDocument();
    escape(box);
    await waitFor(() => expect(within(box).queryByTestId('cropper')).toBeNull());
    expect(screen.queryByRole('dialog', { name: QUESTION })).toBeNull();
    expect(within(box).getByLabelText('Style Name *')).toHaveValue('Taxi');
  });
});

describe('Apply to Game', () => {
  const GAMES = { '/games-for-picker': { leaderboardGames: [{ gameId: 'g1', gameName: 'Taxi', tournamentName: 'Daily', gameStatus: 'ACTIVE' }], libraryGames: [{ gameName: 'Firepower' }] } };

  function Nested() {
    const [picking, setPicking] = useState(false);
    const [open, setOpen] = useState(true);
    return (
      <Dialog open={open} onOpenChange={setOpen} label="Style" title="Outer">
        <button type="button" onClick={() => setPicking(true)}>Pick</button>
        {picking && <GamePickerModal styleName="Neon" styleId="s1" onClose={() => setPicking(false)} onApplied={vi.fn()} />}
      </Dialog>
    );
  }

  it('works on top of an open dialog: Escape closes the top one only, and a pick applies', async () => {
    answers(GAMES);
    show(<Nested />, ROOM);
    press(await dialog('Outer'), 'Pick');
    let box = await dialog('Apply to Game');
    escape(within(box).getByLabelText('Filter games'));
    await gone('Apply to Game');
    expect(apiMock.put).not.toHaveBeenCalled();

    press(await dialog('Outer'), 'Pick');
    box = await dialog('Apply to Game');
    fireEvent.click(await within(box).findByRole('button', { name: /^Taxi/ }));
    press(box, 'Apply');
    await gone('Apply to Game');
    expect(apiMock.put.mock.calls.map(c => c[0])).toEqual(['/rooms/r/admin/games/g1/style', '/rooms/r/game_library/Taxi/style']);
    expect(screen.getByRole('dialog', { name: 'Outer' })).toBeInTheDocument();
  });
});

describe('Game details', () => {
  it('shows the seed name while loading, then the game, and closes on Escape once', async () => {
    let load!: (g: unknown) => void;
    apiMock.get.mockReturnValue(new Promise(r => { load = r; }));
    const onClose = vi.fn();
    show(<GameInfoModal gameId="g1" seedName="Taxi" seedManufacturer="Williams" seedYear={1988} onClose={onClose} />);
    const box = await dialog('Taxi');
    expect(box).toHaveTextContent('Williams · 1988');
    load({ id: 'g1', name: 'Taxi', display_name: null, manufacturer: 'Williams', year: 1988, type: 'pinball', subtype: null, platforms: [], themes: ['Travel'], designers: [], table_authors: [], features: [], players: 4 });
    expect(await within(box).findByText('Travel')).toBeInTheDocument();
    escape(box);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
