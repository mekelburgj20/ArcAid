import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    birthDecades, boardGroupLabel, boardGroupSlice, boardGroupsOf, decadeOfYear, isBirthDecade, isCountry, isStateOf,
    readBoardGroup, stateName, youngestGroupDecade,
} from '../utils/boardGroups.js';
import { COUNTRIES, SUBDIVISIONS } from '../utils/places.js';

/** B32.5 - the two copies of the lists and of the rule that groups the youngest decades, and the rule itself. */

const text = (path: string) => readFileSync(resolve(__dirname, path), 'utf8').replace(/\r\n/g, '\n');
const year = (y: number, rest = '-06-15T12:00:00Z') => new Date(`${y}${rest}`);
const show = (slice: string, now: Date) => {
    const group = readBoardGroup(slice, now);
    return group && [boardGroupSlice(group), boardGroupLabel(group)];
};

describe('board groups — BE/FE parity', () => {
    it('keeps the two place lists byte for byte the same', () => {
        expect(text('../utils/places.ts')).toBe(text('../../admin-ui/src/lib/places.ts'));
    });

    it('keeps the two rule files the same below the marker', () => {
        const region = (path: string) => {
            const all = text(path);
            const at = all.indexOf('// ─── MIRRORED REGION BEGINS');
            expect(at).toBeGreaterThan(-1);
            return all.slice(at);
        };
        expect(region('../utils/boardGroups.ts')).toBe(region('../../admin-ui/src/lib/boardGroups.ts'));
    });
});

describe('the place lists', () => {
    it('holds the 249 ISO 3166-1 codes, each named', () => {
        expect(Object.keys(COUNTRIES)).toHaveLength(249);
        for (const [code, name] of Object.entries(COUNTRIES)) {
            expect(code).toMatch(/^[A-Z]{2}$/);
            expect(name.trim()).toBe(name);
            expect(name).not.toBe('');
        }
        // Codes that are not in ISO 3166-1, though Intl names them.
        for (const code of ['XK', 'EU', 'AC', 'UK']) expect(isCountry(code)).toBe(false);
    });

    it('gives states to listed countries only, none named twice in one country', () => {
        expect(Object.entries(SUBDIVISIONS).map(([c, s]) => `${c} ${Object.keys(s).length}`)).toEqual([
            'US 51', 'CA 13', 'MX 32', 'BR 27', 'AR 24', 'GB 4', 'IE 26', 'DE 16', 'AT 9', 'CH 26', 'FR 13', 'BE 11', 'NL 12',
            'IT 20', 'ES 19', 'PT 20', 'DK 5', 'SE 21', 'FI 18', 'PL 16', 'AU 8', 'NZ 17', 'JP 47',
        ]);
        for (const [country, states] of Object.entries(SUBDIVISIONS)) {
            expect(isCountry(country)).toBe(true);
            const names = Object.values(states);
            expect(new Set(names).size).toBe(names.length);
            for (const code of Object.keys(states)) expect(code).toMatch(/^[A-Z0-9]{1,3}$/);
        }
    });

    it('takes a state for its own country only', () => {
        expect(isStateOf('US', 'US-AL')).toBe(true);
        expect(isStateOf('CA', 'US-AL')).toBe(false);
        expect(isStateOf('NO', 'NO-03')).toBe(false);
        for (const bad of ['AL', 'US-', 'US-ZZ', 'US-constructor', null]) expect(isStateOf('US', bad)).toBe(false);
        expect(isCountry('constructor')).toBe(false);
    });

    it('says the country of a state whose name is shared', () => {
        expect(stateName('US', 'US-AL')).toBe('Alabama');
        expect(stateName('US', 'US-GA')).toBe('Georgia (United States)');
        expect(stateName('BE', 'BE-VLI')).toBe('Limburg (Belgium)');
        expect(stateName('AR', 'AR-F')).toBe('La Rioja (Argentina)');
    });
});

describe('the youngest group', () => {
    it('is "Born 2000 or later" today, whichever of its decades is asked for', () => {
        const now = new Date('2026-12-13T12:00:00Z');
        for (const asked of ['born-2000', 'born-2010', 'born-2020', 'born-2090']) {
            expect(show(asked, now)).toEqual(['born-2000', 'Born 2000 or later']);
        }
        expect(show('born-1990', now)).toEqual(['born-1990', 'Born in the 1990s']);
        expect(boardGroupsOf({ country: null, state: null, birth_decade: 2010 }, now).map(boardGroupSlice)).toEqual(['born-2000']);
    });

    it('moves on at the turn of a year, with no stored row changed', () => {
        expect(show('born-2000', new Date('2032-12-31T23:59:59.999Z'))).toEqual(['born-2000', 'Born 2000 or later']);
        expect(show('born-2010', new Date('2032-12-31T23:59:59.999Z'))).toEqual(['born-2000', 'Born 2000 or later']);
        expect(show('born-2000', new Date('2033-01-01T00:00:00.000Z'))).toEqual(['born-2000', 'Born in the 2000s']);
        expect(show('born-2010', new Date('2033-01-01T00:00:00.000Z'))).toEqual(['born-2010', 'Born 2010 or later']);
        expect(show('born-2020', new Date('2033-01-01T00:00:00.000Z'))).toEqual(['born-2010', 'Born 2010 or later']);
    });

    it('never makes a minors’ board, in any year', () => {
        for (let y = 2026; y <= 2126; y++) {
            for (const now of [year(y, '-01-01T00:00:00Z'), year(y, '-12-31T23:59:59Z')]) {
                const open = youngestGroupDecade(now);
                // A decade with a board of its own: its youngest, born on its last day, is 18 already on 1 January.
                expect(y - (open - 10 + 9) - 1).toBeGreaterThanOrEqual(18);
                // The youngest group: five whole birth years in it are adults.
                expect(y - (open + 4) - 1).toBeGreaterThanOrEqual(18);
            }
        }
    });
});

describe('years and decades', () => {
    const now = new Date('2026-12-13T12:00:00Z');

    it('turns a year into its decade', () => {
        expect([1974, 1970, 1979, 2000, 2026].map(y => decadeOfYear(y, now))).toEqual([1970, 1970, 1970, 2000, 2020]);
        for (const bad of [1899, 2027, 74, NaN, 1974.5]) expect(decadeOfYear(bad, now)).toBeNull();
    });

    it('offers decades and nothing else', () => {
        expect(birthDecades(now)[0]).toBe(2020);
        expect(birthDecades(now).at(-1)).toBe(1900);
        for (const bad of [1974, 2030, 1890, '1970', null]) expect(isBirthDecade(bad, now)).toBe(false);
    });
});

describe('reading a slice', () => {
    it('reads the three kinds, and anything else as none', () => {
        const now = new Date('2026-12-13T12:00:00Z');
        expect(show('country-US', now)).toEqual(['country-US', 'United States']);
        expect(show('state-US-AL', now)).toEqual(['state-US-AL', 'Alabama']);
        expect(show('born-1970', now)).toEqual(['born-1970', 'Born in the 1970s']);
        for (const bad of [undefined, ['country-US'], 'country-us', 'country-XK', 'state-US-ZZ', 'state-NO-03', 'born-1974', 'born-1890', 'born-70', 'US']) {
            expect(readBoardGroup(bad, now)).toBeNull();
        }
    });
});
