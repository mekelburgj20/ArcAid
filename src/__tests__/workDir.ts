import fs from 'node:fs';
import path from 'node:path';
import { inject } from 'vitest';

/**
 * Photos, artwork, drafts, backups and the log all live under the working
 * directory, and the test files run side by side. Each test process works in a
 * folder of its own, so no file sees, clears or rotates another's, or finds what
 * an earlier run left. It also keeps the checkout's `.env` out of the tests.
 *
 * The backend fixes most of those paths when it is imported, so `setup.ts`
 * imports this before anything else. For a file of the repository use REPO_ROOT.
 */
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

process.chdir(fs.mkdtempSync(path.join(inject('testRunDir'), 'work-')));
