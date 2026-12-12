import { afterEach, describe, expect, it } from 'vitest';
import {
  IdentityAuthorizationService,
  PERMISSION_DEFINITIONS,
  isInfrastructurePermission,
  permissionDomain,
  type AuthorizationActor
} from '@keeco/identity';
import { configSchema } from '@keeco/config';
import { openIdentityDirectory } from './helpers/identity-directory.js';

/**
 * RBAC 目标模型阶段 2（docs/plans/2026-09-20-identity-rbac-target-design.md）：
 *
 * - D3 呈现分层：权限目录域分类常量；基础设施码（sandbox.* /
 *   agent.runtime.* / platform.*）的目录视图仅对平台主体可见。判定不变、
 *   无迁移、不缩权——持有者仍持有，只是目录呈现层不再把基础设施码展示给
 *   租户主体。
 * - L2 自定义角色专家模式：config `identity.customRoles.enabled` 默认关；
 * 关闭时 define/assign 一律 custom_roles_disabled；开启后走与
 *   replaceUserRoles 同款「锁后判定 + 同事务审计」治理管线。
 */

const TENANT = 'tenant-1';
const FIXED_NOW = new Date('2026-09-22T00:00:00Z');
// A later identity migration retires websearch.manage from the seeded catalog.
const LIVE_DEFINITIONS = PERMISSION_DEFINITIONS.filter(
  (definition) => definition.code !== 'websearch.manage'
);

/** The 12 infrastructure codes hidden from tenant catalog views (pin). */
const INFRA_CODES = [
  'sandbox.read',
  'sandbox.operate',
  'sandbox.diagnose',
  'sandbox.repair',
  'sandbox.runtime.delete',
  'sandbox.data.archive',
  'sandbox.data.purge',
  'sandbox.fleet.operate',
  'agent.runtime.start',
  'agent.runtime.stop',
  'platform.audit.view',
  'platform.catalog.manage'
];

const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const directory of opened.splice(0)) await directory.close();
});

async function makeStack(customRolesEnabled = false) {
  const identity = await openIdentityDirectory({ now: () => FIXED_NOW });
  opened.push(identity);
  const service = new IdentityAuthorizationService({
    users: identity.users,
    directory: identity.directory,
    transactor: identity.transactor,
    audit: identity.audit,
    customRolesEnabled,
    now: () => FIXED_NOW
  });
  return {
    directory: identity.directory,
    service,
    auditEntries: () => identity.auditEntries(),
    defineTenant: identity.defineTenant,
    async seedUser(id: string, roles: readonly string[], tenantId = TENANT) {
      await identity.seedUser({ id, tenantId, roles });
      return id;
    }
  };
}

const actorOf = (userId: string, tenantId = TENANT): AuthorizationActor => ({ userId, tenantId });

