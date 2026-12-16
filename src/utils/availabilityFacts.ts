/**
 * Availability facts (C2.3): the four yes/no answers a player asks of a table
 * ("is it on VPX Standalone? on my AtGames cabinet? in VR? a BAM table?"),
 * derived from the `features` column and nothing else.
 *
 * `features` is where per-table availability lives (ADR 0016: `platforms`
 * holds ENGINE ids, `features` the facts). Each fact lists the stored feature
 * tokens that make it true. A fact with no honest source is not here: there is
 * no "Zen / Pinball FX" chip, for instance, because that is an engine.
 *
 * Mirrored byte-identically in `admin-ui/src/lib/availabilityFacts.ts` (locked
 * by `availabilityFacts-parity.test.ts`). Change both.
 */

export interface AvailabilityFact {
    id: string;
    label: string;
    /** What the chip's hover/accessible text says the fact means. */
    detail: string;
    /** Any one of these stored feature tokens makes the fact true. */
    features: string[];
}

export const AVAILABILITY_FACTS: AvailabilityFact[] = [
    {
        id: 'vpxs',
        label: 'VPX Standalone',
        detail: 'Ships as a VPX Standalone build (Table Manager, or installed by hand)',
        features: ['vpxs', 'vpxs_manual'],
    },
    {
        id: 'atgames',
        label: 'AtGames',
        detail: 'Playable on an AtGames Legends cabinet',
        features: [
            'atgames',
            'atgames_hd', 'atgames_4k', 'atgames_micro', 'atgames_hdp',
            'atgames_alu', 'atgames_mini', 'atgames_gamer', 'atgames_core',
        ],
    },
    {
        id: 'vr',
        label: 'VR',
        detail: 'A VR edition or VR room exists for this table',
        features: ['vr', 'fx_vr', 'fx_classic_vr'],
    },
    {
        id: 'bam',
        label: 'BAM',
        detail: 'A Future Pinball table that needs the BAM mod',
        features: ['bam'],
    },
];

/** Cabinet variants of the `atgames` fact, in display order, with chip labels. */
export const ATGAMES_VARIANT_LABELS: Record<string, string> = {
    atgames_hd: 'HD',
    atgames_4k: '4K',
    atgames_micro: 'Micro',
    atgames_hdp: 'HDP',
    atgames_alu: 'Alu',
    atgames_mini: 'Mini',
    atgames_gamer: 'Gamer',
    atgames_core: 'Core',
};

const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase();

/** Fact ids a row's feature list makes true, in `AVAILABILITY_FACTS` order. */
export function factsForFeatures(features: readonly string[] | null | undefined): string[] {
    const have = new Set((features ?? []).map(norm));
    return AVAILABILITY_FACTS
        .filter(f => f.features.some(t => have.has(t)))
        .map(f => f.id);
}

/** The cabinet variants (`atgames_4k`...) a row carries, as short labels. */
export function atgamesVariantsForFeatures(features: readonly string[] | null | undefined): string[] {
    const have = new Set((features ?? []).map(norm));
    return Object.keys(ATGAMES_VARIANT_LABELS)
        .filter(k => have.has(k))
        .map(k => ATGAMES_VARIANT_LABELS[k] as string);
}

/**
 * The stored feature tokens a requested filter name stands for: a fact id
 * (`vpxs`) gives all of its tokens; any other well-formed token (`atgames_4k`,
 * `fx_vr`) stands for itself. Anything else (a stray quote, a `%`) is nothing,
 * so the caller can drop it.
 */
export function featureTokensFor(requested: string): string[] {
    const key = norm(requested);
    const fact = AVAILABILITY_FACTS.find(f => f.id === key);
    if (fact) return fact.features;
    return /^[a-z0-9_]{1,40}$/.test(key) ? [key] : [];
}
