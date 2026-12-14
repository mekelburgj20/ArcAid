import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

/** C20.2.1: the room admin's one Add a game flow. */

const { apiMock, ApiError } = vi.hoisted(() => {
  class ApiError extends Error {
    status: number;
    body: Record<string, unknown>;
    constructor(message: string, status: number, body: Record<string, unknown>) { super(message); this.status = status; this.body = body; }
  }
  return { apiMock: { get: vi.fn(), post: vi.fn(), upload: vi.fn() }, ApiError };
});
vi.mock('../../../lib/api', () => ({ api: apiMock, ApiError }));

const { default: AddGamePanel } = await import('../AddGamePanel');

const card = (id: string, name: string, type: string, over: object = {}) => ({
  id, name, manufacturer: null, year: null, type, platforms: [], status: 'approved', in_review: false,
  image_url: null, local_image_path: null, wheel_image_path: null, ...over,
});
const result = (key: string, title: string, over: object = {}) => ({
  key, title, type: 'arcade', maker: null, year: null, platforms: ['arcade'], image_url: null, match: null, ...over,
});
const group = (source: string, over: object = {}) => ({ source, state: 'ok', message: null, games: [], results: [], ...over });

let answers: Record<string, object | Promise<never> | Error>;
const props = { onReady: vi.fn(), onSent: vi.fn(), onActivate: vi.fn(), onPin: vi.fn(), onStartOver: vi.fn(), onClose: vi.fn() };

beforeEach(() => {
  answers = {};
  Object.values(props).forEach(f => f.mockReset());
  apiMock.get.mockReset().mockImplementation((path: string) => {
    const source = new URL(path, 'http://x').searchParams.get('source')!;
    const a = answers[source] ?? group(source);
    if (a instanceof Error) return Promise.reject(a);
    return a instanceof Promise ? a : Promise.resolve({ groups: [a] });
  });
  apiMock.post.mockReset();
  apiMock.upload.mockReset();
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});

const draw = () => render(<AddGamePanel roomId="r1" {...props} />);
const search = (title: string) => {
  fireEvent.change(screen.getByLabelText('Game title'), { target: { value: title } });
  fireEvent.submit(screen.getByRole('search'));
};
const list = (source: string) => within(screen.getByTestId(`add-game-${source}`));

describe('the search', () => {
  it('asks the four places in four requests, once the admin searches', async () => {
    draw();
    expect(document.activeElement).toBe(screen.getByLabelText('Game title'));
    fireEvent.change(screen.getByLabelText('Game title'), { target: { value: 'Pac-Man & Co' } });
    expect(apiMock.get).not.toHaveBeenCalled();
    search('Pac-Man & Co');
    expect(apiMock.get.mock.calls.map(c => c[0])).toEqual(['catalogue', 'arcade', 'ra', 'igdb']
      .map(s => `/rooms/r1/game_library/add/search?q=Pac-Man%20%26%20Co&source=${s}`));
    expect(await list('arcade').findByText('No arcade game has this name.')).toBeTruthy();
  });

  it('shows each place by itself: one waits, one failed, one is off, one answers', async () => {
    answers = {
      catalogue: new Promise<never>(() => { /* still asking */ }),
      ra: new Error('Too many searches. Please slow down.'),
      igdb: group('igdb', { state: 'off', message: 'IGDB is not set up on this server.' }),
      arcade: group('arcade', { results: [result('puckman', 'Pac-Man', { maker: 'Namco', year: 1980, known_as: 'Puck Man' })] }),
    };
    draw();
    search('pac-man');
    expect(await list('arcade').findByText('Pac-Man')).toBeTruthy();
    expect(list('arcade').getByText('Arcade · Namco 1980')).toBeTruthy();
    expect(list('arcade').getByText('Also known as Puck Man.')).toBeTruthy();
    expect(list('catalogue').getByRole('status')).toBeTruthy();
    expect(list('ra').getByText(/Too many searches/)).toBeTruthy();
    expect(list('igdb').getByText('IGDB is not set up on this server.')).toBeTruthy();
  });

  it('shows two games of one name with their type, maker and year, and no button for waiting pinball', async () => {
    answers.catalogue = group('catalogue', { games: [
      card('a', 'Galaga', 'arcade', { manufacturer: 'Namco', year: 1981 }),
      card('p', 'Galaga', 'pinball', { manufacturer: 'Zen Studios', status: 'pending' }),
    ] });
    draw();
    search('galaga');
    await list('catalogue').findAllByText('Galaga');
    const rows = list('catalogue').getAllByTestId('add-game-row');
    expect(rows[0]).toHaveTextContent('Arcade · Namco 1981');
    expect(within(rows[0]!).getByRole('button', { name: /Use Galaga/ })).toBeTruthy();
    expect(rows[1]).toHaveTextContent('Pinball · Zen Studios');
    expect(rows[1]).toHaveTextContent('Waiting for approval');
    expect(within(rows[1]!).queryByRole('button')).toBeNull();
  });

  it('shows four rows of a list, then the rest', async () => {
    answers.arcade = group('arcade', { results: [1, 2, 3, 4, 5, 6].map(n => result(`g${n}`, `Game ${n}`)) });
    draw();
    search('game');
    fireEvent.click(await list('arcade').findByRole('button', { name: 'Show 2 more' }));
    expect(list('arcade').getAllByTestId('add-game-row')).toHaveLength(6);
  });

  it('a result Arcaid has for certain offers that game only; a doubtful one offers both', async () => {
    answers.ra = group('ra', { results: [
      result('1', 'Galaga', { match: { sure: true, game: card('a', 'Galaga', 'arcade') } }),
      result('2', 'Joust', { match: { sure: false, game: card('j', 'Joust', 'arcade', { year: 1982 }) } }),
    ] });
    draw();
    search('x');
    const rows = await list('ra').findAllByTestId('add-game-row');
    expect(within(rows[0]!).getAllByRole('button').map(b => b.textContent)).toEqual(['Use it']);
    expect(within(rows[1]!).getAllByRole('button').map(b => b.textContent)).toEqual(['Use that one', 'Add']);
    expect(rows[1]).toHaveTextContent('already has a game with this name: Joust, Arcade · 1982');
    fireEvent.click(within(rows[0]!).getByRole('button'));
    // Usable already: nothing is written.
    expect(apiMock.post).not.toHaveBeenCalled();
    expect(props.onReady).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });
});

