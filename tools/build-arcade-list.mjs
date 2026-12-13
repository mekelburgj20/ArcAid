#!/usr/bin/env node
// Builds the arcade list a room admin searches in Add a game (C20.2.1) from MAME's own
// `mame -listxml` output: one entry per coin-operated video game (MAME's PARENT set), with every
// name its sets are known by. The output is a fact list (set name, maker, year, titles), no ROM
// data and no pictures.
//
// Usage:
//   mame -listxml > listxml.xml
//   node tools/build-arcade-list.mjs listxml.xml            (writes arcade-list/mame-parents.json.gz)
//   node tools/build-arcade-list.mjs listxml.xml --report   (also prints a sample of what was left out)
//
// The XML is about 300 MB: it is read one line at a time and never held in memory. Reader:
// src/services/ArcadeListService.ts. Rules and counts: docs/video-game-plan.md.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(root, 'arcade-list', 'mame-parents.json.gz');

/**
 * Driver files whose machines are real arcade cabinets although MAME describes no coin slot for
 * them (it does not run them yet, or they are discrete-logic games of the 1970s). Without this,
 * After Burner Climax, Death Race and Gran Trak 10 would be missing.
 */
const ARCADE_WITHOUT_COIN_DATA = new Set([
    'sega/lindbergh.cpp', 'sega/triforce.cpp', 'sega/chihiro.cpp', 'sega/y2.cpp', 'sega/segattl.cpp',
    'namco/namcops2.cpp', 'namco/gal3.cpp', 'namco/dkmb.cpp', 'konami/kpython.cpp',
    'taito/taitottl.cpp', 'taito/taitotz.cpp', 'taito/taitotx.cpp',
    'atari/atarittl.cpp', 'exidy/exidyttl.cpp', 'meadows/meadwttl.cpp', 'ramtek/ramtek.cpp',
    'misc/pse.cpp', 'misc/fungames.cpp', 'misc/electra.cpp', 'misc/nexus3d.cpp', 'misc/skeetsht.cpp',
    'gaelco/atvtrack.cpp', 'midway/midqslvr.cpp', 'cinematronics/dlair2.cpp',
]);

/** Cash-payout and quiz-payout machines by their maker's driver folder or file. */
const PAYOUT_FOLDERS = new Set(['igt', 'barcrest', 'bfm', 'jpm', 'maygay', 'adp', 'aristocrat']);
const PAYOUT_FILES = new Set(['misc/gei.cpp', 'misc/avt.cpp', 'misc/acefruit.cpp', 'misc/coinmstr.cpp', 'wing/slotcarn.cpp']);
/** On BFM's board but ordinary arcade games. */
const PAYOUT_EXCEPTIONS = new Set(['rotr']);
/** A machine with buttons only and one of these words in its name is a betting machine. */
const BETTING_NAME = /\b(slots?|roulette|poker|blackjack|keno|casino|bingo|jackpot|set chip)\b/i;
/** Photo sticker booths, and home or hotel systems that take coins. */
const NOT_A_GAME_FILES = new Set(['misc/neoprint.cpp', 'nintendo/famibox.cpp']);
const NOT_A_GAME_NAME = /^print club\b|\b(firmware|updater|bios|diagnostics?)\b/i;
/** Coin cabinets that ran home cartridges: those games are the console's, not the arcade's. */
const HOME_CARTRIDGE_FILES = new Set(['sega/megatech.cpp', 'sega/megaplay.cpp', 'nintendo/playch10.cpp', 'misc/maxaflex.cpp', 'atari/maxaflex.cpp', 'pce/uapce.cpp']);

const unescapeXml = s => s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

const attr = (line, name) => {
    const m = line.match(new RegExp(`\\s${name}="([^"]*)"`));
    return m ? unescapeXml(m[1]) : undefined;
};

