import { useState } from 'react';
import { ConfirmDialog } from './parts/Dialog';

interface ConfirmModalProps {
  title: string;
  message: string;
  confirmLabel?: string;
  /** Return the action's promise: the dialog stays locked until it settles, so it cannot be sent twice. */
  onConfirm: () => void | Promise<unknown>;
  onCancel: () => void;
  /** `red` (default) for harm (Delete), `pink` for attention (Leave room). */
  tone?: 'pink' | 'red';
}

/**
 * "Are you sure?" for a page that shows it only while asking (it is mounted
 * while open). Since v2.269.0 (G23) it is the Arcaid confirm,
 * `parts/Dialog`'s `ConfirmDialog`: the fixed dark slab in the tone, focus
 * starting on Cancel (the owner's pick; it was the action before), and
 * Escape, a press outside or the corner x cancelling. Its label repeats the
 * action's words, so a test finds the action by its role, not its text.
 */
export default function ConfirmModal({ title, message, confirmLabel = 'Confirm', onConfirm, onCancel, tone = 'red' }: ConfirmModalProps) {
  const [busy, setBusy] = useState(false);
  const confirm = () => {
    const running = onConfirm();
    if (!(running instanceof Promise)) return;
    setBusy(true);
    void running.finally(() => setBusy(false));
  };
  return (
    <ConfirmDialog
      open
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      onConfirm={confirm}
      onCancel={onCancel}
      busy={busy}
      tone={tone}
    />
  );
}
