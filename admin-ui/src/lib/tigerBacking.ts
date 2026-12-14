/**
 * Keeps a page readable over the Speegle theme's tiger stripes (G38). That
 * theme's ink is dark blue, so text on a navy stripe is invisible (1.16:1),
 * and the page scrolls over stripes that stay put, so the stripes can't be
 * drawn around it. Everything that sits straight on the page gets a backing in
 * the page's own yellow instead.
 *
 * `backPage(floor)` looks at how each thing is actually painted (never at
 * class names, so a new page is covered without knowing about this) and marks
 * it for the "Tiger floor" rules in index.css:
 *   data-tiger-fill   a see-through fill with text in it, or an unfilled
 *                     button or field: made solid, in `--tiger-fill`
 *   data-tiger-text   bare text: `band` (a smooth label a line tall), `ends`
 *                     (a band that also reaches past both ends, only where no
 *                     other text touches it: it would cut that text's
 *                     letters), `ring` (an outline, for big text, text already
 *                     underlined, and text that shares its element with
 *                     something solid) or `outline` (text with its own paint:
 *                     gradient and glowing room titles)
 *   data-tiger-icon   a bare icon
 *
 * It only ever sets those attributes, that custom property and (while it
 * reads a colour) `style.transition`. It must never wrap, move or add a node:
 * React owns them.
 *
 * Changes are marked in the MutationObserver's callback, which runs before the
 * next paint, so new text is never seen without its backing. It works down
 * from the change and stops at anything solid, so a long list costs little
 * (Picks, 16,000 elements, was 1.3 s a change without that). The returned
 * function stops it and takes every mark off again.
 */

const FILL = 'data-tiger-fill';
const TEXT = 'data-tiger-text';
const ICON = 'data-tiger-icon';
const MARKED = `[${FILL}], [${TEXT}], [${ICON}]`;

/**
 * Things that paint their own surface with a sibling layer, which an ancestor walk can't see.
 * `data-on-page`: a card slot that paints none (the compact ranking list).
 */
const OWN_SURFACE = '.scoreboard-card-slot:not([data-on-page]), .sb-theme-scope, .sb-on-art, [class*="sb-pile"]';
/** Never text on the page. */
const NOT_TEXT = 'style, script, noscript, template, option';
/** The parts of an inline style that change how, or whether, something is painted. */
const PAINT = /display|visibility|background|(^|[\s;-])color/;
const FIELD = 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea';

/** Text at least this big (px) takes the outline: a band behind it reads as a box. */
const BIG_TEXT = 19;
/** Ink closer than this to the page colour (white, gold) was never meant for it, so a backing would hide it. */
const MIN_INK_CONTRAST = 2;

type Rgba = [r: number, g: number, b: number, a: number];
type ColorReader = (...layers: string[]) => Rgba;

/**
 * Reads any CSS colour the browser can paint (oklch, color-mix...), painted in
 * order, as bytes plus an alpha of 0..1. Null when the browser can't be
 * trusted to say: no canvas, or a privacy mode that scrambles what it reads.
 */
function makeColorReader(): ColorReader | null {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const cache = new Map<string, Rgba>();
  const read: ColorReader = (...layers) => {
    const key = layers.join('|');
    let hit = cache.get(key);
    if (!hit) {
      ctx.clearRect(0, 0, 1, 1);
      for (const layer of layers) {
        ctx.fillStyle = 'transparent'; // an unknown colour would keep the last one
        ctx.fillStyle = layer;
        ctx.fillRect(0, 0, 1, 1);
      }
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      hit = [r, g, b, a / 255];
      if (cache.size > 500) cache.clear();
      cache.set(key, hit);
    }
    return hit;
  };
  const known: [string, Rgba][] = [['rgb(200, 100, 20)', [200, 100, 20, 1]], ['rgb(10, 60, 220)', [10, 60, 220, 1]], ['transparent', [0, 0, 0, 0]]];
  return known.every(([color, want]) => read(color).every((v, i) => Math.abs(v - want[i]) <= (i === 3 ? 0.02 : 4))) ? read : null;
}

