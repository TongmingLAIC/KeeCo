import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import {
  SqlIdentityStore,
  canonicalizeCreateRoles,
  normalizeEmail,
  type CreateUserInput,
  type UserRecord
} from '@keeco/identity';

/** Account-liveness fixture for rehearsals pinned before migration 0079.
 * These suites exercise historical role migrations with today's service;
 * all user, session and directory operations still use the actual store.
 * Current-schema participation is tested with the unmodified SqlIdentityStore
 * in account-participation.pg.test.ts. Never use this fixture in app wiring.
 *
 * `preMigrationProjectionWrites` lets a rehearsal seed users on a schema
 * without role bindings (42P01 on identity_user_roles), tenant status (42703
 * on identity_tenants) or account memberships (42P01 on
 * identity_account_memberships): the user keeps only its canonical
 * projection, which the migration under test turns into bindings.
 */
export class HistoricalIdentityStore extends SqlIdentityStore {
  constructor(
    private readonly pool: Pool,
    private readonly historical: { preMigrationProjectionWrites?: boolean } = {}
  ) {
    super(postgresEngine(pool, { detached: true }));
  }

  protected override async createPasswordAccount(): Promise<void> {
    // Explicitly pinned pre-0079 rehearsal; these account tables do not exist.
  }

  override async isAccountSubjectActive(id: string): Promise<boolean> {
    return (await this.getUser(id)) !== null;
  }

  override async createUser(input: CreateUserInput): Promise<UserRecord> {
    try {
      return await super.createUser(input);
    } catch (error) {
      const { code, message } = error as { code?: unknown; message?: unknown };
      const text = typeof message === 'string' ? message : '';
      if (
        this.historical.preMigrationProjectionWrites !== true ||
        !(
          (code === '42P01' && text.includes('identity_user_roles')) ||
          (code === '42P01' && text.includes('identity_account_memberships')) ||
          (code === '42703' && text.includes('identity_tenants'))
        )
      )
        throw error;
      const now = new Date().toISOString();
      await this.pool.query(
        `INSERT INTO identity_users
           (id, tenant_id, email, display_name, status, roles, password_hash,
            password_change_required, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $8)`,
        [
          input.id,
          input.tenantId,
          normalizeEmail(input.email),
          input.displayName,
          JSON.stringify(canonicalizeCreateRoles(input.roles)),
          input.passwordHash,
          input.passwordChangeRequired ?? false,
          now
        ]
      );
      return (await this.getUser(input.id))!;
    }
  }
}
