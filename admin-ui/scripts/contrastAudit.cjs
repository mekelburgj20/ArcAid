#!/usr/bin/env node
/*
 * Theme contrast audit (v2.131.2; the accent text bar since v2.263.0, G29).
 *
 * Parses every theme block in src/index.css (the `@theme` default plus every
 * `.theme-*` class that sets `--color-deep`) and computes the WCAG 2.x
 * contrast ratio of the text and accent tokens against the background tokens.
 *
 * The bar, in every theme:
 *   - primary and muted clear 4.5:1 on deep, surface and raised;
 *   - faint clears 4.5:1 on deep and surface (it carries real content);
 *   - every accent that is used as TEXT (the seven neon tokens, lead and
 *     second) clears 4.5:1 on deep and surface. A `var()` value is resolved
 *     inside its theme, so `--color-lead: var(--color-neon-magenta)` is judged
 *     as that theme's magenta.
 *   - the button ink (lead and coral, each pulled 20% toward `--color-primary`
 *     in oklab, as `ink-lead` / `ink-danger` do) clears 4.5:1 on a 10% fill
 *     of its own colour over deep and surface.
 * The script exits 1 when anything misses. `src/__tests__/themeContrast.test.ts`
 * runs the same `auditCss` and fails on the same misses.
 *
 * The marks on a score row (B18: the AW and Pass / Flagged chips, the check and
 * the warning) have their own check, `markAudit`, on every background they are
 * drawn on.
 *
 * The carpet floor (G29, v2.264.0) has its own check, `floorAudit`: for every
 * theme it computes the strongest allowed floor opacity from the palette and
 * fails when the "Carpet floor" block declares a stronger one (see the
 * section below).
 *
 * No dependencies: oklch -> Oklab -> linear sRGB -> sRGB is done inline.
 *
 * Usage:  node admin-ui/scripts/contrastAudit.cjs [--all]
 *   (default prints the text tokens; --all adds the accent rows. Either way
 *   every token is checked and counted.)
 */

const fs = require('fs');
const path = require('path');

const CSS = path.join(__dirname, '..', 'src', 'index.css');

// ── colour math ────────────────────────────────────────────────────────────

function oklchToRgb(L, C, hDeg) {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [lr, lg, lb].map(clampLinear);
}

function clampLinear(v) {
  return Math.min(1, Math.max(0, v));
}

function linearToSrgb(c) {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Parse a CSS colour value we care about -> [r,g,b] in 0..1 sRGB, or null. */
function parseColor(value) {
  const v = value.trim();
  let m = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)$/i.exec(v);
  if (m) {
    const [, L, C, h] = m;
    return oklchToRgb(parseFloat(L) / 100, parseFloat(C), parseFloat(h)).map(linearToSrgb);
  }
  m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => x / 255);
  }
  m = /^#([0-9a-f]{3})$/i.exec(v);
  if (m) {
    return m[1].split('').map((c) => parseInt(c + c, 16) / 255);
  }
  return null;
}

