import type { Database } from 'sqlite';

/**
 * Migration 232 (W134, ADR 0049) - a cabinet release is a version AND a build.
 *
 * `witness_app_releases` was keyed on `version` alone, so one version could
 * hold one file. It is rebuilt (create, copy, drop, rename; nothing references
 * it) with the key `(version, build)`. Rows uploaded before this are build 0;
 * `sig2` is the AW2 signature (NULL on them). One transaction: an error or a
 * crash leaves the old table as it was and the migration runs again.
 *
 * `witness_app_version_marks` outlives the release rows, so deleting a release
 * cannot reopen its number: `top_build` is the highest build of the version
 * that has ever been on Test builds or Everyone, `released_build` the ONE build
 * that has been on Everyone. Seeded from the releases that are there now.
 *
 * `witness_devices.app_build` / `staged_build`: the build number beside
 * `app_version` / `staged_version` (NULL = the app does not report one).
 */
export async function witnessReleaseBuilds(db: Database): Promise<void> {
    const columns = async (table: string) =>
        new Set((await db.all<Array<{ name: string }>>(`PRAGMA table_info(${table})`)).map(c => c.name));

    const rebuild = !(await columns('witness_app_releases')).has('build');
    await db.exec('BEGIN IMMEDIATE');
    try {
        if (rebuild) {
            await db.exec(`
                DROP TABLE IF EXISTS witness_app_releases_new;
                CREATE TABLE witness_app_releases_new (
                    version TEXT NOT NULL,
                    build INTEGER NOT NULL DEFAULT 0,
                    channel TEXT NOT NULL DEFAULT 'draft',
                    size INTEGER NOT NULL,
                    sha256 TEXT NOT NULL,
                    sig TEXT NOT NULL,
                    sig2 TEXT,
                    notes TEXT,
                    uploaded_by TEXT,
                    uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
                    PRIMARY KEY (version, build)
                );
                INSERT INTO witness_app_releases_new (version, build, channel, size, sha256, sig, notes, uploaded_by, uploaded_at)
                    SELECT version, 0, channel, size, sha256, sig, notes, uploaded_by, uploaded_at FROM witness_app_releases;
                DROP TABLE witness_app_releases;
                ALTER TABLE witness_app_releases_new RENAME TO witness_app_releases;
            `);
        }
        await db.exec(`
            CREATE TABLE IF NOT EXISTS witness_app_version_marks (
                version TEXT PRIMARY KEY,
                top_build INTEGER NOT NULL DEFAULT 0,
                released_build INTEGER
            );
            INSERT OR IGNORE INTO witness_app_version_marks (version, top_build, released_build)
                SELECT version, MAX(build), MAX(CASE WHEN channel = 'stable' THEN build END)
                  FROM witness_app_releases WHERE channel IN ('beta', 'stable') GROUP BY version;
        `);
        const device = await columns('witness_devices');
        if (!device.has('app_build')) await db.exec('ALTER TABLE witness_devices ADD COLUMN app_build INTEGER');
        if (!device.has('staged_build')) await db.exec('ALTER TABLE witness_devices ADD COLUMN staged_build INTEGER');
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK').catch(() => undefined);
        throw err;
    }
}
