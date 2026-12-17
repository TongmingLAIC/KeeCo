import {
  StorageEngineError,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import type { AccountAuthentication, ResourceIdentity } from '@keeco/identity';
import {
  CoreMemoryError,
  type MemoryScopeAccess,
  type MemoryScopeAuthority
} from '@keeco/plugins/memory';

/** Constructed only from verified HTTP credentials or a sealed execution principal. */
export interface ScopedMemoryActor {
  account?: AccountAuthentication;
  user?: { id: string; tenantId: string };
}

/**
 * The host's identity directory read through the memory transaction; with
 * `hold` it also holds the account, membership and tenant rows it rests on
 * until that transaction commits.
 */
export type MemoryIdentityPort = (
  tx: StorageTransaction,
  actor: ScopedMemoryActor,
  hold: boolean
) => Promise<ResourceIdentity | null>;

export class SqlMemoryScopeAuthority implements MemoryScopeAuthority<ScopedMemoryActor> {
  constructor(
    private readonly engine: StorageEngine,
    private readonly identity: MemoryIdentityPort
  ) {}
  scopes(actor: ScopedMemoryActor): Promise<MemoryScopeAccess[]> {
    return this.engine.transact((tx) => this.read(tx, actor, false));
  }
  async hold(
    tx: StorageTransaction,
    actor: ScopedMemoryActor,
    _write: boolean,
    decided: readonly MemoryScopeAccess[]
  ) {
    if (JSON.stringify(await this.read(tx, actor, true)) !== JSON.stringify(decided))
      throw new CoreMemoryError('memory_denied');
  }
  private async read(
    tx: StorageTransaction,
    actor: ScopedMemoryActor,
    hold: boolean
  ): Promise<MemoryScopeAccess[]> {
    const identity = await this.identity(tx, actor, hold);
    if (!identity) throw new CoreMemoryError('memory_denied');
    // Each row a scope rests on is held exactly as it was read; a row that
    // changed in between no longer matches and the decision is refused.
    const guards: GuardStatement[] = [];
    const { members } = identity;
    const accountId = identity.personal ? identity.accountId : null;
    const roleRows = members.length
      ? (
          await tx.query(
            `SELECT ur.user_id,ur.role_id,r.code FROM identity_user_roles ur JOIN identity_roles r ON r.id=ur.role_id AND NOT r.deleted
             WHERE ur.user_id IN (${members.map(() => '?').join(',')}) ORDER BY ur.user_id,r.code`,
            members.map((item) => item.id)
          )
        ).rows
      : [];
    for (const row of roleRows)
      guards.push(
        {
          sql: 'SELECT user_id FROM identity_user_roles WHERE user_id=? AND role_id=?',
          params: [row['user_id']!, row['role_id']!],
          expectRows: 1
        },
        {
          sql: 'SELECT id FROM identity_roles WHERE id=? AND code=? AND NOT deleted',
          params: [row['role_id']!, row['code']!],
          expectRows: 1
        }
      );
    const roles = roleRows.map((row) => ({
      user_id: String(row['user_id']),
      code: String(row['code'])
    }));
    const admin = (id: string) =>
      roles.some((r) => r.user_id === id && ['tenant_admin', 'system_admin'].includes(r.code));
    const scopes: MemoryScopeAccess[] = [
      {
        kind: 'global',
        id: 'public',
        label: '全局记忆',
        writable: roles.some(
          (r) =>
            r.code === 'system_admin' &&
            members.some((m) => m.id === r.user_id && m.tenant_id === '')
        )
      }
    ];
    if (accountId)
      scopes.push({
        kind: 'personal',
        id: accountId,
        label: '个人记忆',
        writable: true,
        accountId
      });
    for (const member of members) {
      // A project is owned work, not a capability granted by a space type.
      // Managed identity proof is sufficient for its own projects, but must not
      // grant account-wide personal memory or another member's project memory.
      const projects = (
        await tx.query(
          `SELECT p.id,p.name,p.lifecycle,p.owner_account_id FROM projects p
           JOIN identity_account_memberships pm ON pm.user_id=p.owner_user_id
             AND pm.tenant_id=p.tenant_id AND pm.account_id=p.owner_account_id AND pm.status='linked'
           JOIN identity_accounts pa ON pa.id=p.owner_account_id AND pa.status='active'
           WHERE p.tenant_id=? AND p.owner_user_id=?
             AND (CAST(? AS TEXT) IS NULL OR p.owner_account_id=?)
           ORDER BY p.id`,
          [member.tenant_id, member.id, accountId, accountId]
        )
      ).rows;
      for (const project of projects) {
        guards.push(
          {
            sql: 'SELECT id FROM projects WHERE id=? AND tenant_id=? AND owner_user_id=? AND owner_account_id=? AND name=? AND lifecycle=?',
            params: [
              project['id']!,
              member.tenant_id,
              member.id,
              project['owner_account_id']!,
              project['name']!,
              project['lifecycle']!
            ],
            expectRows: 1
          },
          {
            sql: "SELECT user_id FROM identity_account_memberships WHERE user_id=? AND tenant_id=? AND account_id=? AND status='linked'",
            params: [member.id, member.tenant_id, project['owner_account_id']!],
            expectRows: 1
          },
          {
            sql: "SELECT id FROM identity_accounts WHERE id=? AND status='active'",
            params: [project['owner_account_id']!],
            expectRows: 1
          }
        );
        scopes.push({
          kind: 'project',
          id: String(project['id']),
          label: String(project['name']),
          writable: project['lifecycle'] === 'active',
          accountId: String(project['owner_account_id']),
          tenantId: member.tenant_id
        });
      }
      if (member.kind === 'team')
        scopes.push({
          kind: 'team',
          id: member.tenant_id,
          label: member.name,
          writable: admin(member.id),
          tenantId: member.tenant_id
        });
      // An agent name is a JSON scalar: read its text so the guard compares
      // the stored value on either engine, and the label is the string itself.
      const agents = (
        await tx.query(
          `SELECT id,CAST(name AS TEXT) AS name,created_by FROM agents WHERE tenant_id=?${admin(member.id) ? '' : ' AND created_by=?'} ORDER BY id`,
          admin(member.id) ? [member.tenant_id] : [member.tenant_id, member.id]
        )
      ).rows;
      for (const agent of agents) {
        guards.push({
          sql: 'SELECT id FROM agents WHERE id=? AND tenant_id=? AND name=? AND created_by=?',
          params: [agent['id']!, member.tenant_id, agent['name']!, agent['created_by']!],
          expectRows: 1
        });
        scopes.push({
          kind: 'agent',
          id: String(agent['id']),
          label: String(JSON.parse(String(agent['name']))),
          writable: true,
          tenantId: member.tenant_id
        });
      }
    }
    if (hold && guards.length)
      await tx.guard(guards).catch((error: unknown) => {
        if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
          throw new CoreMemoryError('memory_denied');
        throw error;
      });
    return scopes.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  }
}
