import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WitnessRecentPlays from '../WitnessRecentPlays';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/**
 * W140 (ADR 0052) - a game played on "Nowhere" in "Where your plays went":
 * the player sees it was witnessed and sent nowhere, chooses where to post it
 * (nothing is chosen for them) or deletes it.
 */

const PRIVATE = {
    key: 'private:7', playedAt: '2026-12-01 18:00:00', tableName: 'Dirty Harry (Williams 1995)', score: 123456780, deviceId: 'dev',
    privatePlay: { id: 7, keptUntil: '2026-12-31 18:00:00' },
    destinations: [{
        status: 'nowhere', tournamentName: null, roundNo: null, roomName: null, roomSlug: null, gameName: null, globalGameId: null, reason: null,
    }],
};
const WEEKLY = { gameId: 'g1', gameName: 'Dirty Harry', tournamentName: 'Weekly', roundNo: null, roomId: 'r1', roomName: 'Mox Game Room' };
const MONTHLY = { ...WEEKLY, gameId: 'g2', tournamentName: 'Monthly' };

type Answer = { status?: number; body: unknown };

function stub(opts: { options?: Answer[]; post?: Answer } = {}) {
    const sent: Array<{ method: string; url: string; body: unknown }> = [];
    const optionAnswers = [...(opts.options ?? [{ body: { boards: [WEEKLY, MONTHLY], locked: [] } }])];
    const reply = (a: Answer) => Promise.resolve({ ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: () => Promise.resolve(a.body) });
    let listReads = 0;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method !== 'GET') sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (url.endsWith('/options')) return reply(optionAnswers.length > 1 ? optionAnswers.shift()! : optionAnswers[0]!);
        if (url.endsWith('/post')) return reply(opts.post ?? { body: { success: true, notPosted: [] } });
        if (method === 'DELETE') return reply({ body: { success: true } });
        listReads++;
        return reply({ body: listReads === 1 ? [PRIVATE] : [] });
    }));
    return { sent };
}

const show = () => render(<MemoryRouter><WitnessRecentPlays playerToken="tok" /></MemoryRouter>);

async function openPost() {
    fireEvent.click(await screen.findByRole('button', { name: /^Post Dirty Harry/ }));
    await waitForRealDialog();
    await screen.findByRole('checkbox', { name: 'Global Scoreboard only' });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('a private play', () => {
    it('says it was witnessed and sent nowhere, that only you can see it, and until when', async () => {
        stub();
        show();
        expect(await screen.findByText('Witnessed · sent nowhere')).toBeTruthy();
        expect(screen.getByText(/Only you can see this game\. It is kept until Dec 31/)).toBeTruthy();
    });

    it('posts to the tournaments ticked; nothing is ticked to begin with', async () => {
        const { sent } = stub();
        show();
        await openPost();
        const go = screen.getByRole('button', { name: 'Post score' });
        expect(go).toBeDisabled();
        for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();

        fireEvent.click(screen.getByRole('checkbox', { name: 'Weekly · Mox Game Room' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Monthly · Mox Game Room' }));
        fireEvent.click(go);
        await waitFor(() => expect(sent).toEqual([
            { method: 'POST', url: '/api/me/witness/private-plays/7/post', body: { gameIds: ['g1', 'g2'] } },
        ]));
        await waitFor(() => expect(screen.queryByTestId('private-play')).toBeNull());
    });

    it('Global only and the tournaments rule each other out', async () => {
        const { sent } = stub();
        show();
        await openPost();
        const global = screen.getByRole('checkbox', { name: 'Global Scoreboard only' });
        const weekly = screen.getByRole('checkbox', { name: 'Weekly · Mox Game Room' });
        fireEvent.click(weekly);
        fireEvent.click(global);
        expect(weekly).not.toBeChecked();
        fireEvent.click(weekly);
        expect(global).not.toBeChecked();
        fireEvent.click(global);
        fireEvent.click(screen.getByRole('button', { name: 'Post score' }));
        await waitFor(() => expect(sent[0]?.body).toEqual({ global: true }));
    });

    it('with no tournament open, Global is the only choice, and a restricted one is named', async () => {
        stub({ options: [{ body: { boards: [], locked: ['Five Shots'] } }] });
        show();
        await openPost();
        expect(screen.getAllByRole('checkbox')).toHaveLength(1);
        expect(screen.getByText(/the Global Scoreboard is the only choice/)).toBeTruthy();
        expect(screen.getByTestId('private-play-locked')).toHaveTextContent(/Not offered: Five Shots\..*Limited attempts or Sanctioned/);
    });

    it('a table that closed meanwhile: says so, forgets the choice and shows what is left', async () => {
        stub({
            options: [{ body: { boards: [WEEKLY], locked: [] } }, { body: { boards: [], locked: [] } }],
            post: { status: 409, body: { error: 'That tournament can no longer take this game. Choose again.', code: 'NOT_OPEN' } },
        });
        show();
        await openPost();
        fireEvent.click(screen.getByRole('checkbox', { name: 'Weekly · Mox Game Room' }));
        fireEvent.click(screen.getByRole('button', { name: 'Post score' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('can no longer take this game');
        await screen.findByText(/the Global Scoreboard is the only choice/);
        expect(screen.getByRole('button', { name: 'Post score' })).toBeDisabled();
    });

    it('says when one of the chosen tournaments did not take it', async () => {
        stub({ post: { body: { success: true, notPosted: [{ gameId: 'g2', reason: 'a midnight game does not count here' }] } } });
        show();
        await openPost();
        fireEvent.click(screen.getByRole('checkbox', { name: 'Weekly · Mox Game Room' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Monthly · Mox Game Room' }));
        fireEvent.click(screen.getByRole('button', { name: 'Post score' }));
        expect(await screen.findByText('Monthly · Mox Game Room did not take it: a midnight game does not count here.')).toBeTruthy();
    });

    it('offers to try again when the choices cannot be loaded', async () => {
        stub({ options: [{ status: 500, body: {} }, { body: { boards: [WEEKLY], locked: [] } }] });
        show();
        fireEvent.click(await screen.findByRole('button', { name: /^Post Dirty Harry/ }));
        await waitForRealDialog();
        await screen.findByTestId('private-play-options-failed');
        fireEvent.click(screen.getByRole('button', { name: /Try now/ }));
        expect(await screen.findByRole('checkbox', { name: 'Weekly · Mox Game Room' })).toBeTruthy();
    });

    it('deletes only after a confirmation', async () => {
        const { sent } = stub();
        show();
        fireEvent.click(await screen.findByRole('button', { name: /^Delete Dirty Harry/ }));
        await waitForRealDialog();
        expect(sent).toEqual([]);
        fireEvent.click(screen.getByRole('button', { name: 'Delete game' }));
        await waitFor(() => expect(sent).toEqual([{ method: 'DELETE', url: '/api/me/witness/private-plays/7', body: null }]));
        await waitFor(() => expect(screen.queryByTestId('private-play')).toBeNull());
    });
});
