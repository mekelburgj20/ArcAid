import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { THEME_IDS } from '../lib/themeIds';
import { PICTURE_CEILING } from '../lib/pictureTone';
import { getTournamentColorHex, getTournamentInk } from '../lib/tournamentColors';
import { TOURNAMENT_BADGE_COLORS } from '../components/ScoreboardComponents';

/**
 * G29 (v2.263.0): the contrast bar, as a test. It runs the same `auditCss`
 * as `node admin-ui/scripts/contrastAudit.cjs`, so the script and the suite
 * cannot disagree: in every theme, primary and muted clear 4.5:1 on deep,
 * surface and raised, and faint plus every accent used as text (the seven
 * neon tokens, lead and second) clear 4.5:1 on deep and surface.
 */

/** Vitest's cwd is the Vite project root (admin-ui); the second candidate
 *  covers a run launched from the repo root. */
const ROOT = [process.cwd(), resolve(process.cwd(), 'admin-ui')]
    .find(dir => existsSync(resolve(dir, 'scripts/contrastAudit.cjs')))!;

type Row = { token: string; raw?: string; value?: string; fail: boolean; ratios: Record<string, number> };
type Audit = {
    themes: Array<{ name: string; own: Record<string, string>; rows: Row[] }>;
    failures: Array<Row & { theme: string }>;
};

type FloorRow = {
    theme: string; scheme: string; cap: number; allowed: number; declared?: number; hidden: boolean;
    worst: { ratio: number; text: string; paint: string } | null; fail: boolean;
};

type MarkRow = { theme: string; mark: string; on: string; ratio: number; fail: boolean };

const requireFromRoot = createRequire(resolve(ROOT, 'package.json'));
const { auditCss, floorAudit, tigerAudit, markAudit, PICTURE } = requireFromRoot('./scripts/contrastAudit.cjs') as {
    auditCss: (css: string) => Audit;
    markAudit: (css: string) => { rows: MarkRow[]; failures: MarkRow[] };
    tigerAudit: (css: string) => { rows: Array<{ theme: string; token: string; ratio: number }>; failures: unknown[] };
    floorAudit: (css: string) => { rows: FloorRow[]; failures: FloorRow[] };
    PICTURE: number[];
};
const css = readFileSync(resolve(ROOT, 'src/index.css'), 'utf8');
const result = auditCss(css);

