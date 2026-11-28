import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import WitnessMoveRequests from '../WitnessMoveRequests';
import { moveHeadline, type MoveRequest } from '../../lib/witnessPlays';

/** W131.4 (ADR 0045) - move requests: the other side accepts or declines; the asker can cancel. */

const base: MoveRequest = {
  id: 5, deviceId: 'cab', deviceKind: 'cabinet', status: 'pending',
  createdAt: '2026-11-28 01:00:00', decidedAt: null, expiresAt: '2026-12-05T01:00:00.000Z', reason: null,
  fromLabel: 'Alice', toLabel: 'Bob', byYou: false, answerByYou: true, toYou: false,
  plays: [{
    playId: 9, tableName: 'Bad Cats', score: 8_000_000, playedAt: '2026-11-28 00:50:00',
    preview: { counts: [{ gameName: 'Bad Cats', tournamentName: 'Weekly', roomName: 'Home' }], global: false, reason: null },
  }],
};

afterEach(() => { vi.unstubAllGlobals(); });

describe('WitnessMoveRequests', () => {
  it('words a request from each side, never with a pronoun', () => {
    // Bob claims Alice's play; Alice sees it.
    expect(moveHeadline(base)).toBe("Bob says 1 play credited to you was Bob's.");
    // Alice gives Bob her play; Bob sees it.
    expect(moveHeadline({ ...base, toYou: true })).toBe('Alice says 1 play credited to Alice was yours.');
    expect(moveHeadline({ ...base, byYou: true, toYou: true, plays: [...base.plays, ...base.plays] }))
      .toBe('You said 2 plays credited to Alice were yours.');
    expect(moveHeadline({ ...base, byYou: true })).toBe("You said 1 play credited to you was Bob's.");
  });

  it('shows nothing when there are no requests', async () => {
    const fn = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ incoming: [], outgoing: [], recent: [] }) }));
    vi.stubGlobal('fetch', fn);
    const { container } = render(<WitnessMoveRequests playerToken="tok" />);
    await waitFor(() => expect(fn).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });

  it('accepts an incoming request after the confirmation, with where it would count', async () => {
    let answered = false;
    const fn = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { answered = true; return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) }); }
      const lists = answered
        ? { incoming: [], outgoing: [], recent: [{ ...base, status: 'accepted' }] }
        : { incoming: [base], outgoing: [], recent: [] };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(lists) });
    });
    vi.stubGlobal('fetch', fn);
    render(<WitnessMoveRequests playerToken="tok" />);
    const card = await screen.findByTestId('witness-move-incoming');
    expect(card).toHaveTextContent("Bob says 1 play credited to you was Bob's.");
    expect(card).toHaveTextContent('Would count on Weekly, Home');
    expect(screen.getByTestId('witness-move-count')).toHaveTextContent('1 waiting for you');
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Move them' }));
    expect(await screen.findByTestId('witness-move-recent')).toHaveTextContent('Moved');
    const post = fn.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')!;
    expect(post[0]).toBe('/api/me/witness/moves/5/accept');
  });

  it('an outgoing request can be cancelled', async () => {
    const out = { ...base, byYou: true, answerByYou: false, toYou: true };
    const fn = vi.fn((_url: string, init?: RequestInit) => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve(init?.method === 'POST' ? { success: true } : { incoming: [], outgoing: [out], recent: [] }),
    }));
    vi.stubGlobal('fetch', fn);
    render(<WitnessMoveRequests playerToken="tok" />);
    expect(await screen.findByTestId('witness-move-outgoing')).toHaveTextContent('Waiting for Alice to agree');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    await waitFor(() => expect(fn.mock.calls.some(c => c[0] === '/api/me/witness/moves/5/cancel')).toBe(true));
  });
});
