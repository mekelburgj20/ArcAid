import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import JoinRequests from '../JoinRequests';
import RoomAdminMembers from '../RoomAdminMembers';
import Stats from '../Stats';
import IfIWinPanel from '../../components/picks/IfIWinPanel';
import { ToastProvider } from '../../components/ToastProvider';

/** D27 - a person with no name is neutral words in every list, never their id. */

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn() } }));
vi.mock('../../lib/api', () => ({ api: apiMock }));
vi.mock('../../lib/portal', () => ({ getPortal: () => Promise.resolve({ join_policy: 'approval' }) }));
vi.mock('../../contexts/RoomContext', () => ({ useRoom: () => ({ roomId: 'r', roomSlug: 'room', roomName: 'Room' }) }));

const ID = '123456789012345678';
const GOOGLE = 'google:106194243289954434171';
const NAMED = '222222222222222222';
const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const noIds = () => {
  for (const id of [ID, GOOGLE, NAMED]) {
    expect(document.body.textContent).not.toContain(id);
    expect(document.querySelector(`[title*="${id}"]`)).toBeNull();
  }
};
const show = (page: React.ReactNode) => render(<MemoryRouter><ToastProvider>{page}</ToastProvider></MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); });

describe('lists of people', () => {
  it('Join Requests: two people with no name are told apart by when they asked', async () => {
    const entry = (id: number, userId: string, over: object) => ({
      id, userId, status: 'pending', requestedAt: days(id), resolvedAt: null, resolvedBy: null,
      displayName: null, username: null, avatarUrl: null, avatarHash: null, ...over,
    });
    apiMock.get.mockImplementation((path: string) => Promise.resolve(path.endsWith('pending') ? [
      entry(2, ID, {}), entry(5, GOOGLE, { username: GOOGLE }), entry(3, NAMED, { displayName: 'Ann', username: 'ann_login' }),
    ] : []));
    apiMock.post.mockResolvedValue({});
    show(<JoinRequests />);
    expect(await screen.findAllByText('A player')).toHaveLength(2);
    const asked = screen.getAllByText(/^Asked /).map(e => e.textContent);
    expect(new Set(asked).size).toBe(2);
    expect(screen.getByText(/^ann_login · Asked /)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Approve/ })[0]!);
    expect(await screen.findByText('Approved A player')).toBeTruthy();
    noIds();
  });

  it('Members and the ban list', async () => {
    const ban = (id: string, userId: string, name: string | null, reason: string) => ({
      id, discord_user_id: userId, reason, banned_by: 'x', banned_at: days(1), expires_at: null, lifted_at: null, lifted_by: null,
      game_room_id: 'r', discord_user_display_name: name, discord_user_username: null,
    });
    apiMock.get.mockImplementation((path: string) => Promise.resolve(
      path.endsWith('/members') ? [{ userId: ID, displayName: ID, username: null, iscoredUsername: null, avatarHash: null, avatarUrl: null, joinedAt: days(9) }]
        : path.endsWith('/bans') ? [ban('b1', GOOGLE, null, 'spam'), ban('b2', NAMED, 'Ann', 'rude')]
          : path.endsWith('/admins') ? { discordAdmins: [] } : { discordId: 'me' }));
    show(<RoomAdminMembers />);
    expect(await screen.findAllByText('A player')).toHaveLength(2);
    expect(screen.getByText('Ann')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Unban/ })[0]!);
    expect(screen.getByText(/A player will be able to re-join/)).toBeTruthy();
    noIds();
  });

  it('Stats', async () => {
    const row = { games_played: 1, best_score: 5, avg_score: 5 };
    apiMock.get.mockResolvedValue([
      { discord_user_id: ID, iscored_username: null, display_name: null, ...row },
      { discord_user_id: NAMED, iscored_username: 'Ann', display_name: null, ...row },
    ]);
    show(<Stats />);
    expect(await screen.findByRole('button', { name: 'A player' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ann' })).toBeTruthy();
    noIds();
  });
});

describe('"If I win here"', () => {
  const panel = async (answer: object, members: object[] = []) => {
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve({
      ok: true, status: 200, json: () => Promise.resolve(url.includes('/pick-disposition') ? { disposition: answer } : members),
    })) as unknown as typeof fetch);
    show(<IfIWinPanel roomId="r" playerToken="t" tournamentId="t-1" viewerDiscordId="1" />);
    await screen.findByText('Currently set to hand off to');
  };

  it('names who gets the pick, as the server does, when they are not in the room', async () => {
    await panel({ disposition: 'nominate', nomineeDiscordId: NAMED, nomineeDisplayName: 'Ann' });
    expect(await screen.findByText('Ann')).toBeTruthy();
    noIds();
  });

  it('has neutral words for one nobody can name, in the line and in the picker', async () => {
    await panel({ disposition: 'nominate', nomineeDiscordId: ID }, [{ userId: ID, displayName: ID, username: null }]);
    expect(await screen.findByText('A player')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Give my pick to/ }));
    expect(await screen.findByTestId('member-admin-picker')).toBeTruthy();
    expect(screen.getByText('A player')).toBeTruthy();
    noIds();
  });
});
