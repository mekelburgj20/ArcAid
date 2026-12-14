import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import WebSocket from 'ws';
import { setupTestDb, createTestRoom } from './helpers.js';
import { signToken } from '../api/auth.js';
import { initWebSocket } from '../api/websocket.js';
import { getDatabase } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { RoomMembershipService } from '../services/RoomMembershipService.js';
import { activityAdminLog } from '../api/activityAdminMiddleware.js';

/**
 * B2.2 - a room admin's live message. Runs against a real Socket.io server, so
 * "only that room" and "only people the room lets in" are tested on the wire,
 * not on a mock. The client speaks the few Socket.io frames it needs over `ws`
 * (the backend has no socket.io client dependency).
 */
class Viewer {
    got: Array<{ roomId: string; message: string }> = [];
    private fences: Array<() => void> = [];
    private constructor(private ws: WebSocket) {}

    static async open(port: number, token?: string): Promise<Viewer> {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
        const viewer = new Viewer(ws);
        await new Promise<void>((resolve, reject) => {
            ws.on('error', reject);
            ws.on('message', raw => {
                const frame = String(raw);
                if (frame.startsWith('0')) ws.send(`40${JSON.stringify(token ? { token } : {})}`);
                else if (frame.startsWith('40')) resolve();
                else if (frame === '2') ws.send('3');
                else if (frame.startsWith('42')) {
                    const [event, data] = JSON.parse(frame.slice(2));
                    if (event === 'room:message') viewer.got.push(data);
                } else if (frame.startsWith('431')) viewer.fences.shift()?.();
            });
        });
        return viewer;
    }
    send(event: string, data: unknown) { this.ws.send(`42${JSON.stringify([event, data])}`); }
    /** Frames keep their order both ways: the answer comes after everything sent before it. */
    fence() {
        return new Promise<void>(resolve => {
            this.fences.push(resolve);
            this.ws.send('421["test:fence"]');
        });
    }
    close() { this.ws.close(); }
}

/** The server has dealt with every frame the open pages sent, and they have got all it sent them. */
async function settle() {
    await Promise.all(viewers.map(v => v.fence()));
    await drainBackgroundTasks();
}
const adminOf = (...roomIds: string[]) => signToken({ role: 'room_admin', gameRoomIds: roomIds });
const player = (discordId: string) => signToken({ role: 'player', discordId, gameRoomIds: [] } as any);

let app: express.Express;
let server: http.Server;
let io: ReturnType<typeof initWebSocket>;
let port: number;
let room: string;
let other: string;
const viewers: Viewer[] = [];

async function viewer(roomId: string, token?: string) {
    const v = await Viewer.open(port, token);
    viewers.push(v);
    v.send('join:messages', roomId);
    return v;
}
const post = (roomId: string, body: unknown, token: string | null = adminOf(roomId)) => {
    const req = request(app).post(`/api/rooms/${roomId}/admin/room-message`);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send(body as object);
};

