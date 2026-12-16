import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SubmissionSheet, { type SubmissionTarget } from '../SubmissionSheet';
import { ViewerAuthProvider } from '../../contexts/ViewerAuthProvider';
import { waitForRealDialog } from '../../test/dialogTestUtils';
import { RESUME_PARAM, RESUME_STORAGE_KEY, type SubmissionResume } from '../../lib/submissionResume';

/**
 * B52 - the score sheet across a login: it keeps the form and sends the login
 * back to the page it was opened from; what was typed comes back for the same
 * player and for nobody else; leaving the form clears what was kept.
 */

const part = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signIn(discordId = '111') {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('arcaid_player_token', `${part({ alg: 'none' })}.${part({ discordId, username: 'Tester', exp })}.s`);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId, username: 'Tester', avatar: null }));
}

const TARGETS: Array<[string, SubmissionTarget, string | undefined]> = [
  ['a room table', { kind: 'tournament', roomId: 'r1', gameName: 'Bad Cats' }, 'rtx'],
  ['a room free-play table', { kind: 'freeplay', roomId: 'r1', globalGameId: 'g1', gameName: 'Bad Cats' }, 'rtx'],
  ['the Global Scoreboard', { kind: 'global', globalGameId: 'g1', gameName: 'Bad Cats' }, undefined],
];

function resumeFor(target: SubmissionTarget, roomSlug: string | undefined, over: Partial<SubmissionResume> = {}): SubmissionResume {
  return {
    id: 'r-1', at: Date.now(), target, roomSlug, ownerId: '111',
    typed: { score: '1234567', engine: 'vpx', device: 'pc', excludeFromGlobal: true },
    photoId: null, photoIsPages: false, ...over,
  };
}

let onClose: ReturnType<typeof vi.fn>;
let loginCalls: string[];

async function open(target: SubmissionTarget, roomSlug: string | undefined, resume?: SubmissionResume) {
  loginCalls = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.startsWith('/api/auth/')) { loginCalls.push(url); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ clientId: '' }) }); }
    if (url.startsWith('/api/submit/platforms')) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          platforms: ['vpx'], submittable: ['vpx'], features: [],
          tournamentRules: { engines: { required: [], excluded: [] }, devices: { required: [], excluded: [] } },
        }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  }) as unknown as typeof fetch);
  onClose = vi.fn();
  const view = render(
    <MemoryRouter>
      <ViewerAuthProvider>
        <SubmissionSheet target={target} roomSlug={roomSlug} resume={resume} onClose={onClose} />
      </ViewerAuthProvider>
    </MemoryRouter>,
  );
  await waitForRealDialog();
  return view;
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/rtx/games/Bad%20Cats');
});
afterEach(() => vi.unstubAllGlobals());

describe.each(TARGETS)('logged out, on %s', (_name, target, roomSlug) => {
  it('opens at the login step with both providers, named for a screen reader', async () => {
    await open(target, roomSlug);
    expect(screen.getByRole('button', { name: 'Log in with Discord' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log in with Google' })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('0')).not.toBeInTheDocument();
  });

  it('Discord: keeps the form and sends the login back to this page, with a marker and no typed values', async () => {
    await open(target, roomSlug);
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Discord' }));
    await waitFor(() => expect(localStorage.getItem('arcaid_player_return')).not.toBeNull());
    const back = localStorage.getItem('arcaid_player_return')!;
    const record = JSON.parse(localStorage.getItem(RESUME_STORAGE_KEY)!) as SubmissionResume;
    expect(back).toBe(`/rtx/games/Bad%20Cats?${RESUME_PARAM}=${record.id}`);
    expect(record.target).toEqual(target);
    expect(loginCalls).toEqual(['/api/auth/discord']);
  });

  it('Google: the same', async () => {
    await open(target, roomSlug);
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Google' }));
    await waitFor(() => expect(localStorage.getItem('arcaid_player_return')).toContain(RESUME_PARAM));
    expect(loginCalls).toEqual(['/api/auth/google']);
  });

  it('Cancel clears what was kept', async () => {
    await open(target, roomSlug);
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Discord' }));
    await waitFor(() => expect(localStorage.getItem(RESUME_STORAGE_KEY)).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(localStorage.getItem(RESUME_STORAGE_KEY)).toBeNull());
    expect(onClose).toHaveBeenCalled();
  });
});

describe.each(TARGETS)('coming back to %s', (_name, target, roomSlug) => {
  it('the same player finds the score, the platform and the Global choice as they left them', async () => {
    signIn('111');
    await open(target, roomSlug, resumeFor(target, roomSlug));
    expect(await screen.findByPlaceholderText('0')).toHaveValue('1,234,567');
    expect(screen.getByRole('checkbox')).toBeChecked();
    await waitFor(() => expect(screen.getAllByRole('combobox').some(s => (s as HTMLSelectElement).value === 'pc')).toBe(true));
  });

  it('nothing is sent by itself', async () => {
    signIn('111');
    await open(target, roomSlug, resumeFor(target, roomSlug));
    await screen.findByPlaceholderText('0');
    const posts = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posts).toHaveLength(0);
  });

  it('a different player gets the form empty, with a line saying so', async () => {
    signIn('222');
    await open(target, roomSlug, resumeFor(target, roomSlug, { ownerId: '111' }));
    expect(await screen.findByPlaceholderText('0')).toHaveValue('');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByText(/different player/i)).toBeInTheDocument();
  });
});
