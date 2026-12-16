import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import ShareIntake from '../ShareIntake';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { loadRealDialog } from '../../test/dialogTestUtils';
import * as photoNormalize from '../../lib/photoNormalize';
import * as sharePhoto from '../../lib/sharePhoto';
import { CLIPBOARD_NO_IMAGE, CLIPBOARD_REFUSED } from '../../lib/pastePhoto';
import { PHOTO_UNSUPPORTED } from '../../lib/preparePhoto';

/** B19 - `/share`: the photo, the login, the place and table, then the usual sheet with the photo in it. */

const jpeg = (name = 'score.jpg') => new File(['x'], name, { type: 'image/jpeg' });

function signIn() {
  const part = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${part({ alg: 'none' })}.${part({ discordId: '1', username: 'T', exp })}.s`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: '1', username: 'T', avatar: null }));
}

const MINE = [
  { roomId: 'r-last', name: 'Last Room', slug: 'last' },
  { roomId: 'r-old', name: 'Old Room', slug: 'old' },
];
const LISTED = [
  { id: 'r-last', name: 'Last Room', slug: 'last', is_public: true, join_policy: 'open' },
  { id: 'r-new', name: 'New Room', slug: 'new', is_public: true, join_policy: 'open' },
  { id: 'r-closed', name: 'Members Only', slug: 'members', is_public: true, join_policy: 'approval' },
];
const table = (over: object) => ({
  gameId: 'g1', gameName: 'Bad Cats', displayName: null, tournamentName: 'Weekly', tournamentId: 't',
  globalGameId: 'gg1', imageUrl: null, takesTyped: true, reason: null, ...over,
});
const TABLES = {
  requirePhoto: false, blocked: null,
  tables: [
    table({ gameId: 'g0', gameName: 'Viper', globalGameId: 'gg0', tournamentName: 'Five Shots', takesTyped: false, reason: 'Witness only here.' }),
    table({}),
    table({ gameId: 'g2', gameName: 'Attack from Mars', globalGameId: 'gg2' }),
  ],
};
const CATALOGUE = [
  { id: 'gg1', name: 'Bad Cats', manufacturer: 'Williams', year: 1989 },
  { id: 'gg9', name: 'Bad Girls', manufacturer: 'Premier', year: 1988 },
];

let answers: Record<string, unknown>;
let fetchMock: ReturnType<typeof vi.fn>;
let path = '';
function Where() { const l = useLocation(); const at = l.pathname + l.search; useEffect(() => { path = at; }); return null; }

function open(at = '/share') {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Where />
      <Routes>
        <Route path="/share" element={<ViewerAuthProvider><ShareIntake /></ViewerAuthProvider>} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
    </MemoryRouter>,
  );
}
const choose = (file: File) => fireEvent.change(screen.getByLabelText('Choose a photo', { selector: 'input' }), { target: { files: [file] } });
const preview = () => screen.findByAltText('The score photo to submit');
const asked = (start: string) => fetchMock.mock.calls.filter(c => String(c[0]).startsWith(start)).length;

beforeAll(() => loadRealDialog());
beforeEach(() => {
  localStorage.clear();
  answers = {
    '/api/me/rooms': MINE, '/api/rooms': LISTED,
    '/api/rooms/r-last/submit-targets': TABLES,
    '/api/rooms/r-new/submit-targets': { requirePhoto: false, blocked: null, tables: [] },
    '/api/global/games': { data: CATALOGUE },
    '/api/submit/platforms': { platforms: ['real'], submittable: ['real'], features: [] },
  };
  fetchMock = vi.fn(async (input: string) => {
    const url = String(input).split('?')[0]!;
    const body = url.includes('/submit-score/') ? { displayName: 'T' } : answers[url];
    return body === undefined ? new Response('{}', { status: 404 }) : new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  URL.createObjectURL = vi.fn(() => 'blob:photo');
  URL.revokeObjectURL = vi.fn();
});
afterEach(async () => {
  await sharePhoto.dropAnyPhoto();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
});

describe('the photo', () => {
  beforeEach(signIn);

  it('asks for a photo first, and only then for the table', async () => {
    open();
    expect(await screen.findByRole('button', { name: 'Choose a photo' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Send it to')).toBeNull();
    choose(jpeg());
    expect(await preview()).toBeInTheDocument();
    expect(await screen.findByLabelText('Send it to')).toBeInTheDocument();
  });

  it('is still there after leaving the page and coming back', async () => {
    const first = open();
    await screen.findByRole('button', { name: 'Choose a photo' });
    choose(jpeg());
    await preview();
    first.unmount();
    open();
    expect(await preview()).toBeInTheDocument();
  });

  it('is the one the phone shared, when there is one', async () => {
    vi.spyOn(sharePhoto, 'takeStashedPhoto').mockResolvedValue({ id: 'shared', file: jpeg() });
    open();
    expect(await preview()).toBeInTheDocument();
  });

  it('goes with Remove photo, from the stash too', async () => {
    vi.spyOn(sharePhoto, 'takeStashedPhoto').mockResolvedValue({ id: 'shared', file: jpeg() });
    const drop = vi.spyOn(sharePhoto, 'dropPhoto');
    open();
    await preview();
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo' }));
    expect(screen.queryByAltText('The score photo to submit')).toBeNull();
    expect(drop).toHaveBeenCalledWith('shared');
  });

  it('converts a HEIC photo, and says plainly when this browser cannot', async () => {
    const convert = vi.spyOn(photoNormalize, 'normalizePhotoFile').mockResolvedValueOnce(jpeg('photo.jpg'));
    open();
    await screen.findByRole('button', { name: 'Choose a photo' });
    const heic = new File(['h'], 'IMG.HEIC', { type: 'image/heic' });
    choose(heic);
    await preview();
    expect(convert).toHaveBeenCalledWith(heic);
    expect(sharePhoto.heldPhoto()?.file.type).toBe('image/jpeg');

    convert.mockResolvedValueOnce(null);
    choose(heic);
    expect(await screen.findByRole('alert')).toHaveTextContent(PHOTO_UNSUPPORTED);
  });

  it('that does not open as a picture stops here', async () => {
    open();
    await screen.findByRole('button', { name: 'Choose a photo' });
    choose(jpeg());
    fireEvent.error(await preview());
    expect(screen.getByRole('alert')).toHaveTextContent("doesn't open as a photo");
    expect(sharePhoto.heldPhoto()).toBeNull();
    expect(screen.getByRole('button', { name: 'Choose a photo' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Send it to')).toBeNull();
  });

  it.each([
    ['not-ready', 'Share it again'],
    ['no-photo', 'No photo came with that share'],
    ['empty', 'came through empty'],
    ['not-photo', "isn't a photo"],
    ['too-big', '30 MB'],
    ['not-kept', "didn't let Arcaid keep the photo"],
  ])('explains a share that failed (%s), once', async (problem, words) => {
    open(`/share?problem=${problem}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    await waitFor(() => expect(path).toBe('/share'));
    expect(screen.getByRole('button', { name: 'Choose a photo' })).toBeInTheDocument();
  });

  it('says only the first of several shared photos was kept', async () => {
    vi.spyOn(sharePhoto, 'takeStashedPhoto').mockResolvedValue({ id: 'shared', file: jpeg() });
    open('/share?more=1');
    expect(await screen.findByText(/one at a time and kept the first/)).toBeInTheDocument();
  });

  it.each([
    ['refused', async () => { throw new DOMException('no', 'NotAllowedError'); }, CLIPBOARD_REFUSED],
    ['empty', async () => [], CLIPBOARD_NO_IMAGE],
  ])('says what happened when the clipboard is %s', async (_what, read, words) => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { read } });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Paste a photo' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
  });

  it('takes Ctrl+V', async () => {
    open();
    await screen.findByRole('button', { name: 'Choose a photo' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { files: [jpeg()], items: [] } });
    fireEvent(document.body, event);
    expect(await preview()).toBeInTheDocument();
  });
});

