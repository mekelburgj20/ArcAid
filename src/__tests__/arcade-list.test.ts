import { execFileSync } from 'child_process';
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { ArcadeListService } from '../services/ArcadeListService.js';
import { rankTitle, titleKey, titleTokens } from '../utils/titleMatch.js';

/** C20.2.1: the shipped arcade list (MAME), its filters, and where it is read from. */

const REPO = path.resolve(__dirname, '..', '..');
const FILE = path.join(REPO, 'arcade-list', 'mame-parents.json.gz');
const top = (q: string) => ArcadeListService.search(q, 5)[0];

describe('the arcade list', () => {
    it('says which MAME it came from, and stays small', () => {
        expect(ArcadeListService.info().version).toMatch(/^0\.\d+$/);
        expect(ArcadeListService.info().games).toBeGreaterThan(4000);
        expect(fs.statSync(FILE).size).toBeLessThan(200_000);
    });

    it('finds a game by the name a clone goes by', () => {
        expect(top('Pac-Man')).toMatchObject({ set: 'puckman', title: 'Pac-Man' });
        expect(top('pac man')).toMatchObject({ set: 'puckman' });
        expect(top('Puck Man')).toMatchObject({ set: 'puckman', title: 'Puck Man' });
        expect(top('street fighter 2')).toMatchObject({ set: 'sf2' });
        expect(top('Galaga')).toMatchObject({ set: 'galaga', maker: 'Namco', year: 1981 });
    });

    it('has no set suffix in a title, and one entry per parent set', () => {
        const sets = new Set<string>();
        for (const q of ['man', 'fighter', 'space', 'super']) {
            for (const hit of ArcadeListService.search(q, 200)) {
                for (const t of hit.titles) expect(t, hit.set).not.toMatch(/\((set|rev|world|japan|us)\b/i);
                sets.add(hit.set);
            }
        }
        expect(ArcadeListService.get('pacman')).toBeNull();
        expect(ArcadeListService.get('puckman')).not.toBeNull();
        expect(sets.size).toBeGreaterThan(100);
    });

    it('holds no BIOS, device, pinball, slot machine or home system', () => {
        // neogeo: BIOS. mm_10: a mechanical (pinball) set. nes, a2600: home systems.
        for (const set of ['neogeo', 'decocass', 'mm_10', 'taf_l5', 'nes', 'a2600', 'peplus', 'playch10']) {
            expect(ArcadeListService.get(set), set).toBeNull();
        }
        expect(ArcadeListService.search("Tony Hawk's Pro Skater 2")).toEqual([]);
    });

    it('is read from where the compiled code runs, and the image copies it', () => {
        // Compiled as `npm run build` does, into a dist/ beside the list.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcaid-dist-'));
        try {
            fs.mkdirSync(path.join(root, 'arcade-list'));
            fs.copyFileSync(FILE, path.join(root, 'arcade-list', 'mame-parents.json.gz'));
            const load = createRequire(__filename);
            const config = path.join(root, 'tsconfig.json');
            fs.writeFileSync(config, JSON.stringify({
                extends: path.join(REPO, 'tsconfig.json'),
                compilerOptions: {
                    rootDir: path.join(REPO, 'src'), outDir: path.join(root, 'dist'),
                    declaration: false, declarationMap: false, sourceMap: false,
                    types: ['node'], typeRoots: [path.resolve(path.dirname(load.resolve('@types/node/package.json')), '..')],
                },
                files: [path.join(REPO, 'src', 'services', 'ArcadeListService.ts')],
                include: [],
            }));
            const tsc = path.join(path.dirname(load.resolve('typescript/package.json')), 'bin', 'tsc');
            execFileSync(process.execPath, [tsc, '-p', config], { stdio: 'pipe' });
            const built = createRequire(path.join(root, 'x.js'))('./dist/services/ArcadeListService.js') as { ArcadeListService: typeof ArcadeListService };
            expect(built.ArcadeListService.search('Pac-Man', 1)[0]).toMatchObject({ set: 'puckman' });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
        expect(fs.readFileSync(path.join(REPO, 'Dockerfile'), 'utf8')).toContain('COPY arcade-list ./arcade-list');
    }, 60_000);
});

describe('titles', () => {
    it('compare without punctuation, accents, articles and the way a number is written', () => {
        expect(titleKey('Pac-Man')).toBe(titleKey('pac man'));
        expect(titleKey('Street Fighter II')).toBe(titleKey('street fighter 2'));
        expect(titleKey('The Simpsons')).toBe(titleKey('Simpsons'));
        expect(titleKey('Pokémon & Friends')).toBe(titleKey('Pokemon and Friends'));
    });

    it('rank an exact title first', () => {
        const q = titleTokens('donkey kong');
        expect(rankTitle(titleTokens('Donkey Kong'), q)).toBeLessThan(rankTitle(titleTokens('Donkey Kong Junior'), q));
        expect(rankTitle(titleTokens('Donkey Kong Junior'), q)).toBeLessThan(rankTitle(titleTokens('Galaga'), q));
    });
});
