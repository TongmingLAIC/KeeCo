import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthorizationUnavailableError,
  IdentityAuthorizationService,
  INSTALLED_MCP_ACTION_PERMISSIONS,
  MCP_OPERATION_PERMISSIONS,
  PERMISSION_DEFINITIONS,
  RESOURCE_PERMISSION_CODES,
  RESOURCE_PERMISSION_DEFINITIONS,
  RESOURCE_ROLE_GRANTS,
  ROLE_PERMISSION_GRANTS,
  STANDARD_ACTION_PERMISSIONS,
  combinedPermissionDefinitions,
  combinedRolePermissionGrants,
  type AuthorizationScope,
  type ServiceAccountAuthority,
  type ServiceAccountOwnerFact,
  type ServiceAccountPrincipal
} from '@keeco/identity';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

/**
 * The resource-authorization registry — the plugin.*, mcp.* and a2a.*
 * permission codes, the enum-precise action mappings, the built-in role grant
 * matrix, the resource permission seed, and the service-principal judgment
 * path of authorize().
 */

const FIXED_NOW = new Date('2026-09-20T00:00:00Z');
const TENANT = 'tenant-a';

// ---------------------------------------------------------------------------
// Registry totality and the enum-precise mappings
// ---------------------------------------------------------------------------

describe('resource permission registry', () => {
  it('defines exactly the eleven codes, all in the plugin./mcp./a2a. namespaces', () => {
    expect(RESOURCE_PERMISSION_DEFINITIONS).toHaveLength(11);
    expect(RESOURCE_PERMISSION_CODES).toHaveLength(11);
    expect(new Set(RESOURCE_PERMISSION_CODES).size).toBe(11);
    for (const code of RESOURCE_PERMISSION_CODES) {
      expect(code.startsWith('plugin.') || code.startsWith('mcp.') || code.startsWith('a2a.')).toBe(
        true
      );
    }
    // Disjoint from the frozen legacy catalog by construction.
    const legacy = new Set(PERMISSION_DEFINITIONS.map((definition) => definition.code));
    for (const code of RESOURCE_PERMISSION_CODES) expect(legacy.has(code)).toBe(false);
  });

  it('maps every StandardAction exactly (target fields never select the code)', () => {
    expect(Object.keys(STANDARD_ACTION_PERMISSIONS).sort()).toEqual(
      [
        'import',
        'trust',
        'install',
        'enable',
        'disable',
        'upgrade',
        'revoke',
        'invoke',
        'read',
        'recover'
      ].sort()
    );
    expect(STANDARD_ACTION_PERMISSIONS.import).toBe('plugin.import');
    // One administrative capability over an installation row.
    expect(STANDARD_ACTION_PERMISSIONS.install).toBe('plugin.manage');
    expect(STANDARD_ACTION_PERMISSIONS.enable).toBe('plugin.manage');
    expect(STANDARD_ACTION_PERMISSIONS.disable).toBe('plugin.manage');
    expect(STANDARD_ACTION_PERMISSIONS.upgrade).toBe('plugin.manage');
    expect(STANDARD_ACTION_PERMISSIONS.revoke).toBe('plugin.manage');
    expect(STANDARD_ACTION_PERMISSIONS.invoke).toBe('plugin.invoke');
    expect(STANDARD_ACTION_PERMISSIONS.read).toBe('plugin.read');
    expect(STANDARD_ACTION_PERMISSIONS.recover).toBe('plugin.recover');
    for (const code of Object.values(STANDARD_ACTION_PERMISSIONS)) {
      expect(RESOURCE_PERMISSION_CODES).toContain(code);
    }
  });

  it('maps every InstalledMcpAction and wire McpOperation exactly', () => {
    expect({ ...INSTALLED_MCP_ACTION_PERMISSIONS }).toEqual({
      approve: 'mcp.approve',
      connect: 'mcp.connect',
      list: 'mcp.list',
      call: 'mcp.call',
      recover: 'mcp.recover'
    });
    // The elicitation round continues the call that opened it.
    expect({ ...MCP_OPERATION_PERMISSIONS }).toEqual({
      connect: 'mcp.connect',
      list: 'mcp.list',
      call: 'mcp.call',
      input: 'mcp.call',
      recover: 'mcp.recover'
    });
    for (const code of [
      ...Object.values(INSTALLED_MCP_ACTION_PERMISSIONS),
      ...Object.values(MCP_OPERATION_PERMISSIONS)
    ]) {
      expect(RESOURCE_PERMISSION_CODES).toContain(code);
    }
  });

  it('states the full built-in grant matrix — every role, none implied', () => {
    expect(Object.keys(RESOURCE_ROLE_GRANTS).sort()).toEqual(
      [
        'system_admin',
        'platform_operator',
        'license_admin',
        'platform_auditor',
        'tenant_admin',
        'api_admin',
        'model_admin',
        'usage_admin',
        'team_owner',
        'member'
      ].sort()
    );
    const all = [...RESOURCE_PERMISSION_CODES];
    expect([...RESOURCE_ROLE_GRANTS.system_admin!].sort()).toEqual([...all].sort());
    expect([...RESOURCE_ROLE_GRANTS.tenant_admin!].sort()).toEqual([...all].sort());
    expect([...RESOURCE_ROLE_GRANTS.member!].sort()).toEqual(['plugin.invoke', 'plugin.read']);
    // mcp.* is deliberately absent from member, and every other role holds
    // nothing: outbound MCP is operator-approved.
    for (const role of [
      'platform_operator',
      'license_admin',
      'platform_auditor',
      'api_admin',
      'model_admin',
      'usage_admin',
      'team_owner'
    ]) {
      expect(RESOURCE_ROLE_GRANTS[role], role).toEqual([]);
    }
  });

  it('combined catalogs merge without touching the frozen legacy constants', () => {
    expect(combinedPermissionDefinitions()).toHaveLength(56);
    expect(PERMISSION_DEFINITIONS.map((item) => item.code)).toContain('app-store.manage');
    expect(combinedRolePermissionGrants().system_admin).toHaveLength(56);
    expect(combinedRolePermissionGrants().member).toEqual([
      'workspace.access',
      'usage.view_self',
      'workflow.author',
      'plugin.read',
      'plugin.invoke'
    ]);
    expect(combinedRolePermissionGrants().license_admin).toEqual([
      ...ROLE_PERMISSION_GRANTS.license_admin!
    ]);
    // The frozen constants themselves are untouched by the merge.
    expect(PERMISSION_DEFINITIONS).toHaveLength(45);
    // 0052: member gains workspace.access (D2 widening).
    expect(ROLE_PERMISSION_GRANTS.member).toEqual([
      'workspace.access',
      'usage.view_self',
      'workflow.author'
    ]);
  });
});