describe('D3 permission-domain presentation layering', () => {
  it('classifies every catalog code into a known domain, with the infrastructure tier pinned', async () => {
    const domains = new Set(['collaboration', 'administration', 'resource', 'infrastructure']);
    for (const definition of PERMISSION_DEFINITIONS) {
      expect(domains.has(permissionDomain(definition.code))).toBe(true);
    }
    const infra = PERMISSION_DEFINITIONS.map((definition) => definition.code)
      .filter(isInfrastructurePermission)
      .sort();
    expect(infra).toEqual([...INFRA_CODES].sort());
    // Spot pins: tenant.skill.* is a productivity catalog, NOT tenant admin;
    // agent.manage is a collaboration-domain surface, unlike agent.runtime.*.
    expect(permissionDomain('tenant.skill.create')).toBe('collaboration');
    expect(permissionDomain('tenant.manage')).toBe('administration');
    expect(permissionDomain('agent.manage')).toBe('collaboration');
    expect(permissionDomain('audit.view')).toBe('administration');
    expect(permissionDomain('usage.view_self')).toBe('collaboration');
  });

  it('hides infrastructure codes from tenant catalog views; judgment is unchanged', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    const catalog = await stack.service.listPermissionCatalog(actorOf('admin'));
    expect(catalog).toHaveLength(LIVE_DEFINITIONS.length - INFRA_CODES.length);
    expect(catalog.some((entry) => isInfrastructurePermission(entry.code))).toBe(false);
    expect(catalog.some((entry) => entry.code === 'workspace.access')).toBe(true);

    // No rescoping: the tenant_admin still HOLDS sandbox.operate — authorize()
    // reads the flat rows, never the presentation filter.
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'sandbox.operate'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
  });

  it('platform principals still see the full catalog including the infrastructure tier', async () => {
    const stack = await makeStack();
    await stack.seedUser('sysop', ['system_admin'], '');
    const catalog = await stack.service.listPermissionCatalog(actorOf('sysop', ''));
    expect(catalog).toHaveLength(LIVE_DEFINITIONS.length);
    const codes = catalog.map((entry) => entry.code);
    for (const code of INFRA_CODES) expect(codes).toContain(code);
  });

  it('the roles-governance matrix no longer leaks infra codes to tenant actors (route-level)', async () => {
    // The route renders exactly what listPermissionCatalog returns; the
    // service-level contract above is the enforcement point. This pin locks
    // the end-to-end expectation the legacy page relies on: tenant viewers
    // get a catalog free of sandbox.*/agent.runtime.*/platform.* rows.
    const stack = await makeStack();
    await stack.seedUser('dana', ['team_owner']);
    const catalog = await stack.service.listPermissionCatalog(actorOf('dana'));
    expect(catalog.map((entry) => entry.code.split('.')[0])).not.toContain('sandbox');
    expect(catalog.map((entry) => entry.code)).not.toContain('agent.runtime.start');
    expect(catalog.map((entry) => entry.code)).not.toContain('platform.audit.view');
  });
});

