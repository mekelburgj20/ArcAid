import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SuperAdminAppeals from '../SuperAdminAppeals';
import { api } from '../../lib/api';

/** B32.3 - the operator's queue: what was asked, what the device measured, the logs, and one decision with a reason. */

const APPEAL = {
    id: 7, status: 'pending', sent_at: '2026-12-13T10:00:00Z', note: 'New PC, default settings.',
    reasons: ['physics set 3 is not the table’s own'], passes_now: false, score_gone: false,
    player: 'Justina', global_game_id: 'mm', game: 'Medieval Madness', score: 41234560, played_at: '2026-12-13T09:00:00Z', device: 'PC with Castcade',
    evidence: {
        id: 1, playedAt: '2026-12-13 09:00:00', checks: [{ rule: 'stock_physics', status: 'fail', detail: 'physics set 3' }],
        evidence: null, midnightResult: null, deviceStartedTs: null,
    },
    logs: { id: 'bundle-1', size_bytes: 2_200_000, ready_at: '2026-12-13T09:50:00Z', expires_at: '2027-01-12T09:50:00Z' },
    decided_at: null, decided_by: null, decision_reason: null,
};

let lists: { pending: unknown[]; decided: unknown[] };
beforeEach(() => {
    lists = { pending: [APPEAL], decided: [] };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(lists) })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const show = () => render(<MemoryRouter><SuperAdminAppeals /></MemoryRouter>);

describe('SuperAdminAppeals', () => {
    it('shows the player, the score, the reasons, the note, the checks and the logs', async () => {
        show();
        const card = await screen.findByTestId('appeal-7');
        for (const text of ['Medieval Madness', 'Justina', '41,234,560', 'physics set 3 is not the table’s own', 'New PC, default settings.', 'Stock physics', '2.1 MB']) {
            expect(card.textContent).toContain(text);
        }
        const download = vi.spyOn(api, 'download').mockResolvedValue(undefined);
        fireEvent.click(screen.getByRole('button', { name: 'Download the logs for Justina, Medieval Madness' }));
        expect(download).toHaveBeenCalledWith('/admin/witness/shared-logs/bundle-1/download', 'appeal-7-logs.tar.gz');
    });

    it('takes no decision without a reason, then sends it once and reads the list again', async () => {
        const post = vi.spyOn(api, 'post').mockResolvedValue({ success: true });
        show();
        fireEvent.click(await screen.findByRole('button', { name: 'Uphold' }));
        expect(screen.getByText('Write a reason first.')).toBeTruthy();
        expect(post).not.toHaveBeenCalled();
        fireEvent.change(screen.getByLabelText('Your reason'), { target: { value: ' The logs are fine. ' } });
        lists = { pending: [], decided: [{ ...APPEAL, status: 'upheld', decided_at: '2026-12-13T11:00:00Z', decided_by: 'Operator', decision_reason: 'The logs are fine.', logs: null }] };
        fireEvent.click(screen.getByRole('button', { name: 'Uphold' }));
        expect(await screen.findByText('No appeals are waiting')).toBeTruthy();
        expect(post).toHaveBeenCalledWith('/admin/standings/appeals/7/decision', { decision: 'uphold', reason: 'The logs are fine.' });
        await waitFor(() => expect(screen.getByTestId('appeal-7').textContent).toMatch(/Upheld .* by Operator\. The logs are fine\./));
        expect(screen.getByText(/The logs are gone/)).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
    });
});
