import { describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import StripScrollbar, { type ReportHScroll } from '../StripScrollbar';

const at = (scrollLeft: number) => ({ scrollLeft, scrollWidth: 3000, clientWidth: 1000, left: 0, width: 1000 });

describe('StripScrollbar', () => {
  it('redraws on a report without redrawing the page, and starts empty under a new key', () => {
    const pageRender = vi.fn();
    let report: ReportHScroll = () => {};
    function Page({ layout }: { layout: string }) {
      pageRender();
      const ref = useRef<ReportHScroll | null>(null);
      report = m => ref.current?.(m);
      return <StripScrollbar key={layout} reportRef={ref} onScrollTo={() => {}} />;
    }
    const { rerender } = render(<Page layout="scroll" />);
    expect(screen.queryByRole('scrollbar')).toBeNull();
    act(() => report(at(0)));
    act(() => report(at(1000)));
    expect(screen.getByRole('scrollbar')).toHaveAttribute('aria-valuenow', '50');
    expect(pageRender).toHaveBeenCalledOnce();

    rerender(<Page layout="grid" />);
    expect(screen.queryByRole('scrollbar')).toBeNull();
    act(() => report(at(2000)));
    expect(screen.getByRole('scrollbar')).toHaveAttribute('aria-valuenow', '100');
  });
});
