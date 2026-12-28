import { expect } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { lazyPart } from '../lib/lazyPart';

/**
 * Waits until every open Arcaid dialog (`components/parts/Dialog`) is the real
 * one: no stand-in is left and at least one dialog is on screen.
 *
 * The dialog's base-ui half is a chunk of its own (`DialogImpl`, loaded by
 * `lib/lazyPart.ts`). Until it arrives `Dialog` draws a stand-in, and when it
 * does the real dialog takes the stand-in's place. A button a test found on the
 * stand-in and clicks after that swap is detached: the click lands nowhere
 * (PublicLayout's "Leave <room>" test saw it 2 runs in 3). So a test that opens
 * one of these dialogs and then clicks inside it waits here first.
 */
export async function waitForRealDialog(): Promise<void> {
    await waitFor(() => {
        expect(document.querySelector('.arc-dialog--stand-in')).toBeNull();
        expect(document.querySelector('.arc-dialog')).not.toBeNull();
    });
}

/**
 * Have the real dialog in place before the first render. Any page that mounts a
 * `Dialog` fetches its chunk a moment later; in a slow run it lands mid-test and
 * replaces the stand-in whose nodes the test is holding.
 */
export const loadRealDialog = () => lazyPart('dialog', () => import('../components/parts/DialogImpl')).load();

/** Answers an Arcaid confirm (`hooks/useConfirm`, `ConfirmModal`): waits for it by its question, then presses `button`. */
export async function answerConfirm(question: string | RegExp, button: string): Promise<void> {
    await waitForRealDialog();
    const dialog = await screen.findByRole('dialog', { name: question });
    fireEvent.click(within(dialog).getByRole('button', { name: button }));
}
