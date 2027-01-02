import { afterEach, describe, expect, it } from 'vitest';
import { Context, type Fiber } from '@keeco/cordis';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  AuthorizationUnavailableError,
  createIdentityAuthorizationPlugin,
  IdentityAuthorizationService,
  type AuthorizationScope,
  type IdentityAuthorizationDeps
} from '@keeco/identity';
import {
  BrandingService,
  InMemoryBrandingAuditLog,
  InMemoryBrandingStore,
  MemoryBrandingTransactor,
  StaticBrandingHostResolver,
  type BrandingActor,
  type UpdateProfileCommand
} from '@keeco/branding';
import {
  InMemoryTagStore,
  InMemoryTagsAuditLog,
  MemoryTagsTransactor,
  TagsService,
  type TagsActor
} from '@keeco/tags';
import {
  createIdentityPermissionPort,
  registerIdentityAuthorizationRoutes
} from '../apps/api/src/identity-authorization.js';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

/**
 * Authorization service behavior over a throwaway SQLite identity directory:
 * the deny taxonomy, the never-default-allow rule, close/drain lifecycle, the
 * official Cordis plugin, the narrow permission port, and the two legacy HTTP
 * routes on a standalone Fastify loopback. Ends with a composition contract
 * that drives the REAL branding and tags services through the identity
 * authority.
 */

const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const TENANT = 'tenant-a';

interface Stack extends Omit<IdentityDirectory, 'seedUser'> {
  service: IdentityAuthorizationService;
  seedUser(id: string, roles: readonly string[], tenantId?: string): Promise<void>;
}

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  for (const directory of opened.splice(0)) await directory.close();
});

async function makeStack(depsOver: Partial<IdentityAuthorizationDeps> = {}): Promise<Stack> {
  const directory = await openIdentityDirectory({ now: () => FIXED_NOW });
  opened.push(directory);
  const service = new IdentityAuthorizationService({
    users: directory.users,
    directory: directory.directory,
    transactor: directory.transactor,
    audit: directory.audit,
    now: () => FIXED_NOW,
    ...depsOver
  });
  return {
    ...directory,
    service,
    async seedUser(id, roles, tenantId = TENANT) {
      await directory.seedUser({ id, tenantId, roles });
    }
  };
}

const tenantScope = (tenantId = TENANT): AuthorizationScope => ({ kind: 'tenant', tenantId });

/** Holds the next authorize() judgment inside the permission read it awaits, so a
 *  lifecycle check observes an admitted call that cannot converge until released. */
function holdNextJudgment(stack: Stack) {
  const original = stack.directory.effectivePermissions.bind(stack.directory);
  let release!: () => void;
  let enter!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  stack.directory.effectivePermissions = async (tenantId, userId, tx) => {
    enter();
    await gate;
    return original(tenantId, userId, tx);
  };
  return { entered, release };
}