describe('a pick', () => {
  it('adds the arcade game with RetroAchievements\' picture, and says what comes next', async () => {
    answers.arcade = group('arcade', { results: [result('galaga', 'Galaga', { ra_picture: { key: '11332', image_url: 'https://x/1.png' } })] });
    const game = card('gal', 'Galaga', 'arcade', { image_url: 'https://x/1.png' });
    apiMock.post.mockResolvedValue({ outcome: 'added', game, picture: 'used' });
    draw();
    search('galaga');
    fireEvent.click(await screen.findByRole('button', { name: /^Add Galaga/ }));
    const heading = await screen.findByText('Galaga is ready to use');
    await waitFor(() => expect(heading).toHaveFocus());
    expect(apiMock.post).toHaveBeenCalledWith('/rooms/r1/game_library/add', { source: 'arcade', key: 'galaga', title: 'Galaga', raPictureKey: '11332' });
    expect(screen.queryByText(/has no pictures/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Activate in a tournament' }));
    expect(props.onActivate).toHaveBeenCalledWith(game);
    fireEvent.click(screen.getByRole('button', { name: 'Pin without a tournament' }));
    expect(props.onPin).toHaveBeenCalledWith(game);
    fireEvent.click(screen.getByRole('button', { name: 'Add another game' }));
    expect(screen.getByLabelText('Game title')).toHaveValue('');
  });

  it('offers a picture when there is none, and sends it', async () => {
    answers.arcade = group('arcade', { results: [result('joust', 'Joust')] });
    apiMock.post.mockResolvedValue({ outcome: 'added', game: card('j', 'Joust', 'arcade'), picture: null });
    apiMock.upload.mockResolvedValue({ outcome: 'existing', game: card('j', 'Joust', 'arcade', { local_image_path: 'data/catalogue-images/manual/a.png' }), picture: 'used' });
    draw();
    search('joust');
    fireEvent.click(await screen.findByRole('button', { name: /^Add Joust/ }));
    const file = new File(['x'], 'joust.png', { type: 'image/png' });
    fireEvent.change(await screen.findByLabelText(/Picture/), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the picture' }));
    expect(await screen.findByText('The picture was saved.')).toBeTruthy();
    const [path, body] = apiMock.upload.mock.calls[0] as [string, FormData];
    expect(path).toBe('/rooms/r1/game_library/add');
    expect([body.get('source'), body.get('key'), body.get('picture')]).toEqual(['arcade', 'joust', file]);
  });

  it('keeps the results and says why when it fails', async () => {
    answers.igdb = group('igdb', { results: [result('912', "Tony Hawk's Pro Skater 2", { type: 'video_game' })] });
    apiMock.post.mockRejectedValue(new Error('IGDB did not answer. Try again in a moment.'));
    draw();
    search('tony hawk');
    fireEvent.click(await screen.findByRole('button', { name: /^Add Tony Hawk/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('IGDB did not answer');
    expect(screen.getByRole('button', { name: /^Add Tony Hawk/ })).not.toBeDisabled();
  });
});

describe('by hand', () => {
  const open = (name = 'Office Classic') => {
    draw();
    fireEvent.change(screen.getByLabelText('Game title'), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Add it by hand' }));
  };
  const type = (value: string) => fireEvent.change(screen.getByLabelText('Type'), { target: { value } });

  it('carries the typed title over, and says what is missing beside each field', async () => {
    open('');
    fireEvent.click(screen.getByRole('button', { name: 'Add to the library' }));
    expect(screen.getByText('Type the name of the game.')).toBeTruthy();
    expect(screen.getByText('Say what kind of game it is.')).toBeTruthy();
    type('video_game');
    fireEvent.change(screen.getByLabelText(/Year/), { target: { value: '81' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to the library' }));
    expect(screen.getByText(/Four digits/)).toBeTruthy();
    expect(screen.getByText(/Pick at least one platform/)).toBeTruthy();
    expect(apiMock.upload).not.toHaveBeenCalled();
  });

  it('adds an arcade game and says it is checked later', async () => {
    apiMock.upload.mockResolvedValue({ outcome: 'added', game: card('o', 'Office Classic', 'arcade', { in_review: true }), picture: null });
    open();
    expect(screen.getByLabelText('Name')).toHaveValue('Office Classic');
    type('arcade');
    fireEvent.change(screen.getByLabelText(/Platforms/), { target: { value: 'nes' } });
    fireEvent.change(screen.getByLabelText(/Maker/), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to the library' }));
    expect(await screen.findByText('Office Classic is ready to use')).toBeTruthy();
    expect(screen.getByText(/An Arcaid admin looks at it later/)).toBeTruthy();
    const body = apiMock.upload.mock.calls[0]![1] as FormData;
    expect(Object.fromEntries(body)).toEqual({ name: 'Office Classic', type: 'arcade', manufacturer: 'Acme', year: '', platforms: '["arcade","nes"]', confirmed: 'false' });
    expect(props.onSent).toHaveBeenCalled();
  });

  it('shows games of the same name first; using one adds nothing, the other button adds', async () => {
    apiMock.upload.mockRejectedValueOnce(new ApiError('Games with this name are already in Arcaid. Is yours one of them?', 409, {
      code: 'CONFIRM', matches: [{ id: 'p', name: 'Galaga', type: 'pinball', year: 2020, status: 'approved' }],
    })).mockResolvedValueOnce({ outcome: 'added', game: card('g', 'Galaga', 'arcade'), picture: null });
    open('Galaga');
    type('arcade');
    fireEvent.click(screen.getByRole('button', { name: 'Add to the library' }));
    const ask = await screen.findByRole('alert');
    expect(ask).toHaveTextContent('Is yours one of them?');
    expect(within(ask).getByRole('button', { name: 'Use Galaga (Pinball · 2020)' })).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'None of these, add mine' }));
    expect(await screen.findByText('Galaga is ready to use')).toBeTruthy();
    expect((apiMock.upload.mock.calls[1]![1] as FormData).get('confirmed')).toBe('true');
  });

  it('offers no way past a game that is there already', async () => {
    apiMock.upload.mockRejectedValue(new ApiError('This game is already in Arcaid.', 409, { code: 'MATCH', matches: [{ id: 'g', name: 'Galaga', type: 'arcade', status: 'approved' }] }));
    open('Galaga');
    type('arcade');
    fireEvent.click(screen.getByRole('button', { name: 'Add to the library' }));
    await screen.findByText('This game is already in Arcaid.');
    expect(screen.queryByRole('button', { name: /None of these/ })).toBeNull();
  });

  it('checks a pinball table and sends it for approval', async () => {
    apiMock.post.mockResolvedValueOnce({ exact: null, possible: [{ id: 'x', name: 'Taxi Driver', type: 'pinball', status: 'approved' }] }).mockResolvedValueOnce({ success: true });
    open('Taxi Deluxe');
    type('pinball');
    expect(screen.queryByLabelText(/Picture/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send for approval' }));
    fireEvent.click(await screen.findByRole('button', { name: 'None of these, send mine' }));
    const body = { name: 'Taxi Deluxe', type: 'pinball', platforms: [] };
    expect(await screen.findByText('Taxi Deluxe was sent for approval')).toBeTruthy();
    expect(apiMock.post.mock.calls).toEqual([
      ['/rooms/r1/game_library/proposals', body], ['/rooms/r1/game_library/submit_to_global', body],
    ]);
    expect(props.onSent).toHaveBeenCalled();
    expect(props.onReady).not.toHaveBeenCalled();
  });

  it('says a table is waiting for approval and sends nothing', async () => {
    apiMock.post.mockResolvedValue({ exact: { id: 'g', name: 'Taxi', type: 'pinball', status: 'pending', from_this_room: true }, possible: [] });
    open('Taxi');
    type('pinball');
    fireEvent.click(screen.getByRole('button', { name: 'Send for approval' }));
    expect(await screen.findByText(/waiting for approval. This room sent it/)).toBeTruthy();
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /^Use/ })).toBeNull();
  });
});