// ---------------------------------------------------------------------------
// Directory seeding: legacy catalog, resource codes seeded separately
// ---------------------------------------------------------------------------

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  for (const identity of opened.splice(0)) await identity.close();
});

async function openDirectory(resourcePermissions: boolean) {
  const identity = await openIdentityDirectory({ now: () => FIXED_NOW, resourcePermissions });
  opened.push(identity);
  return identity;
}

interface UserStack {
  service: IdentityAuthorizationService;
  directory: IdentityDirectory['directory'];
  seedUser(id: string, roles: readonly string[], tenantId?: string): Promise<void>;
}

async function makeUserStack(withExtension: boolean): Promise<UserStack> {
  const identity = await openDirectory(withExtension);
  const service = new IdentityAuthorizationService({
    users: identity.users,
    directory: identity.directory,
    transactor: identity.transactor,
    audit: identity.audit,
    now: () => FIXED_NOW
  });
  return {
    service,
    directory: identity.directory,
    async seedUser(id, roles, tenantId = TENANT) {
      await identity.seedUser({ id, tenantId, roles });
    }
  };
}

describe('directory resource permission seed', () => {
  it('without the resource seed the catalog stays legacy-only', async () => {
    const stack = await makeUserStack(false);
    // A later identity migration retires websearch.manage from the seeded catalog.
    expect(await stack.directory.listPermissions()).toHaveLength(44);
    await stack.seedUser('admin', ['tenant_admin']);
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'plugin.manage'
      })
    ).toEqual({ allowed: false, reason: 'unknown_permission' });
  });

  it('the resource seed layers the resource codes on top', async () => {
    const stack = await makeUserStack(true);
    expect(await stack.directory.listPermissions()).toHaveLength(55);
    await stack.seedUser('admin', ['tenant_admin']);
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'plugin.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
  });
});

// ---------------------------------------------------------------------------
// Per-role decisions over the seeded extension
// ---------------------------------------------------------------------------