describe('use-only operation ceiling', () => {
  it('still accepts an explicit session resource grant for an active scoped subject', async () => {
    const stack = await makeStack({
      operationProfile: 'use-only',
      sessionResources: {
        sessionRole: async () => 'owner',
        grantedCodes: async () => new Set(['usage.view_self'])
      }
    });
    await stack.seedUser('reader', []);
    const query = { subjectId: 'reader', scope: tenantScope(), permission: 'usage.view_self' };
    expect(await stack.service.authorize(query)).toMatchObject({ reason: 'not_granted' });
    expect(await stack.service.authorizeWithSession({ ...query, sessionId: 'session' })).toEqual({
      allowed: true,
      reason: 'allow'
    });
  });

  it('preserves personal usage while refusing administrator operations', async () => {
    const stack = await makeStack({ operationProfile: 'use-only' });
    await stack.seedUser('admin', ['tenant_admin']);
    for (const permission of ['usage.view_self', 'workflow.author', 'workspace.access'])
      expect(
        await stack.service.authorize({ subjectId: 'admin', scope: tenantScope(), permission })
      ).toEqual({ allowed: true, reason: 'allow' });
    for (const permission of [
      'usage.view_all',
      'quota.manage',
      'user.create',
      'agent.manage',
      'new.operation'
    ])
      expect(
        await stack.service.authorize({ subjectId: 'admin', scope: tenantScope(), permission })
      ).toEqual({ allowed: false, reason: 'operation_not_available' });
    const effective = await stack.service.effectiveFor('admin', tenantScope());
    expect(effective.roles).toEqual([]);
    expect(effective.permissions).toContain('usage.view_self');
    expect(effective.permissions).not.toContain('quota.manage');
  });

  it('refuses service subjects and direct role governance at the same boundary', async () => {
    const stack = await makeStack({ operationProfile: 'use-only' });
    await stack.seedUser('admin', ['tenant_admin']);
    expect(
      await stack.service.authorize({
        subjectKind: 'service',
        subjectId: 'service',
        scope: tenantScope(),
        permission: 'quota.manage'
      })
    ).toEqual({ allowed: false, reason: 'operation_not_available' });
    const actor = { userId: 'admin', tenantId: TENANT };
    await expect(stack.service.listRoleCatalog(actor)).rejects.toMatchObject({
      code: 'operation_not_available'
    });
    await expect(stack.service.listPermissionCatalog(actor)).rejects.toMatchObject({
      code: 'operation_not_available'
    });
    await expect(stack.service.effectiveForUser(actor, 'member')).rejects.toMatchObject({
      code: 'operation_not_available'
    });
    await expect(
      stack.service.replaceUserRoles({
        actor,
        tenantId: TENANT,
        userId: 'member',
        roles: ['tenant_admin']
      })
    ).rejects.toMatchObject({ code: 'operation_not_available' });
  });

  it('does not let a session role override the operation ceiling or invalid subject', async () => {
    let sessionReads = 0;
    const stack = await makeStack({
      operationProfile: 'use-only',
      sessionResources: {
        sessionRole: async () => {
          sessionReads++;
          return 'owner';
        },
        grantedCodes: async () => new Set(['quota.manage', 'usage.view_self'])
      }
    });
    await stack.seedUser('admin', ['tenant_admin']);
    expect(
      await stack.service.authorizeWithSession({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'quota.manage',
        sessionId: 'session'
      })
    ).toMatchObject({ allowed: false, reason: 'operation_not_available' });
    expect(
      await stack.service.authorizeWithSession({
        subjectId: 'missing',
        scope: tenantScope(),
        permission: 'usage.view_self',
        sessionId: 'session'
      })
    ).toMatchObject({ allowed: false, reason: 'unknown_subject' });
    await stack.seedUser('sleepy', ['tenant_admin']);
    await stack.users.setUserStatus('sleepy', 'suspended', FIXED_NOW.toISOString());
    expect(
      await stack.service.authorizeWithSession({
        subjectId: 'sleepy',
        scope: tenantScope(),
        permission: 'usage.view_self',
        sessionId: 'session'
      })
    ).toMatchObject({ allowed: false, reason: 'subject_inactive' });
    expect(
      await stack.service.authorizeWithSession({
        subjectId: 'admin',
        scope: tenantScope('other-tenant'),
        permission: 'usage.view_self',
        sessionId: 'session'
      })
    ).toMatchObject({ allowed: false, reason: 'scope_mismatch' });
    expect(sessionReads).toBe(0);
  });
});

