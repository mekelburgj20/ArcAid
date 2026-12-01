import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { witnessReleaseBuilds } from '../database/migrations/witnessReleaseBuilds.js';
import { signToken } from '../api/auth.js';
import { WitnessService } from '../services/WitnessService.js';
import { offeredRelease, WitnessReleaseService } from '../services/WitnessReleaseService.js';
import {
    parseSignatureLines, readBuildId, releaseSignedMessage, releaseSignedMessage2,
    verifyReleaseSignature, verifyReleaseSignature2,
} from '../utils/witnessReleaseSignature.js';
import { compareReleases, isNewerRelease, parseReleaseBuild } from '../utils/witnessVersion.js';

/**
 * W134 (ADR 0049) - a cabinet release is a VERSION AND A BUILD, so test builds
 * can go through the update channel. Pinned, worst-bug-first:
 *
 *   1. A cabinet that names no build (up to 1.3.x) never gets a file that does
 *      not match the record it was given: it would refuse that version for good.
 *   2. An older build can never pass as a newer one (AW2 covers the build), and
 *      nobody can label a file as another build (the build is in the file).
 *   3. Everyone gets ONE build of a version, ever, and never an older one than
 *      was on Test builds; deleting a release does not reopen its number.
 *   4. The offer: version, then build, and only where both builds are known.
 */

const USER = '123456789012345678';
const CAB = 'CAB0000000000134';
const superAuth = { Authorization: `Bearer ${signToken({ role: 'super_admin', gameRoomIds: [], discordId: 'super-1', username: 'admin' })}` };

// Throwaway keys (never the release key).
const key = crypto.generateKeyPairSync('ed25519');
const otherKey = crypto.generateKeyPairSync('ed25519');
const hexOf = (k: crypto.KeyObject) => Buffer.from((k.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('hex');
const pub = hexOf(key.publicKey);

const marker = (version: string, build: number | string) => `AW-BUILD-ID[${version}+${build}]`;
const elfWith = (...markers: string[]) => Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), crypto.randomBytes(2048),
    ...markers.flatMap(m => [Buffer.from(m, 'latin1'), Buffer.from([0])]), crypto.randomBytes(512),
]);
const aw1 = (version: string, elf: Buffer, k = key.privateKey) => crypto.sign(null, releaseSignedMessage(version, elf), k).toString('base64');
const aw2 = (version: string, build: number, elf: Buffer, k = key.privateKey) =>
    crypto.sign(null, releaseSignedMessage2({ version, build }, elf), k).toString('base64');
const both = (version: string, build: number, elf: Buffer) => `AW1 ${aw1(version, elf)}\nAW2 ${aw2(version, build, elf)}\n`;

const binary = (res: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
};

let root: string;
let app: express.Express;
let token: string;

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    const { default: adminRouter } = await import('../api/routes/admin.js');
    app.use('/api/admin', adminRouter);
    app.use('/api', globalRouter);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-builds-'));
    WitnessReleaseService.setRootForTests(root);
    WitnessReleaseService.setPublicKeyForTests(pub);
    const { code } = await WitnessService.createPairingCode(USER);
    token = (await WitnessService.redeemPairingCode(code, CAB, null, 'atgames')).token;
});
afterEach(() => {
    WitnessReleaseService.setRootForTests(null);
    WitnessReleaseService.setPublicKeyForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
});

const store = async (version: string, build: number, elf = elfWith(marker(version, build))) => {
    await WitnessReleaseService.store({ elf, sig: both(version, build, elf), uploadedBy: 'test' });
    return elf;
};
const channel = (version: string, build: number, to: 'draft' | 'beta' | 'stable') =>
    request(app).patch(`/api/admin/witness/releases/${version}/${build}`).set(superAuth).send({ channel: to });
const publish = async (version: string, build: number, to: 'beta' | 'stable') => {
    const elf = await store(version, build);
    expect((await channel(version, build, to)).status).toBe(200);
    return elf;
};
const testBuilds = async (on: boolean) => {
    const db = await getDatabase();
    await db.run('UPDATE witness_devices SET test_builds = ? WHERE atgames_unique_id = ?', on ? 1 : 0, CAB);
};
const get = (route: string, q: Record<string, string>) => request(app).get(`/api/witness/${route}`).query({ device: CAB, token, ...q });
const beat = async (q: Record<string, string>) => (await get('heartbeat', q)).body as Record<string, string>;
const record = (q: Record<string, string>) => get('app/release', q);
const download = (q: Record<string, string>) => get('app/download', q).buffer(true).parse(binary);

