import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import IntegrityChip, { QuitChip, MidnightChip, SignedChip } from '../IntegrityChip';
import { WitnessBadge } from '../WitnessBadge';
import { integrityChipFor } from '../../lib/integrityBadge';

/**
 * W122 - a chip's detail used to live in the HTML `title` only, which a phone
 * never shows. Each chip with detail is a real button that opens its text in
 * the shared dialog, and a press never reaches the clickable row it sits in.
 */
describe('chips open their detail in the dialog (W122)', () => {
    const flagged = integrityChipFor(
        { '7': { verdict: 'flagged', reasons: ['Table changed', 'Physics edited'] } }, 7, 'sanctioned',
    );

    it('Flagged is a button; a press lists every reason and Done puts it away', async () => {
        render(<IntegrityChip chip={flagged} />);
        const chip = screen.getByTestId('integrity-chip-flagged');
        expect(chip.tagName).toBe('BUTTON');
        expect(chip).toHaveAttribute('type', 'button');
        fireEvent.click(chip);
        const list = await screen.findByTestId('chip-detail-list');
        expect(list.textContent).toContain('Table changed');
        expect(list.textContent).toContain('Physics edited');
        fireEvent.click(screen.getByRole('button', { name: 'Done' }));
        await waitFor(() => expect(screen.queryByTestId('chip-detail-list')).toBeNull());
    });

    it('a pass chip shows its one-line explanation', async () => {
        const pass = integrityChipFor({ '1': { verdict: 'pass', reasons: [] } }, 1, 'open');
        render(<IntegrityChip chip={pass} />);
        fireEvent.click(screen.getByTestId('integrity-chip-pass'));
        expect((await screen.findByTestId('chip-detail-text')).textContent).toMatch(/Conditions verified/);
    });

    it('Quit, Midnight and Launcher-signed are buttons too', () => {
        render(
            <>
                <QuitChip quit={{ label: 'Quit on ball 2', title: 'The player quit before game over.' }} />
                <MidnightChip midnight={{ label: 'Midnight Madness', title: 'It ran.' }} />
                <SignedChip signed={{ label: 'Launcher-signed', title: 'Signed.' }} />
            </>,
        );
        for (const id of ['quit-chip', 'midnight-chip', 'signed-chip']) {
            expect(screen.getByTestId(id).tagName).toBe('BUTTON');
        }
    });

    it('the witness marks are buttons with their text', async () => {
        render(<WitnessBadge witness={{ status: 'flagged', launchTs: 1, exitTs: 2, durationSec: 3, table: 'T' }} />);
        const mark = screen.getByRole('button');
        expect(mark.textContent).toBe('⚠');
        fireEvent.click(mark);
        expect((await screen.findByTestId('chip-detail-text')).textContent).toMatch(/launched before the round opened/);
    });

    it('a press on a chip never reaches the row it sits in', async () => {
        const rowClick = vi.fn();
        render(
            <div onClick={rowClick}>
                <IntegrityChip chip={flagged} />
            </div>,
        );
        fireEvent.click(screen.getByTestId('integrity-chip-flagged'));
        const close = await screen.findByRole('button', { name: 'Done' });
        fireEvent.click(close);
        expect(rowClick).not.toHaveBeenCalled();
    });

    it('a chip may wrap: no whitespace-nowrap (G40)', () => {
        render(<IntegrityChip chip={flagged} />);
        expect(screen.getByTestId('integrity-chip-flagged').className).not.toMatch(/whitespace-nowrap/);
    });
});