/** Reads every machine's few facts, one line at a time. */
async function readMachines(file) {
    const machines = new Map();
    let build = null;
    let m = null;
    const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
        if (!m) {
            if (line.startsWith('\t<machine ')) {
                m = {
                    set: attr(line, 'name'), source: attr(line, 'sourcefile') ?? '', parent: attr(line, 'cloneof'),
                    bios: attr(line, 'isbios') === 'yes', device: attr(line, 'isdevice') === 'yes',
                    mechanical: attr(line, 'ismechanical') === 'yes', runnable: attr(line, 'runnable') !== 'no',
                    coins: 0, displays: 0, controls: new Set(), title: '', year: '', maker: '', softwareLists: 0,
                };
                if (/\/>\s*$/.test(line)) m = null;
            } else if (build === null && line.startsWith('<mame ')) {
                build = attr(line, 'build') ?? null;
            }
            continue;
        }
        if (line.startsWith('\t</machine>')) { machines.set(m.set, m); m = null; continue; }
        let x;
        if ((x = line.match(/^\t\t<description>(.*)<\/description>/))) m.title = unescapeXml(x[1]).trim();
        else if ((x = line.match(/^\t\t<year>(.*)<\/year>/))) m.year = x[1];
        else if ((x = line.match(/^\t\t<manufacturer>(.*)<\/manufacturer>/))) m.maker = unescapeXml(x[1]).trim();
        else if (line.startsWith('\t\t<input')) m.coins = Number(attr(line, 'coins') ?? 0);
        else if (line.startsWith('\t\t\t<control ')) m.controls.add(attr(line, 'type'));
        else if (line.startsWith('\t\t<display ')) m.displays++;
        else if (line.startsWith('\t\t<softwarelist')) m.softwareLists++;
    }
    return { machines, build };
}

/** Why a parent set is not an arcade game for this list, or null when it is one. */
function leftOut(m) {
    if (m.device) return 'device';
    if (m.bios) return 'bios';
    if (!m.runnable) return 'not runnable';
    if (m.mechanical) return 'mechanical (pinball, fruit machines, redemption)';
    if (!(m.coins > 0) && !ARCADE_WITHOUT_COIN_DATA.has(m.source)) return 'takes no coins (home systems, computers, handhelds)';
    if (m.displays === 0) return 'no screen';
    if (m.controls.has('gambling')) return 'betting controls (slots, poker, betting mahjong)';
    const folder = m.source.split('/')[0];
    if ((PAYOUT_FOLDERS.has(folder) || PAYOUT_FILES.has(m.source)) && !PAYOUT_EXCEPTIONS.has(m.set)) return 'payout machine makers (slots, quiz machines)';
    const buttonsOnly = [...m.controls].every(c => c === 'only_buttons');
    if (buttonsOnly && BETTING_NAME.test(m.title)) return 'betting machine by name';
    if (NOT_A_GAME_FILES.has(m.source) || NOT_A_GAME_NAME.test(m.title)) return 'sticker booths, hotel systems, service tools';
    if (HOME_CARTRIDGE_FILES.has(m.source)) return 'home cartridges in a coin cabinet (PlayChoice-10, Mega-Tech)';
    if (m.source === 'neogeo/neogeo.cpp' && m.softwareLists > 0) return 'bare system without a game';
    if (/^unknown\b/i.test(m.title)) return 'unidentified';
    return null;
}

/** "Pac-Man (Midway)" -> "Pac-Man"; "Invaders (A) (B)" -> "Invaders". */
function stripSetSuffix(title) {
    let t = title.trim();
    for (;;) {
        const next = t.replace(/\s*\((?:[^()]|\([^()]*\))*\)\s*$/, '').trim();
        if (next === t || !next) return t;
        t = next;
    }
}

/** A set's names: MAME writes a game's other name after " / ". */
function namesOf(title) {
    return stripSetSuffix(title).split(/\s+\/\s+/)
        .flatMap(s => { const parts = s.split('/'); return parts.length > 1 && parts.every(p => p.trim().length > 3) ? parts : [s]; })
        .map(s => stripSetSuffix(s)).filter(s => s.length > 1);
}

const plain = s => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * MAME gives some releases of one game (another region, a linked cabinet, a cassette version)
 * their own parent. Same name, maker and year is one game here, under the shortest set name.
 */
function joinTwins(games) {
    const byKey = new Map();
    for (const g of [...games].sort((a, b) => a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1))) {
        const key = `${plain(g[3][0])}|${g[1] ?? ''}|${g[2] ?? ''}`;
        const first = byKey.get(key);
        if (!first) { byKey.set(key, g); continue; }
        for (const t of g[3]) if (!first[3].some(x => x.toLowerCase() === t.toLowerCase())) first[3].push(t);
        const others = new Set([...(first[4] ?? []), ...(g[4] ?? [])]);
        if (others.size) first[4] = [...others];
    }
    return [...byKey.values()];
}