describe('1. a cabinet that names no build gets the file its record described', () => {
    /** What a 1.3.x cabinet does: size and AW1 against what it downloaded. */
    const accepts = (rec: Record<string, string>, file: Buffer) =>
        String(file.length) === rec.size && verifyReleaseSignature(rec.version!, file, rec.sig, pub);

    beforeEach(async () => {
        await testBuilds(true);
        await beat({ v: '1.3.0' });
    });

    it('a build published between the record and the download does not change the file', async () => {
        const first = await publish('1.4.0', 1, 'beta');
        const rec = (await record({ v: '1.4.0' })).body;
        const second = await publish('1.4.0', 2, 'beta');
        const res = await download({ v: '1.4.0' });
        expect(res.status).toBe(200);
        expect((res.body as Buffer).equals(first)).toBe(true);
        expect(accepts(rec, res.body as Buffer)).toBe(true);
        expect(accepts(rec, second)).toBe(false); // what serving the newest would have done

        // The next record moves on to build 2, and so does its download.
        const rec2 = (await record({ v: '1.4.0' })).body;
        const res2 = await download({ v: '1.4.0' });
        expect((res2.body as Buffer).equals(second)).toBe(true);
        expect(accepts(rec2, res2.body as Buffer)).toBe(true);
    });

    it('with no record remembered (never asked, or the server restarted) the download is 404, never a guess', async () => {
        await publish('1.4.0', 1, 'beta');
        expect((await download({ v: '1.4.0' })).status).toBe(404);
        expect((await record({ v: '1.4.0' })).status).toBe(200);
        WitnessReleaseService.forgetPinsForTests();
        expect((await download({ v: '1.4.0' })).status).toBe(404);
    });

    it('the remembered build stops at once when it is demoted, deleted, or not this cabinet\'s any more', async () => {
        await publish('1.4.0', 1, 'beta');
        const ask = async () => expect((await record({ v: '1.4.0' })).status).toBe(200);
        await ask();
        expect((await download({ v: '1.4.1' })).status).toBe(404); // another version than the record's
        await channel('1.4.0', 1, 'draft');
        expect((await download({ v: '1.4.0' })).status).toBe(404);
        await channel('1.4.0', 1, 'beta');
        await ask();
        await testBuilds(false);
        expect((await download({ v: '1.4.0' })).status).toBe(404);
        await testBuilds(true);
        await ask();
        await request(app).delete('/api/admin/witness/releases/1.4.0/1').set(superAuth);
        expect((await download({ v: '1.4.0' })).status).toBe(404);
    });

    it('one cabinet\'s record never opens a download for another', async () => {
        await publish('1.4.0', 1, 'stable');
        const { code } = await WitnessService.createPairingCode(USER);
        const second = (await WitnessService.redeemPairingCode(code, 'CAB-OTHER', null, 'atgames')).token;
        const as = { device: 'CAB-OTHER', token: second };
        await request(app).get('/api/witness/heartbeat').query({ ...as, v: '1.3.0' });
        expect((await record({ v: '1.4.0' })).status).toBe(200);
        expect((await request(app).get('/api/witness/app/download').query({ ...as, v: '1.4.0' })).status).toBe(404);
    });

    it('it is never told a build, and never offered another build of the version it runs', async () => {
        await publish('1.4.0', 1, 'beta');
        expect(await beat({ v: '1.3.0' })).toMatchObject({ update: '1.4.0' });
        expect(await beat({ v: '1.3.0' })).not.toHaveProperty('updateBuild');
        await publish('1.4.0', 2, 'beta');
        expect(await beat({ v: '1.4.0' })).not.toHaveProperty('update');
    });
});