beforeEach(async () => {
    await setupTestDb();
    room = await createTestRoom('room-a', 'Room A');
    other = await createTestRoom('room-b', 'Room B');
    app = express();
    app.use(express.json());
    app.use('/api/rooms/:roomId', activityAdminLog);
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms', roomsRouter);
    server = http.createServer(app);
    io = initWebSocket(server);
    io.on('connection', socket => {
        // Joining asks the database first, so it can still be at work when the next frame is read.
        const [join] = socket.listeners('join:messages') as Array<(roomId: string) => Promise<void>>;
        let joined: Promise<void> = Promise.resolve();
        socket.removeAllListeners('join:messages');
        socket.on('join:messages', (roomId: string) => { joined = join!(roomId); });
        socket.on('test:fence', async (answer: () => void) => {
            await joined;
            answer();
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
    viewers.splice(0).forEach(v => v.close());
    await io.close();
});

describe('POST /:roomId/admin/room-message', () => {
    it('reaches every open page of that room and no other room, and says how many', async () => {
        const [a, b, elsewhere] = [await viewer(room), await viewer(room), await viewer(other)];
        await settle();

        const res = await post(room, { message: '  Finals start in 10 minutes  ' });
        await settle();

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ reached: 2 });
        expect(a.got).toEqual([{ roomId: room, message: 'Finals start in 10 minutes' }]);
        expect(b.got).toHaveLength(1);
        expect(elsewhere.got).toEqual([]);
    });

    it('is not replayed to a page opened afterwards, nor sent to one that left', async () => {
        const left = await viewer(room);
        await settle();
        left.send('leave:messages', room);
        await settle();

        expect((await post(room, { message: 'Round 2 is open' })).body).toEqual({ reached: 0 });
        const late = await viewer(room);
        await settle();
        expect(left.got).toEqual([]);
        expect(late.got).toEqual([]);
    });

    it('a page that leaves the scoreboard channel still gets it', async () => {
        const v = await viewer(room);
        v.send('join:room', room);
        v.send('leave:room', room);
        await settle();
        expect((await post(room, { message: 'Hello' })).body).toEqual({ reached: 1 });
    });

    it('refuses a visitor, a player and another room\'s admin, and sends nothing', async () => {
        const v = await viewer(room);
        await settle();
        expect((await post(room, { message: 'x' }, null)).status).toBe(401);
        expect((await post(room, { message: 'x' }, player('200000000000000001'))).status).toBe(403);
        expect((await post(room, { message: 'x' }, adminOf(other))).status).toBe(403);
        await settle();
        expect(v.got).toEqual([]);
    });

    it('holds the text to 200 characters and 4 lines, in words the dialog can show', async () => {
        for (const [message, error] of [
            ['   ', 'Write a message first'],
            ['x'.repeat(201), 'Keep it to 200 characters'],
            ['1\n2\n3\n4\n5', 'Keep it to 4 lines'],
        ]) {
            const res = await post(room, { message });
            expect([res.status, res.body.error]).toEqual([400, error]);
        }
        const v = await viewer(room);
        await settle();
        // Blank lines go; markup is passed on as the plain text it is.
        expect((await post(room, { message: 'one\r\n\r\n\n<b>two</b>' })).status).toBe(200);
        await settle();
        expect(v.got[0]!.message).toBe('one\n<b>two</b>');
    });

    it('allows 5 a minute per room; a refused stranger uses none of them up', async () => {
        for (let i = 0; i < 6; i++) expect((await post(room, { message: 'x' }, adminOf(other))).status).toBe(403);
        for (let i = 0; i < 5; i++) expect((await post(room, { message: `n${i}` })).status).toBe(200);
        expect((await post(room, { message: 'one more' })).status).toBe(429);
        expect((await post(other, { message: 'another room' })).status).toBe(200);
    });

    it('writes one activity row with the words in it', async () => {
        await post(room, { message: 'Finals start\nin 10 minutes' });
        await settle();
        const rows = await (await getDatabase()).all('SELECT game_room_id, category, summary, details FROM activity_log');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            game_room_id: room, category: 'admin', summary: 'Sent a message to the room: "Finals start in 10 minutes"',
        });
        expect(JSON.parse(rows[0].details)).toMatchObject({ message: 'Finals start\nin 10 minutes', reached: 0 });
    });
});

describe('an approval room\'s message stays inside the room', () => {
    const MEMBER = '200000000000000002';

    it('reaches a member and an admin, never a guest or a player who is not in', async () => {
        await GameRoomSettingsService.set(room, 'JOIN_POLICY', 'approval');
        await RoomMembershipService.addMember(MEMBER, room, 'admin_invite');
        const guest = await viewer(room);
        const stranger = await viewer(room, player('200000000000000003'));
        const member = await viewer(room, player(MEMBER));
        const admin = await viewer(room, adminOf(room));
        await settle();

        expect((await post(room, { message: 'Members only' })).body).toEqual({ reached: 2 });
        await settle();
        expect([guest.got.length, stranger.got.length, member.got.length, admin.got.length]).toEqual([0, 0, 1, 1]);
    });

    it('leaves out a page that was let in before the room went private', async () => {
        const guest = await viewer(room);
        await settle();
        await GameRoomSettingsService.set(room, 'JOIN_POLICY', 'approval');

        expect((await post(room, { message: 'Members only' })).body).toEqual({ reached: 0 });
        await settle();
        expect(guest.got).toEqual([]);
    });
});