/** "Ms. Pac-Man" is also the name of a Puck Man bootleg: a name that is another game's own belongs to that game. */
function dropBorrowedNames(games) {
    const own = new Map();
    for (const g of games) own.set(plain(g[3][0]), g[0]);
    for (const g of games) g[3] = g[3].filter((t, i) => i === 0 || !own.has(plain(t)) || own.get(plain(t)) === g[0]);
}

const COMPANY_TAIL = /[\s,]+(corporation|company|co\.|ltd\.?|inc\.?|of america|america)$/i;

/** "Namco (Midway license)" -> "Namco", "Nintendo of America" -> "Nintendo"; bootlegs and unknowns have no maker. */
function cleanMaker(maker) {
    const m = maker.replace(/\s*\([^)]*\)\s*$/, '').replace(/\?$/, '').trim();
    if (!m || /^(<unknown>|bootleg|hack|unknown)/i.test(m)) return null;
    return m.split(/\s+\/\s+/).map(part => {
        let p = part.trim();
        while (COMPANY_TAIL.test(p)) p = p.replace(COMPANY_TAIL, '').trim();
        return p || part;
    }).join(' / ');
}

const cleanYear = y => (/^(19|20)\d\d\??$/.test(y) ? Number(y.slice(0, 4)) : null);

async function main() {
    const args = process.argv.slice(2);
    const file = args.find(a => !a.startsWith('--'));
    if (!file) {
        console.error('Usage: node tools/build-arcade-list.mjs <listxml.xml> [--report]');
        process.exit(2);
    }
    const { machines, build } = await readMachines(file);
    if (!build || machines.size === 0) throw new Error('That file is not MAME -listxml output');
    const version = (build.match(/\d+\.\d+/) ?? [build])[0];

    const clones = new Map();
    for (const m of machines.values()) {
        if (!m.parent) continue;
        if (!clones.has(m.parent)) clones.set(m.parent, []);
        clones.get(m.parent).push(m);
    }

    const dropped = new Map();
    const kept = [];
    let sets = 0;
    for (const m of machines.values()) {
        if (m.parent) continue;
        const why = leftOut(m);
        if (why) {
            if (!dropped.has(why)) dropped.set(why, []);
            dropped.get(why).push(m);
            continue;
        }
        const family = [m, ...(clones.get(m.set) ?? []).filter(c => !c.device && c.runnable)];
        sets += family.length;
        const titles = [];
        const seen = new Set();
        for (const f of family) for (const t of namesOf(f.title)) {
            // "Donkey Kong/JR" is a double-game board's label, not a name anyone types.
            if (f !== m && t.includes('/')) continue;
            const key = t.toLowerCase();
            if (!seen.has(key)) { seen.add(key); titles.push(t); }
        }
        // Who else put their name on it ("Namco (Midway license)" -> Midway): only used to recognise
        // the same game already filed under the licensee.
        const maker = cleanMaker(m.maker);
        const others = new Set();
        for (const f of family) {
            const own = cleanMaker(f.maker);
            if (own && own !== maker) others.add(own);
            const licence = f.maker.match(/\(([^)]*?)\s+licen[cs]e\)/i)?.[1];
            if (licence && licence !== maker) others.add(licence);
        }
        kept.push([m.set, maker, cleanYear(m.year), titles, ...(others.size ? [[...others]] : [])]);
    }
    const games = joinTwins(kept);
    dropBorrowedNames(games);
    games.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

    const json = JSON.stringify({
        source: 'MAME -listxml',
        mame: version,
        fields: ['set', 'maker', 'year', 'titles', 'other makers'],
        games,
    });
    const gz = zlib.gzipSync(json, { level: 9 });
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, gz);

    console.log(`MAME ${version} (${build}): ${machines.size} machines read.`);
    console.log(`Kept ${games.length} games (${kept.length} parent sets, ${sets} sets, ${games.reduce((n, g) => n + g[3].length, 0)} names).`);
    console.log(`Wrote ${path.relative(root, OUT)}: ${gz.length} bytes (${json.length} unpacked).`);
    console.log('Left out, by parent set:');
    for (const [why, list] of [...dropped].sort((a, b) => b[1].length - a[1].length)) {
        console.log(`  ${String(list.length).padStart(6)}  ${why}`);
        if (args.includes('--report')) {
            const step = Math.max(1, Math.floor(list.length / 8));
            console.log('          ' + list.filter((_, i) => i % step === 0).slice(0, 8).map(m => m.title).join(' | '));
        }
    }
}

await main();
