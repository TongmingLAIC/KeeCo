import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import {
  RESOURCE_PERMISSION_DEFINITIONS,
  RESOURCE_ROLE_GRANTS,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  SqlServiceAccountStore,
  openSqliteIdentityStore,
  type IdentityAuditEntry,
  type SqlIdentityStore,
  type TenantKind,
  type UserRecord,
  type UserStatus
} from '@keeco/identity';

export interface StoredIdentityAuditEntry extends IdentityAuditEntry {
  id: string;
  actorKind: string;
  actorSubjectId: string | null;
}

/**
 * The identity directory over a throwaway SQLite database: the same stores a
 * host composes, plus the seeding a test needs. The Web host's identity_users
 * has no tenant foreign key, so neither does this database: a user can be
 * seeded on the platform anchor '' or on a tenant that has no row.
 */
export interface IdentityDirectory {
  db: SqliteDatabase;
  engine: StorageEngine;
  users: SqlIdentityStore;
  directory: SqlRoleDirectoryStore;
  transactor: SqlIdentityTransactor;
  audit: SqlIdentityAuditWriter;
  serviceAccounts: SqlServiceAccountStore;
  /** A user with a password account and the given direct roles; its tenant row is created active unless `anchored` is false. */
  seedUser(input: {
    id: string;
    tenantId: string;
    roles?: readonly string[];
    email?: string;
    status?: UserStatus;
    anchored?: boolean;
  }): Promise<UserRecord>;
  defineTenant(
    tenantId: string,
    facts: { status?: 'active' | 'suspended'; kind?: TenantKind }
  ): Promise<void>;
  removeTenant(tenantId: string): Promise<void>;
  roleCodes(userId: string): Promise<string[]>;
  auditEntries(): Promise<StoredIdentityAuditEntry[]>;
  close(): Promise<void>;
}

export async function openIdentityDirectory(
  options: { now?: () => Date; resourcePermissions?: boolean } = {}
): Promise<IdentityDirectory> {
  const root = await mkdtemp(join(tmpdir(), 'keeco-identity-directory-'));
  const db = await SqliteDatabase.open(join(root, 'identity.sqlite'));
  try {
    const users = await openSqliteIdentityStore(db, options);
    // After the migrations: a rebuild step turns foreign keys back on when it commits.
    await db.query('PRAGMA foreign_keys=OFF');
    const engine = sqliteEngine(db);
    if (options.resourcePermissions) await seedResourcePermissions(engine);
    const clock = options.now ?? (() => new Date());
    const defineTenant: IdentityDirectory['defineTenant'] = async (tenantId, facts) => {
      await engine.query(
        `INSERT INTO identity_tenants (id, name, kind, status, created_at)
         VALUES (?, ?, COALESCE(?, 'organization'), COALESCE(?, 'active'), ?)
         ON CONFLICT (id) DO UPDATE SET kind = COALESCE(?, kind), status = COALESCE(?, status)`,
        [
          tenantId,
          tenantId,
          facts.kind ?? null,
          facts.status ?? null,
          clock().toISOString(),
          facts.kind ?? null,
          facts.status ?? null
        ]
      );
    };
    return {
      db,
      engine,
      users,
      directory: new SqlRoleDirectoryStore(engine, options),
      transactor: new SqlIdentityTransactor(engine),
      audit: new SqlIdentityAuditWriter(),
      serviceAccounts: new SqlServiceAccountStore(engine, options),
      async seedUser(input) {
        const user = await users.createUser({
          id: input.id,
          tenantId: input.tenantId,
          email: input.email ?? `${input.id}@example.com`,
          displayName: input.id,
          roles: [...(input.roles ?? [])],
          passwordHash: 'test-hash'
        });
        if (input.anchored === false)
          await engine.query('DELETE FROM identity_tenants WHERE id = ?', [input.tenantId]);
        if (input.status && input.status !== 'active') {
          await users.setUserStatus(user.id, input.status, clock().toISOString());
          return (await users.getUser(user.id))!;
        }
        return user;
      },
      defineTenant,
      async removeTenant(tenantId) {
        await engine.query('DELETE FROM identity_tenants WHERE id = ?', [tenantId]);
      },
      async roleCodes(userId) {
        const { rows } = await engine.query(
          `SELECT r.code FROM identity_user_roles ur JOIN identity_roles r ON r.id = ur.role_id
           WHERE ur.user_id = ? ORDER BY r.code`,
          [userId]
        );
        return rows.map((row) => String(row['code']));
      },
      async auditEntries() {
        const { rows } = await engine.query(
          `SELECT id, tenant_id, actor_user_id, actor_kind, actor_subject_id, action, resource_type,
             resource_id, ip_address, user_agent, payload, created_at
           FROM identity_audit_log ORDER BY created_at, id`
        );
        return rows.map((row) => ({
          id: String(row['id']),
          tenantId: String(row['tenant_id']),
          actorUserId: String(row['actor_user_id'] ?? ''),
          actorKind: String(row['actor_kind']),
          actorSubjectId: row['actor_subject_id'] === null ? null : String(row['actor_subject_id']),
          action: String(row['action']),
          resourceType: String(row['resource_type']),
          resourceId: String(row['resource_id']),
          ipAddress: row['ip_address'] === null ? undefined : String(row['ip_address']),
          userAgent: row['user_agent'] === null ? undefined : String(row['user_agent']),
          payload: JSON.parse(String(row['payload'])) as Record<string, unknown>,
          at: String(row['created_at'])
        }));
      },
      async close() {
        try {
          await db.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    };
  } catch (error) {
    await db.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

/** The resource permissions the Web host seeds by migration and the local host does not. */
async function seedResourcePermissions(engine: StorageEngine): Promise<void> {
  const at = new Date(0).toISOString();
  for (const permission of RESOURCE_PERMISSION_DEFINITIONS)
    await engine.query(
      `INSERT INTO identity_permissions (id, code, name, deleted, created_at) VALUES (?, ?, ?, 0, ?)
       ON CONFLICT (code) DO NOTHING`,
      [newEntityId(), permission.code, permission.name, at]
    );
  for (const [role, codes] of Object.entries(RESOURCE_ROLE_GRANTS))
    for (const code of codes)
      await engine.query(
        `INSERT INTO identity_role_permissions (role_id, permission_id)
         SELECT r.id, p.id FROM identity_roles r, identity_permissions p WHERE r.code = ? AND p.code = ?
         ON CONFLICT DO NOTHING`,
        [role, code]
      );
}
