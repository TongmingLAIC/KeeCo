import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { newEntityId } from '@keeco/ids';
import { isPbkdf2Record } from './legacy-migration.js';
import { hashPassword, newSessionToken } from './password.js';
import { normalizeEmail } from './store.js';

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('迁移 schema 无效。');
  return `"${value}"`;
}
interface Tenant extends QueryResultRow {
  id: string;
  name: string;
  status: string;
  deleted: boolean;
  created_at: Date;
  updated_at: Date;
}
interface User extends QueryResultRow {
  id: string;
  tenant_id: string | null;
  email: string;
  display_name: string;
  status: string;
  deleted: boolean;
  password_hash: string | null;
  password_reset_required: boolean;
  created_at: Date;
  updated_at: Date;
}
interface Team extends Tenant {
  tenant_id: string;
  parent_team_id: string | null;
}

/** Explicit full-directory migration. Runs atomically; defaults to rollback.
 * Source stays read-only. Existing mapped users are never reset or email-merged.
 * Deleted users remain archived tombstones for historical usage attribution.
 * Original resource and policy tables remain in the source schema for reconciliation.
 */
export async function migrateProductionIdentity(
  pool: Pool,
  options: { sourceSchema: string; apply?: boolean }
) {
  const source = identifier(options.sourceSchema);
  const client = await pool.connect();
  const report = {
    apply: options.apply ?? false,
    tenants: 0,
    users: 0,
    archivedUsers: 0,
    passwordsPreserved: 0,
    externalOnlyUsers: 0,
    teams: 0,
    memberships: 0,
    externalIdentities: 0,
    alreadyMapped: 0
  };
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    if (
      options.apply &&
      (await client.query("SELECT to_regprocedure('preserve_account_identity()') AS guard")).rows[0]
        ?.guard
    )
      throw new Error('统一账号升级后生产账号导入已冻结，需要经过审计的 P5 迁移。');
    const scope = await client.query<{ schema: string }>('SELECT current_schema() AS schema');
    if (scope.rows[0]?.schema === options.sourceSchema) throw new Error('源与目标不能相同。');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('production-identity-migration'))"
    );
    const tenants = (await client.query<Tenant>(`SELECT * FROM ${source}.tenants ORDER BY id`))
      .rows;
    const users = (await client.query<User>(`SELECT * FROM ${source}.users ORDER BY id`)).rows;
    const teams = (await client.query<Team>(`SELECT * FROM ${source}.teams ORDER BY id`)).rows;
    const roles = (
      await client.query<{ user_id: string; code: string }>(
        `SELECT ur.user_id,r.code FROM ${source}.user_roles ur JOIN ${source}.roles r ON r.id=ur.role_id`
      )
    ).rows;
    const catalog = new Set(
      (await client.query<{ code: string }>('SELECT code FROM identity_roles')).rows.map(
        (r) => r.code
      )
    );
    if (roles.some((r) => !catalog.has(r.code))) throw new Error('未映射的源角色，迁移已拒绝。');
    const tenantMap = new Map<string, string>();
    const userMap = new Map<string, string>();
    const teamMap = new Map<string, string>();
    const newTeams = new Set<string>();
    const sourceUsers = new Map(users.map((row) => [row.id, row]));
    const sourceTeams = new Map(teams.map((row) => [row.id, row]));
    for (const row of tenants) {
      if (!['active', 'suspended'].includes(row.status)) throw new Error('不支持的租户状态。');
      const existing = await client.query<{ identity_tenant_id: string }>(
        'SELECT identity_tenant_id FROM identity_tenant_migration_map WHERE source_schema=$1 AND legacy_tenant_id=$2',
        [options.sourceSchema, row.id]
      );
      let id = existing.rows[0]?.identity_tenant_id;
      if (!id) {
        id = newEntityId();
        await client.query(
          'INSERT INTO identity_tenants(id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5)',
          [id, row.name, row.deleted ? 'suspended' : row.status, row.created_at, row.updated_at]
        );
        await client.query('INSERT INTO identity_tenant_migration_map VALUES ($1,$2,$3)', [
          options.sourceSchema,
          row.id,
          id
        ]);
        report.tenants++;
      } else report.alreadyMapped++;
      tenantMap.set(row.id, id);
    }
    for (const row of users) {
      // Null legacy tenant is the explicit platform-administrator scope,
      // represented by the existing empty-scope sentinel, not a new tenant.
      const tenantId = row.tenant_id === null ? '' : tenantMap.get(row.tenant_id);
      if (tenantId === undefined) throw new Error('用户租户未映射。');
      if (
        tenantId === '' &&
        !roles.some((role) => role.user_id === row.id && role.code === 'system_admin')
      ) {
        throw new Error('非管理员用户缺少作用域。');
      }
      if (!['active', 'suspended', 'archived'].includes(row.status))
        throw new Error('不支持的用户状态。');
      const existing = await client.query<{ identity_user_id: string; tenant_id: string }>(
        'SELECT m.identity_user_id,u.tenant_id FROM identity_migration_map m LEFT JOIN identity_users u ON u.id=m.identity_user_id WHERE m.legacy_user_id=$1',
        [row.id]
      );
      if (existing.rowCount) {
        const target = existing.rows[0]!;
        if (!target.identity_user_id || target.tenant_id !== tenantId)
          throw new Error('与已有用户迁移冲突，需要显式修复。');
        userMap.set(row.id, target.identity_user_id);
        report.alreadyMapped++;
        continue;
      }
      const email = normalizeEmail(row.email);
      if (
        (
          await client.query('SELECT 1 FROM identity_users WHERE tenant_id=$1 AND email=$2', [
            tenantId,
            email
          ])
        ).rowCount
      ) {
        throw new Error('邮箱冲突需要通过已验证的身份解析处理。');
      }
      let password = row.password_hash;
      if (password) {
        if (!isPbkdf2Record(password) && !/^[0-9a-f]{64}$/.test(password))
          throw new Error('不支持的旧式密码哈希。');
        report.passwordsPreserved++;
      } else {
        password = await hashPassword(newSessionToken());
        report.externalOnlyUsers++;
      }
      const id = newEntityId();
      const roleCodes = [...new Set(roles.filter((r) => r.user_id === row.id).map((r) => r.code))];
      if (!roleCodes.length) roleCodes.push('member');
      await client.query(
        `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,password_change_required,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          tenantId,
          email,
          row.display_name,
          row.deleted ? 'archived' : row.status,
          JSON.stringify(roleCodes),
          password,
          // An external-only account has no password to change. Keep the
          // original reset policy instead of forcing SSO users into a password
          // challenge they cannot complete.
          row.password_reset_required,
          row.created_at,
          row.updated_at
        ]
      );
      await client.query(
        'INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code=ANY($2)',
        [id, roleCodes]
      );
      await client.query(
        "INSERT INTO identity_migration_map(legacy_user_id,identity_user_id,email,action,reason) VALUES ($1,$2,$3,'migrated',$4)",
        [
          row.id,
          id,
          email,
          row.deleted
            ? 'production migration: archived historical identity'
            : 'production migration: source identity preserved'
        ]
      );
      userMap.set(row.id, id);
      report.users++;
      if (row.deleted || row.status === 'archived') report.archivedUsers++;
    }
    for (const row of teams) {
      const tenantId = tenantMap.get(row.tenant_id);
      if (!tenantId) throw new Error('团队租户未映射。');
      if (!['active', 'suspended', 'archived'].includes(row.status))
        throw new Error('不支持的团队状态。');
      // Reject cycles and cross-tenant parents before projecting any hierarchy.
      const seen = new Set([row.id]);
      let parent = row.parent_team_id;
      while (parent) {
        const ancestor = sourceTeams.get(parent);
        if (!ancestor || ancestor.tenant_id !== row.tenant_id || seen.has(parent))
          throw new Error('团队层级无效。');
        seen.add(parent);
        parent = ancestor.parent_team_id;
      }
      const existing = await client.query<{ team_id: string }>(
        'SELECT team_id FROM identity_team_migration_map WHERE source_schema=$1 AND legacy_team_id=$2',
        [options.sourceSchema, row.id]
      );
      let id = existing.rows[0]?.team_id;
      if (!id) {
        id = newEntityId();
        await client.query(
          'INSERT INTO teams(id,tenant_id,name,status,deleted,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [id, tenantId, row.name, row.status, row.deleted, row.created_at, row.updated_at]
        );
        await client.query('INSERT INTO identity_team_migration_map VALUES ($1,$2,$3)', [
          options.sourceSchema,
          row.id,
          id
        ]);
        report.teams++;
        newTeams.add(row.id);
      } else report.alreadyMapped++;
      teamMap.set(row.id, id);
    }
    for (const row of teams) {
      if (newTeams.has(row.id) && row.parent_team_id)
        await client.query('UPDATE teams SET parent_team_id=$2 WHERE id=$1', [
          teamMap.get(row.id),
          teamMap.get(row.parent_team_id)
        ]);
    }
    const members = (
      await client.query<{
        team_id: string;
        user_id: string;
        role: string;
        created_at: Date;
        is_primary: boolean;
      }>(`SELECT * FROM ${source}.team_members`)
    ).rows;
    for (const row of members) {
      const userId = userMap.get(row.user_id);
      const teamId = teamMap.get(row.team_id);
      if (
        !userId ||
        !teamId ||
        sourceUsers.get(row.user_id)?.tenant_id !== sourceTeams.get(row.team_id)?.tenant_id
      )
        throw new Error('团队成员关系引用无效。');
      const mapped = await client.query(
        'INSERT INTO identity_membership_migration_map VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING legacy_user_id',
        [source.slice(1, -1), row.team_id, row.user_id]
      );
      if (!mapped.rowCount) {
        report.alreadyMapped++;
        continue;
      }
      const inserted = await client.query(
        'INSERT INTO team_members(team_id,user_id,role,added_at,is_primary) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [teamId, userId, row.role, row.created_at, row.is_primary]
      );
      report.memberships += inserted.rowCount ?? 0;
    }
    await importExternalIdentities(client, source, userMap, report);
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function importExternalIdentities(
  client: PoolClient,
  source: string,
  users: Map<string, string>,
  report: { externalIdentities: number }
) {
  const bindings = (
    await client.query(`SELECT * FROM ${source}.user_external_identities ORDER BY id`)
  ).rows;
  for (const row of bindings) {
    const userId = users.get(row.user_id);
    if (!userId) throw new Error('外部身份用户未映射。');
    const previous = await client.query<{ identity_user_id: string }>(
      'SELECT identity_user_id FROM identity_external_identities WHERE provider=$1 AND open_id=$2',
      [row.provider, row.open_id]
    );
    if (previous.rowCount) {
      if (previous.rows[0]!.identity_user_id !== userId) throw new Error('外部身份冲突。');
      continue;
    }
    await client.query(
      `INSERT INTO identity_external_identities(id,identity_user_id,legacy_user_id,provider,open_id,union_id,email_snapshot,display_name_snapshot,external_org_id,bound_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        newEntityId(),
        userId,
        row.user_id,
        row.provider,
        row.open_id,
        row.union_id,
        row.email_snapshot,
        row.display_name_snapshot,
        row.external_org_id,
        row.bound_at
      ]
    );
    report.externalIdentities++;
  }
}
