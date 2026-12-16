import { describe, it, expect } from 'vitest';
import * as be from '../utils/availabilityFacts.js';
import * as fe from '../../admin-ui/src/lib/availabilityFacts';

describe('availability facts: BE/FE parity', () => {
    it('exports the same names and the same data', () => {
        expect(Object.keys(fe).sort()).toEqual(Object.keys(be).sort());
        expect(fe.AVAILABILITY_FACTS).toEqual(be.AVAILABILITY_FACTS);
        expect(fe.ATGAMES_VARIANT_LABELS).toEqual(be.ATGAMES_VARIANT_LABELS);
    });
    it('derives the same facts', () => {
        const f = ['atgames_4k', 'vpxs', 'bam'];
        expect(fe.factsForFeatures(f)).toEqual(be.factsForFeatures(f));
        expect(fe.atgamesVariantsForFeatures(f)).toEqual(be.atgamesVariantsForFeatures(f));
    });
});