describe('2. a build cannot pass as another', () => {
    it('AW2 covers the version, the build and the bytes; AW1 and AW2 never stand in for each other', () => {
        const elf = elfWith(marker('1.4.0', 2));
        const sig2 = aw2('1.4.0', 2, elf);
        const ok = (version: string, build: number, e = elf, s: unknown = sig2) => verifyReleaseSignature2({ version, build }, e, s, pub);
        expect(ok('1.4.0', 2)).toBe(true);
        expect(ok('1.4.0', 3)).toBe(false);
        expect(ok('1.4.1', 2)).toBe(false);
        expect(ok('1.4.0', 2, Buffer.concat([elf, Buffer.from([0])]))).toBe(false);
        expect(ok('1.4.0', 2, elf, aw1('1.4.0', elf))).toBe(false);
        expect(verifyReleaseSignature('1.4.0', elf, sig2, pub)).toBe(false);
        expect(ok('1.4.0', 2, elf, aw2('1.4.0', 2, elf, otherKey.privateKey))).toBe(false);
        for (const bad of [0, -1, 1.5, 10000, Number.NaN]) expect(ok('1.4.0', bad)).toBe(false);
        // "1.4.0 1" + "2..." can never read as "1.4.0 12" + "...": the newline ends the build.
        expect(releaseSignedMessage2({ version: '1.4.0', build: 1 }, elf).subarray(0, 12).toString()).toBe('AW2 1.4.0 1\n');
    });

    it('reads the version and build from the file: exactly one full marker', () => {
        expect(readBuildId(elfWith(marker('1.4.0', 12)))).toEqual({ version: '1.4.0', build: 12 });
        expect(readBuildId(elfWith())).toBe('none');
        expect(readBuildId(elfWith(marker('1.4.0', 1), marker('1.4.0', 1)))).toBe('many');
        expect(readBuildId(elfWith(marker('1.4.0', 1), marker('1.4.0', 2)))).toBe('many');
        for (const bad of [marker('1.4.0', 0), marker('1.4.0', '01'), marker('1.4.0', 10000), marker('01.4.0', 1), marker('1.4', 1), 'AW-BUILD-ID[']) {
            expect(readBuildId(elfWith(bad)), bad).toBe('none');
        }
        // A bare prefix beside the real one (the cabinet's own search text) does not count.
        expect(readBuildId(elfWith('AW-BUILD-ID[', marker('1.4.0', 3)))).toEqual({ version: '1.4.0', build: 3 });
    });

    it('takes exactly one AW1 line and one AW2 line, in either order', () => {
        const elf = elfWith(marker('1.4.0', 1));
        const [one, two] = [`AW1 ${aw1('1.4.0', elf)}`, `AW2 ${aw2('1.4.0', 1, elf)}`];
        const want = { sig: one.slice(4), sig2: two.slice(4) };
        expect(parseSignatureLines(`${one}\n${two}\n`)).toEqual(want);
        expect(parseSignatureLines(`\r\n ${two} \r\n${one}`)).toEqual(want);
        for (const bad of [one, two, `${one}\n${one}`, `${one}\n${two}\n${two}`, `${one}\n${two}\nextra`, `${one}\nAW2 nope`, want.sig, '', null, 7]) {
            expect(parseSignatureLines(bad)).toBeNull();
        }
    });

    it('the upload refuses a file with no, two or another identity, and needs BOTH signatures to verify', async () => {
        const up = (elf: Buffer, sig: string, version?: string) => {
            let r = request(app).post('/api/admin/witness/releases').set(superAuth).field('sig', sig);
            if (version) r = r.field('version', version);
            return r.attach('file', elf, 'arcaid-witness.elf');
        };
        const elf = elfWith(marker('1.4.0', 2));
        const code = async (r: ReturnType<typeof up>) => { const res = await r; expect(res.status).toBe(400); return res.body.code; };
        const none = elfWith();
        expect(await code(up(none, both('1.4.0', 2, none)))).toBe('BUILD_ID_MISSING');
        const two = elfWith(marker('1.4.0', 2), marker('1.4.0', 2));
        expect(await code(up(two, both('1.4.0', 2, two)))).toBe('BUILD_ID_MULTIPLE');
        expect(await code(up(elf, both('1.4.0', 2, elf), '1.4.1'))).toBe('VERSION_INVALID');
        // Signed as another build: the mislabelled build that would reinstall for ever.
        expect(await code(up(elf, both('1.4.0', 3, elf)))).toBe('SIGNATURE_INVALID');
        // One good signature is not enough, whichever it is.
        expect(await code(up(elf, `AW1 ${aw1('1.4.0', elf)}`))).toBe('SIGNATURE_INVALID');
        expect(await code(up(elf, `AW1 ${aw1('1.4.0', elf)}\nAW2 ${aw2('1.4.0', 2, elf, otherKey.privateKey)}`))).toBe('SIGNATURE_INVALID');
        expect(await code(up(elf, `AW1 ${aw1('1.4.0', elf, otherKey.privateKey)}\nAW2 ${aw2('1.4.0', 2, elf)}`))).toBe('SIGNATURE_INVALID');
        expect(await WitnessReleaseService.list()).toEqual([]);
        expect(fs.readdirSync(root)).toEqual([]);

        const res = await up(elf, both('1.4.0', 2, elf));
        expect(res.status).toBe(201);
        expect(res.body.release).toMatchObject({ version: '1.4.0', build: 2, channel: 'draft' });
        expect(fs.readFileSync(path.join(root, '1.4.0-b2', 'arcaid-witness.elf')).equals(elf)).toBe(true);
    });
});

