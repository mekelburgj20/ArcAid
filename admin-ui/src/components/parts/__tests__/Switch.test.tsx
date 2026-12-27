import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import Switch from '../Switch';

afterEach(cleanup);

describe('Switch', () => {
    it('says its name and its state, and reports the new state', () => {
        const onChange = vi.fn();
        const { rerender } = render(<Switch checked={false} onChange={onChange} label="Show timer" />);
        const el = screen.getByRole('switch', { name: 'Show timer', checked: false });
        fireEvent.click(el);
        expect(onChange).toHaveBeenLastCalledWith(true);
        rerender(<Switch checked onChange={onChange} label="Show timer" />);
        fireEvent.click(screen.getByRole('switch', { name: 'Show timer', checked: true }));
        expect(onChange).toHaveBeenLastCalledWith(false);
    });

    it('does nothing while disabled, and never submits a form', () => {
        const onChange = vi.fn();
        const onSubmit = vi.fn(e => e.preventDefault());
        const { rerender } = render(<form onSubmit={onSubmit}><Switch checked={false} onChange={onChange} label="A" disabled /></form>);
        fireEvent.click(screen.getByRole('switch'));
        expect(onChange).not.toHaveBeenCalled();
        rerender(<form onSubmit={onSubmit}><Switch checked={false} onChange={onChange} label="A" /></form>);
        fireEvent.click(screen.getByRole('switch'));
        expect(onChange).toHaveBeenCalledOnce();
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it('is 44 px tall under a finger', () => {
        render(<Switch checked onChange={() => {}} label="A" />);
        expect(screen.getByRole('switch').className).toContain('pointer-coarse:min-h-11');
    });
});
