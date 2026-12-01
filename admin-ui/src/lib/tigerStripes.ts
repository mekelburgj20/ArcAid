/**
 * The Speegle theme's tiger stripes (G38; LeonSpeegle's ask, owner picked
 * "option D, Long" from mockups on 2026-12-01): navy stripes coming in from
 * both edges, over amber ones across the whole page. Pure: SVG path data for
 * a viewport, drawn by `components/TigerFloor.tsx`.
 *
 * Seeded, so the coat is the same on every visit. Each side has its own seed
 * and draws from the top down, so a taller screen only adds stripes below the
 * ones already there. The seeds are the approved art: changing one redraws it.
 */

import type { TigerColumn } from './tigerColumn';

/** Below this width (px) the page has no side margins to speak of. */
const PHONE = 640;
/** A side margin narrower than this (px) has no room for the long flanks. */
const MIN_MARGIN = 80;

type Point = { x: number; y: number; sharp?: boolean };
type Random = () => number;

function random(seed: number): Random {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** A closed smooth outline (Catmull-Rom as cubic beziers) that keeps `sharp` points pointed. */
function outline(points: Point[]): string {
  const n = points.length;
  let d = `M${round(points[0].x)} ${round(points[0].y)}`;
  for (let i = 0; i < n; i++) {
    const p1 = points[i];
    const p2 = points[(i + 1) % n];
    const p0 = p1.sharp ? p1 : points[(i - 1 + n) % n];
    const p3 = p2.sharp ? p2 : points[(i + 2) % n];
    d += `C${round(p1.x + (p2.x - p0.x) / 6)} ${round(p1.y + (p2.y - p0.y) / 6)} `
      + `${round(p2.x - (p3.x - p1.x) / 6)} ${round(p2.y - (p3.y - p1.y) / 6)} ${round(p2.x)} ${round(p2.y)}`;
  }
  return `${d}Z`;
}

/** A brush stroke along `at(t)`, `half(t)` px either side, pointed wherever that is 0. */
function stroke(at: (t: number) => Point, half: (t: number) => number, steps: number): string {
  const up: Point[] = [];
  const down: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = at(t);
    const next = at(Math.min(1, t + 0.01));
    const prev = at(Math.max(0, t - 0.01));
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const l = Math.hypot(dx, dy) || 1;
    const h = half(t);
    const sharp = i === 0 || i === steps;
    if (h < 0.05) { up.push({ ...p, sharp }); continue; }
    up.push({ x: p.x - (dy / l) * h, y: p.y + (dx / l) * h, sharp });
    down.push({ x: p.x + (dy / l) * h, y: p.y - (dx / l) * h, sharp });
  }
  return outline([...up, ...down.reverse()]);
}

/** `half`, closed to a point at the tip. */
const tipped = (half: (t: number) => number) => (t: number) => (t > 0.995 ? 0 : half(t));

type Side = 1 | -1;

/** One side of long and short stripes in turn, with forks and loose slivers. `reach(y)` is the furthest a tip goes. */
function flank({ W, H, side, seed, reach, gap, thick }: {
  W: number; H: number; side: Side; seed: number; reach: (y: number) => number; gap: number; thick: number;
}): string {
  const r = random(seed);
  const X = (x: number) => (side === 1 ? x : W - x);
  const out: string[] = [];
  let y = -20 + r() * 20;
  for (let k = 0; y < H + 60; k++) {
    const max = reach(y);
    const long = k % 2 === 0;
    const len = max * (long ? 0.8 + r() * 0.2 : 0.42 + r() * 0.22);
    const th = thick * (long ? 0.85 + r() * 0.4 : 0.55 + r() * 0.3);
    const drop = len * (0.1 + r() * 0.16);
    const bow = (r() - 0.35) * th * 2.2;
    const ph = r() * 6;
    const y0 = y;
    const at = (t: number) => ({
      x: X(-14 + (len + 14) * t),
      y: y0 + drop * t * t + Math.sin(t * Math.PI) * bow + Math.sin(t * 7 + ph) * th * 0.16,
    });
    const half = (t: number) => (th / 2) * (0.72 + 0.5 * Math.sin(Math.min(1, t * 1.5) * Math.PI * 0.75))
      * Math.pow(1 - t, 0.62) * (1 + 0.1 * Math.sin(t * 11 + ph));
    out.push(stroke(at, tipped(half), 14));
    if (long && r() < 0.72) { // a fork
      const t0 = 0.22 + r() * 0.2;
      const b = at(t0);
      const way = r() < 0.6 ? 1 : -1;
      const bl = len * (0.34 + r() * 0.2);
      const bd = gap * (0.3 + r() * 0.14) * way;
      const branch = (t: number) => ({ x: b.x + side * bl * t, y: b.y + bd * Math.pow(t, 0.75) + drop * 0.5 * t });
      out.push(stroke(branch, tipped(t => half(t0) * 0.8 * Math.pow(1 - t, 0.7)), 10));
    }
    if (!long && max > 90) { // a loose sliver past the tip
      const sx = len + max * (0.05 + r() * 0.1);
      const sl = Math.min(max - sx, max * (0.14 + r() * 0.26));
      const sh = th * (0.16 + r() * 0.12);
      const tilt = 0.02 + r() * 0.3;
      const curl = (r() - 0.5) * 3;
      const fat = 0.5 + r() * 0.5;
      if (sl > 24 && r() < 0.8) {
        const sy = y0 + drop + (r() - 0.5) * gap * 0.3;
        const sliver = (t: number) => ({ x: X(sx + sl * t), y: sy + sl * tilt * t + Math.sin(t * Math.PI) * sh * curl });
        out.push(stroke(sliver, t => sh * Math.sin(Math.PI * Math.pow(t, fat)), 12));
      }
    }
    y += gap * (0.8 + r() * 0.4) * (long ? 0.62 : 0.56);
  }
  return out.join('');
}

