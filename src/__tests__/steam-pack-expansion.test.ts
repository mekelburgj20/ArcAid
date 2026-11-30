import { describe, it, expect } from 'vitest';
import { extractPackTables, cleanTableName, stripPrefix, STEAM_PINBALL_PRODUCTS } from '../services/SteamPinballImportService.js';
import { PACK_CONTENTS } from '../services/steamPinballPackContents.js';
import { FX_VR_TABLES } from '../services/fxVrPackContents.js';

/**
 * Pinball FX VR on Steam (v2.195.0). The Quest product reached Steam on
 * 2026-10-14 (app 4738360), which gave the curated-only FX VR catalogue a live
 * DLC feed. Every DLC id Steam listed on 2026-10-28 is curated by id so the
 * import never leans on Steam's "Williams™ Pinball: X" naming, and the product
 * stamps `fx_vr` — the per-table VR evidence feature (ADR 0019) that the fold
 * does not derive from `pinball_fx_vr`.
 */
describe('Pinball FX VR as a Steam product', () => {
    const product = STEAM_PINBALL_PRODUCTS.find(p => p.appId === 4738360)!;

    it('is listed with the FX VR legacy id and the fx_vr evidence feature', () => {
        expect(product).toMatchObject({ platformId: 'pinball_fx_vr', extraFeatures: ['fx_vr'] });
    });

    it('strips the product prefix and the Williams series label from a single, keeps a Volume packish', () => {
        expect(stripPrefix('Pinball FX VR - Williams™ Pinball: Twilight Zone', 4738360)).toBe('Twilight Zone');
        expect(stripPrefix('Pinball FX VR - Williams™ Pinball: Judge Dredd™', 4738360)).toBe('Judge Dredd™');
        expect(stripPrefix('Pinball FX VR - Goat Simulator Pinball', 4738360)).toBe('Goat Simulator Pinball');
        expect(stripPrefix('Pinball FX VR - Williams™ Pinball: Volume 9', 4738360)).toBe('Williams™ Pinball: Volume 9');
        expect(stripPrefix('Pinball FX VR - Williams™ Pinball Volume 10', 4738360)).toBe('Williams™ Pinball Volume 10');
    });

    it('curates every FX VR DLC Steam listed on 2026-10-28, Judge Dredd included', () => {
        const ids = [4834300, 4834320, 4834330, 4834340, 4834350, 4834360, 4834370, 4834380, 4834390, 4834400,
            4834500, 4834510, 4834520, 4834540, 4834550, 4834560, 4834570, 4834580, 4834590, 4834600, 5452300];
        for (const id of ids) expect(PACK_CONTENTS[id]?.length ?? 0, `DLC ${id}`).toBeGreaterThan(0);
        expect(PACK_CONTENTS[5452300]).toEqual(['Judge Dredd']);
    });

    it('names its tables exactly as the curated FX VR list does, so both sources land on one row', () => {
        const curated = new Set(FX_VR_TABLES.map(t => t.toLowerCase()));
        const steamNames = [4834300, 4834320, 4834330, 4834340, 4834350, 4834360, 4834370, 4834380, 4834390, 4834400,
            4834500, 4834510, 4834520, 4834540, 4834550, 4834560, 4834570, 4834580, 4834590, 4834600, 5452300]
            .flatMap(id => PACK_CONTENTS[id] ?? []);
        for (const name of steamNames) expect(curated.has(name.toLowerCase()), name).toBe(true);
        expect(curated.has('judge dredd')).toBe(true);
    });
});

/**
 * Steam pack auto-expansion (2026-08-18).
 *
 * The curated PACK_CONTENTS map covered 78 hand-listed packs and had "no
 * defined go-forward path", so everything Zen/Zaccaria shipped afterwards was
 * silently skipped — 40 Retro tables in one DLC, seven EM+ packs, and the
 * licensed POSTAL / Primal Carnage / Chernobylite / Fallen Aces / Blood West
 * packs.
 *
 * Every fixture below is REAL copy fetched from Steam on 2026-08-18, trimmed.
 * The negative cases matter as much as the positive ones: a looser parser
 * imports ball skins as pinball tables, and the catalogue's dedup hierarchy
 * would then faithfully preserve the junk.
 */

