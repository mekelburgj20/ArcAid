import { describe, it, expect } from 'vitest';
import {
    evaluateMidnight, isMidnightGame, midnightTitleOf, normalizeMidnightResult, parseMidnightEvidence, parseUtcOffset,
    type MidnightEvidence, type MidnightTitle,
} from '../utils/midnightRule.js';
import { evaluateSanctioned, integrityEvidenceOf, normalizeSanctionedRules, parseWitnessEvidence } from '../utils/sanctionedRules.js';

/**
 * W123 — the one midnight rule (owner rulings 2026-11-22, -24 and -25; castcade
 * `docs/arcaid-side-changes.md` §25, which WORK.md W123 overrides where they
 * differ: `ran` false DOES clear a game the clock caught, except on Junk Yard).
 */

const at = (iso: string) => Date.parse(iso) / 1000;
const LA = -480;

/** A Congo game with the given UTC times; everything else absent unless given. */
function game(started: string | number | null, ended: string | number | null, over: {
    title?: MidnightTitle | null; utcOffset?: number | null; midnight?: MidnightEvidence | null;
} = {}) {
    const ts = (v: string | number | null) => typeof v === 'string' ? at(v) : v;
    return evaluateMidnight({
        title: over.title === undefined ? 'congo' : over.title,
        startedTs: ts(started), endedTs: ts(ended),
        utcOffset: over.utcOffset === undefined ? LA : over.utcOffset,
        midnight: over.midnight ?? null,
    });
}

describe('midnightTitleOf — which games the rule covers', () => {
    it.each<[string, MidnightTitle]>([
        ['Congo', 'congo'], ['Congo (Williams 1995)', 'congo'], ['Dirty Harry', 'dirty_harry'],
        ['Johnny Mnemonic (Williams, 1995)', 'johnny_mnemonic'], ['Junk Yard', 'junk_yard'], ['Junkyard', 'junk_yard'],
        ['NBA Fastbreak', 'nba_fastbreak'], ['NBA Fast Break', 'nba_fastbreak'],
        ['WHO dunnit', 'who_dunnit'], ['Who Dunnit? (Bally 1995)', 'who_dunnit'],
    ])('the catalogue name %s', (name, title) => {
        expect(midnightTitleOf([name], null)).toBe(title);
    });

    it.each(['Junkyard Cats', 'NBA', 'NBA Chicago Bulls', 'Kongo', 'Theatre of Magic', 'constructor', '', null])(
        'not the catalogue name %s', name => {
            expect(midnightTitleOf([name], null)).toBeNull();
        });

    it.each<[string, MidnightTitle]>([
        ['congo_21', 'congo'], ['congo_20s10k', 'congo'], ['dh_lx2', 'dirty_harry'], ['jm_12r', 'johnny_mnemonic'],
        ['jy_12', 'junk_yard'], ['nbaf_31', 'nba_fastbreak'], ['wd_12', 'who_dunnit'], [' CONGO_21 ', 'congo'],
    ])('the ROM family is the fallback: %s', (rom, title) => {
        expect(midnightTitleOf(['Some Local Name'], rom)).toBe(title);
        expect(midnightTitleOf([], rom)).toBe(title);
    });

    it('a cabinet\'s free-text ROM is not a family', () => {
        for (const rom of ['congo', 'Congo (Williams 1995)', 'dh', 'jm 12r', 'mm_109c', 'congo_', 'xdh_lx2', '', null, undefined]) {
            expect(midnightTitleOf([], rom)).toBeNull();
        }
    });

    it('the catalogue game beats the ROM', () => {
        expect(midnightTitleOf(['Junk Yard'], 'congo_21')).toBe('junk_yard');
    });
});

describe('parseUtcOffset', () => {
    it('whole minutes east of UTC, 0 included', () => {
        expect(parseUtcOffset('-480')).toBe(-480);
        expect(parseUtcOffset('345')).toBe(345);
        expect(parseUtcOffset('0')).toBe(0);
        expect(Object.is(parseUtcOffset('-0'), 0)).toBe(true);
        expect(parseUtcOffset(' 60')).toBe(60); // "+60" unescaped in a URL
        expect(parseUtcOffset(840)).toBe(840);
        expect(parseUtcOffset(-720)).toBe(-720);
    });

    it('anything else is dropped', () => {
        for (const bad of [undefined, null, '', ' ', 'PST', '-8.5', '1e2', '0x10', '841', '-721', '99999', ['-480'], {}, true, NaN, Infinity, 1.5]) {
            expect(parseUtcOffset(bad)).toBeNull();
        }
    });
});

