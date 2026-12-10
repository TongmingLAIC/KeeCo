import type { Pool } from 'pg';
import type { DatabaseConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { canonicalRoleList, type InMemoryIdentityStore } from '@keeco/identity';

/**
 * Directory-subject provisioning for app wiring tests (round 23).
 *
 * The injection seam in buildApp is split: `options.identity` replaces the
 * AUTHENTICATION plane (sessions, logins — the injected memory service),
 * while the AUTHORIZATION plane always reads PostgreSQL (the hoisted
 * SqlIdentityStore + SqlRoleDirectoryStore). A user that exists only in the
 * memory store is unknown_subject to every directory judgment — the 403s
 * behind the catalog-admin collection attempt.
 *
 * mirrorDirectorySubjects copies the memory store's users into the same
 * database (and therefore the same schema) buildApp will read: the tenant
 * anchor, the user row, and the direct role bindings — exactly the facts
 * the round-23 provisioning sync maintains for PG-created users. The
 * memory user's id is kept verbatim so authorize(subjectId) finds the
 * mirror; a stale mirror from an earlier run (same tenant+email, different
 * random id) is deleted first — ON DELETE CASCADE clears its bindings.
 *
 * The user id is random (the memory service's makeId) and emails come from
 * the test fixtures, so parallel files mirroring different emails never
 * collide; root runs these suites serially against the shared integration
 * database anyway.
 */
export async function mirrorDirectorySubjects(
  database: DatabaseConfig,
  store: InMemoryIdentityStore,
  tenantId: string
): Promise<void> {
  const users = await store.listUsers(tenantId);
  if (users.length === 0) return;
  const pool: Pool = createPool({ ...database, maxConnections: 2 }, () => {});
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (tenantId !== '') {
        await client.query(
          `INSERT INTO identity_tenants (id, name, status)
           VALUES ($1, $1, 'active')
           ON CONFLICT (id) DO NOTHING`,
          [tenantId]
        );
      }
      for (const user of users) {
        // Replace only a STALE row (same tenant+email, different id); an
        // exact match cannot exist — ids are fresh per run.
        await client.query(
          `DELETE FROM identity_users
            WHERE tenant_id = $1 AND email = $2 AND id <> $3`,
          [tenantId, user.email, user.id]
        );
        await client.query(
          `INSERT INTO identity_users
             (id, tenant_id, email, display_name, status, roles, password_hash,
              password_change_required, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'mirrored-test-user', false, $7, $7)`,
          [
            user.id,
            tenantId,
            user.email,
            user.displayName,
            user.status,
            JSON.stringify(canonicalRoleList(user.roles)),
            user.createdAt
          ]
        );
        const roles = canonicalRoleList(user.roles);
        if (roles.length > 0) {
          await client.query(
            `INSERT INTO identity_user_roles (user_id, role_id)
             SELECT $1, r.id
             FROM identity_roles r
             WHERE r.code = ANY($2)
             ON CONFLICT DO NOTHING`,
            [user.id, roles]
          );
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Connection is being discarded; the original failure is the answer.
      }
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
