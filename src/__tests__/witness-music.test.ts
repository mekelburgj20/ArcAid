import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { WitnessService } from '../services/WitnessService.js';
import {
    looksLikeMp3, musicManifest, normalizeTrackName, WitnessMusicError, WitnessMusicService,
    MUSIC_MAX_BYTES, MUSIC_MAX_TRACKS,
} from '../services/WitnessMusicService.js';

/**
 * W144.1 - default tile music. Pinned: the name can only match the safe
 * pattern (the cabinet reads the manifest with a naive reader), the id is
 * checked before any path is built, and the refusals come in the documented order.
 */

const USER = '123456789012345678';
const CAB = 'CAB0000000000144';
const superAuth = { Authorization: `Bearer ${signToken({ role: 'super_admin', gameRoomIds: [], discordId: 'super-1', username: 'admin' })}` };

const mp3 = (seed: string, size = 64) => Buffer.concat([Buffer.from('ID3'), Buffer.from(seed), Buffer.alloc(size, 7)]);
const sha32 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 32);
const code = async (p: Promise<unknown>) => {
    try { await p; } catch (e) { return e instanceof WitnessMusicError ? e.code : String(e); }
    return 'none';
};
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
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-music-'));
    WitnessMusicService.setRootForTests(root);
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    const { default: adminRouter } = await import('../api/routes/admin.js');
    app.use('/api/admin', adminRouter);
    app.use('/api', globalRouter);
    const { code: pairing } = await WitnessService.createPairingCode(USER);
    token = (await WitnessService.redeemPairingCode(pairing, CAB, null, 'atgames')).token;
});
afterEach(() => {
    WitnessMusicService.setRootForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
});

describe('normalizeTrackName', () => {
    it.each([
        ['Dusky Cruise_2.MP3', 'dusky-cruise-2.mp3'],
        ['a.mp3', 'a.mp3'],
        ['C:\\music\\My Song!!.mp3', 'my-song.mp3'],
        ['/tmp/x/Song One.Mp3', 'song-one.mp3'],
        ['--a--b--.mp3', 'a-b.mp3'],
        ['a'.repeat(40) + '.mp3', 'a'.repeat(40) + '.mp3'],
    ])('%s -> %s', (raw, want) => {
        expect(normalizeTrackName(raw)).toBe(want);
    });
    it.each([
        ['song.wav'], ['song'], ['.mp3'], ['---.mp3'], ['a'.repeat(41) + '.mp3'], [''], ['dir/'], [null], [undefined], [42],
    ])('%s -> null', (raw) => {
        expect(normalizeTrackName(raw)).toBeNull();
    });
    it('only ever yields a name the cabinet\'s reader can carry', () => {
        for (const raw of ['a"b\\c.mp3', 'x y"z.mp3', 'q\u00e9\u4e2d.mp3', 'a\nb.mp3']) {
            const n = normalizeTrackName(raw);
            expect(n === null || /^[a-z0-9]+(-[a-z0-9]+)*\.mp3$/.test(n)).toBe(true);
        }
    });
});