describe('parseMidnightEvidence', () => {
    it('keeps the known parts, and an unknown part is absent rather than false', () => {
        expect(parseMidnightEvidence({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran: true, ran_span: true, extra: 1 }))
            .toEqual({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran: true, ran_span: true });
        expect(parseMidnightEvidence({ ran: false })).toEqual({ ran: false });
    });

    it('drops a malformed part on its own', () => {
        expect(parseMidnightEvidence({ setting: 'ON', adjustment: 7, ran: true })).toEqual({ ran: true });
        expect(parseMidnightEvidence({ setting: 'off', ran: 'true', ran_span: 1 })).toEqual({ setting: 'off' });
        expect(parseMidnightEvidence({ adjustment: 'x'.repeat(200) })!.adjustment).toHaveLength(80);
    });

    it('nothing left, or not an object, is null', () => {
        for (const bad of [null, undefined, '', 'ran', 1, true, [], [{ ran: true }], {}, { ran: 'yes' }]) {
            expect(parseMidnightEvidence(bad)).toBeNull();
        }
    });
});

describe('evaluateMidnight — the clock', () => {
    it('a game across the device\'s midnight (08:00Z in Los Angeles, winter)', () => {
        expect(game('2026-12-01T07:50:00Z', '2026-12-01T08:10:00Z')).toBe('clock');
    });

    it('before it, after it', () => {
        expect(game('2026-12-01T07:30:00Z', '2026-12-01T07:59:59Z')).toBe('outside');
        expect(game('2026-12-01T08:00:01Z', '2026-12-01T08:30:00Z')).toBe('outside');
    });

    it('both ends are included: a game that ends or starts exactly on midnight', () => {
        expect(game('2026-12-01T07:30:00Z', '2026-12-01T08:00:00Z')).toBe('clock');
        expect(game('2026-12-01T08:00:00Z', '2026-12-01T08:30:00Z')).toBe('clock');
        expect(game('2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')).toBe('clock');
    });

    it('a positive offset, one with minutes in it, and 0', () => {
        // Berlin, winter: local midnight is 23:00Z the day before.
        expect(game('2026-11-30T22:50:00Z', '2026-11-30T23:10:00Z', { utcOffset: 60 })).toBe('clock');
        expect(game('2026-11-30T23:50:00Z', '2026-12-01T00:10:00Z', { utcOffset: 60 })).toBe('outside');
        // Kathmandu (UTC+5:45): local midnight is 18:15Z.
        expect(game('2026-12-01T18:10:00Z', '2026-12-01T18:20:00Z', { utcOffset: 345 })).toBe('clock');
        expect(game('2026-12-01T18:16:00Z', '2026-12-01T18:30:00Z', { utcOffset: 345 })).toBe('outside');
        expect(game('2026-11-30T23:50:00Z', '2026-12-01T00:10:00Z', { utcOffset: 0 })).toBe('clock');
        expect(game('2026-12-01T00:00:01Z', '2026-12-01T00:10:00Z', { utcOffset: 0 })).toBe('outside');
    });

    it('a UTC date change that is not the device\'s midnight', () => {
        expect(game('2026-11-30T23:50:00Z', '2026-12-01T00:10:00Z')).toBe('outside');
    });

    it('missing or impossible times are not checked, never flagged', () => {
        const end = '2026-12-01T08:10:00Z';
        for (const bad of [null, 0, -5, NaN, Infinity, 3600, at('2026-12-01T07:50:00Z') * 1000]) {
            expect(game(bad, end)).toBe('not_checked');
            expect(game('2026-12-01T07:50:00Z', bad)).toBe('not_checked');
        }
        // It ended before it started.
        expect(game(end, '2026-12-01T07:50:00Z')).toBe('not_checked');
        expect(evaluateMidnight({ title: 'congo', startedTs: undefined, endedTs: undefined, utcOffset: undefined, midnight: undefined })).toBe('not_checked');
    });

    it('no utc_offset is not checked', () => {
        expect(game('2026-12-01T07:50:00Z', '2026-12-01T08:10:00Z', { utcOffset: null })).toBe('not_checked');
    });
});