describe('authorize() decision taxonomy', () => {
  it('allows exactly what the directory grants', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'workspace.access'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
  });

  it('denies unknown subjects, inactive subjects, and cross-tenant scopes', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('sleepy', ['tenant_admin']);
    await stack.users.setUserStatus('sleepy', 'suspended', FIXED_NOW.toISOString());
    expect(
      await stack.service.authorize({
        subjectId: 'ghost',
        scope: tenantScope(),
        permission: 'workspace.access'
      })
    ).toEqual({ allowed: false, reason: 'unknown_subject' });
    expect(
      await stack.service.authorize({
        subjectId: 'sleepy',
        scope: tenantScope(),
        permission: 'workspace.access'
      })
    ).toEqual({ allowed: false, reason: 'subject_inactive' });
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope('tenant-b'),
        permission: 'workspace.access'
      })
    ).toEqual({ allowed: false, reason: 'scope_mismatch' });
  });

  it('denies unknown tenants, suspended tenants, unknown permissions, and missing grants', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('member', ['member']);
    await stack.seedUser('zulu', ['tenant_admin'], 'tenant-z');
    await stack.defineTenant('tenant-z', { status: 'suspended' });
    expect(
      await stack.service.authorize({
        subjectId: 'zulu',
        scope: tenantScope('tenant-z'),
        permission: 'workspace.access'
      })
    ).toEqual({ allowed: false, reason: 'tenant_suspended' });
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'no.such.permission'
      })
    ).toEqual({ allowed: false, reason: 'unknown_permission' });
    // 0052: member now holds workspace.access; the not_granted case uses a
    // code member still lacks.
    expect(
      await stack.service.authorize({
        subjectId: 'member',
        scope: tenantScope(),
        permission: 'team.manage'
      })
    ).toEqual({ allowed: false, reason: 'not_granted' });
    // A user whose tenant has no registered status is unknown, not active.
    await stack.seedUser('orphan', ['system_admin'], 'tenant-none');
    await stack.removeTenant('tenant-none');
    expect(
      await stack.service.authorize({
        subjectId: 'orphan',
        scope: tenantScope('tenant-none'),
        permission: 'tenant.manage'
      })
    ).toEqual({ allowed: false, reason: 'unknown_tenant' });
  });

  it('platform scope reads only the platform anchor; tenant memberships never widen into it', async () => {
    const stack = await makeStack();
    await stack.seedUser('root', ['system_admin']);
    await stack.seedUser('auditor', ['platform_auditor']);
    // R3 boundary: a tenant-bound subject — even system_admin — can NEVER
    // satisfy a platform-scope query. The legacy system-user SQL required
    // tenant_id IS NULL, so a role NAME is not proof of platform authority.
    expect(
      await stack.service.authorize({
        subjectId: 'root',
        scope: { kind: 'platform' },
        permission: 'tenant.manage'
      })
    ).toEqual({ allowed: false, reason: 'scope_mismatch' });
    expect(
      await stack.service.authorize({
        subjectId: 'auditor',
        scope: { kind: 'platform' },
        permission: 'platform.audit.view'
      })
    ).toEqual({ allowed: false, reason: 'scope_mismatch' });
    // A platform principal (tenantId '', the controlled mapping of the
    // legacy tenant_id IS NULL users; no identity_tenants row exists for '')
    // is judged through the platform anchor: platform scope passes by the
    // matrix, and tenant-scope requests resolve through the SAME platform
    // anchor set — the legacy system-user SQL never filtered by tenant.
    await stack.users.createUser({
      id: 'sysop',
      tenantId: '',
      email: 'sysop@platform.example',
      displayName: 'sysop',
      roles: ['system_admin'],
      passwordHash: 'test-hash'
    });
    expect(
      await stack.service.authorize({
        subjectId: 'sysop',
        scope: { kind: 'platform' },
        permission: 'platform.catalog.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    expect(
      await stack.service.authorize({
        subjectId: 'sysop',
        scope: tenantScope(),
        permission: 'workspace.access'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    // A platform principal bound to a TENANT role set still cannot reach
    // platform-catalog mutation: the anchor holds, the matrix does not.
    await stack.users.createUser({
      id: 'sysop2',
      tenantId: '',
      email: 'sysop2@platform.example',
      displayName: 'sysop2',
      roles: ['tenant_admin'],
      passwordHash: 'test-hash'
    });
    expect(
      await stack.service.authorize({
        subjectId: 'sysop2',
        scope: { kind: 'platform' },
        permission: 'platform.catalog.manage'
      })
    ).toEqual({ allowed: false, reason: 'not_granted' });
    // Tenant scope naming '' is malformed, not a platform bypass.
    expect(
      await stack.service.authorize({
        subjectId: 'sysop',
        scope: tenantScope(''),
        permission: 'workspace.access'
      })
    ).toEqual({ allowed: false, reason: 'scope_mismatch' });
  });
});

describe('a broken authority never defaults to allow', () => {
  it('throws AuthorizationUnavailableError when any dependency is missing', async () => {
    const wired = await makeStack();
    await wired.seedUser('admin', ['tenant_admin']);
    const query = {
      subjectId: 'admin',
      scope: tenantScope(),
      permission: 'workspace.access'
    };
    const noDirectory = await makeStack({ directory: null });
    const noUsers = await makeStack({ users: null });
    await expect(noDirectory.service.authorize(query)).rejects.toBeInstanceOf(
      AuthorizationUnavailableError
    );
    await expect(noUsers.service.authorize(query)).rejects.toBeInstanceOf(
      AuthorizationUnavailableError
    );
  });

  it('a closed service rejects new work instead of allowing', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    stack.service.close();
    expect(stack.service.closed).toBe(true);
    await expect(
      stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'workspace.access'
      })
    ).rejects.toBeInstanceOf(AuthorizationUnavailableError);
  });

  it('a failing store read is a thrown dependency failure, not a deny', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    stack.users.getUser = async () => {
      throw new Error('database connection lost');
    };
    await expect(
      stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'workspace.access'
      })
    ).rejects.toThrow('database connection lost');
  });
});

