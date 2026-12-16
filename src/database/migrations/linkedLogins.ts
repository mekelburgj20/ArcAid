import type { Database } from 'sqlite';

/**
 * Google logins linked to a Discord account that is not itself linked to
 * another one: the links a repair may follow. Any other is left alone.
 */
export async function linkedGoogleLogins(db: Database): Promise<Array<{ login: string; account: string }>> {
    return db.all(
        `SELECT provider_user_id AS login, canonical_user_id AS account FROM user_identity_links
          WHERE provider_user_id LIKE 'google:%' AND canonical_user_id NOT GLOB '*[^0-9]*' AND LENGTH(canonical_user_id) >= 17
            AND canonical_user_id NOT IN (SELECT provider_user_id FROM user_identity_links)
          ORDER BY created_at, provider_user_id`,
    );
}