describe('3. Everyone gets one build of a version, ever', () => {
    const refused = async (p: ReturnType<typeof channel>, code: string) => {
        const res = await p;
        expect(res.status).toBe(400);
        expect(res.body.code).toBe(code);
    };
    const storeCode = (version: string, build: number) => store(version, build).then(() => 'stored', (e: { code?: string }) => e.code);

    it('the approved build goes out; no other build of it can, before or after a delete', async () => {
        await publish('1.4.0', 1, 'beta');
        await publish('1.4.0', 2, 'beta');
        await refused(channel('1.4.0', 1, 'stable'), 'NEWER_BUILD_PUBLISHED'); // a cabinet never goes back a build
        expect((await channel('1.4.0', 2, 'stable')).status).toBe(200);
        await refused(channel('1.4.0', 1, 'stable'), 'VERSION_RELEASED');
        expect((await WitnessReleaseService.get({ version: '1.4.0', build: 1 }))!.channel).toBe('beta');
        expect(await storeCode('1.4.0', 3)).toBe('VERSION_RELEASED');

        await request(app).delete('/api/admin/witness/releases/1.4.0/2').set(superAuth);
        expect(await storeCode('1.4.0', 2)).toBe('VERSION_RELEASED');
        expect(await storeCode('1.4.0', 3)).toBe('VERSION_RELEASED');
        expect(await storeCode('1.4.1', 1)).toBe('stored');
    });

    it('the released build may be pulled and put back, and nothing else takes its place meanwhile', async () => {
        await store('1.4.0', 1);
        await publish('1.4.0', 2, 'stable');
        expect((await channel('1.4.0', 2, 'draft')).status).toBe(200);
        await refused(channel('1.4.0', 1, 'stable'), 'VERSION_RELEASED');
        await refused(channel('1.4.0', 1, 'beta'), 'VERSION_RELEASED');
        expect((await channel('1.4.0', 2, 'stable')).status).toBe(200);
    });

    it('a build number that has been published is never used again, even after a delete; a draft\'s may be', async () => {
        await publish('1.4.0', 2, 'beta');
        await request(app).delete('/api/admin/witness/releases/1.4.0/2').set(superAuth);
        expect(await storeCode('1.4.0', 2)).toBe('BUILD_NOT_NEWER');
        expect(await storeCode('1.4.0', 1)).toBe('BUILD_NOT_NEWER');
        expect(await storeCode('1.4.0', 3)).toBe('stored');
        expect(await storeCode('1.4.0', 3)).toBe('VERSION_EXISTS');
        await request(app).delete('/api/admin/witness/releases/1.4.0/3').set(superAuth);
        expect(await storeCode('1.4.0', 3)).toBe('stored'); // never left draft, so no cabinet has it
    });

    it('two presses at once cannot both win', async () => {
        await store('1.4.0', 1);
        await store('1.4.0', 2);
        const results = await Promise.all([channel('1.4.0', 1, 'stable'), channel('1.4.0', 2, 'stable')]);
        expect(results.map(r => r.status).sort()).toEqual([200, 400]);
        expect((await WitnessReleaseService.list()).filter(r => r.channel === 'stable')).toHaveLength(1);
    });

    it('a bad version or build in the admin address is 404, and deleting one build leaves its neighbours', async () => {
        await store('1.4.0', 1);
        await store('1.4.0', 2);
        for (const at of ['1.4.0/3', '1.4.0/01', '1.4.0/x', '1.4/1', '1.4.0/-1']) {
            expect((await request(app).patch(`/api/admin/witness/releases/${at}`).set(superAuth).send({ channel: 'beta' })).status, at).toBe(404);
            expect((await request(app).delete(`/api/admin/witness/releases/${at}`).set(superAuth)).status, at).toBe(404);
        }
        expect((await request(app).delete('/api/admin/witness/releases/1.4.0/1').set(superAuth)).status).toBe(200);
        expect(fs.readdirSync(root)).toEqual(['1.4.0-b2']);
    });
});