/**
 * Stripes of random length, for a page with no side margins: from `min` to
 * `max` px, no two neighbours alike (even rows read as teeth). The right side
 * gives way to the left, so facing tips never run into each other.
 */
function scatter({ W, H, seeds, min, max, gap, thick }: {
  W: number; H: number; seeds: [left: number, right: number]; min: number; max: number; gap: number; thick: number;
}): string {
  const out: string[] = [];
  const left: { y: number; len: number }[] = [];
  for (const side of [1, -1] as const) {
    const r = random(side === 1 ? seeds[0] : seeds[1]);
    const X = (x: number) => (side === 1 ? x : W - x);
    let prev = -1;
    for (let y = -10 + r() * gap * (side === 1 ? 0.4 : 1); y < H + 40;) {
      let len: number;
      let tries = 0;
      do { len = min + (max - min) * Math.pow(r(), 1.25); } while (Math.abs(len - prev) < (max - min) * 0.2 && ++tries < 20);
      prev = len;
      const k = (len - min) / (max - min);
      const drop = len * (0.06 + r() * 0.2) * (r() < 0.22 ? -0.5 : 1);
      if (side === 1) left.push({ y: y + drop, len });
      else for (const p of left) if (Math.abs(p.y - (y + drop)) < gap * 0.6) len = Math.min(len, Math.max(min, W * 0.9 - p.len));
      const th = thick * (0.6 + 0.55 * k + (r() - 0.5) * 0.4);
      const bow = (r() - 0.4) * th * 1.8;
      const ph = r() * 6;
      const y0 = y;
      const L = len;
      const at = (t: number) => ({
        x: X(-10 + (L + 10) * t),
        y: y0 + drop * t * t + Math.sin(t * Math.PI) * bow + Math.sin(t * 6 + ph) * th * 0.14,
      });
      const half = (t: number) => (th / 2) * (0.75 + 0.45 * Math.sin(Math.min(1, t * 1.5) * Math.PI * 0.75)) * Math.pow(1 - t, 0.65);
      out.push(stroke(at, tipped(half), 14));
      if (k > 0.4 && r() < 0.45) { // a fork
        const t0 = 0.25 + r() * 0.2;
        const b = at(t0);
        const bl = L * (0.3 + r() * 0.2);
        const bd = gap * (0.2 + r() * 0.12) * (r() < 0.7 ? 1 : -1);
        const branch = (t: number) => ({ x: b.x + side * bl * t, y: b.y + bd * Math.pow(t, 0.8) + drop * 0.3 * t });
        out.push(stroke(branch, tipped(t => half(t0) * 0.75 * Math.pow(1 - t, 0.7)), 10));
      }
      y += gap * (0.55 + r() * 0.95);
    }
  }
  return out.join('');
}

function navy(W: number, H: number, column: TigerColumn): string {
  if (W < PHONE) return scatter({ W, H, seeds: [5501, 1155006760], min: W * 0.09, max: W * 0.62, gap: 70, thick: 15 });
  const margin = column === 'cards' ? Infinity : (W - column) / 2;
  if (margin < MIN_MARGIN) return scatter({ W, H, seeds: [777, 964075907], min: 50, max: W * 0.2, gap: 104, thick: 30 });
  const far = Math.min(margin - 4, W * 0.275);
  const both = { W, H, reach: () => far, gap: 104, thick: 36 };
  return flank({ ...both, side: 1, seed: 4711 }) + flank({ ...both, side: -1, seed: 90210 });
}

function amber(W: number, H: number): string {
  const both = W < PHONE ? { W, H, gap: 74, thick: 22 } : { W, H, gap: 112, thick: 38 };
  return flank({ ...both, side: 1, seed: 1337, reach: y => W * (0.5 + 0.07 * Math.sin(y / 90)) })
    + flank({ ...both, side: -1, seed: 2024, reach: y => W * (0.46 - 0.07 * Math.sin(y / 90)) });
}

/** The coat for a `width` by `height` viewport: path data for each colour, and the page-coloured edge (px) round the navy. */
export function tigerStripes(width: number, height: number, column: TigerColumn): { amber: string; navy: string; edge: number } {
  return { amber: amber(width, height), navy: navy(width, height, column), edge: width < PHONE ? 2.5 : 5 };
}
