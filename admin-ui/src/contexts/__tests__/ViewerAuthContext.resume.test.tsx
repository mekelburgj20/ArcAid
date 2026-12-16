import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useViewerAuth } from '../ViewerAuthContext';
import { ViewerAuthProvider } from '../ViewerAuthProvider';
import { keepForLogin, RESUME_STORAGE_KEY } from '../../lib/submissionResume';

/** B52 - a kept score form goes when the player signs out; a login's return path is a page of this site. */
function Probe({ path }: { path?: string }) {
  const { logoutPlayer, loginWithDiscord, loginWithGoogle } = useViewerAuth();
  return (
    <>
      <button onClick={logoutPlayer}>out</button>
      <button onClick={() => { void loginWithDiscord('rtx', path); }}>discord</button>
      <button onClick={() => { void loginWithGoogle('__global__', path); }}>google</button>
    </>
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ clientId: '' }) })));
});
afterEach(() => vi.unstubAllGlobals());

describe('signing out', () => {
  it('drops a score form kept for a login', async () => {
    await keepForLogin({
      target: { kind: 'global', globalGameId: 'g', gameName: 'X' }, ownerId: null,
      typed: { score: '5', engine: 'vpx', device: 'pc', excludeFromGlobal: false },
    }, null);
    expect(localStorage.getItem(RESUME_STORAGE_KEY)).not.toBeNull();
    render(<ViewerAuthProvider><Probe /></ViewerAuthProvider>);
    fireEvent.click(screen.getByText('out'));
    await waitFor(() => expect(localStorage.getItem(RESUME_STORAGE_KEY)).toBeNull());
  });
});

describe('where the login comes back to', () => {
  const keptReturn = () => localStorage.getItem('arcaid_player_return');

  it('is the page asked for, when it is a page of this site', () => {
    render(<ViewerAuthProvider><Probe path="/rtx/games/X?submit-resume=1-a" /></ViewerAuthProvider>);
    fireEvent.click(screen.getByText('discord'));
    expect(keptReturn()).toBe('/rtx/games/X?submit-resume=1-a');
  });

  it.each(['//evil.example', 'https://evil.example/', 'javascript:alert(1)'])('is never %s', bad => {
    render(<ViewerAuthProvider><Probe path={bad} /></ViewerAuthProvider>);
    fireEvent.click(screen.getByText('discord'));
    expect(keptReturn()).toBe('/rtx/lobby');
    localStorage.clear();
    fireEvent.click(screen.getByText('google'));
    expect(keptReturn()).toBe('/');
  });
});