describe('evaluateMidnight — the machine\'s counter', () => {
    const ACROSS = ['2026-12-01T07:50:00Z', '2026-12-01T08:10:00Z'] as const;
    const DAYTIME = ['2026-12-01T20:00:00Z', '2026-12-01T20:20:00Z'] as const;

    it('ran true is a midnight game whatever the clock says, with or without utc_offset', () => {
        const midnight = { ran: true };
        expect(game(...ACROSS, { midnight })).toBe('counted');
        expect(game(...DAYTIME, { midnight })).toBe('counted');
        expect(game(...DAYTIME, { midnight, utcOffset: null })).toBe('counted');
        expect(game(null, null, { midnight, utcOffset: null })).toBe('counted');
        expect(game(...DAYTIME, { midnight, title: 'junk_yard' })).toBe('counted');
    });

    it('ran false clears a game the clock caught, on five of the six titles', () => {
        for (const title of ['congo', 'dirty_harry', 'johnny_mnemonic', 'nba_fastbreak', 'who_dunnit'] as const) {
            expect(game(...ACROSS, { title, midnight: { ran: false } })).toBe('cleared');
        }
        // Nothing to clear, and it decides even where the clock cannot.
        expect(game(...DAYTIME, { midnight: { ran: false } })).toBe('not_counted');
        expect(game(...ACROSS, { midnight: { ran: false }, utcOffset: null })).toBe('not_counted');
    });

    it('on Junk Yard the clock alone decides: ran false clears nothing', () => {
        const over = { title: 'junk_yard' as const, midnight: { ran: false } };
        expect(game(...ACROSS, over)).toBe('clock');
        expect(game(...DAYTIME, over)).toBe('outside');
        expect(game(...ACROSS, { ...over, utcOffset: null })).toBe('not_checked');
    });

    it('ran_span decides nothing, and neither does a missing ran: the clock rule applies', () => {
        for (const midnight of [{ ran_span: true }, { setting: 'on' as const }, null]) {
            expect(game(...ACROSS, { midnight })).toBe('clock');
            expect(game(...DAYTIME, { midnight })).toBe('outside');
            expect(game(...ACROSS, { midnight, utcOffset: null })).toBe('not_checked');
        }
    });

    it('setting off does not permit a game (later work)', () => {
        expect(game(...ACROSS, { midnight: { setting: 'off' } })).toBe('clock');
        expect(game(...ACROSS, { midnight: { setting: 'off', ran: true } })).toBe('counted');
    });

    it('the rule does not apply to any other title, whatever was sent', () => {
        expect(game(...ACROSS, { title: null, midnight: { ran: true } })).toBeNull();
        expect(game(null, null, { title: null, utcOffset: null })).toBeNull();
    });

    it('only counted and clock are midnight games; a stored value that is not a result reads as none', () => {
        expect((['counted', 'clock', 'cleared', 'not_counted', 'outside', 'not_checked'] as const).filter(isMidnightGame))
            .toEqual(['counted', 'clock']);
        expect(isMidnightGame(null)).toBe(false);
        for (const bad of [null, undefined, '', 'flagged', 1]) expect(normalizeMidnightResult(bad)).toBeNull();
        expect(normalizeMidnightResult('cleared')).toBe('cleared');
    });
});

describe('parseWitnessEvidence — the two params are kept, and are never integrity evidence', () => {
    const RULES = normalizeSanctionedRules(null);
    const REQ = { requiredVpsTableId: null, requiredRom: null, requiredFingerprint: null };
    const judge = (query: Record<string, unknown>) =>
        evaluateSanctioned({ rules: RULES, requirements: REQ, evidence: parseWitnessEvidence(query), rom: 'congo_21' });

    it('a score that sent only these keeps them, and is still one with no evidence', () => {
        for (const query of [{ utc_offset: '0' }, { midnight: '{"ran":true}' }, { utc_offset: '-480', midnight: '{"ran":false}' }]) {
            const e = parseWitnessEvidence(query)!;
            expect(e.midnightOnly).toBe(true);
            expect(integrityEvidenceOf(e)).toBeNull();
            // Word for word the verdict of a score that sent nothing at all.
            expect(judge(query)).toEqual(judge({}));
        }
        expect(parseWitnessEvidence({ utc_offset: '0' })).toMatchObject({ utcOffset: 0, midnight: null });
        expect(parseWitnessEvidence({})).toBeNull();
    });

    it('score_plausibility is still never evidence beside them', () => {
        const query = { utc_offset: '0', score_plausibility: '{"samples":3,"off_step":0}' };
        expect(integrityEvidenceOf(parseWitnessEvidence(query))).toBeNull();
        expect(parseWitnessEvidence({ score_plausibility: '{"samples":3,"off_step":0}' })).toBeNull();
    });

    it('beside integrity evidence they change no check', () => {
        const base = { vps_game: '0-GeiE03', build: '{"vpx":{"family":"official","version":"10.8.0"},"cheat":false}' };
        expect(judge({ ...base, utc_offset: '-480', midnight: '{"ran":true,"setting":"on"}' })).toEqual(judge(base));
    });

    it('a malformed one is dropped and never takes the other evidence with it', () => {
        const e = parseWitnessEvidence({ vps_game: '0-GeiE03', utc_offset: 'PST', midnight: '{not json' })!;
        expect(e).toMatchObject({ vpsGame: '0-GeiE03', utcOffset: null, midnight: null, midnightOnly: false });
        expect(parseWitnessEvidence({ utc_offset: 'PST', midnight: '{"ran":true}' })).toMatchObject({ utcOffset: null, midnight: { ran: true } });
        expect(parseWitnessEvidence({ utc_offset: '-480', midnight: ['{"ran":true}', '{"ran":false}'] })).toMatchObject({ utcOffset: -480, midnight: null });
        expect(parseWitnessEvidence({ utc_offset: 'PST', midnight: '{not json' })).toBeNull();
    });
});
