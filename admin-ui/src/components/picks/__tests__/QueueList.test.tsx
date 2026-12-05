import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import QueueList from '../QueueList';
import type { QueuedGame } from '../types';

/**
 * A51.3 review: a drag commits the order the rows were dragged INTO. The
 * pointerup used to read `drag` from the render it was bound in, so a
 * pointerup that landed before React re-rendered after the last pointermove
 * sent an older order (or none). It now commits from a ref.
 */

const row = (id: string, order: number): QueuedGame => ({
  id, game_name: `Game ${id}`, tournament_id: 't-1', tournament_name: 'Daily Grind', queue_order: order,
});

const ROWS = [row('a', 1), row('b', 2), row('c', 3)];

/** Each row 40 px tall, stacked from y = 0. */
function stubRowRects() {
  ROWS.forEach((r, i) => {
    const li = screen.getByTestId(`picks-queue-row-${r.id}`);
    li.getBoundingClientRect = () => ({ top: i * 40, height: 40, bottom: i * 40 + 40, left: 0, right: 300, width: 300, x: 0, y: i * 40, toJSON: () => ({}) });
  });
}

function renderList(onReorder = vi.fn()) {
  render(
    <QueueList
      rows={ROWS}
      subFor={() => null}
      ineligibleIds={new Set()}
      highlightRowId={null}
      onReorder={onReorder}
      onRemove={() => {}}
    />,
  );
  stubRowRects();
  return onReorder;
}

describe('QueueList drag', () => {
  it('commits the newest order even when pointerup lands before a re-render', () => {
    const onReorder = renderList();
    const grip = screen.getByTestId('picks-queue-grip-a');

    fireEvent.pointerDown(grip, { pointerId: 1, clientY: 20 });
    // Move then release inside ONE act: no render between them, so the
    // handler bound for the release still sees the pre-move render.
    act(() => {
      fireEvent.pointerMove(grip, { pointerId: 1, clientY: 110 });
      fireEvent.pointerUp(grip, { pointerId: 1, clientY: 110 });
    });

    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(['b', 'c', 'a']);
  });

  it('commits once, with the dragged order, after an ordinary drag', () => {
    const onReorder = renderList();
    const grip = screen.getByTestId('picks-queue-grip-c');

    fireEvent.pointerDown(grip, { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(grip, { pointerId: 1, clientY: 50 });
    fireEvent.pointerMove(grip, { pointerId: 1, clientY: 5 });
    fireEvent.pointerUp(grip, { pointerId: 1, clientY: 5 });

    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(['c', 'a', 'b']);
  });
});
