import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, expect, vi } from 'vitest';
import { _resetForTesting } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

// A test database on disk never has to survive a power cut. With SQLite's
// default, every migration statement waits for the disk: half a minute for one
// upgrade test, most of it idle.
vi.mock('sqlite', async (importOriginal) => {
    const actual = await importOriginal<typeof import('sqlite')>();
    return {
        ...actual,
        open: async (...args: Parameters<typeof actual.open>) => {
            const db = await actual.open(...args);
            // A file that is not a database fails here: the code under test finds that out itself.
            await db.exec('PRAGMA synchronous = OFF').catch(() => {});
            return db;
        },
    };
});

// Saving a tournament or a setting through a route reloads the Scheduler, which
// starts its every-minute clocks (pick windows, events, season polls). In a test
// process they would act on the test's database whenever a minute turned over.
// They are registered as usual and never start; a test calls a clock's `tick()`.
vi.mock('node-cron', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node-cron')>();
    const schedule = actual.default.createTask;
    return { ...actual, schedule, default: { ...actual.default, schedule } };
});

// Use in-memory SQLite for all tests
process.env.DB_PATH = ':memory:';
// Prevent JWT_SECRET from throwing in tests
process.env.JWT_SECRET = 'test-secret';
// Deterministic base64 32-byte key for crypto tests (all-zero key — test only)
process.env.SECRETS_KEY = Buffer.alloc(32).toString('base64');

// Loading a router loads most of the backend, which takes seconds on a busy
// runner. Test files import them inside a test, so the first test of a file paid
// for it out of its own ten seconds. Paid here instead, where it is the only work.
beforeAll(async () => {
    const source = readFileSync(expect.getState().testPath!, 'utf8');
    const routers = new Set([...source.matchAll(/await import\('(\.\.\/api\/[^']+)'\)/g)].map(m => m[1]!));
    for (const path of routers) await import(path);
}, 120_000);

beforeEach(async () => {
    // Drain fire-and-forget post-submit chains from the PREVIOUS test before
    // resetting the shared in-memory DB. Without this, a still-running chain
    // (lobby feed / milestones / friend events / push) hits the closed handle
    // (SQLITE_MISUSE noise) or, on slow runners, races the next test's
    // transaction ("cannot start a transaction within a transaction" — the
    // community-scores-attribution / room-scores CI flakes).
    await drainBackgroundTasks();
    await _resetForTesting();
});
