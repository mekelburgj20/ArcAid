import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mountShareTarget, SHARE_DRAIN_MAX_BYTES, SHARE_NOT_READY_PATH } from '../api/shareTarget.js';
import { PublicCreateRoomSchema } from '../api/schemas.js';

/**
 * B19 - a photo shared from a phone is answered by the service worker, on the
 * phone. This is the server's answer when that worker is missing: a page that
 * says so, never an error, and nothing kept.
 */

function createTestApp() {
    // The same mount server.ts uses, with an SPA-like catch-all behind it.
    const app = express();
    app.use(express.json());
    mountShareTarget(app);
    app.get(/^(?!\/api).*/, (_req, res) => { res.type('html').send('SPA SHELL'); });
    return app;
}

describe('POST /share-target without a service worker', () => {
    it('sends a shared photo on to the page that explains, with a GET', async () => {
        const res = await request(createTestApp())
            .post('/share-target')
            .attach('photo', Buffer.alloc(200_000, 1), { filename: 'score.jpg', contentType: 'image/jpeg' });
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe(SHARE_NOT_READY_PATH);
        expect(res.headers['cache-control']).toBe('no-store');
    });

    it('answers a share with no body, and lands on the app', async () => {
        const res = await request(createTestApp()).post('/share-target').redirects(1);
        expect(res.status).toBe(200);
        expect(res.text).toBe('SPA SHELL');
    });

    it('stops reading an oversized body and still answers', async () => {
        const { EventEmitter } = await import('node:events');
        const { shareTargetHandler } = await import('../api/shareTarget.js');
        const req = Object.assign(new EventEmitter(), { paused: false, pause() { this.paused = true; } });
        const headers: Record<string, string> = {};
        const sent: Array<[number, string]> = [];
        const res = {
            headersSent: false,
            setHeader(k: string, v: string) { headers[k] = v; },
            redirect(code: number, to: string) { sent.push([code, to]); },
        };
        shareTargetHandler(req as never, res as never);
        req.emit('data', { length: SHARE_DRAIN_MAX_BYTES });
        expect(sent).toEqual([]);
        req.emit('data', { length: 1 });
        req.emit('end');
        expect(sent).toEqual([[303, SHARE_NOT_READY_PATH]]);
        expect(headers.Connection).toBe('close');
        expect(req.paused).toBe(true);
    });

    it('leaves a GET to the app', async () => {
        const res = await request(createTestApp()).get('/share-target');
        expect(res.text).toBe('SPA SHELL');
    });
});

describe('the room name "share"', () => {
    it('cannot be taken: /share is a page', () => {
        expect(PublicCreateRoomSchema.safeParse({ name: 'Share', slug: 'share' }).success).toBe(false);
        expect(PublicCreateRoomSchema.safeParse({ name: 'Shared', slug: 'shared_tables' }).success).toBe(true);
    });
});