function relLuminance(rgb) {
  const [r, g, b] = rgb.map(srgbToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg, bg) {
  const l1 = relLuminance(fg);
  const l2 = relLuminance(bg);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/** sRGB (0..1, gamma-encoded) -> Oklab. */
function srgbToOklab(rgb) {
  const [r, g, b] = rgb.map(srgbToLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Oklab -> sRGB (0..1, gamma-encoded, clamped). */
function oklabToSrgb([L, a, b]) {
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => linearToSrgb(clampLinear(v)));
}

/** `color-mix(in oklab, from (1-t), to t)`. */
function mixOklab(from, to, t) {
  const a = srgbToOklab(from);
  const b = srgbToOklab(to);
  return oklabToSrgb(a.map((v, i) => v * (1 - t) + b[i] * t));
}

/** A fill of `alpha` over a background: alpha compositing on the encoded channels. */
function overlay(fg, bg, alpha) {
  return fg.map((v, i) => alpha * v + (1 - alpha) * bg[i]);
}

// ── CSS parsing ────────────────────────────────────────────────────────────

/** The text inside the block that starts at `idx`, comments removed. */
function blockBody(src, idx) {
  const open = src.indexOf('{', idx);
  if (open < 0) return '';
  let depth = 0;
  let end = open;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  return src.slice(open + 1, end).replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Pull `--token: value;` declarations out of the block that starts at `idx`. */
function readBlock(src, idx) {
  const body = blockBody(src, idx);
  const out = {};
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m;
  while ((m = re.exec(body))) out[m[1]] = m[2].trim();
  return out;
}

/**
 * The default (`@theme`) plus every `.theme-x {` block that is a bare
 * single-class selector at line start and sets `--color-deep`. `own` is what
 * the block itself declares; `tokens` adds what it inherits from the default.
 * `scheme` is `light` when the block declares `color-scheme: light`, else
 * `dark` (the `html` default).
 */
function parseThemes(src) {
  const themes = [];
  const themeIdx = src.search(/^@theme\s*\{/m);
  if (themeIdx < 0) throw new Error('no @theme block found');
  const defaults = readBlock(src, themeIdx);
  themes.push({ name: 'dark (default)', own: defaults, tokens: defaults, scheme: 'dark' });

  const classRe = /^\.(theme-[a-z-]+)\s*\{/gm;
  let cm;
  const seen = new Set();
  while ((cm = classRe.exec(src))) {
    const name = cm[1];
    const own = readBlock(src, cm.index);
    if (!own['--color-deep']) continue; // helper blocks (scanlines, inputs, glows)
    if (seen.has(name)) continue;
    seen.add(name);
    const scheme = /(^|[;\s])color-scheme\s*:\s*light\b/.test(blockBody(src, cm.index)) ? 'light' : 'dark';
    themes.push({ name, own, tokens: { ...defaults, ...own }, scheme });
  }
  return themes;
}

/** Follow `var(--x)` inside one theme's tokens to a literal value. */
function resolveValue(tokens, value, depth = 0) {
  if (typeof value !== 'string') return undefined;
  const m = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(value.trim());
  if (!m) return value;
  if (depth > 8) return undefined;
  return resolveValue(tokens, tokens[m[1]], depth + 1);
}

// ── the audit ──────────────────────────────────────────────────────────────

const AA = 4.5;
const BGS = ['--color-deep', '--color-surface', '--color-raised'];
const TEXT = ['--color-primary', '--color-muted', '--color-faint'];
/** Every accent that appears as text somewhere: a status word, a tag, a rank. */
const ACCENTS = [
  '--color-neon-cyan',
  '--color-neon-magenta',
  '--color-neon-green',
  '--color-neon-amber',
  '--color-neon-purple',
  '--color-neon-coral',
  '--color-neon-blue',
  '--color-lead',
  '--color-second',
];

/** Lead and danger (coral) as button text: [label, token]. */
const BUTTONS = [
  ['lead', '--color-lead'],
  ['danger', '--color-neon-coral'],
];
/** The resting fill under a button's ink. */
const BUTTON_FILL = 0.1;

/** The backgrounds a token is judged on (v2.131.2 for the text tokens). */
function judgedOn(token) {
  return token === '--color-primary' || token === '--color-muted' ? BGS : BGS.slice(0, 2);
}

/**
 * Audit a stylesheet's text. Returns every theme's rows and the list of
 * failures (a ratio under 4.5:1 on a background the token is judged on, or a
 * value that does not parse).
 */
function auditCss(src) {
  const themes = parseThemes(src).map((theme) => {
    const bg = {};
    for (const b of BGS) bg[b] = parseColor(resolveValue(theme.tokens, theme.tokens[b]) || '');
    const rows = [...TEXT, ...ACCENTS].map((token) => {
      const raw = theme.tokens[token];
      const value = resolveValue(theme.tokens, raw);
      const rgb = parseColor(value || '');
      const ratios = {};
      for (const b of BGS) ratios[b] = rgb && bg[b] ? contrast(rgb, bg[b]) : NaN;
      const on = judgedOn(token);
      const fail = !rgb || on.some((b) => !(ratios[b] >= AA));
      return { token, raw, value, ratios, judgedOn: on, kind: TEXT.includes(token) ? 'text' : 'accent', fail };
    });
    // The button check: the ink (the token pulled 20% toward the theme's ink,
    // `ink-lead` / `ink-danger` in index.css) on a 10% fill of the token, over
    // surface and over deep.
    const primary = parseColor(resolveValue(theme.tokens, theme.tokens['--color-primary']) || '');
    for (const [label, token] of BUTTONS) {
      const value = resolveValue(theme.tokens, theme.tokens[token]);
      const rgb = parseColor(value || '');
      const ratios = {};
      for (const b of BGS.slice(0, 2)) {
        ratios[b] =
          rgb && primary && bg[b]
            ? contrast(mixOklab(rgb, primary, 0.2), overlay(rgb, bg[b], BUTTON_FILL))
            : NaN;
      }
      ratios['--color-raised'] = NaN;
      const fail = !rgb || !primary || BGS.slice(0, 2).some((b) => !(ratios[b] >= AA));
      rows.push({ token: `button:${label}`, raw: value, value, ratios, judgedOn: BGS.slice(0, 2), kind: 'button', fail });
    }
    return { name: theme.name, own: theme.own, rows };
  });
  const failures = [];
  for (const theme of themes) {
    for (const row of theme.rows) if (row.fail) failures.push({ theme: theme.name, ...row });
  }
  return { themes, failures };
}

// ── the carpet floor (G29, v2.264.0) ───────────────────────────────────────
//
// The floor is a faint pattern behind themed pages, painted in the theme's
// own colours (components/ThemeFloor.tsx). Text that sits on the bare page
// sits on it too, so each theme's floor is only as strong as its palette
// allows: the strongest of FLOOR_STEPS percent, capped per polarity, at which
// every FLOOR_TEXT token still clears 4.5:1 against the worst floor pixel. A
// floor pixel is `--color-deep` with one floor colour laid over it at that
// opacity (plain alpha blending in sRGB, as the browser composites). The
// floor colours are what the generated tiles paint with: lead, second, the two
// mixed in oklch, primary and muted (border and deep only shade the pinballs,
// and sit closer to the page than these do).
//
// The declared strength is read from the "Carpet floor" block in index.css:
// `.carpet-floor { opacity }` for the default theme and
// `.theme-x .carpet-floor { opacity }` (or `display: none`) per theme.

const FLOOR_STEPS = [16, 14, 12, 10, 8, 6, 5, 4, 3];
const FLOOR_CAP = { dark: 16, light: 12 };
const FLOOR_TEXT = ['--color-primary', '--color-muted', '--color-faint', '--color-neon-cyan', '--color-lead', '--color-second'];
const FLOOR_PAINT = ['lead', 'second', 'mix', 'primary', 'muted'];

/** A colour value as [L 0..1, C, h radians], or null. */
function toOklch(value) {
  const v = String(value || '').trim();
  const m = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)$/i.exec(v);
  if (m) return [parseFloat(m[1]) / 100, parseFloat(m[2]), (parseFloat(m[3]) * Math.PI) / 180];
  const rgb = parseColor(v);
  if (!rgb) return null;
  const [r, g, b] = rgb.map(srgbToLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const mm = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * mm - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * mm + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * mm - 0.808675766 * s;
  return [L, Math.hypot(A, B), Math.atan2(B, A)];
}

/** `color-mix(in oklch, a, b)`: half and half, the shorter way round the hue. */
function mixOklch(a, b) {
  const [L1, C1, h1] = toOklch(a);
  const [L2, C2, h2] = toOklch(b);
  let dh = h2 - h1;
  if (dh > Math.PI) dh -= 2 * Math.PI;
  if (dh < -Math.PI) dh += 2 * Math.PI;
  const h = C1 === 0 ? h2 : C2 === 0 ? h1 : h1 + dh / 2;
  return oklchToRgb((L1 + L2) / 2, (C1 + C2) / 2, (h * 180) / Math.PI).map(linearToSrgb);
}

/** `fg` over `bg` at `alpha`, both sRGB 0..1. */
function composite(bg, fg, alpha) {
  return bg.map((c, i) => c * (1 - alpha) + fg[i] * alpha);
}

/** Parse an `opacity` (0.08 or 8%) and `display: none` out of a rule body. */
function floorRule(body) {
  const out = {};
  const m = /(?:^|[;\s{])opacity\s*:\s*([\d.]+)(%?)/.exec(body);
  if (m) out.opacity = parseFloat(m[1]) / (m[2] ? 100 : 1);
  if (/(?:^|[;\s{])display\s*:\s*none\b/.test(body)) out.hidden = true;
  return out;
}

/** The declared floor: the base rule and each theme's rule, by theme name. */
function parseFloorRules(src) {
  const css = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const base = /^\.carpet-floor\s*\{([^}]*)\}/m.exec(css);
  const perTheme = new Map();
  const re = /^\.(theme-[a-z-]+)\s+\.carpet-floor\s*\{([^}]*)\}/gm;
  let m;
  while ((m = re.exec(css))) perTheme.set(m[1], { ...perTheme.get(m[1]), ...floorRule(m[2]) });
  return { base: base ? floorRule(base[1]) : null, perTheme };
}

/**
 * Every theme's floor: the allowed opacity (0 when even 3% fails), what the
 * stylesheet declares (0 when the theme hides it), the worst text-on-floor
 * ratio at the declared strength, and the failures (a declared opacity above
 * the allowed one, or no declaration at all).
 */
function floorAudit(src) {
  const { base, perTheme } = parseFloorRules(src);
  const rows = parseThemes(src).map((theme) => {
    const color = (token) => parseColor(resolveValue(theme.tokens, theme.tokens[token]) || '');
    const deep = color('--color-deep');
    const lead = resolveValue(theme.tokens, theme.tokens['--color-lead']);
    const second = resolveValue(theme.tokens, theme.tokens['--color-second']);
    const paints = {
      lead: color('--color-lead'),
      second: color('--color-second'),
      mix: lead && second && toOklch(lead) && toOklch(second) ? mixOklch(lead, second) : null,
      primary: color('--color-primary'),
      muted: color('--color-muted'),
    };
    const texts = FLOOR_TEXT.map((token) => [token, color(token)]);
    const broken = !deep || FLOOR_PAINT.some((p) => !paints[p]) || texts.some(([, rgb]) => !rgb);

    /** The lowest text-on-floor ratio at `alpha`, and which pair it is. */
    const worstAt = (alpha) => {
      let worst = { ratio: Infinity, text: '', paint: '' };
      if (broken) return { ratio: NaN, text: '', paint: '' };
      for (const p of FLOOR_PAINT) {
        const px = composite(deep, paints[p], alpha);
        for (const [token, rgb] of texts) {
          const ratio = contrast(rgb, px);
          if (ratio < worst.ratio) worst = { ratio, text: token, paint: p };
        }
      }
      return worst;
    };

    const cap = FLOOR_CAP[theme.scheme] ?? FLOOR_CAP.light;
    const allowed = broken ? 0 : (FLOOR_STEPS.filter((s) => s <= cap).find((s) => worstAt(s / 100).ratio >= AA) ?? 0);

    const key = theme.name === 'dark (default)' ? null : theme.name;
    const rule = { ...(base || {}), ...((key && perTheme.get(key)) || {}) };
    const hidden = !!rule.hidden;
    const declaredRaw = hidden ? 0 : rule.opacity;
    const declared = declaredRaw === undefined ? undefined : Math.round(declaredRaw * 10000) / 100;
    const at = declared ? worstAt(declared / 100) : null;
    const fail = broken || declared === undefined || declared > allowed;
    return { theme: theme.name, scheme: theme.scheme, cap, allowed, declared, hidden, worst: at, fail };
  });
  return { rows, failures: rows.filter((r) => r.fail) };
}

/**
 * The Speegle theme's tiger floor (G38): every text token and accent, and
 * lead and second, on the amber stripes that run under the page's text. The
 * navy ones are never judged: no ink of this theme can be read on them, so
 * src/lib/tigerBacking.ts backs whatever crosses one with the page's colour.
 */
function tigerAudit(src) {
  const rows = [];
  const css = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const floors = new Map([...css.matchAll(/^\.(theme-[a-z-]+)\s+\.tiger-floor\s*\{([^}]*)\}/gm)].map((m) => [m[1], m[2]]));
  for (const theme of parseThemes(src)) {
    const amber = parseColor(/--tiger-amber\s*:\s*([^;]+);/.exec(floors.get(theme.name) || '')?.[1].trim() || '');
    if (!amber) continue;
    for (const token of [...TEXT, ...ACCENTS]) {
      const rgb = parseColor(resolveValue(theme.tokens, theme.tokens[token]) || '');
      const ratio = rgb ? contrast(rgb, amber) : NaN;
      rows.push({ theme: theme.name, token, ratio, fail: !(ratio >= AA) });
    }
  }
  return { rows, failures: rows.filter((r) => r.fail) };
}

/**
 * The marks on a score row (B18). The chips are an ink on a 10% fill (the quit
 * chip on `raised`), on the plain grounds and on the game page's first-place
 * row. `cyan chip` is the engine, tournament and launcher-signed ones,
 * `purple chip` sync and midnight, `green chip` community; the bare check and
 * warning also sit on the score cards' row tints; the `--sb-on-dark-*` pair is
 * judged on the Showcase card, dark under every theme.
 *
 * A press on most of them opens a detail, so each is judged again as hovered
 * (`hover:brightness-(--sb-chip-hover)` in ChipDetail.tsx). The same token
 * moves the other things that answer a hover: a cyan text link, a solid cyan
 * button, an outlined button, and the tournament tag on a card (plain, and the
 * Arcade card's pill over the darkest and the brightest art). An avatar's
 * initial is `deep` on any of the seven accents.
 *
 * Two more sets that no accent rule covers: a cyan label on a pale cyan fill
 * (`.text-neon-cyan` beside a `bg-neon-cyan/…`, index.css) and the tournament
 * chips and tags, which keep fixed hues: the ranking card's over `deep`, the
 * Showcase card's over the glass card and over the brightest art. The same
 * inks name the groups on the rankings ticker, straight on `deep`.
 *
 * Last, every ink a ranking card or a classic card draws over its picture, at
 * the brightest grey `CardPicture` lets through.
 */
const EMERALD_500 = parseColor('oklch(69.6% 0.17 162.48)');
const AMBER_500 = parseColor('oklch(76.9% 0.188 70.08)');
/** [label, ink, fill (a token or a colour), fill alpha]. */
const CHIPS = [
  ['AW chip', '--color-witness', EMERALD_500, BUTTON_FILL],
  ['Flagged chip', '--color-flagged', AMBER_500, BUTTON_FILL],
  ['cyan chip', '--color-chip-cyan', '--color-neon-cyan', BUTTON_FILL],
  ['purple chip', '--color-chip-purple', '--color-neon-purple', BUTTON_FILL],
  ['green chip', '--color-chip-green', '--color-neon-green', BUTTON_FILL],
  ['quit chip', '--color-muted', '--color-raised', 1],
];
/** [fill, grounds]: at rest up to 20% anywhere, 25% as hovered. */
const CYAN_FILLS = [[0.2, ['deep', 'surface', 'raised']], [0.25, ['deep', 'surface']]];
/** [ink, fill]: `TAG_COLORS` in lib/tournamentColors.ts at 12%. */
const TOURNEY_CHIPS = [['gold', '#FFD700'], ['sky', '#00BFFF'], ['violet', '#AA00FF'], ['green', '#00FF88']];
const TOURNEY_FILL = 0x1f / 255;
/** `PICTURE_CEILING` in lib/pictureTone.ts (themeContrast.test.ts holds them equal). */
const PICTURE = [0.245, 0.245, 0.245];
/** The viewer's own row on a classic card: `bg-neon-cyan/10`. */
const VIEWER_TINT = 0.1;
/** The classic card's quiet text, `text-white/60`. */
const SOFT_WHITE = 0.6;
/** [ink, fill]: `TOURNAMENT_BADGE_COLORS` in ScoreboardComponents.tsx at 15%. */
const SHOWCASE_TAGS = [['dg', '#EC4899'], ['wg', '#3B82F6'], ['wg-vr', '#A855F7'], ['mg', '#FB923C']];
const SHOWCASE_TAG_FILL = 0.15;
/** White art under the card's 55% black and the tag's own 70% (ShowcaseCard.tsx). */
const SHOWCASE_ART = [1, 1, 1].map((v) => v * 0.45 * 0.3);
/** The Arcade tag's inks: pinned is not a link, so it is not judged. */
const ARCADE_TAGS = ['dg', 'wg', 'wg-vr', 'mg', 'none'];
/** The veil over the art where the tag sits (`--sb-art-scrim-top` down to 30%). */
const ARCADE_VEIL = { dark: 0.8, light: 0.86 };
const MARKS = [
  ['check', '--color-neon-green', '--sb-on-dark-ok'],
  ['warning', '--color-neon-amber', '--sb-on-dark-warn'],
];
/** `filter: brightness(k)`: every sRGB channel times k. */
const brighten = (rgb, k) => rgb && rgb.map((v) => Math.min(1, v * k));
/** `bg-neon-amber/8`, the first row of the game page's board. */
const FIRST_ROW_TINT = 0.08;
const ROW_TINTS = ['gold', 'silver', 'bronze', 'you', 'next'];
/** The glass-deck Showcase card: `rgba(18,18,24,0.9)` (lib/scoreboardThemes.ts). */
const SHOWCASE = [18 / 255, 18 / 255, 24 / 255];
const SHOWCASE_ALPHA = 0.9;

function markAudit(src) {
  const lightAt = src.search(/^\.theme-light,\s*\.theme-paper,\s*\.theme-speegle\s*\{/m);
  const lightShared = lightAt >= 0 ? readBlock(src, lightAt) : {};
  const rows = [];
  for (const theme of parseThemes(src)) {
    const tokens = theme.scheme === 'light' ? { ...theme.tokens, ...lightShared, ...theme.own } : theme.tokens;
    const color = (token) => parseColor(resolveValue(tokens, tokens[token]) || '');
    const surface = color('--color-surface');
    const grounds = { deep: color('--color-deep'), surface, raised: color('--color-raised') };
    const judge = (mark, ink, on, bg) => {
      const ratio = ink && bg ? contrast(ink, bg) : NaN;
      rows.push({ theme: theme.name, mark, on, ratio, fail: !(ratio >= AA) });
    };

    const firstRow = overlay(color('--color-neon-amber'), surface, FIRST_ROW_TINT);
    const chipGrounds = Object.entries({ ...grounds, 'first row': firstRow });
    const hover = parseFloat(tokens['--sb-chip-hover']);
    for (const [mark, token, fill, alpha] of CHIPS) {
      const ink = color(token);
      const tint = Array.isArray(fill) ? fill : color(fill);
      for (const [on, bg] of chipGrounds) {
        judge(mark, ink, on, overlay(tint, bg, alpha));
        judge(`${mark} hover`, brighten(ink, hover), on, overlay(brighten(tint, hover), bg, alpha));
      }
    }
    for (const [on, bg] of [['deep', grounds.deep], ['surface', surface]]) {
      judge('link hover', brighten(color('--color-neon-cyan'), hover), on, bg);
      judge('outlined button hover', brighten(color('--color-primary'), hover), on, bg);
      judge('card tag hover', brighten(color('--color-muted'), hover), on, bg);
    }
    judge('solid button hover', brighten(grounds.deep, hover), 'cyan', brighten(color('--color-neon-cyan'), hover));
    const veil = theme.scheme === 'light' ? [1, 1, 1] : [0, 0, 0];
    const pillAlpha = Number(/,\s*([\d.]+)\)\s*$/.exec(tokens['--sb-pill-bg'] || '')?.[1]);
    for (const tag of ARCADE_TAGS) {
      const ink = color(`--sb-arcade-neon-${tag}`);
      for (const [art, rgb] of [['dark art', [0, 0, 0]], ['bright art', [1, 1, 1]]]) {
        const pill = overlay(veil, overlay(veil, rgb, ARCADE_VEIL[theme.scheme]), pillAlpha);
        judge('Arcade tag', ink, `${tag} on ${art}`, pill);
        judge('Arcade tag hover', brighten(ink, hover), `${tag} on ${art}`, brighten(pill, hover));
      }
    }
    for (const [alpha, on] of CYAN_FILLS) {
      for (const g of on) judge('cyan label', color('--color-chip-cyan'), `${alpha * 100}% on ${g}`, overlay(color('--color-neon-cyan'), grounds[g], alpha));
    }
    for (const [ink, hex] of TOURNEY_CHIPS) {
      judge('tournament chip', color(`--sb-tourney-${ink}`), ink, overlay(parseColor(hex), grounds.deep, TOURNEY_FILL));
      judge('rankings ticker', color(`--sb-tourney-${ink}`), ink, grounds.deep);
    }
    // A light theme's pictured card is an island in the default dark tokens, judged as that theme.
    if (theme.scheme === 'dark') {
      const firstOnPicture = overlay(color('--color-neon-amber'), PICTURE, FIRST_ROW_TINT);
      const viewerRow = overlay(color('--color-neon-cyan'), PICTURE, VIEWER_TINT);
      for (const token of ['--color-primary', '--color-muted', '--color-neon-cyan', '--color-neon-amber', '--color-neon-green']) {
        judge('text on a picture', color(token), token.replace('--color-', ''), PICTURE);
      }
      for (const token of ['--color-muted', '--color-neon-amber']) judge('text on a picture', color(token), `${token.replace('--color-', '')}, first row`, firstOnPicture);
      judge('text on a picture', color('--color-neon-cyan'), 'viewer row', viewerRow);
      judge('text on a picture', overlay([1, 1, 1], PICTURE, SOFT_WHITE), 'soft white', PICTURE);
    }
    for (const [tag, hex] of SHOWCASE_TAGS) {
      for (const [on, bg] of [['the card', overlay(SHOWCASE, grounds.deep, SHOWCASE_ALPHA)], ['bright art', SHOWCASE_ART]]) {
        judge('Showcase tag', color(`--sb-on-dark-tag-${tag}`), `${tag} on ${on}`, overlay(parseColor(hex), bg, SHOWCASE_TAG_FILL));
      }
    }
    for (const accent of ACCENTS.slice(0, 7)) {
      judge('avatar initial', grounds.deep, accent.replace('--color-neon-', ''), color(accent));
    }
    for (const [mark, token, darkToken] of MARKS) {
      for (const [on, bg] of Object.entries(grounds)) {
        judge(mark, color(token), on, bg);
        judge(`${mark} hover`, brighten(color(token), hover), on, bg);
      }
      for (const tint of ROW_TINTS) {
        const m = /color-mix\(in oklab, var\((--[a-z-]+)\) (\d+)%, transparent\)/.exec(tokens[`--sb-row-${tint}-bg`] || '');
        judge(mark, color(token), `${tint} row`, m && overlay(color(m[1]), surface, Number(m[2]) / 100));
      }
      const showcase = overlay(SHOWCASE, grounds.deep, SHOWCASE_ALPHA);
      judge(mark, color(darkToken), 'Showcase card', showcase);
      judge(`${mark} hover`, brighten(color(darkToken), hover), 'Showcase card', showcase);
    }
  }
  return { rows, failures: rows.filter((r) => r.fail) };
}

// ── report ─────────────────────────────────────────────────────────────────

function fmt(n) {
  return Number.isNaN(n) ? '  n/a' : n.toFixed(2).padStart(5);
}

function main() {
  const src = fs.readFileSync(CSS, 'utf8');
  const { themes, failures } = auditCss(src);
  const showAll = process.argv.includes('--all');
  const lines = [];

  for (const theme of themes) {
    lines.push('');
    lines.push(`### ${theme.name}`);
    lines.push(
      `${'token'.padEnd(16)}  ${'value'.padEnd(28)}  ${'deep'.padStart(5)}  ${'surface'.padStart(7)}  ${'raised'.padStart(6)}`
    );
    for (const row of theme.rows) {
      if (row.kind === 'accent' && !showAll && !row.fail) continue;
      const shown = row.raw === row.value ? row.value || '(unset)' : `${row.raw} = ${row.value}`;
      lines.push(
        `${row.token.replace('--color-', '').padEnd(16)}  ${String(shown).padEnd(28)}  ${BGS.map((b) => fmt(row.ratios[b])).join('  ')}${row.fail ? '   <-- FAIL' : ''}`
      );
    }
  }

  const textFails = failures.filter((f) => f.kind === 'text').length;
  const accentFails = failures.filter((f) => f.kind === 'accent').length;
  const buttonFails = failures.filter((f) => f.kind === 'button').length;
  console.log(`WCAG contrast audit: ${themes.length} themes`);
  console.log(`Bar: primary and muted >= ${AA}:1 on deep, surface and raised; faint and every accent used as text`);
  console.log(`(the seven neon tokens, lead and second) >= ${AA}:1 on deep and surface; the lead and danger ink`);
  console.log(`(the token pulled 20% toward primary) >= ${AA}:1 on a ${BUTTON_FILL * 100}% fill of itself over deep and surface.`);
  console.log(lines.join('\n'));
  console.log('');
  for (const [label] of BUTTONS) {
    let worst = null;
    for (const theme of themes) {
      for (const row of theme.rows) {
        if (row.token !== `button:${label}`) continue;
        for (const b of BGS.slice(0, 2)) if (!worst || row.ratios[b] < worst.ratio) worst = { theme: theme.name, ratio: row.ratios[b] };
      }
    }
    if (worst) console.log(`Worst button ink (${label}): ${worst.ratio.toFixed(2)}:1 in ${worst.theme}`);
  }
  console.log(`TEXT-TOKEN FAILURES: ${textFails}   ACCENT FAILURES: ${accentFails}   BUTTON FAILURES: ${buttonFails}`);

  // Parity sanity: @theme vs .sb-theme-scope for the tokens checked here.
  const scopeIdx = src.search(/^\.sb-theme-scope\s*\{/m);
  const scopeTokens = scopeIdx >= 0 ? readBlock(src, scopeIdx) : {};
  const defaults = parseThemes(src)[0].tokens;
  const drift = [...TEXT, ...ACCENTS, ...BGS].filter(
    (t) => scopeTokens[t] !== undefined && scopeTokens[t] !== defaults[t]
  );
  if (drift.length) {
    console.log(`\n!! .sb-theme-scope drifts from @theme for: ${drift.join(', ')}`);
  } else {
    console.log('\n.sb-theme-scope matches @theme for every token checked here.');
  }

  const floor = floorAudit(src);
  console.log('');
  console.log(`Carpet floor: the strongest of ${FLOOR_STEPS.join(', ')} percent (at most ${FLOOR_CAP.dark} on a dark theme,`);
  console.log(`${FLOOR_CAP.light} on a light one) at which every text token clears ${AA}:1 on deep under the floor.`);
  console.log(`${'theme'.padEnd(18)}  ${'scheme'.padEnd(6)}  ${'allowed'.padStart(7)}  ${'declared'.padStart(8)}  worst text on floor at the declared strength`);
  for (const row of floor.rows) {
    const declared = row.declared === undefined ? '(none)' : row.hidden ? 'hidden' : `${row.declared}%`;
    const worst = row.worst
      ? `${row.worst.ratio.toFixed(2)}  ${row.worst.text.replace('--color-', '')} on ${row.worst.paint}`
      : '';
    console.log(
      `${row.theme.padEnd(18)}  ${row.scheme.padEnd(6)}  ${`${row.allowed}%`.padStart(7)}  ${declared.padStart(8)}  ${worst}${row.fail ? '   <-- FAIL' : ''}`
    );
  }
  console.log(`FLOOR FAILURES: ${floor.failures.length}`);

  const tiger = tigerAudit(src);
  const worstTiger = tiger.rows.reduce((a, b) => (a && a.ratio <= b.ratio ? a : b), null);
  console.log('');
  console.log(`Tiger floor: every ink on the amber stripes clears ${AA}:1 in ${[...new Set(tiger.rows.map((r) => r.theme))].join(', ')}.`);
  if (worstTiger) console.log(`Worst: ${worstTiger.ratio.toFixed(2)}  ${worstTiger.token.replace('--color-', '')}`);
  console.log(`TIGER FAILURES: ${tiger.failures.length}`);

  const marks = markAudit(src);
  console.log('');
  console.log(`Score row marks: the worst ratio of each over its backgrounds (bar ${AA}:1).`);
  const names = [...new Set(marks.rows.map((r) => r.mark))].filter((n) => !n.endsWith(' hover'));
  console.log(`${'theme'.padEnd(18)}  ${names.map((n) => n.padEnd(22)).join('  ')}`);
  for (const theme of new Set(marks.rows.map((r) => r.theme))) {
    const cells = names.map((n) => {
      const judged = marks.rows.filter((r) => r.theme === theme && r.mark === n);
      if (!judged.length) return '-'.padEnd(22);
      const worst = judged.reduce((a, b) => (a.ratio <= b.ratio ? a : b));
      return `${fmt(worst.ratio)} ${worst.on}${worst.fail ? ' FAIL' : ''}`.padEnd(22);
    });
    console.log(`${theme.padEnd(18)}  ${cells.join('  ')}`);
  }
  console.log('Those and the links, buttons and card tags that answer a hover, as hovered: the worst of them all.');
  for (const theme of new Set(marks.rows.map((r) => r.theme))) {
    const worst = marks.rows.filter((r) => r.theme === theme && r.mark.endsWith(' hover')).reduce((a, b) => (a.ratio <= b.ratio ? a : b));
    console.log(`${theme.padEnd(18)}  ${fmt(worst.ratio)} ${worst.mark} on ${worst.on}${worst.fail ? ' FAIL' : ''}`);
  }
  console.log(`MARK FAILURES: ${marks.failures.length}`);

  if (failures.length || floor.failures.length || tiger.failures.length || marks.failures.length) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
  auditCss, floorAudit, tigerAudit, markAudit, PICTURE, parseFloorRules, parseThemes, parseColor, contrast, resolveValue,
  AA, BGS, TEXT, ACCENTS, FLOOR_STEPS, FLOOR_CAP, FLOOR_TEXT,
};
