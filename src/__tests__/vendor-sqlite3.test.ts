import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * X6 - the production image and the CI test job install sqlite3's native
 * binary from vendor/sqlite3, never from GitHub's CDN. If sqlite3's version
 * changes and the folder does not, prebuild-install quietly goes back to the
 * network: this fails first. How to update: vendor/sqlite3/README.md.
 */
const root = path.resolve(__dirname, '../..');
const dir = path.join(root, 'vendor/sqlite3');

const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const version: string = lock.packages['node_modules/sqlite3'].version;
const napi = Math.max(...(JSON.parse(fs.readFileSync(path.join(root, 'node_modules/sqlite3/package.json'), 'utf8')).binary.napi_versions as number[]));
const expected = `sqlite3-v${version}-napi-v${napi}-linux-x64.tar.gz`;

describe('vendor/sqlite3 (X6)', () => {
    it("holds the binary for the locked sqlite3 version and nothing older (see vendor/sqlite3/README.md)", () => {
        const binaries = fs.readdirSync(dir).filter(f => f.endsWith('.tar.gz'));
        expect(binaries).toEqual([expected]);
    });

    it("is the release's file, byte for byte", () => {
        const sums = fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n').map(l => l.split(/\s+/));
        expect(sums.map(([, name]) => name)).toEqual([expected]);
        const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, expected))).digest('hex');
        expect(actual).toBe(sums[0]![0]);
    });

    it('is what the Dockerfile and the CI install point at', () => {
        const docker = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
        expect(docker).toMatch(/COPY vendor\/sqlite3 \/tmp\/sqlite3-prebuilds/);
        expect(docker).toMatch(/npm_config_sqlite3_local_prebuilds=\/tmp\/sqlite3-prebuilds npm ci --omit=dev/);
        expect(docker).toMatch(/RUN npm ci --ignore-scripts/);
        const ci = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
        expect(ci).toMatch(/npm_config_sqlite3_local_prebuilds: \$\{\{ github\.workspace \}\}\/vendor\/sqlite3/);
    });
});
