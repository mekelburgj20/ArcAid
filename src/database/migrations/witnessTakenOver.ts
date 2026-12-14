/**
 * Migration 258 (D27) - `witness_devices.taken_over_at`: when the device was
 * paired by an account other than the one before it. A cabinet re-sends up to
 * seven days of games, and one from before that moment is not the new account's
 * (`WitnessPlaySessionService.resolve`). Written by `WitnessService.writePairedDevice`.
 *
 * Backfill: a device somebody else's place on ended before its pairing date
 * (which moves only when the account changes) had already changed hands.
 */
import type { Database } from 'sqlite';

export async function witnessTakenOver(db: Database): Promise<void> {
    const cols = (await db.all('PRAGMA table_info(witness_devices)')) as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'taken_over_at')) {
        await db.exec('ALTER TABLE witness_devices ADD COLUMN taken_over_at TEXT');
    }
    await db.run(
        `UPDATE witness_devices SET taken_over_at = paired_at
          WHERE taken_over_at IS NULL AND EXISTS (
                SELECT 1 FROM witness_device_players p
                 WHERE p.device_id = atgames_unique_id AND p.canonical_user_id <> witness_devices.canonical_user_id
                   AND p.removed_at <= witness_devices.paired_at)`,
    );
}