describe('theme contrast', () => {
    it('audits exactly the shipped themes', () => {
        const names = result.themes.map(t => t.name).sort();
        const expected = THEME_IDS.map(id => (id === 'dark' ? 'dark (default)' : `theme-${id}`)).sort();
        expect(names).toEqual(expected);
    });

    it('clears 4.5:1 for every text token and every accent used as text, in every theme', () => {
        const misses = result.failures.map(f =>
            `${f.theme} ${f.token} = ${f.value ?? '(unset)'} (deep ${f.ratios['--color-deep']?.toFixed(2)}, surface ${f.ratios['--color-surface']?.toFixed(2)})`,
        );
        expect(misses).toEqual([]);
    });

    it('clears 4.5:1 for the lead and danger ink on a 10% fill of itself, in every theme', () => {
        for (const theme of result.themes) {
            for (const label of ['lead', 'danger']) {
                const row = theme.rows.find(r => r.token === `button:${label}`);
                expect(row, `${theme.name} button:${label} is audited`).toBeDefined();
                for (const bg of ['--color-deep', '--color-surface']) {
                    expect(row!.ratios[bg], `${theme.name} ${label} ink on ${bg}`).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    it('has every theme name its own lead and second, as one of its accents', () => {
        for (const theme of result.themes) {
            for (const token of ['--color-lead', '--color-second']) {
                // Declared in the block itself: a theme that left them out
                // would take the default's roles.
                expect(theme.own[token], `${theme.name} ${token}`).toMatch(/^var\(--color-neon-[a-z]+\)$/);
                const row = theme.rows.find(r => r.token === token)!;
                expect(row.value, `${theme.name} ${token} resolves`).not.toMatch(/^var\(/);
            }
        }
    });
});

/** B18: the AW chip and its siblings, on every background they are drawn on. */
describe('score row mark contrast', () => {
    it('keeps every mark at 4.5:1 in every theme', () => {
        const { rows, failures } = markAudit(css);
        expect(new Set(rows.map(r => r.theme)).size).toBe(THEME_IDS.length);
        expect([...new Set(rows.map(r => r.mark))]).toEqual([
            'AW chip', 'AW chip hover', 'Flagged chip', 'Flagged chip hover', 'cyan chip', 'cyan chip hover',
            'purple chip', 'purple chip hover', 'green chip', 'green chip hover', 'quit chip', 'quit chip hover',
            'link hover', 'outlined button hover', 'card tag hover', 'solid button hover',
            'Arcade tag', 'Arcade tag hover', 'cyan label', 'tournament chip', 'rankings ticker', 'text on a picture', 'Showcase tag', 'avatar initial',
            'check', 'check hover', 'warning', 'warning hover',
        ]);
        expect(failures.map(f => `${f.theme} ${f.mark} on ${f.on}: ${f.ratio.toFixed(2)}`)).toEqual([]);
    });

    it('would catch a hover that brightens a light theme', () => {
        const brighter = css.replace('--sb-chip-hover: 0.85;', '--sb-chip-hover: 1.25;');
        expect(brighter).not.toBe(css);
        expect(new Set(markAudit(brighter).failures.map(f => f.theme))).toEqual(new Set(['theme-light', 'theme-paper', 'theme-speegle']));
    });

    it('hovers by that token everywhere, never a fixed amount', () => {
        const fixed = readdirSync(resolve(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
            .filter(f => f.endsWith('.tsx') && !f.includes('__tests__'))
            .filter(f => /hover:brightness-\d/.test(readFileSync(resolve(ROOT, 'src', f), 'utf8')));
        // The tournament tag's `onDark`: the Showcase card is dark under every theme.
        expect(fixed.map(f => f.replace(/\\/g, '/'))).toEqual(['components/scoreboard/TournamentChipLink.tsx']);
    });

    it('draws an avatar initial in the page colour, on the accents the audit judges', () => {
        const source = readFileSync(resolve(ROOT, 'src/components/ScoreboardComponents.tsx'), 'utf8');
        expect(source).toContain('text-deep font-bold ${bgColor}');
        const tiles = [.../const AVATAR_COLORS = \[([^\]]*)\]/.exec(source)![1]!.matchAll(/bg-neon-([a-z]+)/g)].map(m => m[1]);
        const judged = new Set(markAudit(css).rows.filter(r => r.mark === 'avatar initial').map(r => r.on));
        expect(new Set(tiles)).toEqual(judged);
    });

    it('would catch a chip drawn in its plain accent', () => {
        const plain = css.replace(/(--color-chip-([a-z]+)): oklch\([^)]*\)/g, '$1: var(--color-neon-$2)');
        expect(plain).not.toBe(css);
        expect(new Set(markAudit(plain).failures.map(f => f.theme))).toEqual(new Set(['theme-light', 'theme-paper', 'theme-speegle', 'theme-nordic']));
        for (const file of ['ProvenanceTags', 'SourceChip', 'IntegrityChip']) {
            expect(readFileSync(resolve(ROOT, `src/components/${file}.tsx`), 'utf8'), file).not.toMatch(/text-neon-/);
        }
    });

    it('gives a cyan label on a pale cyan fill the chip ink, whatever the page wrote', () => {
        expect(css).toContain(".text-neon-cyan:where([class*='bg-neon-cyan/']) { color: var(--color-chip-cyan); }");
    });

    it('judges the tournament chips and tags by the colours the cards paint', () => {
        const audit = readFileSync(resolve(ROOT, 'scripts/contrastAudit.cjs'), 'utf8').toLowerCase();
        for (const type of ['DG', 'WG-VPXS', 'WG-VR', 'MG']) {
            const hex = getTournamentColorHex(type);
            const token = /--sb-tourney-([a-z]+)/.exec(getTournamentInk(type))![1]!;
            expect(audit, type).toContain(`['${token}', '${hex.toLowerCase()}']`);
            const tag = TOURNAMENT_BADGE_COLORS[type]!;
            const key = /--sb-on-dark-tag-([a-z-]+)/.exec(tag.onDark)![1]!;
            expect(audit, type).toContain(`['${key}', '${tag.text}']`);
        }
        expect(getTournamentInk('unknown')).toBe('var(--color-muted)');
    });

    it('judges the text on a picture at the brightest grey the cards let through', () => {
        expect(PICTURE).toEqual([PICTURE_CEILING, PICTURE_CEILING, PICTURE_CEILING]);
        expect(css).toContain('.sb-on-picture { --color-faint: var(--color-muted); }');
    });

    it('fades no proof or standings link', () => {
        for (const file of ['components/ScoreboardComponents', 'pages/GameDetail', 'pages/GlobalGameDetail']) {
            const source = readFileSync(resolve(ROOT, `src/${file}.tsx`), 'utf8');
            const links = [...source.matchAll(/className="([^"]*)"(?=[^<]*(?:Full standings|>\s*proof\s*<))/g)].map(m => m[1]!);
            expect(links.length, file).toBeGreaterThan(0);
            expect(links.join(' '), file).not.toMatch(/text-neon-cyan\/\d/);
        }
    });

    it('sets no score row chip under 12 px', () => {
        for (const file of ['ProvenanceTags', 'SourceChip', 'IntegrityChip', 'IntegrityPanel']) {
            expect(readFileSync(resolve(ROOT, `src/components/${file}.tsx`), 'utf8'), file).not.toMatch(/text-\[(\d|1[01])px\]/);
        }
    });

    it('leaves no chip on a Tailwind palette ink, which no theme can retune', () => {
        for (const file of ['ProvenanceTags', 'SourceChip', 'IntegrityChip', 'IntegrityPanel']) {
            const source = readFileSync(resolve(ROOT, `src/components/${file}.tsx`), 'utf8');
            expect(source, file).not.toMatch(/text-(emerald|amber|green|yellow)-\d/);
        }
    });
});

/** G38: the Speegle theme's text runs straight over its amber stripes. */
describe('tiger floor contrast', () => {
    it('keeps every Speegle ink at 4.5:1 on the amber, and no other theme has stripes', () => {
        const tiger = tigerAudit(css);
        expect([...new Set(tiger.rows.map(r => r.theme))]).toEqual(['theme-speegle']);
        expect(tiger.rows.length).toBeGreaterThan(8);
        expect(tiger.failures).toEqual([]);
    });
});

/**
 * G29 (v2.264.0): the carpet floor behind themed pages is only as strong as
 * each palette allows. `floorAudit` recomputes the allowed opacity from the
 * theme blocks (so a retuned palette is judged as it now is) and compares it
 * with the "Carpet floor" block's declared one.
 */
describe('carpet floor contrast', () => {
    const floor = floorAudit(css);

    it('judges every shipped theme', () => {
        expect(floor.rows.map(r => r.theme).sort()).toEqual(result.themes.map(t => t.name).sort());
    });

    it('declares no floor stronger than its palette allows', () => {
        const misses = floor.failures.map(f => `${f.theme}: declared ${f.declared ?? '(none)'}%, allowed ${f.allowed}%`);
        expect(misses).toEqual([]);
        for (const row of floor.rows) {
            if (row.hidden) continue;
            expect(row.worst!.ratio, `${row.theme} worst text on the floor`).toBeGreaterThanOrEqual(4.5);
            expect(row.declared!, `${row.theme} cap`).toBeLessThanOrEqual(row.cap);
        }
    });

    it('caps a light theme at 12% and a dark one at 16%', () => {
        for (const row of floor.rows) expect(row.cap, row.theme).toBe(row.scheme === 'light' ? 12 : 16);
        expect(floor.rows.filter(r => r.scheme === 'light').map(r => r.theme).sort())
            .toEqual(['theme-light', 'theme-paper', 'theme-speegle']);
    });

    it('never shows the floor under High contrast', () => {
        expect(floor.rows.find(r => r.theme === 'theme-contrast')?.hidden).toBe(true);
    });

    it('fails a declaration stronger than allowed', () => {
        const stronger = css.replace(/^(\.carpet-floor\s*\{[^}]*?opacity:\s*)[\d.]+/m, (_m, head: string) => `${head}0.5`);
        expect(stronger).not.toBe(css);
        expect(floorAudit(stronger).failures.map(f => f.theme)).toContain('dark (default)');
    });
});