describe('signed out', () => {
  it('keeps the photo through the login and comes back to /share', async () => {
    const stash = vi.spyOn(sharePhoto, 'stashPhoto').mockResolvedValue(true);
    open();
    await screen.findByRole('button', { name: 'Choose a photo' });
    choose(jpeg());
    await preview();
    expect(screen.queryByLabelText('Send it to')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Discord' }));
    await waitFor(() => expect(localStorage.getItem('arcaid_player_return')).toBe('/share'));
    expect(stash).toHaveBeenCalledTimes(1);
  });

  it('warns before the login when the browser will not keep the photo, and goes on at the next press', async () => {
    vi.spyOn(sharePhoto, 'stashPhoto').mockResolvedValue(false);
    open();
    await screen.findByRole('button', { name: 'Choose a photo' });
    choose(jpeg());
    await preview();
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Discord' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("can't keep the photo while you log in");
    expect(localStorage.getItem('arcaid_player_return')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Discord' }));
    await waitFor(() => expect(localStorage.getItem('arcaid_player_return')).toBe('/share'));
  });
});

describe('where it goes', () => {
  beforeEach(signIn);
  const withPhoto = async () => {
    sharePhoto.holdPhoto(jpeg());
    open();
    return await screen.findByLabelText('Send it to') as HTMLSelectElement;
  };

  it('opens on the room last used; an approval room the player is not in is never offered', async () => {
    const place = await withPhoto();
    expect(place.value).toBe('r-last');
    await waitFor(() => expect(within(place).getByText('New Room')).toBeInTheDocument());
    expect(within(place).getByText('Global Scoreboard')).toBeInTheDocument();
    expect(within(place).queryByText('Members Only')).toBeNull();
    expect(within(place).getAllByText('Last Room')).toHaveLength(1);
  });

  it('lists a table that takes no typed score last, with the reason and nothing to press', async () => {
    await withPhoto();
    const rows = within(await screen.findByTestId('share-open-tables')).getAllByRole('listitem');
    expect(rows.map(r => r.querySelector('.part-row__name')?.textContent)).toEqual(['Bad Cats', 'Attack from Mars', 'Viper']);
    expect(rows[2]).toHaveTextContent('Witness only here.');
    expect(within(rows[2]!).queryByRole('button')).toBeNull();
  });

  it('search narrows the open tables and finds others, which go to Room Scores', async () => {
    await withPhoto();
    await screen.findByTestId('share-open-tables');
    fireEvent.change(screen.getByLabelText('Find a table'), { target: { value: 'bad' } });
    const others = await screen.findByTestId('share-other-tables');
    expect(within(screen.getByTestId('share-open-tables')).getAllByRole('listitem')).toHaveLength(1);
    // Bad Cats is on the board, so only its board row offers it.
    expect(within(others).getAllByRole('button').map(b => b.textContent)).toEqual(['Bad Girls']);
    expect(screen.getByText('These scores go to Room Scores in Last Room.')).toBeInTheDocument();
  });

  it('the Global Scoreboard is searched, not listed', async () => {
    const place = await withPhoto();
    fireEvent.change(place, { target: { value: 'global' } });
    expect(await screen.findByText('Type the name of the table you played.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Find a table'), { target: { value: 'bad' } });
    expect(within(await screen.findByTestId('share-global-tables')).getAllByRole('button')).toHaveLength(2);
  });

  it('a player in no room starts at the Global Scoreboard', async () => {
    answers['/api/me/rooms'] = [];
    expect((await withPhoto()).value).toBe('global');
  });

  it('a room that refuses the player says why and links to the room', async () => {
    answers['/api/rooms/r-last/submit-targets'] = { ...TABLES, blocked: 'Join Last Room first to submit here.' };
    await withPhoto();
    expect(await screen.findByText('Join Last Room first to submit here.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Last Room' })).toHaveAttribute('href', '/last');
    expect(screen.queryByTestId('share-open-tables')).toBeNull();
  });

  it('a room it may not read is not shown as an empty one', async () => {
    delete answers['/api/rooms/r-last/submit-targets'];
    await withPhoto();
    expect(await screen.findByText(/can't show you the tables in Last Room/)).toBeInTheDocument();
  });

  it('submits through the usual sheet with the photo in it; the photo is gone as soon as the score is in', async () => {
    await withPhoto();
    const drop = vi.spyOn(sharePhoto, 'dropPhoto');
    const id = sharePhoto.heldPhoto()!.id;
    fireEvent.click(await screen.findByRole('button', { name: 'Bad Cats' }));
    const sheet = within(await screen.findByRole('dialog'));
    expect(await sheet.findByAltText('Score photo')).toBeInTheDocument();
    expect(drop).not.toHaveBeenCalled();

    fireEvent.change(sheet.getByPlaceholderText('0'), { target: { value: '123456' } });
    await sheet.findByText('Real Cabinet');
    const submit = sheet.getByRole('button', { name: 'Submit Score' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);

    await waitFor(() => expect(drop).toHaveBeenCalledWith(id));
    const posted = fetchMock.mock.calls.find(c => String(c[0]).includes('/submit-score/'))!;
    expect(posted[0]).toBe('/api/rooms/r-last/submit-score/Bad%20Cats');
    const form = (posted[1] as RequestInit).body as FormData;
    expect(form.get('gameId')).toBe('g1');
    expect((form.get('photo') as File).name).toBe('score.jpg');

    fireEvent.click(await sheet.findByRole('button', { name: 'Done' }));
    await waitFor(() => expect(path).toBe('/last/games/Bad%20Cats?highlight=T'));
  });

  it('closing the sheet without submitting comes back to the list with the photo kept', async () => {
    await withPhoto();
    fireEvent.click(await screen.findByRole('button', { name: 'Bad Cats' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await preview()).toBeInTheDocument();
    expect(sharePhoto.heldPhoto()).not.toBeNull();
    expect(asked('/api/rooms/r-last/submit-score')).toBe(0);
  });
});