describe('close/drain lifecycle', () => {
  it('drain() waits for admitted calls and resolves after they converge', async () => {
    const stack = await makeStack();
    await stack.seedUser('member', ['member']);
    const held = holdNextJudgment(stack);
    const inFlight = stack.service.authorize({
      subjectId: 'member',
      scope: tenantScope(),
      permission: 'usage.view_self'
    });
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    await held.entered;
    stack.service.close();
    const draining = stack.service.drain();
    let settled = false;
    void draining.then(() => {
      settled = true;
    });
    for (let turn = 0; turn < 5; turn += 1) await tick();
    // Disposal cannot finish while the admitted judgment is in flight.
    expect(settled).toBe(false);
    held.release();
    await draining;
    await expect(inFlight).resolves.toEqual({ allowed: true, reason: 'allow' });
  });
});

describe('official Cordis plugin', () => {
  async function mountedPlugin(
    depsOver: Partial<IdentityAuthorizationDeps> = {}
  ): Promise<{ ctx: Context; fiber: Fiber }> {
    const stack = await makeStack(depsOver);
    await stack.seedUser('admin', ['tenant_admin']);
    const ctx = new Context();
    const fiber = ctx.plugin(
      createIdentityAuthorizationPlugin({
        users: stack.users,
        directory: stack.directory,
        transactor: stack.transactor,
        audit: stack.audit,
        now: () => FIXED_NOW
      })
    );
    await fiber;
    return { ctx, fiber };
  }

  it('exposes the service on the context as ctx.identityAuthorization', async () => {
    const { ctx, fiber } = await mountedPlugin();
    try {
      const decision = await ctx.identityAuthorization.authorization.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'workspace.access'
      });
      expect(decision).toEqual({ allowed: true, reason: 'allow' });
    } finally {
      await fiber.dispose();
    }
  });

  it('dispose closes the gate: later judgments reject, nothing defaults open', async () => {
    const { ctx, fiber } = await mountedPlugin();
    const host = ctx.identityAuthorization;
    await fiber.dispose();
    expect(host.closed).toBe(true);
    await expect(
      host.authorization.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'workspace.access'
      })
    ).rejects.toBeInstanceOf(AuthorizationUnavailableError);
  });

  it('dispose waits for in-flight judgments before settling', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    const held = holdNextJudgment(stack);
    const ctx = new Context();
    const fiber = ctx.plugin(
      createIdentityAuthorizationPlugin({
        users: stack.users,
        directory: stack.directory,
        transactor: stack.transactor,
        audit: stack.audit,
        now: () => FIXED_NOW
      })
    );
    await fiber;
    const service = ctx.identityAuthorization.authorization;
    const inFlight = service.authorize({
      subjectId: 'admin',
      scope: tenantScope(),
      permission: 'workspace.access'
    });
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    await held.entered;
    const disposing = fiber.dispose();
    for (let turn = 0; turn < 20 && !service.closed; turn += 1) await tick();
    expect(service.closed).toBe(true);
    let settled = false;
    void disposing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    for (let turn = 0; turn < 5; turn += 1) await tick();
    expect(settled).toBe(false);
    held.release();
    await disposing;
    await expect(inFlight).resolves.toEqual({ allowed: true, reason: 'allow' });
  });
});

