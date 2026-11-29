import { describe, it, expect } from 'vitest';
import { pollOptionLabel, POLL_OPTION_MAX } from '../utils/pollOptionLabel.js';
import { MAX_ANSWER_TEXT } from '../utils/discordPolls.js';

describe('pollOptionLabel (A50)', () => {
    it('adds the maker and year after the catalogue name', () => {
        expect(pollOptionLabel('NASCAR', 'Stern', 2005)).toBe('NASCAR (Stern 2005)');
        expect(pollOptionLabel('JP\'s Nascar Race', 'Original', 2015)).toBe('JP\'s Nascar Race (Original 2015)');
    });

    it('leaves a name that already carries a year alone', () => {
        expect(pollOptionLabel('Aerosmith (Pro) (Stern, 2017)', 'Stern/Tribute', 2017)).toBe('Aerosmith (Pro) (Stern, 2017)');
        expect(pollOptionLabel('Nascar - JP\'s (Original 2015)', 'Original', 2015)).toBe('Nascar - JP\'s (Original 2015)');
    });

    it('uses whichever of maker and year it has, and the bare name with neither', () => {
        expect(pollOptionLabel('Gunship', null, 2023)).toBe('Gunship (2023)');
        expect(pollOptionLabel('Gunship', 'Original', null)).toBe('Gunship (Original)');
        expect(pollOptionLabel('Gunship', '  ', undefined)).toBe('Gunship');
    });

    it('fits Discord\'s answer cap: drops the maker first, then falls back to the name', () => {
        expect(POLL_OPTION_MAX).toBe(MAX_ANSWER_TEXT);
        const name40 = 'A'.repeat(40);
        expect(pollOptionLabel(name40, 'Williams Electronics', 1992)).toBe(`${name40} (1992)`);
        const name52 = 'B'.repeat(52);
        expect(pollOptionLabel(name52, 'Williams', 1992)).toBe(name52);
        expect(pollOptionLabel('Short', 'Williams', 1992).length).toBeLessThanOrEqual(POLL_OPTION_MAX);
    });
});
