import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import IfIWinPanel from '../IfIWinPanel';
import { ToastProvider } from '../../ToastProvider';

/**
 * A51.3 review: a player-token refresh must not blank "If I win here". The
 * choice on screen stays until the new GET answers (as the old page did);
 * only another tournament starts from nothing.
 */

type Answer = { disposition: { disposition: string; nomineeDiscordId: string | null } | null };

function stubDisposition() {
  const pending: Array<(body: Answer) => void> = [];
  const fetchMock = vi.fn((url: string) => {
    if (url.includes('/pick-disposition')) {
      return new Promise(resolve => {
        pending.push(body => resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }));
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return { fetchMock, answer: (body: Answer) => act(async () => { pending.shift()!(body); }) };
}

const panel = (playerToken: string) => (
  <ToastProvider>
    <IfIWinPanel roomId="room-1" playerToken={playerToken} tournamentId="t-1" viewerDiscordId="111" />
  </ToastProvider>
);

const forfeit = () => screen.getByRole('button', { name: 'Forfeit to runner-up' });

describe('IfIWinPanel across a token refresh', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('keeps the current choice until the new answer arrives', async () => {
    const { fetchMock, answer } = stubDisposition();
    const { rerender } = render(panel('token-a'));
    await answer({ disposition: { disposition: 'forfeit', nomineeDiscordId: null } });
    await waitFor(() => expect(forfeit()).toHaveAttribute('aria-pressed', 'true'));

    // The token refreshes: the panel asks again with the new token...
    rerender(panel('token-b'));
    await waitFor(() => expect(fetchMock.mock.calls.filter(c => String(c[0]).includes('/pick-disposition'))).toHaveLength(2));
    const second = fetchMock.mock.calls.filter(c => String(c[0]).includes('/pick-disposition'))[1]!;
    expect((second[1] as RequestInit).headers).toEqual({ Authorization: 'Bearer token-b' });
    // ...and the choice stays on screen while it waits.
    expect(forfeit()).toHaveAttribute('aria-pressed', 'true');

    // The answer then decides.
    await answer({ disposition: { disposition: 'auto', nomineeDiscordId: null } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Roll the dice' })).toHaveAttribute('aria-pressed', 'true'));
    expect(forfeit()).toHaveAttribute('aria-pressed', 'false');
  });
});
