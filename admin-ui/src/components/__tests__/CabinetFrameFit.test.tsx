import { describe, it, expect, afterEach, vi } from 'vitest';
import { render } from '@testing-library/react';
import { FitTitle } from '../cabinetFrame/shared';
import Dmd from '../cabinetFrame/Dmd';
import { CABINET_DMD_DOT_RECT } from '../../lib/cabinetFrameTypes';
import { refitAll } from '../cabinetFrame/fit';
import { DMD_DOTS_RING, DMD_FOOT_TOP, DMD_HEAD_TOP, DMD_MARGIN, DMD_TITLE_BOTTOM, DMD_VISIBLE } from '../cabinetFrame/dmdLayout';

/**
 * jsdom has no layout, so the metrics are faked from the element's own
 * --cf-fit (what FitTitle sets): a title that is `wide` px at scale 1 and
 * `lineH` px tall per line at scale 1. This pins the SEARCH (shrink on one
 * line, then wrap and keep shrinking until two lines fit above the dot
 * window); the real pixels are checked by the screenshots (dmd-long).
 */

const fit = (el: HTMLElement) => parseFloat(el.style.getPropertyValue('--cf-fit') || '1');

function fakeLayout(wide: number, boxW: number, lineH: number, overflow = 0) {
    const lines = (el: HTMLElement) => (el.style.whiteSpace === 'nowrap' ? 1 : Math.ceil((wide * fit(el)) / boxW));
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.style.whiteSpace === 'nowrap' ? wide * fit(this) : boxW;
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(boxW);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return (lines(this) + overflow) * lineH * fit(this);
    });
    const cs = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation(((el: Element) => {
        const real = cs(el);
        const f = fit(el as HTMLElement);
        return new Proxy(real, {
            get: (t, p) => (p === 'fontSize' ? `${100 * f}px` : p === 'lineHeight' ? `${lineH * f}px` : Reflect.get(t, p)),
        });
    }) as typeof window.getComputedStyle);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('FitTitle', () => {
    it('shrinks a long title on one line first, and does not wrap while that fits', () => {
        fakeLayout(2000, 1776, 130);
        const { getByText } = render(<FitTitle minScale={0.3} maxLines={2}>A LONG TITLE</FitTitle>);
        const el = getByText('A LONG TITLE');
        expect(el.style.whiteSpace).toBe('nowrap');
        expect(fit(el)).toBeLessThanOrEqual(0.89);
    });

    it('wraps to at most two lines, shrinking until it ends above the limit', () => {
        fakeLayout(7000, 1776, 130); // needs ~4 lines at scale 1; one line only below 0.25
        const { getByText } = render(<FitTitle minScale={0.3} maxLines={2}>A VERY LONG TITLE</FitTitle>);
        const el = getByText('A VERY LONG TITLE');
        expect(el.style.whiteSpace).toBe('normal');
        const lines = Math.ceil((7000 * fit(el)) / 1776);
        expect(lines).toBeLessThanOrEqual(2);
        expect(fit(el)).toBeLessThan(0.6); // below the backglass's 60% floor
        expect(fit(el)).toBeGreaterThanOrEqual(0.3);
    });

    it('takes the largest size that wraps to two lines, though the face is taller than its line box (W145)', () => {
        // Two lines fit from 0.48 down. The face overflows its line box by a tenth of a line,
        // which used to fail the two-line test at every size and leave the title at the 0.3 floor.
        fakeLayout(7400, 1776, 130, 0.1);
        const { getByText } = render(<FitTitle minScale={0.3} maxLines={2}>A TITLE FOR TWO LINES</FitTitle>);
        const el = getByText('A TITLE FOR TWO LINES');
        expect(el.style.whiteSpace).toBe('normal');
        expect(fit(el)).toBe(0.48);
    });

    it('fits again when the page asks, on the layout as it is then (W145)', () => {
        // At mount the kit's sizes are not in yet: the title measures small and is judged to fit.
        let wide = 300;
        vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) { return wide * fit(this); });
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1776);
        const { getByText, unmount } = render(<FitTitle minScale={0.3} maxLines={2}>LEGENDS UNCHAINED VPX LEAGUE</FitTitle>);
        const el = getByText('LEGENDS UNCHAINED VPX LEAGUE');
        expect(fit(el)).toBe(1);
        // The kit and its display face arrive: the same title is now far wider than its box.
        wide = 2765;
        refitAll();
        expect(fit(el)).toBe(0.64);
        expect(2765 * fit(el)).toBeLessThanOrEqual(1777);
        // A title that has left the page is no longer fitted.
        unmount();
        el.style.setProperty('--cf-fit', '1');
        refitAll();
        expect(fit(el)).toBe(1);
    });
});

