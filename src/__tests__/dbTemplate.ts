import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import { open, type Database } from 'sqlite';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
    export interface ProvidedContext {
        /** The run's own temp folder: the database below and each test process's work folder. */
        testRunDir: string;
        /** The run's ready-made empty database, or null in watch mode. */
        testDbTemplate: string | null;
    }
}

const DIR_PREFIX = 'arcaid-test-db-';

/** Copy a whole database between an open handle and a file, pages and all. */
function copyDatabase(db: Database, file: string, direction: 'to-file' | 'from-file'): Promise<void> {
    return new Promise((resolve, reject) => {
        // The typings leave `backup` out (sqlite3's lib/sqlite3.js, Database#backup).
        const handle = db.getDatabaseInstance() as unknown as {
            backup(file: string, dest: string, source: string, fileIsDest: boolean, cb: (err: Error | null) => void): {
                step(pages: number, cb: (err: Error | null, completed: boolean) => void): void;
                finish(cb: () => void): void;
            };
        };
        const backup = handle.backup(file, 'main', 'main', direction === 'to-file', openErr => {
            if (openErr) return reject(openErr);
            backup.step(-1, (stepErr, completed) => backup.finish(() => {
                // A locked database is not reported as an error, only as not completed.
                if (stepErr || !completed) reject(stepErr ?? new Error(`database copy did not complete: ${file}`));
                else resolve();
            }));
        });
    });
}

/** A private in-memory copy of the template, as `initDatabase` leaves a new database. */
export async function openTemplateCopy(template: string): Promise<Database> {
    const db = await open({ filename: ':memory:', driver: sqlite3.Database });
    try {
        await copyDatabase(db, template, 'from-file');
        // Belongs to the connection, not to the file.
        await db.exec('PRAGMA foreign_keys = ON');
    } catch (err) {
        await db.close();
        throw err;
    }
    return db;
}

/** A killed run never reaches its teardown. Its folder has the process id in its name. */
function removeLeftovers(): void {
    for (const name of fs.readdirSync(os.tmpdir())) {
        const pid = name.startsWith(DIR_PREFIX) ? parseInt(name.slice(DIR_PREFIX.length), 10) : NaN;
        if (Number.isNaN(pid)) continue;
        try {
            process.kill(pid, 0);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
            try {
                fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
            } catch { /* another run is removing it too */ }
        }
    }
}

/**
 * Vitest global setup: a temp folder only this run knows, and in it the result
 * of one real `initDatabase`. Built from the source every time, so it cannot be
 * out of date.
 */
export default async function setup(project: TestProject) {
    removeLeftovers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${DIR_PREFIX}${process.pid}-`));
    const removeDir = () => {
        try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        } catch { /* Windows can hold a file a moment longer; the next run removes it */ }
    };
    project.provide('testRunDir', dir);
    if (project.config.watch) {
        // Global setup does not run again when a migration is edited.
        project.provide('testDbTemplate', null);
        return removeDir;
    }

    // The test processes inherit this one's environment, and some backend modules
    // load `.env` when imported.
    const env = { ...process.env };
    try {
        process.env.DB_PATH = ':memory:';
        const { initDatabase, _resetForTesting } = await import('../database/database.js');
        const file = path.join(dir, 'template.db');
        await copyDatabase(await initDatabase(), file, 'to-file');
        await _resetForTesting();
        project.provide('testDbTemplate', file);
    } catch (err) {
        removeDir();
        throw err;
    } finally {
        for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
        Object.assign(process.env, env);
    }
    return removeDir;
}
