import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import PickGameModal from '../PickGameModal';
import { waitForRealDialog } from '../../test/dialogTestUtils';

/** G23e: the pick dialog is the Arcaid dialog (`parts/Dialog`). A51.3: it picks for one tournament. */

function renderModal(over: Partial<React.ComponentProps<typeof PickGameModal>> = {}) {
  const onClose = vi.fn();
  const onConfirm = vi.fn().mockResolvedValue(undefined);
  render(
    <PickGameModal
      gameName="Attack from Mars"
      tournament={{ id: 't2', name: 'Monthly' }}
      hasPendingPick={false}
      onConfirm={onConfirm}
      onClose={onClose}
      {...over}
    />,
  );
  return { onClose, onConfirm };
}

describe('PickGameModal', () => {
  it('opens as "Pick a game" and Escape calls onClose', async () => {
    const { onClose } = renderModal();
    await waitForRealDialog();
    expect(screen.getByRole('dialog', { name: 'Pick a game' })).toBeInTheDocument();
    expect(screen.getByText('Attack from Mars')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('has no tournament select: Queue game confirms for the tournament it was given', async () => {
    const { onConfirm } = renderModal();
    await waitForRealDialog();
    expect(screen.queryByLabelText('Tournament')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByText(/Goes to the top of your queue for/)).toHaveTextContent('Monthly');
    fireEvent.click(screen.getByRole('button', { name: 'Queue game' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith('t2'));
  });

  it('says Pick and start when the player holds a win pick there', async () => {
    renderModal({ hasPendingPick: true });
    await waitForRealDialog();
    expect(screen.getByRole('button', { name: 'Pick and start' })).toBeInTheDocument();
    expect(screen.getByText(/starts right away if a slot is open/)).toBeInTheDocument();
  });

  it('shows the server refusal and stays open', async () => {
    const onConfirm = vi.fn().mockRejectedValue(new Error('That game is on cooldown'));
    renderModal({ onConfirm });
    await waitForRealDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Queue game' }));
    expect(await screen.findByText('That game is on cooldown')).toBeInTheDocument();
  });
});