describe('4. the offer: version, then build', () => {
    const cab = { deviceType: 'atgames', autoUpdate: true, testBuilds: true, reportedVersion: '1.4.0', reportedBuild: 2 as number | null };
    const rel = (version: string, build: number, ch = 'beta') => ({ version, build, channel: ch });

    it('pure: the highest newer pair, only among what this cabinet may have', () => {
        expect(offeredRelease(cab, [rel('1.4.0', 1), rel('1.4.0', 2)])).toBeNull();
        expect(offeredRelease(cab, [rel('1.4.0', 10), rel('1.4.0', 9), rel('1.4.0', 3)])).toEqual({ version: '1.4.0', build: 10 });
        expect(offeredRelease(cab, [rel('1.4.0', 9), rel('1.4.1', 1)])).toEqual({ version: '1.4.1', build: 1 });
        expect(offeredRelease(cab, [rel('1.3.9', 99)])).toBeNull();
        expect(offeredRelease(cab, [rel('1.4.0', 3, 'draft')])).toBeNull();
        // Test builds off: only Everyone, and the approved build still reaches a cabinet on an earlier one.
        const off = { ...cab, testBuilds: false };
        expect(offeredRelease(off, [rel('1.4.0', 4)])).toBeNull();
        expect(offeredRelease(off, [rel('1.4.0', 4), rel('1.4.0', 3, 'stable')])).toEqual({ version: '1.4.0', build: 3 });
        // No build reported: by version alone. A build reported: never a release with no AW2 signature.
        expect(offeredRelease({ ...cab, reportedBuild: null }, [rel('1.4.0', 9)])).toBeNull();
        expect(offeredRelease({ ...cab, reportedBuild: null }, [rel('1.5.0', 0, 'stable')])).toEqual({ version: '1.5.0', build: 0 });
        expect(offeredRelease(cab, [rel('1.5.0', 0, 'stable')])).toBeNull();
        expect(offeredRelease({ ...cab, autoUpdate: false }, [rel('1.4.0', 3)])).toBeNull();
        expect(offeredRelease({ ...cab, autoUpdate: false }, [rel('1.4.0', 3)], { manual: true })).toEqual({ version: '1.4.0', build: 3 });
    });

    it('build numbers parse strictly, and order as numbers', () => {
        for (const [raw, want] of [['1', 1], ['9999', 9999], [12, 12]] as const) expect(parseReleaseBuild(raw)).toBe(want);
        for (const bad of ['0', '01', '10000', '-1', '1.5', ' 1', '1 ', '1e3', '', 'x', null, undefined, ['1'], 0, 1.5]) {
            expect(parseReleaseBuild(bad), JSON.stringify(bad)).toBeNull();
        }
        expect(compareReleases({ version: '1.4.0', build: 10 }, { version: '1.4.0', build: 9 })).toBeGreaterThan(0);
        expect(compareReleases({ version: '1.4.10', build: 1 }, { version: '1.4.9', build: 99 })).toBeGreaterThan(0);
        expect(isNewerRelease({ version: '1.4.0', build: 2 }, { version: '1.4.0', build: null })).toBe(false);
    });

    it('over the wire: 1.3.0 -> 1.4.0 build 1 by version, then build 2 and the approved build by build', async () => {
        await testBuilds(true);
        const b1 = await publish('1.4.0', 1, 'beta');
        expect((await beat({ v: '1.3.0' })).update).toBe('1.4.0');
        const r1 = (await record({ v: '1.4.0' })).body;
        expect(verifyReleaseSignature('1.4.0', b1, r1.sig, pub)).toBe(true);

        // On build 1 it reports its build: nothing new, then build 2 with everything it needs.
        expect(await beat({ v: '1.4.0', b: '1' })).not.toHaveProperty('update');
        const b2 = await publish('1.4.0', 2, 'beta');
        expect(await beat({ v: '1.4.0', b: '1' })).toMatchObject({ update: '1.4.0', updateBuild: '2' });
        expect((await get('tile', { v: '1.4.0', b: '1' })).body).toMatchObject({ update: '1.4.0', updateBuild: '2' });
        expect((await get('tile', { v: '1.4.0', b: '2' })).body).not.toHaveProperty('update');
        const r2 = await record({ v: '1.4.0', build: '2' });
        expect(r2.body).toMatchObject({ ok: true, version: '1.4.0', build: '2', size: String(b2.length) });
        for (const [k, v] of Object.entries(r2.body)) if (k !== 'ok') expect(v, k).toMatch(/^[\x20-\x7E]*$/);
        expect(verifyReleaseSignature2({ version: '1.4.0', build: 2 }, b2, r2.body.sig2, pub)).toBe(true);
        expect(((await download({ v: '1.4.0', build: '2' })).body as Buffer).equals(b2)).toBe(true);

        // Any other pair is "no longer offered" (404), on both routes: an older build, one that does not exist, nonsense.
        for (const build of ['1', '3', '0', '02', 'x', '']) {
            expect((await record({ v: '1.4.0', build })).status, build).toBe(404);
            expect((await download({ v: '1.4.0', build })).status, build).toBe(404);
        }
        // Build 3 replaces the offer: the old pair's download is a 404, not a mismatched file.
        await publish('1.4.0', 3, 'beta');
        expect((await download({ v: '1.4.0', build: '2' })).status).toBe(404);

        // Test builds off on build 2: nothing, until build 3 is approved.
        await testBuilds(false);
        expect(await beat({ v: '1.4.0', b: '2' })).not.toHaveProperty('update');
        expect((await channel('1.4.0', 3, 'stable')).status).toBe(200);
        expect(await beat({ v: '1.4.0', b: '2' })).toMatchObject({ update: '1.4.0', updateBuild: '3' });
        expect(await beat({ v: '1.4.0', b: '3' })).not.toHaveProperty('update');
    });

    it('stores the running and staged builds with their versions; going back to an older app clears them', async () => {
        const db = await getDatabase();
        const row = () => db.get('SELECT app_version, app_build, staged_version, staged_build FROM witness_devices WHERE atgames_unique_id = ?', CAB);
        await beat({ v: '1.4.0', b: '1', staged: '1.4.0', stagedBuild: '2' });
        expect(await row()).toEqual({ app_version: '1.4.0', app_build: 1, staged_version: '1.4.0', staged_build: 2 });
        const mine = (await WitnessService.listDevices(USER)).find(d => d.atgamesUniqueId === CAB)!;
        expect(mine).toMatchObject({ appVersion: '1.4.0', appBuild: 1, stagedVersion: '1.4.0', stagedBuild: 2, updatePending: true });
        // The staged build is running now (same version, so only the build says so).
        await beat({ v: '1.4.0', b: '2', staged: '1.4.0', stagedBuild: '2' });
        expect(await row()).toEqual({ app_version: '1.4.0', app_build: 2, staged_version: null, staged_build: null });
        // A check-in carries it too; a malformed build is no build, not an old one kept.
        await get('checkin', { v: '1.4.0', b: '3' });
        expect((await row()).app_build).toBe(3);
        await beat({ v: '1.4.0', b: '3x' });
        expect((await row()).app_build).toBeNull();
        // A stick rollback to 1.3.0, which reports no build.
        await beat({ v: '1.4.0', b: '3' });
        await beat({ v: '1.3.0' });
        expect(await row()).toEqual({ app_version: '1.3.0', app_build: null, staged_version: null, staged_build: null });
        expect(await WitnessReleaseService.devicesByVersion()).toEqual([{ version: '1.3.0', build: null, count: 1 }]);
        // A call with no `v` says nothing about the app and keeps what is stored.
        await beat({ v: '1.4.0', b: '4' });
        await beat({});
        expect(await row()).toMatchObject({ app_version: '1.4.0', app_build: 4 });
    });
});

