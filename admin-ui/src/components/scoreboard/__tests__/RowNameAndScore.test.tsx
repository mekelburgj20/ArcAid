import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import RowNameAndScore from '../RowNameAndScore';

/**
 * G49 (owner 2026-12-26). jsdom measures nothing, so the widths are given here:
 * the name on one line, the room beside the score, the whole line, the widest
 * word at 12px, and how many lines the name wraps to beside the score.
 */
let phone = false;
type Sizes = { natural: number; beside: number; whole?: number; word?: number; lines?: number };

function mock({ natural, beside, whole = beside, word = 0, lines = 2 }: Sizes) {
  const on = (key: 'offsetWidth' | 'clientWidth' | 'scrollWidth' | 'offsetHeight', get: (el: HTMLElement) => number) =>
    vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(function (this: HTMLElement) { return get(this); });
  on('offsetWidth', () => natural);
  on('clientWidth', el => (el.closest('[data-stacked]') ? whole : beside));
  on('scrollWidth', () => Math.max(word, beside));
  on('offsetHeight', el => (el.style.whiteSpace === 'normal' ? lines : 1) * 14);
}

const row = (name = 'Captain Silverball') => (
  <RowNameAndScore name={name} nameClassName="" gapClassName="gap-2"><b>42</b></RowNameAndScore>
);
function draw(sizes: Sizes) {
  mock(sizes);
  const view = render(row());
  const text = screen.getByText('Captain Silverball');
  return { ...view, text, stacked: () => text.closest('[data-stacked]') !== null };
}

describe('RowNameAndScore', () => {
  beforeEach(() => {
    phone = false;
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: phone && query === '(max-width: 640px)' }));
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      Object.defineProperty(style, 'fontSize', { value: '16px', configurable: true });
      return style;
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('leaves a name that fits alone', () => {
    const { text, stacked } = draw({ natural: 80, beside: 100 });
    expect(text.getAttribute('style')).toBeNull();
    expect(stacked()).toBe(false);
  });

  it('shrinks beside the score, to 12px at the smallest', () => {
    const { text, stacked } = draw({ natural: 100, beside: 75 });
    expect(text.style.transform).toBe('scale(0.75)');
    expect(stacked()).toBe(false);
  });

  it('then takes two lines beside the score, broken only at spaces', () => {
    const { text, stacked } = draw({ natural: 100, beside: 74, word: 60 });
    expect(text.style.whiteSpace).toBe('normal');
    expect(text.style.fontSize).toBe('12px');
    expect(text.style.overflowWrap).toBe('');
    expect(stacked()).toBe(false);
  });

  it('moves the score under the name when that takes a third line, or a word does not fit', () => {
    const third = draw({ natural: 200, beside: 60, whole: 210, lines: 3 });
    expect(third.stacked()).toBe(true);
    expect(third.text.style.transform).toBe('');
    expect(third.text.style.whiteSpace).toBe('');
    third.unmount();
    const word = draw({ natural: 200, beside: 60, whole: 160, word: 90, lines: 1 });
    expect(word.stacked()).toBe(true);
    expect(word.text.style.transform).toBe('scale(0.8)');
  });

  it('breaks inside a word only on the whole line', () => {
    const { text, stacked } = draw({ natural: 400, beside: 60, whole: 160, word: 300, lines: 2 });
    expect(stacked()).toBe(true);
    expect(text.style.fontSize).toBe('12px');
    expect(text.style.overflowWrap).toBe('break-word');
  });

  it('starts over for a new name', () => {
    const { rerender, stacked } = draw({ natural: 200, beside: 60, whole: 210, lines: 3 });
    expect(stacked()).toBe(true);
    mock({ natural: 20, beside: 60 });
    rerender(row('Bo'));
    expect(screen.getByText('Bo').closest('[data-stacked]')).toBeNull();
    expect(screen.getByText('Bo').getAttribute('style')).toBeNull();
  });

  it('keeps one line on a phone, with no floor', () => {
    phone = true;
    const { text, stacked } = draw({ natural: 100, beside: 60, lines: 3 });
    expect(text.style.transform).toBe('scale(0.6)');
    expect(stacked()).toBe(false);
  });
});