function luminance([r, g, b]: Rgba): number {
  const [lr, lg, lb] = [r, g, b].map(v => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const clipsToText = (s: CSSStyleDeclaration) =>
  (s.backgroundClip || s.getPropertyValue('-webkit-background-clip')) === 'text';
const isGradientOnly = (image: string) => image.includes('gradient(') && !image.includes('url(');
const hasText = (n: Node | null) => !!n && !!n.textContent?.trim();

function clear(root: Element) {
  for (const el of [root, ...root.querySelectorAll(MARKED)]) {
    if (el.hasAttribute(FILL)) (el as HTMLElement).style.removeProperty('--tiger-fill');
    el.removeAttribute(FILL);
    el.removeAttribute(TEXT);
    el.removeAttribute(ICON);
  }
}

/** Marks everything after `floor` in its parent, and keeps it marked. Returns the undo, or null when colours can't be read. */
export function backPage(floor: Element): (() => void) | null {
  const layout = floor.parentElement;
  const read = makeColorReader();
  if (!layout || !read) return null;
  /** The page's own colour, read each time: the theme's class can land just after this starts. */
  const pageColor = () => getComputedStyle(floor).getPropertyValue('--color-deep').trim();
  /** Filled while the pointer was over them, so maybe in their hover colour. */
  const hovered = new Set<Element>();

  const isSolid = (el: Element, s: CSSStyleDeclaration) => el.matches(OWN_SURFACE) || el.hasAttribute(FILL)
    || (!clipsToText(s) && (read(s.backgroundColor)[3] > 0.99 || s.backgroundImage.includes('url(')));

  /** The solid colour a see-through box or an unfilled button needs, or null when it needs none. */
  const fillFor = (el: HTMLElement, s: CSSStyleDeclaration, page: string): string | null => {
    // A wash laid over other things, not a box of its own, would hide them.
    if (clipsToText(s) || (s.pointerEvents === 'none' && (s.position === 'absolute' || s.position === 'fixed'))) return null;
    const field = el.matches(FIELD);
    const tinted = read(s.backgroundColor)[3] > 0.02 || isGradientOnly(s.backgroundImage);
    const bordered = parseFloat(s.borderTopWidth) > 0 && parseFloat(s.borderLeftWidth) > 0;
    if (!tinted && !(bordered && (field || el.matches('button, button > span, a, [role="tab"]')))) return null;
    if (!field && !hasText(el)) return null;
    const [r, g, b] = read(page, s.backgroundColor);
    return `rgb(${r}, ${g}, ${b})`;
  };

  const textMark = (el: Element, s: CSSStyleDeclaration, page: string, holdsSolid: boolean): string | null => {
    if (clipsToText(s)) return 'outline';
    if (contrast(read(page, s.color), read(page)) < MIN_INK_CONTRAST) return null;
    if (s.textShadow.includes('px') && !el.closest(`[${TEXT}]`)) return 'outline';
    // A band is painted behind everything in the element, solid badges included.
    if (parseFloat(s.fontSize) >= BIG_TEXT || s.textDecorationLine.includes('line') || holdsSolid) return 'ring';
    const alone = el.childNodes.length === 1
      && (!s.display.startsWith('inline') || (!hasText(el.previousSibling) && !hasText(el.nextSibling)));
    return alone ? 'ends' : 'band';
  };

  /**
   * Works down from `el`, which is on the bare page, and stops at anything
   * solid or hidden: nothing in there can meet a stripe, and on a long page
   * that is nearly all of it. Says whether it met something solid with text.
   */
  const visit = (el: Element, page: string, marks: [Element, string][]): boolean => {
    if (el instanceof SVGElement) {
      // An icon laid over a search box sits on the box, its sibling.
      if (!el.parentElement?.querySelector(':scope > input')) el.setAttribute(ICON, '');
      return false;
    }
    if (!(el instanceof HTMLElement) || el.matches(NOT_TEXT)) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none') return false;
    if (isSolid(el, s)) return hasText(el);
    const fill = fillFor(el, s, page);
    if (fill) {
      el.style.setProperty('--tiger-fill', fill);
      el.setAttribute(FILL, '');
      if (el.matches(':hover')) hovered.add(el);
      return hasText(el);
    }
    let holdsSolid = false;
    let ownText = false;
    for (const child of el.childNodes) {
      if (child instanceof Element) holdsSolid = visit(child, page, marks) || holdsSolid;
      else if (child.nodeType === Node.TEXT_NODE && hasText(child)) ownText = true;
    }
    if (ownText) {
      const mark = textMark(el, s, page, holdsSolid);
      if (mark) marks.push([el, mark]);
    }
    return holdsSolid;
  };

  /** Marks `root` and everything in it. `changed`: what has just changed and may be fading to a new colour. */
  const mark = (root: Element, changed: Iterable<Element> = []) => {
    const page = pageColor();
    if (!page) return;
    // Colours are read at rest. Halfway through a fade, a see-through button can still look solid.
    const still = new Set<HTMLElement>();
    for (const el of [root, ...root.querySelectorAll(`[${FILL}]`), ...changed]) if (el instanceof HTMLElement) still.add(el);
    const was = [...still].map(el => [el, el.style.transition] as const);
    for (const [el] of was) el.style.transition = 'none';
    clear(root);
    let bare = true;
    for (let up = root.parentElement; up && up !== layout && bare; up = up.parentElement) bare = !isSolid(up, getComputedStyle(up));
    // Decided first, marked after: a mark changes what the next one would read.
    const marks: [Element, string][] = [];
    if (bare) visit(root, page, marks);
    for (const [el, kind] of marks) el.setAttribute(TEXT, kind);
    for (const [el] of was) void getComputedStyle(el).backgroundColor; // settle before fades come back on
    for (const [el, transition] of was) el.style.transition = transition;
    observer.takeRecords(); // our own changes to `style`
  };
  const markAll = () => {
    for (let el = floor.nextElementSibling; el; el = el.nextElementSibling) mark(el);
  };

  /** Re-marks around each element (a mark depends on what is beside it too), each part of the page once. */
  const markAround = (elements: Iterable<Element>) => {
    const changed = [...elements].filter(el => el.isConnected && layout.contains(el) && !floor.contains(el) && !el.closest(OWN_SURFACE));
    if (changed.includes(layout)) { markAll(); return; }
    const roots = new Set(changed.map(el => (el.parentElement && el.parentElement !== layout ? el.parentElement : el)));
    for (const root of roots) {
      let inside = false;
      for (let up = root.parentElement; up && !inside; up = up.parentElement) inside = roots.has(up);
      if (!inside) mark(root, changed);
    }
  };

  const observer = new MutationObserver(records => {
    if (records.some(r => r.target === document.documentElement)) { markAll(); return; }
    const changed = new Set<Element>();
    for (const { target, type, attributeName, oldValue } of records) {
      const el = target instanceof Element ? target : target.parentElement;
      // Things that move do it through `style`, many times a second. Only its paint matters here.
      if (type === 'attributes' && attributeName === 'style' && !PAINT.test(`${oldValue} ${el?.getAttribute('style')}`)) continue;
      if (el) changed.add(el);
    }
    if (changed.size) markAround(changed);
  });
  /** A breakpoint shows and hides things with no change to the page itself. */
  let resizing = 0;
  const onResize = () => { resizing ||= requestAnimationFrame(() => { resizing = 0; markAll(); }); };
  /** A whole-theme switch fades every colour on the page, so look again as each one lands. */
  let landed = new Set<Element>();
  let frame = 0;
  const onFadeEnd = (e: Event) => {
    const { propertyName, target } = e as TransitionEvent;
    if (!(target instanceof Element) || (propertyName !== 'background-color' && propertyName !== 'color')) return;
    if (target.matches(':hover')) return;
    landed.add(target);
    frame ||= requestAnimationFrame(() => {
      const elements = landed;
      landed = new Set();
      frame = 0;
      markAround(elements);
    });
  };
  const onPointerOut = () => {
    const left = [...hovered].filter(el => !el.isConnected || !el.matches(':hover'));
    for (const el of left) hovered.delete(el);
    if (left.length) markAround(left);
  };

  markAll();
  observer.observe(layout, {
    childList: true, subtree: true, characterData: true,
    attributes: true, attributeOldValue: true, attributeFilter: ['class', 'style', 'hidden'],
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  layout.addEventListener('transitionend', onFadeEnd);
  layout.addEventListener('pointerout', onPointerOut);
  window.addEventListener('resize', onResize);

  return () => {
    observer.disconnect();
    layout.removeEventListener('transitionend', onFadeEnd);
    layout.removeEventListener('pointerout', onPointerOut);
    window.removeEventListener('resize', onResize);
    cancelAnimationFrame(frame);
    cancelAnimationFrame(resizing);
    clear(layout);
  };
}
