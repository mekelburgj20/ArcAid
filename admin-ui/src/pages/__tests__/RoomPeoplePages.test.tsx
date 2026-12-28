import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '../../components/ToastProvider';
import { answerConfirm, loadRealDialog } from '../../test/dialogTestUtils';
import Identity from '../Identity';
import IdentityClaims from '../IdentityClaims';
import JoinRequests from '../JoinRequests';
import RoomAdminMembers from '../RoomAdminMembers';

/** G22: the room admin's pages about people. Each button still sends what it sent before the new layout. */

vi.mock('../../contexts/RoomContext', () => ({ useRoom: () => ({ roomId: 'r1', roomSlug: 'room', roomName: 'Room' }) }));
vi.mock('../../lib/portal', () => ({ getPortal: () => Promise.resolve({ join_policy: 'open' }) }));
vi.mock('../../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  api: { get: vi.fn(), post: vi.fn() },
}));

import { api } from '../../lib/api';

function show(page: ReactNode, answers: Record<string, unknown>) {
  vi.mocked(api.get).mockImplementation(((path: string) => (
    path in answers ? Promise.resolve(answers[path]) : Promise.reject(new Error(`no answer for ${path}`))
  )) as typeof api.get);
  render(<MemoryRouter><ToastProvider>{page}</ToastProvider></MemoryRouter>);
}

const request = (id: number, over = {}) => ({
  id, userId: `10000000000000000${id}`, status: 'pending', requestedAt: '2026-12-27 12:00:00', resolvedAt: null, resolvedBy: null,
  displayName: 'Ann', username: 'ann_login', avatarUrl: null, avatarHash: null, ...over,
});

describe('room admin people pages', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(api.post).mockResolvedValue({});
    await loadRealDialog();
  });

  it('Join Requests approves and denies, and never shows an id', async () => {
    show(<JoinRequests />, {
      '/rooms/r1/admin/join-requests?status=pending': [request(1), request(2, { displayName: null, username: null })],
      '/rooms/r1/admin/join-requests?status=resolved': [request(3, { displayName: 'Bo', status: 'approved', resolvedBy: 'auto:guild', resolvedAt: '2026-12-27 13:00:00' })],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Approve Ann' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/rooms/r1/admin/join-requests/1/approve', {}));
    fireEvent.click(await screen.findByRole('button', { name: 'Deny A player' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/rooms/r1/admin/join-requests/2/deny', {}));
    expect(await screen.findByText('Auto-approved (Discord member)')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/1000000000/);
  });

  it('Identity Claims shows the score count and sends the answer', async () => {
    show(<IdentityClaims />, {
      '/rooms/r1/admin/identity-claims': { requests: [
        { id: 7, claimant_user_id: '100000000000000001', iscored_username: 'OldName', requested_at: '2026-12-27 12:00:00', display_name: 'Ann', username: null, scores_in_room: 12 },
      ] },
    });
    expect(await screen.findByText('Ann wants OldName')).toBeInTheDocument();
    expect(screen.getByText(/12 scores under that name in this room/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reject OldName for Ann' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/rooms/r1/admin/identity-claims/7/reject', {}));
  });

  it('Members offers no ban on yourself or an admin, and lifts a ban after asking', async () => {
    const member = (id: string, displayName: string) => ({ userId: id, displayName, username: null, iscoredUsername: null, avatarHash: null, avatarUrl: null, scoreCount: 3 });
    show(<RoomAdminMembers />, {
      '/auth/me': { discordId: 'me' },
      '/rooms/r1/members': [member('me', 'Myself'), member('adm', 'Admin Al'), member('p1', 'Player Pat')],
      '/rooms/r1/admins': { discordAdmins: [{ discord_user_id: 'adm' }] },
      '/rooms/r1/admin/bans': [{ id: 'b1', discord_user_id: 'x', reason: 'spam', banned_by: 'me', banned_at: '2026-12-01 12:00:00', expires_at: null, lifted_at: null, lifted_by: null, game_room_id: 'r1', discord_user_display_name: 'Banned Bea', discord_user_username: null }],
    });
    await screen.findByRole('button', { name: 'Ban Player Pat' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Ban Myself' })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Ban Admin Al' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Unban Banned Bea' }));
    expect(api.post).not.toHaveBeenCalled();
    await answerConfirm('Lift this ban?', 'Lift ban');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/rooms/r1/admin/bans/b1/lift', {}));
  });

  it('Identity previews a rename and a claim before anything is saved', async () => {
    show(<Identity />, {
      '/rooms/r1/admin/identity/queue': [{ id: 4, serverNickname: 'nick', guildId: null, firstSeenAt: '2026-12-01T00:00:00Z', status: 'active', anonymousScoreCount: 2, potentialMatch: { discordUserId: '100000000000000009', username: 'nicky', avatarHash: null } }],
      '/rooms/r1/admin/identity/audit?limit=100': [],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview merge of nick' }));
    await waitFor(() => expect(api.post).toHaveBeenLastCalledWith('/rooms/r1/admin/identity/preview', { anonymousIdentityId: 4, targetUserId: '100000000000000009' }));
  });

  it('Identity asks the server for a dry run of a rename', async () => {
    vi.mocked(api.post).mockResolvedValue({
      dryRun: true, total: 1, globalIdentityWillUpdate: true,
      rowsAffected: { submissions: 1, scores: 0, community_scores: 0, score_history: 0, user_mappings: 0, player_aliases: 0 },
    });
    show(<Identity />, { '/rooms/r1/admin/identity/queue': [], '/rooms/r1/admin/identity/audit?limit=100': [] });
    fireEvent.change(await screen.findByLabelText('From'), { target: { value: ' Old ' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'New' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview rename' }));
    expect(await screen.findByText('Total rows affected')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/rooms/r1/admin/merge-player?dryRun=true', { fromUsername: 'Old', toUsername: 'New' });
  });
});