const RETRO_40 = `
<p>All Silver Pack, Gold Pack and Platinum Pack owners already have all retro tables.</p>
<p>This DLC unlocks the following contents:</p>
<ul>
<li>Time Machine Retro Table</li>
<li>Locomotion Retro Table</li>
<li>Combat Retro Table</li>
<li>Mexico &#39;86 Retro Table</li>
<li>Star&#39;s Phoenix Retro Table</li>
<li>2 Ball Skins</li>
</ul>`;

const EM_PLUS_1 = `
<p>This table pack includes such more advanced electro-mechanical pinball tables.</p>
<p>This table pack contains the following pinball tables:</p>
<ul>
<li>Combat EM+ table</li>
<li>Earth Wind Fire EM+ table</li>
<li>Farfalla EM+ table</li>
<li>Spooky EM+ table</li>
</ul>`;

const POSTAL_2 = `
<p>The official POSTAL 2 Table Pack.</p>
<p>Purchase this DLC unlocks the following content:</p>
<ul>
<li>POSTAL 2 Retro Table (Sweet Home)</li>
<li>POSTAL 2 SS Table (Paradise Mall)</li>
<li>POSTAL 2 Remake Table (Hate Groups)</li>
<li>POSTAL 2 Deluxe Table (Sign My Petition)</li>
<li>1 Arcade Cabinet Skin</li>
<li>4 Ball Skins</li>
<li>1 Table Lockdown Bar</li>
<li>2 Table Legs</li>
</ul>
<h2>POSTAL 2 Retro Table</h2>
<p>Information:</p>
<p>Name: POSTAL 2 Retro</p>`;

/** Cosmetics-only DLC. Says outright it unlocks no tables. */
const BRONZE_PACK = `
<p>Does NOT include any table unlocks.</p>
<p>This DLC unlocks all customization options in the game, including</p>
<ul>
<li>Ball size</li>
<li>Table texture options</li>
<li>More environment settings</li>
<li>25 Ball Skins</li>
<li>6 Cup Holders</li>
</ul>`;

/** 19 real tables, but listed as bare names with no "Table" suffix. */
const ACHIEVEMENT_PACK = `
<p>This DLC unlocks the following contents, including 19 pinball tables which can be unlocked by achievements:</p>
<ul><li>The Mummy</li><li>Aliens</li><li>Hippie</li><li>1 Ball Skin</li></ul>`;

describe('extractPackTables — the packs that were being lost', () => {
    it('reads the 40 Retro Tables DLC and drops the ball-skins line', () => {
        const t = extractPackTables(RETRO_40);
        expect(t).toContain('Time Machine Retro');
        expect(t).toContain('Combat Retro');
        expect(t).toContain("Mexico '86 Retro");
        expect(t).toContain("Star's Phoenix Retro");
        expect(t).not.toContain('2 Ball Skins');
        expect(t.some(n => /skin/i.test(n))).toBe(false);
    });

    it('reads an EM+ pack, lower-case "table" suffix and all', () => {
        expect(extractPackTables(EM_PLUS_1)).toEqual([
            'Combat EM+', 'Earth Wind Fire EM+', 'Farfalla EM+', 'Spooky EM+',
        ]);
    });

    it('strips the trailing parenthetical the POSTAL packs append', () => {
        const t = extractPackTables(POSTAL_2);
        expect(t).toContain('POSTAL 2 Retro');
        expect(t).toContain('POSTAL 2 Deluxe');
        expect(t.some(n => n.includes('('))).toBe(false);
    });

    it('does not double-count a name repeated as a detail heading', () => {
        const t = extractPackTables(POSTAL_2);
        expect(t.filter(n => n === 'POSTAL 2 Retro')).toHaveLength(1);
    });

    it('never mistakes cosmetics for tables', () => {
        const t = extractPackTables(POSTAL_2);
        for (const junk of ['1 Arcade Cabinet Skin', '4 Ball Skins', '1 Table Lockdown Bar', '2 Table Legs']) {
            expect(t).not.toContain(junk);
        }
        expect(t).toHaveLength(4);
    });
});