describe('L2 tenant custom roles — expert-mode switch (default off)', () => {
  it('freezes custom role definition and assignment commands before asynchronous governance', async () => {
    const stack = await makeStack(true);
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('matt', ['member']);
    await stack.seedUser('other', ['member']);
    const definition = {
      actor: actorOf('admin'),
      id: 'frozen-role',
      name: 'Model',
      permissionTemplate: 'model_admin'
    };
    const defining = stack.service.defineTenantRole(definition);
    definition.permissionTemplate = 'api_admin';
    await defining;
    const assignment = {
      actor: actorOf('admin'),
      userId: 'matt',
      roleId: definition.id,
      scope: 'tenant' as const
    };
    const assigning = stack.service.assignTenantRole(assignment);
    assignment.userId = 'other';
    await assigning;
    expect((await stack.directory.effectiveAccess(TENANT, 'matt')).roles).toEqual([
      'member',
      'model_admin'
    ]);
    expect((await stack.directory.effectiveAccess(TENANT, 'other')).roles).toEqual(['member']);
    const entries = await stack.auditEntries();
    expect(entries[0]?.payload).toMatchObject({ permissionTemplate: 'model_admin' });
    expect(entries[1]?.payload).toMatchObject({ userId: 'matt' });
  });

  it('config defaults customRoles.enabled to false and validates the flag', () => {
    expect(configSchema.parse({}).identity.customRoles.enabled).toBe(false);
    expect(
      configSchema.parse({ identity: { customRoles: { enabled: true } } }).identity.customRoles
        .enabled
    ).toBe(true);
    expect(() => configSchema.parse({ identity: { customRoles: { enabled: 'yes' } } })).toThrow();
  });

  it('refuses define and assign with custom_roles_disabled when the switch is off', async () => {
    const stack = await makeStack(false); // the default — no flag passed means off
    await stack.seedUser('admin', ['tenant_admin']);
    await expect(
      stack.service.defineTenantRole({
        actor: actorOf('admin'),
        id: 'tr-1',
        name: 'Auditor Plus',
        permissionTemplate: 'member'
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'custom_roles_disabled' });
    await expect(
      stack.service.assignTenantRole({
        actor: actorOf('admin'),
        userId: 'admin',
        roleId: 'tr-1',
        scope: 'tenant'
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'custom_roles_disabled' });
    // Off means ZERO side effects: no audit record, no directory mutation.
    expect(await stack.auditEntries()).toHaveLength(0);
  });

  it('defines and assigns through the governance pipeline when enabled (atomic audit)', async () => {
    const stack = await makeStack(true);
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('matt', ['member']);
    await stack.service.defineTenantRole({
      actor: actorOf('admin'),
      id: 'tr-model',
      name: 'Model Steward',
      permissionTemplate: 'model_admin',
      ipAddress: '127.0.0.1'
    });
    await stack.service.assignTenantRole({
      actor: actorOf('admin'),
      userId: 'matt',
      roleId: 'tr-model',
      scope: 'tenant'
    });
    // The template merges onto direct bindings (legacy 0279 semantics).
    const access = await stack.directory.effectiveAccess(TENANT, 'matt');
    expect(access.roles).toContain('model_admin');
    expect(access.roles).toContain('member');
    // Both mutations carry their audit records on the same transaction.
    const entries = await stack.auditEntries();
    expect(entries.map((entry) => entry.action)).toEqual([
      'identity.tenant_role.define',
      'identity.tenant_role.assign'
    ]);
    expect(entries[0]?.payload).toMatchObject({
      name: 'Model Steward',
      permissionTemplate: 'model_admin'
    });
  });

  it('rejects platform actors, under-privileged actors and invalid templates when enabled', async () => {
    const stack = await makeStack(true);
    await stack.seedUser('sysop', ['system_admin'], '');
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('matt', ['member']);

    // Platform principals never administer tenant custom roles.
    await expect(
      stack.service.defineTenantRole({
        actor: actorOf('sysop', ''),
        id: 'tr-x',
        name: 'X',
        permissionTemplate: 'member'
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'forbidden' });

    // A plain member lacks the member-administration gate (user.create).
    await expect(
      stack.service.defineTenantRole({
        actor: actorOf('matt'),
        id: 'tr-y',
        name: 'Y',
        permissionTemplate: 'member'
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'forbidden' });

    // A platform-scope template can never ride a tenant custom role.
    await expect(
      stack.service.defineTenantRole({
        actor: actorOf('admin'),
        id: 'tr-z',
        name: 'Z',
        permissionTemplate: 'system_admin'
      })
    ).rejects.toMatchObject({ kind: 'invalid', code: 'invalid_roles' });

    expect(await stack.auditEntries()).toHaveLength(0);
  });

  it('rejects cross-tenant custom role overwrites by id (tenant_role_scope_mismatch)', async () => {
    const stack = await makeStack(true);
    await stack.defineTenant('tenant-b', { status: 'active' });
    await stack.seedUser('admin-a', ['tenant_admin'], TENANT);
    await stack.seedUser('admin-b', ['tenant_admin'], 'tenant-b');
    await stack.seedUser('member-b', ['member'], 'tenant-b');

    await stack.service.defineTenantRole({
      actor: actorOf('admin-b', 'tenant-b'),
      id: 'shared-role-id',
      name: 'Tenant B API Admin',
      permissionTemplate: 'api_admin'
    });
    await stack.service.assignTenantRole({
      actor: actorOf('admin-b', 'tenant-b'),
      userId: 'member-b',
      roleId: 'shared-role-id',
      scope: 'tenant'
    });
    const auditBefore = (await stack.auditEntries()).length;

    await expect(
      stack.service.defineTenantRole({
        actor: actorOf('admin-a', TENANT),
        id: 'shared-role-id',
        name: 'Hijacked Role',
        permissionTemplate: 'member'
      })
    ).rejects.toThrow('tenant_role_scope_mismatch');

    const accessB = await stack.directory.effectiveAccess('tenant-b', 'member-b');
    expect(accessB.roles).toContain('api_admin');
    expect(await stack.auditEntries()).toHaveLength(auditBefore);
  });
});