describe('DMD header band', () => {
    it('puts the title above the dot window and the dot window above the footer', () => {
        const { container } = render(
            <Dmd input={{ kind: 'dmd', screen: 'card', data: {
                roomName: 'R', kindLabel: 'K', table: 'THE GETAWAY: HIGH SPEED II SPECIAL COLLECTORS EDITION WITH A VERY LONG NAME',
                artUrl: null, endsText: 'ENDS IN 2D', attemptsText: null, practice: false, rows: [], playersText: '', footerRight: '',
            } }} />,
        );
        // The title is told to stop above the dot window's top edge, in two lines at most.
        const title = container.querySelector('.cf-dmd-title') as HTMLElement;
        expect(title).toBeTruthy();
        const foot = container.querySelector('.cf-dmd-foot') as HTMLElement;
        expect(foot).toBeTruthy();
        expect(title.parentElement?.style.top).toBe(`${DMD_HEAD_TOP}px`);
        expect(foot.style.top).toBe(`${DMD_FOOT_TOP}px`);
    });

    it('keeps the header, the dot window and the footer inside what the cabinet window shows (W145)', () => {
        const R = CABINET_DMD_DOT_RECT;
        // The 4KP hides about 70 px at the top and 75 at the bottom of the 1200 px panel.
        expect(DMD_HEAD_TOP).toBeGreaterThanOrEqual(DMD_VISIBLE.top + DMD_MARGIN);
        // header, then the dot window's border, then the dot window, then the footer
        expect(DMD_TITLE_BOTTOM).toBeLessThan(R.y - DMD_DOTS_RING);
        expect(DMD_TITLE_BOTTOM - DMD_HEAD_TOP).toBeGreaterThanOrEqual(230); // a label line and a full-size title line
        expect(DMD_FOOT_TOP).toBeGreaterThan(R.y + R.h + DMD_DOTS_RING);
        // The footer's chips are 180 px tall with their top margin (the screenshots measure 916 to 1044).
        expect(DMD_FOOT_TOP + 180).toBeLessThanOrEqual(DMD_VISIBLE.bottom - DMD_MARGIN);
        // The dot window's border stays clear of the hidden left edge.
        expect(R.x - DMD_DOTS_RING).toBeGreaterThan(DMD_VISIBLE.left);
        expect(R.x + R.w + DMD_DOTS_RING).toBeLessThan(DMD_VISIBLE.right);
    });

    it('footer chips stay on one row and shrink together; an empty footer line draws no chip', () => {
        // The row is 1776 px; its chips need 2400 px at scale 1 (a long table name beside "YOU ARE CHECKED IN").
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1776);
        vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
            const f = parseFloat(this.style.getPropertyValue('--cf-foot-fit') || '1');
            return this.classList.contains('cf-dmd-foot') ? 2400 * f : 0;
        });
        const { container } = render(
            <Dmd input={{ kind: 'dmd', screen: 'event', data: {
                eventName: 'E', stateLabel: 'LIVE', roundLabel: 'ROUND 2', table: 'BACK TO THE FUTURE: THE PINBALL (DATA EAST 1990)', artUrl: null,
                startText: '8:30 PM', endText: '9:00 PM', checkedIn: true, footerLeft: '', footerRight: '',
            } }} />,
        );
        const foot = container.querySelector('.cf-dmd-foot') as HTMLElement;
        const k = parseFloat(foot.style.getPropertyValue('--cf-foot-fit'));
        expect(2400 * k).toBeLessThanOrEqual(1777);
        expect(k).toBeGreaterThan(0.7); // the largest scale that fits, not the floor
        const chips = Array.from(foot.querySelectorAll('.aw-chip')) as HTMLElement[];
        expect(chips).toHaveLength(2);
        for (const c of chips) expect(c.style.fontSize).toContain('var(--cf-foot-fit, 1)');

        const standings = render(
            <Dmd input={{ kind: 'dmd', screen: 'standings', data: {
                roomName: 'R', title: 'SEASON 6', subtitle: null, rows: [], footerLeft: '', footerRight: '',
            } }} />,
        );
        expect(standings.container.querySelectorAll('.cf-dmd-foot .aw-chip')).toHaveLength(0);
    });
});