describe('narrow P21a permission port', () => {
  it('maps authority decisions onto allow/deny without widening them', async () => {
    const stack = await makeStack();
    await stack.seedUser('root', ['system_admin']);
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('member', ['member']);
    const port = createIdentityPermissionPort(stack.service);
    // tenant.manage (the branding permission) belongs to the platform slice:
    // system_admin yes, tenant_admin no — the matrix decides, not a role name.
    expect(
      await port.authorize({ tenantId: TENANT, userId: 'root', permission: 'tenant.manage' })
    ).toBe('allow');
    expect(
      await port.authorize({ tenantId: TENANT, userId: 'admin', permission: 'tenant.manage' })
    ).toBe('deny');
    expect(
      await port.authorize({ tenantId: TENANT, userId: 'member', permission: 'tenant.manage' })
    ).toBe('deny');
    expect(
      await port.authorize({ tenantId: TENANT, userId: 'admin', permission: 'user.create' })
    ).toBe('allow');
    // Cross-tenant callers are denied, not accidentally served.
    expect(
      await port.authorize({ tenantId: 'tenant-b', userId: 'root', permission: 'tenant.manage' })
    ).toBe('deny');
    expect(
      await port.authorize({ tenantId: TENANT, userId: 'ghost', permission: 'tenant.manage' })
    ).toBe('deny');
  });

  it('propagates dependency failures instead of answering', async () => {
    const broken = await makeStack({ directory: null });
    const port = createIdentityPermissionPort(broken.service);
    await expect(
      port.authorize({ tenantId: TENANT, userId: 'anyone', permission: 'tenant.manage' })
    ).rejects.toBeInstanceOf(AuthorizationUnavailableError);
  });
});

