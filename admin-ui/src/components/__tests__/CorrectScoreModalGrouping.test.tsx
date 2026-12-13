import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import CorrectScoreModal from '../CorrectScoreModal';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/**
 * X31 - the correction box groups its digits on EVERY change, however the
 * digits arrive (typed, pasted, one at a time), and saves the ungrouped number.
 * This is the component on its own: the flaky page test reads a value off an
 * element that React no longer owns, not off a box that missed its commas.
 */
describe('CorrectScoreModal grouping', () => {
    it.each(['6666158980', '6,666,158,980', '6666158980abc', ' 6 666 158 980 '])('groups %j', async raw => {
        const onConfirm = vi.fn();
        render(<CorrectScoreModal playerLabel="Wyo" currentScore={66661589860} onConfirm={onConfirm} onCancel={() => {}} />);
        await waitForRealDialog();
        await waitFor(() => {
            const input = screen.getByLabelText('Corrected score') as HTMLInputElement;
            fireEvent.change(input, { target: { value: raw } });
            expect(input.value).toBe('6,666,158,980');
        });
        fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
        await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(6666158980));
    });
});