describe('looksLikeMp3', () => {
    it('accepts an ID3 tag and an MPEG frame sync, nothing else', () => {
        expect(looksLikeMp3(Buffer.from('ID3\x04'))).toBe(true);
        expect(looksLikeMp3(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe(true);
        expect(looksLikeMp3(Buffer.from([0xff, 0xe0, 0, 0]))).toBe(true);
        expect(looksLikeMp3(Buffer.from([0xff, 0xc0, 0, 0]))).toBe(false);
        expect(looksLikeMp3(Buffer.from('RIFF....'))).toBe(false);
        expect(looksLikeMp3(Buffer.from('ID3'))).toBe(false); // under 4 bytes
        expect(looksLikeMp3(Buffer.alloc(0))).toBe(false);
    });
});

describe('store', () => {
    it('refuses in the documented order', async () => {
        const good = mp3('one');
        expect(await code(WitnessMusicService.store({ file: Buffer.alloc(MUSIC_MAX_BYTES + 1), name: 'x.wav', uploadedBy: null }))).toBe('TOO_LARGE');
        expect(await code(WitnessMusicService.store({ file: Buffer.from('nope nope'), name: 'x.wav', uploadedBy: null }))).toBe('NOT_MP3');
        expect(await code(WitnessMusicService.store({ file: good, name: 'x.wav', uploadedBy: null }))).toBe('NAME_INVALID');
        await WitnessMusicService.store({ file: good, name: 'one.mp3', uploadedBy: null });
        // the same file again: DUPLICATE wins over NAME_EXISTS
        expect(await code(WitnessMusicService.store({ file: good, name: 'one.mp3', uploadedBy: null }))).toBe('DUPLICATE');
        expect(await code(WitnessMusicService.store({ file: mp3('two'), name: 'One.MP3', uploadedBy: null }))).toBe('NAME_EXISTS');
        for (let i = 1; i < MUSIC_MAX_TRACKS; i++) await WitnessMusicService.store({ file: mp3(`t${i}`), name: `t${i}.mp3`, uploadedBy: null });
        expect((await WitnessMusicService.list()).length).toBe(MUSIC_MAX_TRACKS);
        // a full library: TOO_MANY, but NAME_EXISTS and DUPLICATE still come first
        expect(await code(WitnessMusicService.store({ file: mp3('extra'), name: 'extra.mp3', uploadedBy: null }))).toBe('TOO_MANY');
        expect(await code(WitnessMusicService.store({ file: mp3('extra'), name: 't1.mp3', uploadedBy: null }))).toBe('NAME_EXISTS');
    });

    it('stores a row and a file, id = the first 32 hex of the SHA-256', async () => {
        const file = mp3('good', 500);
        const track = await WitnessMusicService.store({ file, name: 'Dusky Cruise.MP3', uploadedBy: 'admin' });
        expect(track.id).toBe(sha32(file));
        expect(track).toMatchObject({ name: 'dusky-cruise.mp3', size: file.length, sha256: crypto.createHash('sha256').update(file).digest('hex') });
        expect(new Date(track.uploadedAt).toISOString()).toBe(track.uploadedAt);
        expect(fs.readFileSync(path.join(root, `${track.id}.mp3`)).equals(file)).toBe(true);
        expect(fs.readdirSync(root).filter(f => f.endsWith('.part'))).toEqual([]);
        const db = await getDatabase();
        expect(await db.get('SELECT uploaded_by FROM witness_music_tracks WHERE id = ?', track.id)).toEqual({ uploaded_by: 'admin' });
    });
});

describe('list, manifest, open, remove', () => {
    it('lists by name ascending and builds the flat manifest', async () => {
        const b = await WitnessMusicService.store({ file: mp3('b'), name: 'b.mp3', uploadedBy: null });
        const a = await WitnessMusicService.store({ file: mp3('a'), name: 'a-2.mp3', uploadedBy: null });
        const c = await WitnessMusicService.store({ file: mp3('c'), name: 'a1.mp3', uploadedBy: null });
        const tracks = await WitnessMusicService.list();
        expect(tracks.map(t => t.name)).toEqual(['a-2.mp3', 'a1.mp3', 'b.mp3']);
        expect(musicManifest(tracks)).toEqual({
            ok: true, count: '3',
            m1Id: a.id, m1Name: 'a-2.mp3', m1Size: String(a.size),
            m2Id: c.id, m2Name: 'a1.mp3', m2Size: String(c.size),
            m3Id: b.id, m3Name: 'b.mp3', m3Size: String(b.size),
        });
        expect(musicManifest([])).toEqual({ ok: true, count: '0' });
    });

    it('open: null for an unknown id, a malformed id, or a file of another size', async () => {
        const t = await WitnessMusicService.store({ file: mp3('open', 100), name: 'open.mp3', uploadedBy: null });
        const ok = await WitnessMusicService.open(t.id);
        expect(ok?.size).toBe(t.size);
        ok?.stream.destroy();
        expect(await WitnessMusicService.open('0'.repeat(32))).toBeNull();
        for (const bad of ['../x', t.id.toUpperCase(), t.id + '0', t.id.slice(1), '', `${t.id.slice(0, 30)}/.`]) {
            expect(await WitnessMusicService.open(bad)).toBeNull();
        }
        fs.appendFileSync(path.join(root, `${t.id}.mp3`), 'x');
        expect(await WitnessMusicService.open(t.id)).toBeNull();
    });

    it('remove deletes the row and the file; unknown or malformed ids are null', async () => {
        const t = await WitnessMusicService.store({ file: mp3('rm'), name: 'rm.mp3', uploadedBy: null });
        expect(await WitnessMusicService.remove('nope')).toBeNull();
        expect(await WitnessMusicService.remove('f'.repeat(32))).toBeNull();
        expect((await WitnessMusicService.remove(t.id))?.name).toBe('rm.mp3');
        expect(await WitnessMusicService.list()).toEqual([]);
        expect(fs.existsSync(path.join(root, `${t.id}.mp3`))).toBe(false);
    });
});

describe('device routes', () => {
    const q = () => ({ device: CAB, token });

    it('401 without a token', async () => {
        expect((await request(app).get('/api/witness/music')).status).toBe(401);
        expect((await request(app).get('/api/witness/music').query({ device: CAB, token: 'wrong' })).status).toBe(401);
        expect((await request(app).get(`/api/witness/music/${'a'.repeat(32)}.mp3`)).status).toBe(401);
    });

    it('serves the manifest (empty, then with tracks) and no-store', async () => {
        const empty = await request(app).get('/api/witness/music').query(q());
        expect(empty.status).toBe(200);
        expect(empty.headers['cache-control']).toBe('no-store');
        expect(empty.body).toEqual({ ok: true, count: '0' });
        const t = await WitnessMusicService.store({ file: mp3('m'), name: 'm.mp3', uploadedBy: null });
        const res = await request(app).get('/api/witness/music').query(q());
        expect(res.body).toEqual({ ok: true, count: '1', m1Id: t.id, m1Name: 'm.mp3', m1Size: String(t.size) });
    });

    it('serves the file bytes; 404 for an unknown or malformed id', async () => {
        const file = mp3('bytes', 300);
        const t = await WitnessMusicService.store({ file, name: 'bytes.mp3', uploadedBy: null });
        const res = await request(app).get(`/api/witness/music/${t.id}.mp3`).query(q()).buffer(true).parse(binary);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toBe('audio/mpeg');
        expect(res.headers['content-length']).toBe(String(file.length));
        expect(res.headers['cache-control']).toBe('private, max-age=86400');
        expect((res.body as Buffer).equals(file)).toBe(true);
        expect((await request(app).get(`/api/witness/music/${'0'.repeat(32)}.mp3`).query(q())).status).toBe(404);
        expect((await request(app).get('/api/witness/music/..%2Fx.mp3').query(q())).status).toBe(404);
    });
});

describe('admin routes', () => {
    it('list, upload (typed name, file name, refusals), delete, audit', async () => {
        expect((await request(app).get('/api/admin/witness/music')).status).toBeGreaterThanOrEqual(401);
        const list = await request(app).get('/api/admin/witness/music').set(superAuth);
        expect(list.body).toEqual({ tracks: [], maxTracks: 8, maxBytes: 16777216 });

        const up = await request(app).post('/api/admin/witness/music').set(superAuth)
            .attach('file', mp3('up'), 'My Song.mp3');
        expect(up.status).toBe(201);
        expect(up.body.track.name).toBe('my-song.mp3');
        const typed = await request(app).post('/api/admin/witness/music').set(superAuth)
            .field('name', 'Chosen Name.mp3').attach('file', mp3('up2'), 'other.mp3');
        expect(typed.body.track.name).toBe('chosen-name.mp3');

        const dup = await request(app).post('/api/admin/witness/music').set(superAuth).attach('file', mp3('up'), 'again.mp3');
        expect(dup.status).toBe(400);
        expect(dup.body.code).toBe('DUPLICATE');
        const notMp3 = await request(app).post('/api/admin/witness/music').set(superAuth).attach('file', Buffer.from('hello world'), 'x.mp3');
        expect(notMp3.body.code).toBe('NOT_MP3');
        const none = await request(app).post('/api/admin/witness/music').set(superAuth).field('name', 'x.mp3');
        expect(none.status).toBe(400);

        const big = await request(app).post('/api/admin/witness/music').set(superAuth)
            .attach('file', Buffer.concat([Buffer.from('ID3'), Buffer.alloc(MUSIC_MAX_BYTES)]), 'big.mp3');
        expect(big.status).toBe(400);
        expect(big.body.code).toBe('TOO_LARGE');

        const db = await getDatabase();
        const uploads = await db.all<Array<{ action: string }>>(`SELECT action FROM audit_log WHERE action = 'witness_music_upload'`);
        expect(uploads.length).toBe(2);

        const id = up.body.track.id as string;
        expect((await request(app).delete(`/api/admin/witness/music/${id}`).set(superAuth)).body).toEqual({ success: true });
        expect((await request(app).delete(`/api/admin/witness/music/${id}`).set(superAuth)).status).toBe(404);
        expect((await request(app).delete('/api/admin/witness/music/not-an-id').set(superAuth)).status).toBe(404);
        const deletes = await db.all<Array<{ action: string }>>(`SELECT action FROM audit_log WHERE action = 'witness_music_delete'`);
        expect(deletes.length).toBe(1);
    });
});
