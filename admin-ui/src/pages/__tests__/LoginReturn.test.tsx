import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import DiscordCallback from '../DiscordCallback';
import GoogleCallback from '../GoogleCallback';

/**
 * B52 - where the OAuth callbacks send a player after the login: back to the
 * page they left (a page of this site only), else the room's lobby, else home.
 */

const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = () => `${b64({ alg: 'none' })}.${b64({ discordId: 'd', role: 'player', gameRoomIds: [], exp: Math.floor(Date.now() / 1000) + 3600 })}.s`;

let went: string[];
const realLocation = window.location;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  went = [];
  const fake = { origin: realLocation.origin, href: realLocation.href, assign: () => {}, replace: () => {} };
  Object.defineProperty(fake, 'href', { get: () => realLocation.href, set: (v: string) => { went.push(v); }, configurable: true });
  Object.defineProperty(window, 'location', { configurable: true, value: fake });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  vi.unstubAllGlobals();
});

const CASES = [
  ['Discord', '/auth/discord/callback', DiscordCallback],
  ['Google', '/auth/google/callback', GoogleCallback],
] as const;

describe.each(CASES)('%s callback', (_name, route, Page) => {
  async function come(state: string, returnTo: string | null) {
    if (returnTo !== null) localStorage.setItem('arcaid_player_return', returnTo);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, json: () => Promise.resolve({ token: jwt(), refreshToken: 'r', user: { discordId: 'd' } }),
    }));
    render(
      <MemoryRouter initialEntries={[`${route}?code=abc&state=${state}`]}>
        <Routes><Route path={route} element={<Page onLogin={() => {}} />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(went).toHaveLength(1));
    return went[0];
  }

  it('goes back to the form page it left, marker and all', async () => {
    expect(await come('player:rtx', '/rtx/games/Bad%20Cats?submit-resume=1-x')).toBe('/rtx/games/Bad%20Cats?submit-resume=1-x');
    expect(localStorage.getItem('arcaid_player_return')).toBeNull();
  });

  it.each([
    ['another site', 'https://evil.example/'],
    ['a protocol-relative address', '//evil.example'],
    ['a javascript: address', 'javascript:alert(1)'],
  ])('refuses %s kept in storage and goes to the room lobby', async (_what, bad) => {
    expect(await come('player:rtx', bad)).toBe('/rtx/lobby');
  });

  it('with nothing kept: the room lobby, or home from a global page', async () => {
    expect(await come('player:rtx', null)).toBe('/rtx/lobby');
  });

  it('with nothing kept on a global page: home, not a room called __global__', async () => {
    expect(await come('player:__global__', null)).toBe('/');
  });
});