describe('legacy HTTP routes on a Fastify loopback', () => {
  const cleanup: FastifyInstance[] = [];
  afterEach(async () => {
    for (const app of cleanup.splice(0).reverse()) await app.close();
  });

  function makeApp(stack: Stack): FastifyInstance {
    const app = Fastify({ logger: false });
    cleanup.push(app);
    registerIdentityAuthorizationRoutes(app, {
      service: stack.service,
      resolveActor: (request) => {
        const principal = request.headers['x-test-principal'];
        if (typeof principal !== 'string' || principal === '') return null;
        const [tenantId, userId] = principal.split('|');
        return { tenantId: tenantId ?? '', userId: userId ?? '' };
      }
    });
    return app;
  }

  async function seededStack(): Promise<Stack> {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('member', ['member']);
    await stack.seedUser('alice', ['member']);
    await stack.seedUser('b-user', ['member'], 'tenant-b');
    return stack;
  }

  it('GET roles-governance answers 401/403/200 with the exact legacy shape', async () => {
    const stack = await seededStack();
    const app = makeApp(stack);
    const unauthorized = await app.inject({ url: '/api/v1/identity/roles-governance' });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.json().code).toBe('unauthenticated');

    // 0052: member now holds workspace.access, so the 403 case uses a
    // role-less user — the legacy RequirePermission("workspace.access") gate.
    await stack.seedUser('norole', []);
    const forbidden = await app.inject({
      url: '/api/v1/identity/roles-governance',
      headers: { 'x-test-principal': `${TENANT}|norole` }
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().code).toBe('forbidden');

    const ok = await app.inject({
      url: '/api/v1/identity/roles-governance',
      headers: { 'x-test-principal': `${TENANT}|admin` }
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(Object.keys(body).sort()).toEqual(
      ['generatedAt', 'members', 'overview', 'permissionMatrix', 'risks', 'roles'].sort()
    );
    expect(body.overview).toEqual([]);
    expect(body.members).toEqual([]);
    expect(body.risks).toEqual([]);
    expect(typeof body.generatedAt).toBe('string');
    // Exactly the ten built-in roles with the legacy role view.
    expect(body.roles).toHaveLength(10);
    expect(body.roles).toContainEqual({
      id: expect.any(String),
      code: 'member',
      name: 'Member',
      createdAt: expect.any(String),
      permissions: [],
      dataScopes: [],
      highRiskPermissions: [],
      memberCount: 0,
      system: true,
      editable: false
    });
    // D3 presentation layering (2026-09-22): the matrix view for tenant
    // actors hides the 12 infrastructure codes (sandbox.* / agent.runtime.* /
    // platform.*), and websearch.manage is retired — 45 - 12 - 1 = 32 rows. Judgment is unchanged; this is the
    // catalog VIEW. Row shape keeps the legacy split-domain semantics.
    // Enterprise delegation policy and app-store management remain visible.
    expect(body.permissionMatrix).toHaveLength(32);
    expect(
      body.permissionMatrix.some(
        (row: { permissionCode: string }) => row.permissionCode === 'app-store.manage'
      )
    ).toBe(true);
    expect(
      body.permissionMatrix.some(
        (row: { permissionCode: string }) => row.permissionCode === 'capability.policy.manage'
      )
    ).toBe(true);
    expect(
      body.permissionMatrix.find(
        (row: { permissionCode: string }) => row.permissionCode === 'platform.catalog.manage'
      )
    ).toBeUndefined();
    const workspaceRow = body.permissionMatrix.find(
      (row: { permissionCode: string }) => row.permissionCode === 'workspace.access'
    );
    expect(workspaceRow).toEqual({
      permissionCode: 'workspace.access',
      resourceDomain: 'workspace',
      action: 'workspace.access',
      dataScope: 'tenant',
      highRisk: false,
      roles: []
    });
    const skillImportRow = body.permissionMatrix.find(
      (row: { permissionCode: string }) => row.permissionCode === 'tenant.skill-imports.search'
    );
    expect(skillImportRow.resourceDomain).toBe('tenant');
  });

  it('GET roles-governance answers 503 when the authority is not wired', async () => {
    const stack = await makeStack({ directory: null });
    await stack.seedUser('admin', ['tenant_admin']);
    const app = makeApp(stack);
    const response = await app.inject({
      url: '/api/v1/identity/roles-governance',
      headers: { 'x-test-principal': `${TENANT}|admin` }
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('identity_unavailable');
  });

  it('POST users/roles/update enforces the legacy gate, echo and error kinds', async () => {
    const stack = await seededStack();
    const app = makeApp(stack);
    const principal = (user: string) => ({ 'x-test-principal': `${TENANT}|${user}` });

    // 401 without a principal.
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/users/roles/update?id=alice' })).statusCode
    ).toBe(401);
    // 403: member lacks user.create.
    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/users/roles/update?id=alice',
      headers: principal('member'),
      payload: { roles: ['member'] }
    });
    expect(forbidden.statusCode).toBe(403);
    // 400: invalid payload shape.
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/v1/users/roles/update?id=alice',
      headers: principal('admin'),
      payload: { roles: 'member' }
    });
    expect(malformed.statusCode).toBe(400);
    // 400 invalid_roles: 'employee' is not a catalog code (strict path).
    const alias = await app.inject({
      method: 'POST',
      url: '/api/v1/users/roles/update?id=alice',
      headers: principal('admin'),
      payload: { roles: ['employee'] }
    });
    expect(alias.statusCode).toBe(400);
    expect(alias.json().code).toBe('invalid_roles');
    // 403: self-assignment.
    const selfAssign = await app.inject({
      method: 'POST',
      url: '/api/v1/users/roles/update?id=admin',
      headers: principal('admin'),
      payload: { roles: ['member'] }
    });
    expect(selfAssign.statusCode).toBe(403);
    // 403: tenant_admin cannot hand out platform roles.
    const escalate = await app.inject({
      method: 'POST',
      url: '/api/v1/users/roles/update?id=alice',
      headers: principal('admin'),
      payload: { roles: ['system_admin'] }
    });
    expect(escalate.statusCode).toBe(403);
    // 404: unknown target and cross-tenant target.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/users/roles/update?id=ghost',
          headers: principal('admin'),
          payload: { roles: ['member'] }
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/users/roles/update?id=b-user',
          headers: principal('admin'),
          payload: { roles: ['member'] }
        })
      ).statusCode
    ).toBe(404);
    // Nothing changed so far.
    expect(await stack.auditEntries()).toEqual([]);

    // 200 happy path: response echoes the request verbatim.
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/users/roles/update?id=alice',
      headers: principal('admin'),
      payload: { roles: ['api_admin', 'member'] }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ id: 'alice', roles: ['api_admin', 'member'] });
    // The authority really moved: alice now holds api.manage.
    expect(
      await stack.service.authorize({
        subjectId: 'alice',
        scope: tenantScope(),
        permission: 'api.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['api_admin', 'member']);
    // The mutation was audited persistently with the actor recorded.
    expect(await stack.auditEntries()).toHaveLength(1);
    expect((await stack.auditEntries())[0]).toMatchObject({
      action: 'identity.roles.replace',
      actorUserId: 'admin',
      resourceId: 'alice',
      payload: { roles: ['api_admin', 'member'] }
    });
  });

  it('POST users/roles/update answers 503 when the authority is not wired', async () => {
    const stack = await makeStack({ directory: null });
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    const app = makeApp(stack);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/users/roles/update?id=alice',
      headers: { 'x-test-principal': `${TENANT}|admin` },
      payload: { roles: ['member'] }
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('identity_unavailable');
  });
});

