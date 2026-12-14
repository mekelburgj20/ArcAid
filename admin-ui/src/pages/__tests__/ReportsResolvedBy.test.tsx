import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Reports from '../Reports';

/** B46 - a resolved report says who resolved it by name, on every tab. */
const ID = '123456789012345678';
const row = (id: number, by: string | null, name: string | null) => ({
  id, comment_id: id, score_id: String(id), created_at: '2026-12-01 12:00:00', resolved_at: '2026-12-02 12:00:00',
  resolved_by: by, resolved_by_name: name, resolution: 'dismissed', target_name: 'X', reporter_user_id: 'r',
  reporter_discord_id: 'r', reporter_display_name: 'Cat', reported_body: 'words', score_source: 'global',
});
// A name; the password login (no account); an account deleted since, in both shapes it leaves.
const ROWS = [row(1, ID, 'Krob'), row(2, 'admin', null), row(3, null, null), row(4, 'DELETED', null)];

afterEach(() => { vi.unstubAllGlobals(); });

describe('Reports: Resolved by', () => {
  it.each(['Rooms', 'Player Names', 'Scores', 'Comments'])('%s', async (tab) => {
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve({
      ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve(url.includes('status=resolved') ? ROWS : []),
    })) as unknown as typeof fetch);
    render(<MemoryRouter><Reports /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: tab }));
    fireEvent.click(await screen.findByLabelText('Show resolved'));
    expect(await screen.findByText(/Resolved by Krob/)).toBeInTheDocument();
    expect(screen.getByText(/Resolved by admin/)).toBeInTheDocument();
    expect(screen.getAllByText(/Resolved by Deleted account/)).toHaveLength(2);
    expect(screen.queryByText(new RegExp(ID))).toBeNull();
  });
});