describe('migration 232', () => {
    /** The release tables and device columns as they were before it. */
    async function before232() {
        const db = await getDatabase();
        await db.exec(`
            DROP TABLE witness_app_version_marks;
            DROP TABLE witness_app_releases;
            CREATE TABLE witness_app_releases (
                version TEXT PRIMARY KEY, channel TEXT NOT NULL DEFAULT 'draft', size INTEGER NOT NULL, sha256 TEXT NOT NULL,
                sig TEXT NOT NULL, notes TEXT, uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO witness_app_releases (version, channel, size, sha256, sig, notes, uploaded_by, uploaded_at) VALUES
                ('1.2.0', 'stable', 12, 'sha-a', 'sig-a', 'n', 'me', '2026-11-29 20:04:20'),
                ('1.3.0', 'stable', 13, 'sha-b', 'sig-b', NULL, 'me', '2026-11-30 05:35:56'),
                ('1.3.1', 'beta', 14, 'sha-c', 'sig-c', NULL, NULL, '2026-11-30 06:00:00'),
                ('1.3.2', 'draft', 15, 'sha-d', 'sig-d', NULL, NULL, '2026-11-30 07:00:00');
            ALTER TABLE witness_devices DROP COLUMN app_build;
            ALTER TABLE witness_devices DROP COLUMN staged_build;
        `);
        return db;
    }

    it('keeps every release as build 0, remembers what each version published, and runs twice safely', async () => {
        const db = await before232();
        await witnessReleaseBuilds(db);
        const rows = () => db.all('SELECT version, build, channel, size, sha256, sig, sig2, notes, uploaded_by, uploaded_at FROM witness_app_releases ORDER BY version');
        const after = await rows();
        expect(after).toHaveLength(4);
        expect(after[0]).toEqual({
            version: '1.2.0', build: 0, channel: 'stable', size: 12, sha256: 'sha-a', sig: 'sig-a', sig2: null,
            notes: 'n', uploaded_by: 'me', uploaded_at: '2026-11-29 20:04:20',
        });
        const marks = () => db.all('SELECT * FROM witness_app_version_marks ORDER BY version');
        expect(await marks()).toEqual([
            { version: '1.2.0', top_build: 0, released_build: 0 },
            { version: '1.3.0', top_build: 0, released_build: 0 },
            { version: '1.3.1', top_build: 0, released_build: null },
        ]);
        await witnessReleaseBuilds(db);
        expect(await rows()).toEqual(after);
        expect(await marks()).toHaveLength(3);

        // A 1.2.0 cabinet still gets 1.3.0: its record and its file, from the folder it was in.
        const elf = elfWith();
        fs.mkdirSync(path.join(root, '1.3.0'));
        fs.writeFileSync(path.join(root, '1.3.0', 'arcaid-witness.elf'), elf);
        await db.run(`UPDATE witness_app_releases SET size = ? WHERE version = '1.3.0'`, elf.length);
        expect((await beat({ v: '1.2.0' })).update).toBe('1.3.0');
        expect((await record({ v: '1.3.0' })).body).toEqual({ ok: true, version: '1.3.0', size: String(elf.length), sig: 'sig-b' });
        expect(((await download({ v: '1.3.0' })).body as Buffer).equals(elf)).toBe(true);
        // Pulled and put back on Everyone, as before; its number takes no new build.
        expect((await channel('1.3.0', 0, 'draft')).status).toBe(200);
        expect((await channel('1.3.0', 0, 'stable')).status).toBe(200);
        await expect(store('1.3.0', 1)).rejects.toMatchObject({ code: 'VERSION_RELEASED' });
    });

    it('an error part-way leaves the old table whole, and the next start finishes it', async () => {
        const db = await before232();
        // Something in the way of the last step: the marks name is taken by a view.
        await db.exec('CREATE VIEW witness_app_version_marks AS SELECT 1 AS x');
        await expect(witnessReleaseBuilds(db)).rejects.toThrow();
        const cols = (await db.all<Array<{ name: string }>>('PRAGMA table_info(witness_app_releases)')).map(c => c.name);
        expect(cols).not.toContain('build');
        expect((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM witness_app_releases'))!.n).toBe(4);
        await db.exec('DROP VIEW witness_app_version_marks');
        await witnessReleaseBuilds(db);
        expect((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM witness_app_releases WHERE build = 0'))!.n).toBe(4);
    });
});