describe('composition contract: identity drives the real branding and tags services', () => {
  const brandingActor = (userId: string): BrandingActor => ({
    tenantId: TENANT,
    userId,
    ipAddress: '127.0.0.1',
    userAgent: 'vitest'
  });
  const tagsActor = (userId: string): TagsActor => ({ tenantId: TENANT, userId });

  const profileCommand = (over: Partial<UpdateProfileCommand> = {}): UpdateProfileCommand => ({
    companyName: 'Acme',
    companyShortName: 'Acme',
    productName: 'Acme Platform',
    productShortName: 'Acme',
    loginCardSubtitle: 'Welcome',
    loginStoryLines: ['Line one'],
    adminTitle: 'Acme Admin',
    appTitle: 'Acme',
    defaultLocale: 'zh-CN',
    themeColor: '#7c3aed',
    copyrightText: '© 2026 Acme',
    supportEmail: 'support@acme.example.com',
    supportUrl: 'https://acme.example.com/support',
    privacyUrl: 'https://acme.example.com/privacy',
    termsUrl: 'https://acme.example.com/terms',
    icpNumber: '',
    ...over
  });

  async function composition() {
    const stack = await makeStack();
    await stack.seedUser('member', ['member']);
    await stack.seedUser('norole', []);
    await stack.seedUser('usage', ['usage_admin']);
    await stack.seedUser('tenant-admin', ['tenant_admin']);
    await stack.seedUser('model-admin', ['model_admin']);
    await stack.seedUser('system', ['system_admin']);
    const port = createIdentityPermissionPort(stack.service);

    const brandingAudit = new InMemoryBrandingAuditLog();
    const branding = new BrandingService({
      store: new InMemoryBrandingStore([{ hostId: 'host-a' }], () => FIXED_NOW),
      transactor: new MemoryBrandingTransactor(),
      audit: brandingAudit,
      hostResolver: new StaticBrandingHostResolver('host-a'),
      permission: port,
      now: () => FIXED_NOW
    });

    const tagsAudit = new InMemoryTagsAuditLog();
    const tags = new TagsService({
      store: new InMemoryTagStore(),
      audit: tagsAudit,
      transactor: new MemoryTagsTransactor(),
      permission: port,
      usage: null,
      now: () => FIXED_NOW
    });
    return { stack, branding, brandingAudit, tags, tagsAudit };
  }

  it('branding manage: only platform tenant.manage holders pass — with audit', async () => {
    const { branding, brandingAudit } = await composition();
    // member lacks tenant.manage — denied for the provable reason.
    await expect(
      branding.updateProfile('host-a', brandingActor('member'), profileCommand())
    ).rejects.toMatchObject({ kind: 'forbidden' });
    // model_admin is a catalog admin but the legacy matrix never gave it
    // tenant.manage — a shared "catalog admin" boolean would over-grant here.
    await expect(
      branding.updateProfile('host-a', brandingActor('model-admin'), profileCommand())
    ).rejects.toMatchObject({ kind: 'forbidden' });
    // tenant_admin does NOT hold tenant.manage either (the platform slice:
    // system_admin/license_admin/platform_operator only) — the workspace
    // admin provably cannot touch platform branding.
    await expect(
      branding.updateProfile('host-a', brandingActor('tenant-admin'), profileCommand())
    ).rejects.toMatchObject({ kind: 'forbidden' });
    // system_admin holds tenant.manage and the write lands with audit.
    await expect(
      branding.updateProfile('host-a', brandingActor('system'), profileCommand())
    ).resolves.toMatchObject({ companyName: 'Acme', revision: 2 });
    expect(brandingAudit.entries).toHaveLength(1);
    expect(brandingAudit.entries[0]).toMatchObject({ actorUserId: 'system' });
  });

  it('tags: workspace holders list, only system_admin mutates the shared catalog', async () => {
    const { tags, tagsAudit } = await composition();
    // usage_admin holds workspace.access and lists under the old rules.
    const listed = await tags.list(tagsActor('usage'), {
      page: 1,
      pageSize: 10,
      offset: 0,
      search: '',
      type: '',
      status: '',
      sort: 'sort_order',
      order: 'asc'
    });
    expect(listed).toMatchObject({ items: [], total: 0 });
    // 0052: member now holds workspace.access; the denied-listing case uses
    // the role-less user — denied by the matrix, not by a role-name check.
    await expect(
      tags.list(tagsActor('norole'), {
        page: 1,
        pageSize: 10,
        offset: 0,
        search: '',
        type: '',
        status: '',
        sort: 'sort_order',
        order: 'asc'
      })
    ).rejects.toMatchObject({ kind: 'forbidden' });
    // platform.catalog.manage (0082) is system_admin-only: tenant_admin and
    // model_admin are denied.
    await expect(
      tags.create(tagsActor('tenant-admin'), {
        label: 'Marketing',
        iconKey: '',
        avatarUrl: '',
        badge: '',
        colorTheme: '',
        colorHex: '#7c3aed',
        type: 'feature',
        description: '',
        status: 'active',
        sortOrder: 0
      })
    ).rejects.toMatchObject({ kind: 'forbidden' });
    await expect(
      tags.create(tagsActor('model-admin'), {
        label: 'Marketing',
        iconKey: '',
        avatarUrl: '',
        badge: '',
        colorTheme: '',
        colorHex: '#7c3aed',
        type: 'feature',
        description: '',
        status: 'active',
        sortOrder: 0
      })
    ).rejects.toMatchObject({ kind: 'forbidden' });
    // system_admin's legal mutation succeeds and the audit persists.
    const created = await tags.create(tagsActor('system'), {
      label: 'Marketing',
      iconKey: '',
      avatarUrl: '',
      badge: '',
      colorTheme: '',
      colorHex: '#7c3aed',
      type: 'feature',
      description: '',
      status: 'active',
      sortOrder: 0
    });
    expect(created.label).toBe('Marketing');
    expect(tagsAudit.entries).toHaveLength(1);
    expect(tagsAudit.entries[0]).toMatchObject({
      action: 'tag.create',
      actorUserId: 'system'
    });
  });

  it('revoking a role changes the very next judgment downstream', async () => {
    const { stack, tags } = await composition();
    await stack.seedUser('governor', ['system_admin']);
    await stack.seedUser('worker', ['system_admin']);
    await tags.create(tagsActor('worker'), {
      label: 'Ops',
      iconKey: '',
      avatarUrl: '',
      badge: '',
      colorTheme: '',
      colorHex: '#7c3aed',
      type: 'feature',
      description: '',
      status: 'active',
      sortOrder: 0
    });
    // Strip worker to member: the next catalog mutation is denied with no
    // session re-login — the port re-reads the authority every time.
    await stack.service.replaceUserRoles({
      actor: { userId: 'governor', tenantId: TENANT },
      tenantId: TENANT,
      userId: 'worker',
      roles: ['member']
    });
    await expect(
      tags.create(tagsActor('worker'), {
        label: 'Ops2',
        iconKey: '',
        avatarUrl: '',
        badge: '',
        colorTheme: '',
        colorHex: '#7c3aed',
        type: 'feature',
        description: '',
        status: 'active',
        sortOrder: 0
      })
    ).rejects.toMatchObject({ kind: 'forbidden' });
  });
});