describe('resource grants per role through authorize()', () => {
  const memberGets = ['plugin.read', 'plugin.invoke'];

  async function decisionsFor(role: string) {
    const stack = await makeUserStack(true);
    await stack.seedUser(`u-${role}`, [role]);
    return (permission: string) =>
      stack.service.authorize({
        subjectId: `u-${role}`,
        scope: { kind: 'tenant', tenantId: TENANT },
        permission
      });
  }

  for (const role of ['system_admin', 'tenant_admin']) {
    it(`${role}: every resource code allowed, every denial is not_granted`, async () => {
      const decideFor = await decisionsFor(role);
      for (const code of RESOURCE_PERMISSION_CODES) {
        const decision = await decideFor(code);
        expect(decision, `${role} × ${code}`).toEqual({ allowed: true, reason: 'allow' });
      }
    });
  }

  it('member: read + invoke only — and the mcp wall holds', async () => {
    const decideFor = await decisionsFor('member');
    for (const code of RESOURCE_PERMISSION_CODES) {
      const decision = await decideFor(code);
      if (memberGets.includes(code)) {
        expect(decision, `member × ${code}`).toEqual({ allowed: true, reason: 'allow' });
      } else {
        expect(decision, `member × ${code}`).toEqual({ allowed: false, reason: 'not_granted' });
      }
    }
  });

  for (const role of [
    'platform_operator',
    'license_admin',
    'platform_auditor',
    'api_admin',
    'model_admin',
    'usage_admin',
    'team_owner'
  ]) {
    it(`${role}: nothing in the resource slice (seeded but not granted)`, async () => {
      const decideFor = await decisionsFor(role);
      for (const code of RESOURCE_PERMISSION_CODES) {
        const decision = await decideFor(code);
        expect(decision, `${role} × ${code}`).toEqual({ allowed: false, reason: 'not_granted' });
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Service subjects
// ---------------------------------------------------------------------------

/** Map-backed ServiceAccountAuthority stand-in: composite tenant+subject keys. */
function fakeAccounts() {
  const rows = new Map<string, ServiceAccountPrincipal>();
  const key = (tenantId: string, subjectId: string) => `${tenantId}/${subjectId}`;
  const put = (
    tenantId: string,
    subjectId: string,
    over: Partial<ServiceAccountPrincipal> & { owner?: ServiceAccountOwnerFact } = {}
  ): void => {
    const owner: ServiceAccountOwnerFact = over.owner ?? { userId: 'owner-1', status: 'active' };
    rows.set(key(tenantId, subjectId), {
      kind: 'service',
      id: subjectId,
      tenantId,
      status: 'active',
      revision: 1,
      ownerUserId: owner.userId,
      owner,
      scopes: ['mcp.call', 'plugin.read'],
      endpointScope: [],
      modelScope: [],
      workspaceScope: [],
      ipAllowlist: [],
      workspaceAllowed: null,
      ...over
    });
  };
  const authority: ServiceAccountAuthority = {
    async read({ tenantId, subjectId }) {
      return rows.get(key(tenantId, subjectId)) ?? null;
    }
  };
  return { put, rows, authority };
}

async function makeServiceStack(authority: ServiceAccountAuthority | null) {
  const identity = await openDirectory(true);
  await identity.defineTenant(TENANT, { status: 'active' });
  const service = new IdentityAuthorizationService({
    users: identity.users,
    directory: identity.directory,
    serviceAccounts: authority,
    transactor: identity.transactor,
    audit: identity.audit,
    now: () => FIXED_NOW
  });
  return { identity, users: identity.users, service };
}

const svcScope = (tenantId = TENANT): AuthorizationScope => ({ kind: 'tenant', tenantId });
const svcQuery = (permission: string, subjectId = 'svc123456789') => ({
  subjectId,
  subjectKind: 'service' as const,
  scope: svcScope(),
  permission
});

describe('service subjects through authorize()', () => {
  it('allows exactly what the account scopes name — no roles, no wildcards', async () => {
    const { put, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    expect(await stack.service.authorize(svcQuery('mcp.call'))).toEqual({
      allowed: true,
      reason: 'allow'
    });
    expect(await stack.service.authorize(svcQuery('plugin.read'))).toEqual({
      allowed: true,
      reason: 'allow'
    });
    expect(await stack.service.authorize(svcQuery('plugin.manage'))).toEqual({
      allowed: false,
      reason: 'not_granted'
    });
    expect(await stack.service.authorize(svcQuery('mcp.list'))).toEqual({
      allowed: false,
      reason: 'not_granted'
    });
    // Membership is exact-code: a '*' scope names no directory code.
    const { put: put2, authority: authority2 } = fakeAccounts();
    put2(TENANT, 'svc123456789', { scopes: ['mcp.*'] });
    const stack2 = await makeServiceStack(authority2);
    expect(await stack2.service.authorize(svcQuery('mcp.call'))).toEqual({
      allowed: false,
      reason: 'not_granted'
    });
  });

  it('denies unknown accounts and foreign-tenant reads as unknown_subject', async () => {
    const { put, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    expect(await stack.service.authorize(svcQuery('mcp.call', 'ghost00000000'))).toEqual({
      allowed: false,
      reason: 'unknown_subject'
    });
    // The same id under another tenant's scope is a different (missing) key.
    expect(
      await stack.service.authorize({
        ...svcQuery('mcp.call'),
        scope: svcScope('tenant-b')
      })
    ).toEqual({ allowed: false, reason: 'unknown_subject' });
  });

  it('platform scope and the empty-string tenant scope are unreachable', async () => {
    const { put, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    expect(
      await stack.service.authorize({ ...svcQuery('mcp.call'), scope: { kind: 'platform' } })
    ).toEqual({ allowed: false, reason: 'scope_mismatch' });
    expect(await stack.service.authorize({ ...svcQuery('mcp.call'), scope: svcScope('') })).toEqual(
      { allowed: false, reason: 'scope_mismatch' }
    );
  });

  it('an unseeded code is unknown_permission for a healthy account too', async () => {
    const { put, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    expect(await stack.service.authorize(svcQuery('no.such.permission'))).toEqual({
      allowed: false,
      reason: 'unknown_permission'
    });
  });

  it('disabling the account flips the very next decision (no cache)', async () => {
    const { put, rows, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    expect(await stack.service.authorize(svcQuery('mcp.call'))).toEqual({
      allowed: true,
      reason: 'allow'
    });
    const held = rows.get(`${TENANT}/svc123456789`)!;
    rows.set(`${TENANT}/svc123456789`, { ...held, status: 'disabled', revision: 2 });
    expect(await stack.service.authorize(svcQuery('mcp.call'))).toEqual({
      allowed: false,
      reason: 'subject_inactive'
    });
  });

  it('a suspended, archived or missing owner is subject_inactive', async () => {
    for (const status of ['suspended', 'archived', 'missing'] as const) {
      const { put, authority } = fakeAccounts();
      put(TENANT, 'svc123456789', { owner: { userId: 'owner-1', status } });
      const stack = await makeServiceStack(authority);
      expect(status).toBeDefined();
      expect(await stack.service.authorize(svcQuery('mcp.call'))).toEqual({
        allowed: false,
        reason: 'subject_inactive'
      });
    }
  });

  it('tenant status gates the service path identically', async () => {
    const { put, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    expect(await stack.service.authorize(svcQuery('mcp.call'))).toEqual({
      allowed: true,
      reason: 'allow'
    });
    await stack.identity.defineTenant(TENANT, { status: 'suspended' });
    expect(await stack.service.authorize(svcQuery('mcp.call'))).toEqual({
      allowed: false,
      reason: 'tenant_suspended'
    });
    // A tenant with no registered status row is unknown, never assumed active.
    const { put: put2, authority: authority2 } = fakeAccounts();
    put2('tenant-z', 'svc123456789');
    const stack2 = await makeServiceStack(authority2);
    expect(
      await stack2.service.authorize({ ...svcQuery('mcp.call'), scope: svcScope('tenant-z') })
    ).toEqual({ allowed: false, reason: 'unknown_tenant' });
  });

  it('an unwired service-account dependency throws, never answers', async () => {
    const stack = await makeServiceStack(null);
    await expect(stack.service.authorize(svcQuery('mcp.call'))).rejects.toBeInstanceOf(
      AuthorizationUnavailableError
    );
  });

  it('a broken directory dependency throws for service subjects too', async () => {
    const { put, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    const broken = new IdentityAuthorizationService({
      users: stack.users,
      directory: null,
      serviceAccounts: authority,
      transactor: stack.identity.transactor,
      audit: stack.identity.audit,
      now: () => FIXED_NOW
    });
    await expect(broken.authorize(svcQuery('mcp.call'))).rejects.toBeInstanceOf(
      AuthorizationUnavailableError
    );
  });

  it("subjectKind 'user' stays the default and reads the users store, not accounts", async () => {
    const { put, authority } = fakeAccounts();
    put(TENANT, 'svc123456789');
    const stack = await makeServiceStack(authority);
    await stack.users.createUser({
      id: 'human-1',
      tenantId: TENANT,
      email: 'human@example.com',
      displayName: 'Human',
      roles: ['member'],
      passwordHash: 'test-hash'
    });
    // The account id is NOT a user id: default-kind queries do not see it.
    expect(await stack.service.authorize(svcQuery('plugin.read'))).toEqual({
      allowed: true,
      reason: 'allow'
    });
    expect(
      await stack.service.authorize({
        subjectId: 'svc123456789',
        scope: svcScope(),
        permission: 'plugin.read'
      })
    ).toEqual({ allowed: false, reason: 'unknown_subject' });
    // And a real user is still judged by roles, unaffected by the wiring.
    expect(
      await stack.service.authorize({
        subjectId: 'human-1',
        subjectKind: 'user',
        scope: svcScope(),
        permission: 'plugin.read'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    expect(
      await stack.service.authorize({
        subjectId: 'human-1',
        subjectKind: 'user',
        scope: svcScope(),
        permission: 'plugin.manage'
      })
    ).toEqual({ allowed: false, reason: 'not_granted' });
  });
});
