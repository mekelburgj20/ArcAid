import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import ShareIntake from '../ShareIntake';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { loadRealDialog } from '../../test/dialogTestUtils';
import * as sharePhoto from '../../lib/sharePhoto';
import { RESUME_STORAGE_KEY, type SubmissionResume } from '../../lib/submissionResume';

/**
 * B52 - /share (the photo page): a login that ran out while the score form was
 * open comes back to the same form, with the typed score and the same photo.
 */

const jpeg = () => new File(['x'], 'score.jpg', { type: 'image/jpeg' });
const part = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
function signIn(id = '1') {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${part({ alg: 'none' })}.${part({ discordId: id, username: 'T', exp })}.s`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: id, username: 'T', avatar: null }));
}
const record = (over: Partial<SubmissionResume> = {}): SubmissionResume => ({
  id: 'r-1', at: Date.now(), ownerId: '1', roomSlug: 'last',
  target: { kind: 'tournament', roomId: 'r-last', gameName: 'Bad Cats', gameId: 'g1' },
  typed: { score: '7654321', engine: 'real', device: 'pc', excludeFromGlobal: false },
  photoId: 'p-1', photoIsPages: true, ...over,
});

function Where() { const l = useLocation(); return <output data-testid="where">{l.pathname + l.search}</output>; }
const path = () => screen.getByTestId('where').textContent;
function open(at: string) {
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

beforeAll(() => loadRealDialog());
beforeEach(() => {
  localStorage.clear();
  signIn();
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = String(input).split('?')[0]!;
    const body = url === '/api/submit/platforms'
      ? { platforms: ['real'], submittable: ['real'], features: [] }
      : url === '/api/me/rooms' || url === '/api/rooms' ? [] : {};
    return new Response(JSON.stringify(body), { status: 200 });
  }));
  URL.createObjectURL = vi.fn(() => 'blob:photo');
  URL.revokeObjectURL = vi.fn();
});
afterEach(async () => {
  await sharePhoto.dropAnyPhoto();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('/share after a login that ran out', () => {
  it('opens the form again with the typed score and the photo, and takes the marker off the address', async () => {
    localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(record()));
    vi.spyOn(sharePhoto, 'takeStashedPhoto').mockResolvedValue({ id: 'p-1', file: jpeg() });
    open('/share?submit-resume=r-1');
    expect(await screen.findByPlaceholderText('0')).toHaveValue('7,654,321');
    expect((await screen.findAllByAltText('The score photo to submit')).length).toBeGreaterThan(0);
    await waitFor(() => expect(path()).toBe('/share'));
    expect(localStorage.getItem(RESUME_STORAGE_KEY)).toBeNull();
  });

  it('says so when the photo was not kept, and still gives back the typed score', async () => {
    localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(record()));
    vi.spyOn(sharePhoto, 'takeStashedPhoto').mockResolvedValue(null);
    open('/share?submit-resume=r-1');
    expect(await screen.findByPlaceholderText('0')).toHaveValue('7,654,321');
    expect(await screen.findByText(/photo wasn't kept/i)).toBeInTheDocument();
  });

  it('an address with a marker this browser never kept opens no form', async () => {
    open('/share?submit-resume=somebody-elses');
    await screen.findByRole('button', { name: 'Choose a photo' });
    expect(screen.queryByPlaceholderText('0')).toBeNull();
    await waitFor(() => expect(path()).toBe('/share'));
  });

  it('closing the form puts it away and keeps the page', async () => {
    localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(record({ photoId: null, photoIsPages: false })));
    open('/share?submit-resume=r-1');
    await screen.findByPlaceholderText('0');
    fireEvent.click(await screen.findByRole('button', { name: /close|cancel/i }));
    await waitFor(() => expect(screen.queryByPlaceholderText('0')).toBeNull());
    expect(screen.getByRole('button', { name: 'Choose a photo' })).toBeInTheDocument();
  });
});
