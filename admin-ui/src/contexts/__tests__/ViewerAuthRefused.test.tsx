import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useViewerAuth } from '../ViewerAuthContext';
import { ViewerAuthProvider } from '../ViewerAuthProvider';
import { playerApi } from '../../lib/playerApi';

/**
 * D24 - the server refuses a token before its time once the account is deleted
 * (on another device, say). The page signs out like on an expired login.
 */
const jwt = (id: string, n = 0) =>
  `h.${btoa(JSON.stringify({ discordId: id, username: id, exp: Math.floor(Date.now() / 1000) + 3600 + n }))}.s`;
const OLD = jwt('me');

let refresh: { status: number; body: unknown };
let refreshCalls: number;

function Who() {
  const { discordUser, playerToken } = useViewerAuth();
  return <p>{discordUser ? `in as ${discordUser.username}` : 'signed out'} {playerToken === OLD ? 'old' : 'other'}</p>;
}
const ask = () => playerApi.get('/me/preferences', { token: OLD }).catch(() => {});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('arcaid_player_token', OLD);
  localStorage.setItem('arcaid_player_user', JSON.stringify({ discordId: 'me', username: 'me', avatar: null }));
  localStorage.setItem('arcaid_player_refresh_token', 'r1');
  refreshCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url !== '/api/auth/refresh') return new Response('{}', { status: 401 });
    refreshCalls++;
    return new Response(JSON.stringify(refresh.body), { status: refresh.status });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('a player token the server refuses', () => {
  it('signs the page out when the login is gone, asking once for several refused reads', async () => {
    refresh = { status: 401, body: { error: 'Invalid or expired refresh token' } };
    render(<ViewerAuthProvider><Who /></ViewerAuthProvider>);
    expect(screen.getByText('in as me old')).toBeTruthy();
    await act(async () => { await Promise.all([ask(), ask(), ask()]); });
    await waitFor(() => expect(screen.getByText('signed out other')).toBeTruthy());
    expect(refreshCalls).toBe(1);
    expect(localStorage.getItem('arcaid_player_token')).toBeNull();
  });

  it('stays signed in on a new token when the login is still good', async () => {
    refresh = { status: 200, body: { token: jwt('me', 5), refreshToken: 'r2' } };
    render(<ViewerAuthProvider><Who /></ViewerAuthProvider>);
    await act(async () => { await Promise.all([ask(), ask()]); });
    await waitFor(() => expect(screen.getByText('in as me other')).toBeTruthy());
    expect(refreshCalls).toBe(1);
  });

  it('follows another tab that signed out', async () => {
    render(<ViewerAuthProvider><Who /></ViewerAuthProvider>);
    localStorage.clear();
    await act(async () => { await ask(); });
    expect(screen.getByText('signed out other')).toBeTruthy();
    expect(refreshCalls).toBe(0);
  });
});
