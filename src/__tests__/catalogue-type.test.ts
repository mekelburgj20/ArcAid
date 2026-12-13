import { describe, it, expect } from 'vitest';
import * as be from '../utils/catalogueType.js';
// Across the BE/FE boundary on purpose, like scoreProvenance-parity.test.ts.
import * as fe from '../../admin-ui/src/lib/catalogueType';
import { catalogueTypeMatchesTournamentMode } from '../utils/tournamentMode.js';

/** C20.1: one answer to "which tournament mode does this catalogue type play in". */
describe('catalogue types', () => {
    it('plays arcade and video games as videogame, and never as pinball', () => {
        expect(be.modeForCatalogueType('arcade')).toBe('videogame');
        expect(be.modeForCatalogueType('video_game')).toBe('videogame');
        expect(be.modeForCatalogueType('pinball')).toBe('pinball');
        expect(be.modeForCatalogueType(null)).toBe('pinball');
    });

    it('agrees with the tournament eligibility test for every type', () => {
        for (const type of be.CATALOGUE_TYPES) {
            for (const mode of ['pinball', 'videogame'] as const) {
                expect(catalogueTypeMatchesTournamentMode(type, mode), `${type} in ${mode}`)
                    .toBe(be.modeForCatalogueType(type) === mode);
            }
        }
    });

    it('reads the spellings a CSV holds, and names nothing for an unknown word', () => {
        expect(be.parseCatalogueType('Arcade')).toBe('arcade');
        for (const text of ['videogame', 'Video Game', 'video_game', 'VIDEO-GAME']) {
            expect(be.parseCatalogueType(text), text).toBe('video_game');
        }
        expect(be.parseCatalogueType(' Pinball ')).toBe('pinball');
        expect(be.parseCatalogueType('console')).toBeNull();
        expect(be.parseCatalogueType('')).toBeNull();
    });

    it('is the same on the admin UI side', () => {
        expect(Object.keys(fe).sort()).toEqual(Object.keys(be).sort());
        expect(fe.CATALOGUE_TYPES).toEqual(be.CATALOGUE_TYPES);
        expect(fe.CATALOGUE_TYPE_LABELS).toEqual(be.CATALOGUE_TYPE_LABELS);
        for (const raw of [...be.CATALOGUE_TYPES, null, '', 'console', 'Video Game']) {
            expect(fe.modeForCatalogueType(raw)).toBe(be.modeForCatalogueType(raw));
            expect(fe.catalogueTypeLabel(raw)).toBe(be.catalogueTypeLabel(raw));
            expect(fe.parseCatalogueType(raw)).toBe(be.parseCatalogueType(raw));
        }
    });
});
