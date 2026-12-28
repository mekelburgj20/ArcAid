import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useConfirm } from '../useConfirm';
import { answerConfirm, waitForRealDialog } from '../../test/dialogTestUtils';

function Asker({ onAnswer }: { onAnswer: (yes: boolean) => void }) {
  const [ask, dialog] = useConfirm();
  return (
    <div>
      {dialog}
      <button onClick={() => void ask({ title: 'Delete it?', message: 'It is gone for good.', confirmLabel: 'Delete' }).then(onAnswer)}>open</button>
    </div>
  );
}

const open = () => fireEvent.click(screen.getByText('open'));

describe('useConfirm', () => {
  afterEach(cleanup);

  it('answers true for the action and false for Cancel, one answer per question', async () => {
    const onAnswer = vi.fn();
    render(<Asker onAnswer={onAnswer} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    open();
    await answerConfirm('Delete it?', 'Delete');
    await vi.waitFor(() => expect(onAnswer.mock.calls).toEqual([[true]]));

    open();
    await answerConfirm('Delete it?', 'Cancel');
    await vi.waitFor(() => expect(onAnswer.mock.calls).toEqual([[true], [false]]));
  });

  it('counts Escape as no', async () => {
    const onAnswer = vi.fn();
    render(<Asker onAnswer={onAnswer} />);
    open();
    await waitForRealDialog();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledWith(false));
  });

  it('answers no when the page goes away, so nothing waits for ever', async () => {
    const onAnswer = vi.fn();
    const { unmount } = render(<Asker onAnswer={onAnswer} />);
    open();
    await waitForRealDialog();
    unmount();
    await act(async () => {});
    expect(onAnswer.mock.calls).toEqual([[false]]);
  });
});

describe('native pop-ups', () => {
  it("are not used anywhere: the browser's own confirm, alert and prompt wear no Arcaid look", () => {
    const sources = import.meta.glob(['/src/**/*.{ts,tsx}', '!/src/**/__tests__/**', '!/src/test/**'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    expect(Object.keys(sources).length).toBeGreaterThan(200);
    const offenders = Object.entries(sources).flatMap(([file, text]) => text.split('\n')
      .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line) && /window\.(confirm|alert|prompt)\(|(^|[^.\w])(alert|prompt)\(|!confirm\(/.test(line))
      .map(line => `${file}: ${line.trim().slice(0, 80)}`));
    expect(offenders).toEqual([]);
  });
});