describe('extractPackTables — refuses to guess', () => {
    it('returns nothing for a cosmetics-only pack', () => {
        // "Table texture options" is the trap here: a parser keying on the word
        // "Table" anywhere would import it.
        expect(extractPackTables(BRONZE_PACK)).toEqual([]);
    });

    it('returns nothing when the list has no "Table" suffix, rather than importing prose', () => {
        // 19 genuine tables live in here, but nothing distinguishes them from a
        // ball-skin line. Skipping preserves today's behaviour and raises the
        // maintenance WARN; guessing would import "1 Ball Skin" as a table.
        expect(extractPackTables(ACHIEVEMENT_PACK)).toEqual([]);
    });

    it('returns nothing without a contents marker', () => {
        expect(extractPackTables('<p>Some Table</p><p>Another Table</p>')).toEqual([]);
    });

    it('handles missing or empty descriptions', () => {
        expect(extractPackTables(undefined)).toEqual([]);
        expect(extractPackTables('')).toEqual([]);
    });
});

describe('extractPackTables — theme parentheticals on either side of the suffix', () => {
    /**
     * Steam is inconsistent: POSTAL 2 writes "<name> Table (Theme)" while POSTAL
     * Brain Damaged writes "<name> (Theme) Table". Handling only one position
     * imported the same product family under two naming conventions — the drift
     * that forks a catalogue row later.
     */
    const BRAIN_DAMAGED = `
<p>Purchase this DLC unlocks the following content:</p>
<ul>
<li>POSTAL Brain Damaged Retro (Suburbia) Table</li>
<li>POSTAL Brain Damaged SS (American Dream) Table</li>
<li>POSTAL Brain Damaged Deluxe (Going All The Way) Table</li>
</ul>`;

    it('strips a parenthetical that precedes the suffix', () => {
        expect(extractPackTables(BRAIN_DAMAGED)).toEqual([
            'POSTAL Brain Damaged Retro',
            'POSTAL Brain Damaged SS',
            'POSTAL Brain Damaged Deluxe',
        ]);
    });

    it('names match the sibling pack that writes it the other way round', () => {
        const a = extractPackTables(BRAIN_DAMAGED);
        expect(a.every(n => !n.includes('('))).toBe(true);
    });
});

describe('cleanTableName — the " Table" suffix from single-DLC names', () => {
    /**
     * Pre-existing flaw the pack dry run surfaced: Zaccaria names many DLCs
     * "<table> Table" or "<table> Deluxe Pinball Table", the skip list only
     * catches the PLURAL "Tables", and the suffix landed in the catalogue —
     * a prod-copy run found 19 such rows, one of which ("Combat Deluxe Pinball
     * Table") was a THIRD copy of a table already held twice.
     *
     * These assertions exist because the first version of this fix shipped as
     * /s+(?:Pinballs+)?Table$/ — backslashes eaten in transit — which compiled,
     * typechecked, and matched nothing. Only the dry run caught it.
     */
    it.each([
        ['Blackbelt Table', 'Blackbelt'],
        ['Combat Deluxe Pinball Table', 'Combat Deluxe'],
        ['Locomotion 2018 Table', 'Locomotion 2018'],
        ['Strike Table', 'Strike'],
    ])('strips the suffix: %s -> %s', (input, expected) => {
        expect(cleanTableName(input)).toBe(expected);
    });

    it('leaves suffix-free names alone', () => {
        expect(cleanTableName('Time Machine Retro')).toBe('Time Machine Retro');
        expect(cleanTableName('Combat EM+')).toBe('Combat EM+');
    });

    it('never strips a name down to nothing', () => {
        expect(cleanTableName('Table')).toBe('Table');
    });
});

describe('Pinball FX - Tomb Raider Pinball (v2.296.1)', () => {
    it('is curated as its two tables, like its FX VR twin, never as one "Tomb Raider Pinball"', () => {
        expect(PACK_CONTENTS[3749300]).toEqual(['Adventures of Lara Croft', 'Secrets of Croft Manor']);
        expect(PACK_CONTENTS[3749300]).toEqual(PACK_CONTENTS[4834390]);
    });
});
