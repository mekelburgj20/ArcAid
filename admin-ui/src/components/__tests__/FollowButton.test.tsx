import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import FollowButton from '../FollowButton';
import { ToastProvider } from '../ToastProvider';
import { ViewerAuthContext } from '../../contexts/ViewerAuthContext';
import { resetFollowingForTests } from '../../lib/followingStore';

/** B32.1 — one Follow button, one shared follow list. */

const LEON = '100000000000000002';
let calls: Array<{ method: string; url: string; body?: string }>;
let follows: string[];
let friendsStatus = 200;
let writeStatus = 200;

beforeEach(() => {
  resetFollowingForTests();
  calls = []; follows = []; friendsStatus = 200; writeStatus = 200;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body as string | undefined });
    const status = method === 'GET' ? friendsStatus : writeStatus;
    return {
      ok: status < 400, status, headers: new Headers(),
      json: async () => (method === 'GET' ? follows.map(id => ({ friend_user_id: id })) : {}),
    } as unknown as Response;
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

function show(children: React.ReactNode, viewer: string | null = 'me') {
  return render(
    <ToastProvider>
      <ViewerAuthContext.Provider
        value={{
          token: null, playerToken: viewer ? 'tok' : null,
          discordUser: viewer ? { discordId: viewer, username: 'Me', avatar: null } : null,
          loginWithDiscord: vi.fn(), loginWithGoogle: vi.fn(), logoutPlayer: vi.fn(),
        }}
      >
        {children}
      </ViewerAuthContext.Provider>
    </ToastProvider>,
  );
}
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const reads = () => calls.filter(c => c.method === 'GET').length;

describe('FollowButton', () => {
  it('follows, then stops following, and every button for that player changes together on one read', async () => {
    show(<><FollowButton userId={LEON} name="Leon" /><FollowButton userId={LEON} name="Leon" quiet /></>);
    const [first] = await screen.findAllByRole('button', { name: 'Follow Leon' });
    expect(first).toHaveAttribute('aria-pressed', 'false');
    expect(reads()).toBe(1);

    fireEvent.click(first);
    expect(screen.getAllByRole('button', { name: 'Following Leon' })).toHaveLength(2);
    await waitFor(() => expect(calls.at(-1)).toEqual({ method: 'POST', url: '/api/me/friends', body: JSON.stringify({ friendUserId: LEON }) }));
    await settle();

    fireEvent.click(screen.getAllByRole('button', { name: 'Following Leon' })[1]);
    await settle();
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: `/api/me/friends/${LEON}` });
    expect(screen.getAllByRole('button', { name: 'Follow Leon' })).toHaveLength(2);
    expect(reads()).toBe(1);
  });

  it('shows someone already followed as followed', async () => {
    follows = [LEON];
    show(<FollowButton userId={LEON} name="Leon" />);
    expect(await screen.findByRole('button', { name: 'Following Leon' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('takes the change back and says so when it was not saved', async () => {
    writeStatus = 500;
    show(<FollowButton userId={LEON} name="Leon" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Follow Leon' }));
    expect(await screen.findByText("Couldn't follow Leon. Try again.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Follow Leon' })).toBeInTheDocument();
  });

  it('never presses the row it sits in', async () => {
    const row = vi.fn();
    show(<div onClick={row}><FollowButton userId={LEON} name="Leon" /></div>);
    fireEvent.click(await screen.findByRole('button', { name: 'Follow Leon' }));
    await settle();
    expect(row).not.toHaveBeenCalled();
  });

  it('is not drawn for yourself, for a name with no account, or when signed out', async () => {
    const all = (
      <>
        <FollowButton userId="me" name="Me" />
        <FollowButton userId={null} name="Nobody" />
        <FollowButton userId="iscored:leon" playerKey="iscored:leon" name="Leon" />
      </>
    );
    const { unmount } = show(all);
    await settle();
    expect(screen.queryByRole('button', { name: /^Follow/ })).toBeNull();
    unmount();
    calls = [];
    show(<FollowButton userId={LEON} name="Leon" />, null);
    await settle();
    expect(screen.queryByRole('button', { name: /^Follow/ })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('is not drawn when the follow list was refused, rather than claiming nobody is followed', async () => {
    friendsStatus = 403;
    show(<FollowButton userId={LEON} name="Leon" />);
    await settle();
    expect(screen.queryByRole('button', { name: /^Follow/ })).toBeNull();
  });
});
