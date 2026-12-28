import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ConfirmDialog, type DialogTone } from '../components/parts/Dialog';

export interface ConfirmQuestion {
  /** The question itself, short: "Delete this announcement?" */
  title: string;
  /** What it does and whether it can be undone. */
  message: ReactNode;
  /** The action's own words: "Delete", "Leave page". */
  confirmLabel: string;
  /** `red` (default) for harm, `pink` for attention. */
  tone?: DialogTone;
}

/**
 * The Arcaid confirm as a question a handler can await (G23), in place of the
 * browser's own `confirm()`:
 *
 *   const [ask, confirmDialog] = useConfirm();
 *   if (!await ask({ title: 'Delete it?', message: '...', confirmLabel: 'Delete' })) return;
 *
 * Render `{confirmDialog}` in the component that asks. A component shown inside
 * a `Dialog` keeps it inside that dialog's children (see `parts/Dialog`); never
 * put it inside an element whose own click closes something, because a press in
 * the dialog reaches that click handler through React.
 *
 * A second question while one is open answers the first with `false`, and so
 * does the component going away, so nothing waits for ever.
 */
export function useConfirm(): [ask: (question: ConfirmQuestion) => Promise<boolean>, dialog: ReactNode] {
  const [question, setQuestion] = useState<ConfirmQuestion | null>(null);
  const [open, setOpen] = useState(false);
  const answerRef = useRef<((yes: boolean) => void) | null>(null);

  const answer = useCallback((yes: boolean) => {
    const resolve = answerRef.current;
    answerRef.current = null;
    setOpen(false);
    resolve?.(yes);
  }, []);

  const ask = useCallback((next: ConfirmQuestion) => new Promise<boolean>(resolve => {
    answerRef.current?.(false);
    answerRef.current = resolve;
    setQuestion(next);
    setOpen(true);
  }), []);

  useEffect(() => () => {
    answerRef.current?.(false);
    answerRef.current = null;
  }, []);

  // Not mounted before the first question; kept after it, so closing animates.
  const dialog = question && (
    <ConfirmDialog
      open={open}
      title={question.title}
      message={question.message}
      confirmLabel={question.confirmLabel}
      tone={question.tone}
      onConfirm={() => answer(true)}
      onCancel={() => answer(false)}
    />
  );
  return [ask, dialog];
}
