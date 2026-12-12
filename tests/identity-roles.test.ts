import { afterEach, describe, expect, it } from 'vitest';
import {
  PERMISSION_DEFINITIONS,
  ROLE_PERMISSION_GRANTS,
  canAssignRoles,
  canonicalRoleCode,
  canonicalRoleList,
  directoryStorage,
  IdentityAuthorizationService,
  RoleAdministrationError,
  roleScope,
  validateRoleAssignment,
  type DirectoryTx,
  type IdentityAuditWriter
} from '@keeco/identity';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

/**
 * Role/permission directory behavior, table-driven from the legacy FINAL
 * permission matrix, over a throwaway SQLite identity directory. The tables
 * below are the independent evidence, so a drift in the seeded constant
 * fails here.
 */

const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const TENANT = 'tenant-a';

/** All 43 surviving permission codes, sorted. */
const ALL_CODES = [
  'agent.manage',
  'agent.runtime.start',
  'agent.runtime.stop',
  'api.manage',
  'app-store.manage',
  'audit.view',
  'capability.policy.manage',
  'license.manage',
  'model.grant',
  'model.manage',
  'platform.audit.view',
  'platform.catalog.manage',
  'quota.manage',
  'sandbox.data.archive',
  'sandbox.data.purge',
  'sandbox.diagnose',
  'sandbox.fleet.operate',
  'sandbox.operate',
  'sandbox.read',
  'sandbox.repair',
  'sandbox.runtime.delete',
  'team.manage',
  'tenant.manage',
  'tenant.skill-imports.create',
  'tenant.skill-imports.markets.list',
  'tenant.skill-imports.preview',
  'tenant.skill-imports.search',
  'tenant.skill.assets.create',
  'tenant.skill.assets.get',
  'tenant.skill.create',
  'tenant.skill.delete',
  'tenant.skill.get',
  'tenant.skill.list',
  'tenant.skill.revisions.create',
  'tenant.skill.revisions.get',
  'tenant.skill.revisions.revocations.create',
  'usage.view_all',
  'usage.view_self',
  'user.create',
  'user.delete',
  'user.suspend',
  'websearch.manage',
  'workflow.author',
  'workspace.access',
  'workspace.content.manage'
];

const minus = (codes: readonly string[], drop: readonly string[]): string[] =>
  codes.filter((code) => !drop.includes(code));

/** Seeded by the frozen catalog, then removed by a later identity migration. */
const RETIRED_CODES = ['websearch.manage'];

/**
 * The role→permission matrix, per role sorted. Legacy replay history: 0002
 * granted the whole seed; 0014 split license_admin; 0082 made
 * platform.catalog.manage system_admin-only; 0096 added websearch.manage;
 * 0134 added the sandbox family; 0138 tightened tenant_admin's sandbox set;
 * 0143/0159 re-shaped the agent family; 0154 deleted agent_package.*; 0184
 * deleted instance.*; 0238 granted workflow.author to member only; 0251 added
 * tenant.skill.*.
 *
 * 0052 DIVERGENCE (design D2, docs/plans/2026-09-20-identity-rbac-target-design.md):
 * the matrix stops being a pure replay and becomes product semantics —
 * widening-only: member gains workspace.access; system_admin and tenant_admin
 * gain workflow.author; every L1 role gains the member-baseline codes it
 * lacked; model_admin gains workspace.content.manage.
 */
const LEGACY_FINAL_MATRIX: Readonly<Record<string, readonly string[]>> = {
  // 0052: system_admin now holds the full catalog — 0238's member-only
  // workflow.author exclusion is corrected (widening).
  system_admin: ALL_CODES,
  // 0014: the license administration slice.
  license_admin: ['audit.view', 'license.manage', 'tenant.manage'],
  platform_operator: [
    'agent.runtime.start',
    'agent.runtime.stop',
    'audit.view',
    'tenant.manage',
    'workspace.access'
  ],
  platform_auditor: ['audit.view', 'platform.audit.view'],
  // Never tenant.manage (the platform workspace lifecycle), never platform.*
  // codes, never sandbox.data.purge (0138 high-privilege). 0052: gains
  // workflow.author (D1 derivation: tenant_admin ⊇ member baseline).
  tenant_admin: minus(ALL_CODES, [
    'license.manage',
    'platform.audit.view',
    'platform.catalog.manage',
    'sandbox.data.purge',
    'tenant.manage'
  ]),
  // 0052: each L1 role also holds the member baseline (a scoped admin is a
  // member first).
  api_admin: [
    'api.manage',
    'usage.view_all',
    'usage.view_self',
    'workflow.author',
    'workspace.access'
  ],
  model_admin: [
    'model.grant',
    'model.manage',
    'usage.view_all',
    'usage.view_self',
    'workflow.author',
    'workspace.access',
    'workspace.content.manage'
  ],
  usage_admin: [
    'quota.manage',
    'usage.view_all',
    'usage.view_self',
    'websearch.manage',
    'workflow.author',
    'workspace.access'
  ],
  team_owner: [
    'team.manage',
    'usage.view_all',
    'usage.view_self',
    'workflow.author',
    'workspace.access'
  ],
  member: ['usage.view_self', 'workflow.author', 'workspace.access']
};

interface Stack extends Omit<IdentityDirectory, 'seedUser'> {
  service: IdentityAuthorizationService;
  seedUser(
    id: string,
    roles: readonly string[],
    tenantId?: string,
    anchored?: boolean
  ): Promise<string>;
  roleId(code: string): Promise<string>;
}

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  for (const directory of opened.splice(0)) await directory.close();
});

async function makeStack(): Promise<Stack> {
  const directory = await openIdentityDirectory({ now: () => FIXED_NOW });
  opened.push(directory);
  const service = new IdentityAuthorizationService({
    users: directory.users,
    directory: directory.directory,
    transactor: directory.transactor,
    audit: directory.audit,
    now: () => FIXED_NOW
  });
  return {
    ...directory,
    service,
    async seedUser(id, roles, tenantId = TENANT, anchored = true) {
      await directory.seedUser({ id, tenantId, roles, anchored });
      return id;
    },
    async roleId(code) {
      const { rows } = await directory.engine.query(
        'SELECT id FROM identity_roles WHERE code = ?',
        [code]
      );
      return String(rows[0]?.['id'] ?? code);
    }
  };
}

/** The account authority revokes the user's account; `tx` keeps it inside an open transaction. */
async function revokeAccount(stack: Stack, userId: string, tx?: DirectoryTx): Promise<void> {
  const db = tx ? directoryStorage(tx, 'test') : stack.engine;
  await db.query(
    `UPDATE identity_accounts SET status = 'suspended'
     WHERE id IN (SELECT account_id FROM identity_account_memberships WHERE user_id = ?)`,
    [userId]
  );
}

const actorOf = (userId: string, tenantId = TENANT) => ({ userId, tenantId });

describe('legacy final permission matrix (table-driven)', () => {
  const table = Object.entries(LEGACY_FINAL_MATRIX);

  it('the seeded grant constant is exactly the replayed legacy matrix', () => {
    expect(Object.keys(ROLE_PERMISSION_GRANTS).sort()).toEqual(table.map(([role]) => role).sort());
    for (const [role, codes] of table) {
      expect([...(ROLE_PERMISSION_GRANTS[role] ?? [])].sort()).toEqual([...codes].sort());
    }
  });

  it('every seeded permission code survives and is granted to someone', () => {
    expect(PERMISSION_DEFINITIONS.map((definition) => definition.code).sort()).toEqual(ALL_CODES);
    const granted = new Set(table.flatMap(([, codes]) => codes));
    expect([...granted].sort()).toEqual(ALL_CODES);
  });

  for (const [role, grantedCodes] of table) {
    it(`role ${role}: effective permissions are exactly the legacy set`, async () => {
      const stack = await makeStack();
      await stack.seedUser(`u-${role}`, [role]);
      const access = await stack.service.effectiveFor(`u-${role}`, {
        kind: 'tenant',
        tenantId: TENANT
      });
      expect(access.roles).toEqual([role]);
      expect(access.permissions).toEqual(minus(grantedCodes, RETIRED_CODES));
    });

    it(`role ${role}: every permission outside the legacy set is denied`, async () => {
      const stack = await makeStack();
      await stack.seedUser(`u-${role}`, [role]);
      for (const code of minus(ALL_CODES, RETIRED_CODES)) {
        const decision = await stack.service.authorize({
          subjectId: `u-${role}`,
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: code
        });
        if (grantedCodes.includes(code)) {
          expect(decision, `${role} should hold ${code}`).toEqual({
            allowed: true,
            reason: 'allow'
          });
        } else {
          expect(decision, `${role} must not hold ${code}`).toEqual({
            allowed: false,
            reason: 'not_granted'
          });
        }
      }
    });
  }

  it('the three catalog administrators differ exactly as 0082 requires', async () => {
    const stack = await makeStack();
    await stack.seedUser('u-system', ['system_admin']);
    await stack.seedUser('u-tenant', ['tenant_admin']);
    await stack.seedUser('u-model', ['model_admin']);
    const decisions = await Promise.all(
      (['u-system', 'u-tenant', 'u-model'] as const).map((subjectId) =>
        stack.service.authorize({
          subjectId,
          scope: { kind: 'tenant', tenantId: TENANT },
          permission: 'platform.catalog.manage'
        })
      )
    );
    // 0082: shared-catalog mutation is system_admin-only. tenant_admin and
    // model_admin never receive it, despite both being "catalog admins".
    expect(decisions.map((decision) => decision.allowed)).toEqual([true, false, false]);
  });

  it('system_admin holds workflow.author since 0052 (0238 member-only corrected, widening)', async () => {
    const stack = await makeStack();
    await stack.seedUser('u-system', ['system_admin']);
    await stack.seedUser('u-member', ['member']);
    for (const subjectId of ['u-system', 'u-member']) {
      const decision = await stack.service.authorize({
        subjectId,
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'workflow.author'
      });
      expect(decision.allowed).toBe(true);
    }
  });

  it('union of roles unions their grants (legacy multi-role users)', async () => {
    const stack = await makeStack();
    await stack.seedUser('u-both', ['usage_admin', 'model_admin']);
    const access = await stack.service.effectiveFor('u-both', {
      kind: 'tenant',
      tenantId: TENANT
    });
    expect(access.roles).toEqual(['model_admin', 'usage_admin']);
    expect(access.permissions).toEqual([
      'model.grant',
      'model.manage',
      'quota.manage',
      'usage.view_all',
      'usage.view_self',
      'workflow.author',
      'workspace.access',
      'workspace.content.manage'
    ]);
  });
});

describe('role classification and assignment rules (legacy domain)', () => {
  it('classifies the four platform roles and six tenant roles', () => {
    expect(roleScope('system_admin')).toBe('platform');
    expect(roleScope('license_admin')).toBe('platform');
    expect(roleScope('platform_operator')).toBe('platform');
    expect(roleScope('platform_auditor')).toBe('platform');
    for (const role of [
      'tenant_admin',
      'api_admin',
      'model_admin',
      'usage_admin',
      'team_owner',
      'member'
    ]) {
      expect(roleScope(role)).toBe('tenant');
    }
    expect(roleScope('nope')).toBeNull();
  });

  it("canonicalizes the legacy 'employee' alias onto member", () => {
    expect(canonicalRoleCode('employee')).toBe('member');
    expect(canonicalRoleCode('member')).toBe('member');
    expect(canonicalRoleCode('system_admin')).toBe('system_admin');
    expect(canonicalRoleList(['employee', 'member', 'tenant_admin'])).toEqual([
      'member',
      'tenant_admin'
    ]);
  });

  it('system_admin may assign any non-empty known set', () => {
    expect(validateRoleAssignment(['system_admin'], ['member'])).toBe(true);
    expect(validateRoleAssignment(['system_admin'], ['system_admin', 'tenant_admin'])).toBe(true);
    expect(validateRoleAssignment(['system_admin'], [])).toBe(false);
    // The employee alias is a known code for validation purposes.
    expect(validateRoleAssignment(['system_admin'], ['employee', 'member'])).toBe(true);
    expect(validateRoleAssignment(['system_admin'], ['wizard'])).toBe(false);
  });

  it('tenant_admin may only assign tenant-scoped roles, never platform ones', () => {
    expect(validateRoleAssignment(['tenant_admin'], ['member', 'team_owner'])).toBe(true);
    expect(validateRoleAssignment(['tenant_admin'], ['model_admin'])).toBe(true);
    expect(canAssignRoles(['tenant_admin'], ['employee'])).toBe(true);
    expect(validateRoleAssignment(['tenant_admin'], ['system_admin'])).toBe(false);
    expect(validateRoleAssignment(['tenant_admin'], ['platform_auditor'])).toBe(false);
    expect(validateRoleAssignment(['tenant_admin'], [])).toBe(false);
  });

  it('every other role assigns nothing', () => {
    for (const role of [
      'api_admin',
      'model_admin',
      'usage_admin',
      'team_owner',
      'member',
      'license_admin',
      'platform_operator',
      'platform_auditor'
    ]) {
      expect(validateRoleAssignment([role], ['member']), role).toBe(false);
    }
  });
});

describe('role replacement governance (legacy AssignRoles port)', () => {
  it('freezes the exact role command before waiting for the original transaction', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    const command = {
      actor: actorOf('admin'),
      tenantId: TENANT,
      userId: 'alice',
      roles: ['model_admin']
    };
    const pending = stack.service.replaceUserRoles(command);
    command.roles[0] = 'api_admin';
    await pending;
    expect((await stack.directory.effectiveAccess(TENANT, 'alice')).roles).toEqual(['model_admin']);
    expect((await stack.auditEntries())[0]?.payload.roles).toEqual(['model_admin']);
  });

  it('refuses role grants when the independent account is no longer active', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    await revokeAccount(stack, 'admin');
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['model_admin']
      })
    ).rejects.toMatchObject({ code: 'subject_inactive' });
    expect((await stack.directory.effectiveAccess(TENANT, 'alice')).roles).toEqual(['member']);
    expect(await stack.auditEntries()).toHaveLength(0);
  });

  it('rolls back the original grant and audit when account authority is lost during audit persistence', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    const service = new IdentityAuthorizationService({
      users: stack.users,
      directory: stack.directory,
      transactor: stack.transactor,
      audit: {
        record: async (entry, tx) => {
          await stack.audit.record(entry, tx);
          await revokeAccount(stack, 'admin', tx);
        }
      }
    });
    await expect(
      service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['model_admin']
      })
    ).rejects.toMatchObject({ code: 'subject_inactive' });
    expect((await stack.directory.effectiveAccess(TENANT, 'alice')).roles).toEqual(['member']);
    expect(await stack.auditEntries()).toHaveLength(0);
  });

  it('replaces bindings and projection in one step with a persistent audit record', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    await stack.service.replaceUserRoles({
      actor: actorOf('admin'),
      tenantId: TENANT,
      userId: 'alice',
      roles: ['api_admin', 'member']
    });
    // Bindings changed...
    const access = await stack.service.effectiveFor('alice', {
      kind: 'tenant',
      tenantId: TENANT
    });
    expect(access.roles).toEqual(['api_admin', 'member']);
    // ...and the UserRecord.roles compatibility projection changed too.
    const record = await stack.users.getUser('alice');
    expect(record?.roles).toEqual(['api_admin', 'member']);
    // Same-transaction audit with the legacy action and payload shape.
    expect(await stack.auditEntries()).toEqual([
      {
        id: expect.any(String),
        tenantId: TENANT,
        actorUserId: 'admin',
        actorKind: 'user',
        actorSubjectId: null,
        action: 'identity.roles.replace',
        resourceType: 'user',
        resourceId: 'alice',
        payload: {
          roles: ['api_admin', 'member'],
          // The actor's own authority is recorded with its seeded binding,
          // which no governance record proves.
          governance: {
            schemaVersion: 1,
            policyVersion: 'identity-role-governance-v1',
            actorRoles: ['tenant_admin'],
            requiredPermission: null,
            authority: expect.objectContaining({
              bindings: [
                {
                  kind: 'direct',
                  roleId: await stack.roleId('tenant_admin'),
                  roleCode: 'tenant_admin',
                  status: 'incomplete',
                  basis: []
                }
              ]
            })
          },
          resolvedRoles: [
            { id: await stack.roleId('api_admin'), code: 'api_admin', scope: 'tenant' },
            { id: await stack.roleId('member'), code: 'member', scope: 'tenant' }
          ]
        },
        at: FIXED_NOW.toISOString()
      }
    ]);
  });

  it('revocation is real: stripping a role removes its grants on the next read', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('bob', ['model_admin']);
    const before = await stack.service.authorize({
      subjectId: 'bob',
      scope: { kind: 'tenant', tenantId: TENANT },
      permission: 'model.manage'
    });
    expect(before.allowed).toBe(true);
    await stack.service.replaceUserRoles({
      actor: actorOf('admin'),
      tenantId: TENANT,
      userId: 'bob',
      roles: ['member']
    });
    const after = await stack.service.authorize({
      subjectId: 'bob',
      scope: { kind: 'tenant', tenantId: TENANT },
      permission: 'model.manage'
    });
    expect(after).toEqual({ allowed: false, reason: 'not_granted' });
    expect((await stack.users.getUser('bob'))?.roles).toEqual(['member']);
  });

  it('rejects escalation, empty sets, self-assignment and cross-tenant administration', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('matt', ['member']);
    await stack.seedUser('b-user', ['member'], 'tenant-b');
    const expectForbidden = async (promise: Promise<unknown>) => {
      await expect(promise).rejects.toMatchObject({
        name: 'RoleAdministrationError',
        kind: 'forbidden'
      });
    };
    // tenant_admin cannot hand out platform roles.
    await expectForbidden(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'matt',
        roles: ['system_admin']
      })
    );
    // Empty sets are rejected like the legacy ErrRoleEscalation.
    await expectForbidden(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'matt',
        roles: []
      })
    );
    // Nobody may assign their own roles.
    await expectForbidden(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'admin',
        roles: ['member']
      })
    );
    // Cross-tenant administration is rejected before any lookup.
    await expectForbidden(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: 'tenant-b',
        userId: 'b-user',
        roles: ['member']
      })
    );
    // member cannot administer anyone.
    await expectForbidden(
      stack.service.replaceUserRoles({
        actor: actorOf('matt'),
        tenantId: TENANT,
        userId: 'admin',
        roles: ['member']
      })
    );
    // Nothing changed for any target and nothing was audited.
    expect((await stack.users.getUser('matt'))?.roles).toEqual(['member']);
    expect((await stack.users.getUser('admin'))?.roles).toEqual(['tenant_admin']);
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('system_admin assigns platform roles within its own tenant', async () => {
    const stack = await makeStack();
    await stack.seedUser('root', ['system_admin']);
    await stack.seedUser('nina', ['member']);
    await stack.service.replaceUserRoles({
      actor: actorOf('root'),
      tenantId: TENANT,
      userId: 'nina',
      roles: ['platform_auditor']
    });
    const access = await stack.service.effectiveFor('nina', {
      kind: 'tenant',
      tenantId: TENANT
    });
    expect(access.roles).toEqual(['platform_auditor']);
    expect(access.permissions).toEqual(['audit.view', 'platform.audit.view']);
  });

  it('unknown targets and unknown codes keep the legacy error kinds', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    await stack.seedUser('b-user', ['member'], 'tenant-b');
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'ghost',
        roles: ['member']
      })
    ).rejects.toMatchObject({ kind: 'not_found', code: 'user_not_found' });
    // Cross-tenant target: not visible inside the actor's tenant.
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'b-user',
        roles: ['member']
      })
    ).rejects.toMatchObject({ kind: 'not_found', code: 'user_not_found' });
    // The strict path does not canonicalize: 'employee' passes validation
    // (the alias classifies as tenant-scoped) but fails the catalog lookup
    // exactly like the legacy GetByCodes length check.
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['employee']
      })
    ).rejects.toMatchObject({ kind: 'invalid', code: 'invalid_roles' });
    // Unknown codes fail validation FIRST (legacy order: ValidateRoleAssignment
    // before GetByCodes), so 'wizard' is forbidden, not invalid_roles.
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['member', 'wizard']
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'role_escalation' });
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['member']);
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('an audit failure rolls the replacement back completely', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    const failingAudit: IdentityAuditWriter = {
      record: async () => {
        throw new Error('audit sink down');
      }
    };
    const strictService = new IdentityAuthorizationService({
      users: stack.users,
      directory: stack.directory,
      transactor: stack.transactor,
      audit: failingAudit,
      now: () => FIXED_NOW
    });
    await expect(
      strictService.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['api_admin']
      })
    ).rejects.toThrow('audit sink down');
    // Neither the bindings nor the projection moved, and no audit landed.
    const access = await stack.directory.effectiveAccess(TENANT, 'alice');
    expect(access.roles).toEqual(['member']);
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['member']);
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('concurrent replacements stay atomic: the final state is exactly one request', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    await Promise.all([
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['api_admin']
      }),
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['model_admin']
      })
    ]);
    const record = await stack.users.getUser('alice');
    // One transaction's full set won — never a blend of both.
    expect(record?.roles).toHaveLength(1);
    expect(['api_admin', 'model_admin']).toContain(record?.roles[0]);
    const access = await stack.directory.effectiveAccess(TENANT, 'alice');
    expect(access.roles).toEqual(record?.roles);
    // Each committed replacement carries its own audit record.
    expect(await stack.auditEntries()).toHaveLength(2);
    const auditedSets = (await stack.auditEntries()).map(
      (entry) => (entry.payload as { roles: string[] }).roles
    );
    expect(auditedSets).toContainEqual(['api_admin']);
    expect(auditedSets).toContainEqual(['model_admin']);
  });

  it('role.read gates catalog reads and per-user effective reads', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('matt', ['member']);
    const roles = await stack.service.listRoleCatalog(actorOf('admin'));
    expect(roles.map((role) => role.code)).toContain('member');
    // D3 presentation layering (2026-09-22): the catalog VIEW for tenant
    // actors hides the 12 infrastructure codes (sandbox.* / agent.runtime.* /
    // platform.*); judgment is unchanged — the admin still HOLDS them.
    expect(await stack.service.listPermissionCatalog(actorOf('admin'))).toHaveLength(32);
    // Legacy RoleCatalogService.Effective requires role.read — a code that is
    // NOT part of the final DB matrix, so no role earns it: like the legacy
    // runtime, effectiveForUser denies even tenant_admin.
    await expect(stack.service.effectiveForUser(actorOf('admin'), 'matt')).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'forbidden'
    });
    // 0052: member now holds workspace.access, which opens the catalog read
    // (the legacy RoleCatalog gate); role.read is still unearnable, so
    // effectiveForUser keeps denying.
    expect(await stack.service.listRoleCatalog(actorOf('matt'))).toHaveLength(10);
    await expect(stack.service.effectiveForUser(actorOf('matt'), 'admin')).rejects.toMatchObject({
      kind: 'forbidden'
    });
  });

  it('workspace.access also opens the catalog (legacy RoleCatalog gate)', async () => {
    const stack = await makeStack();
    await stack.seedUser('dana', ['team_owner']);
    const roles = await stack.service.listRoleCatalog(actorOf('dana'));
    expect(roles).toHaveLength(10);
  });
});

describe('tenant custom roles (legacy 0279 templates)', () => {
  it('merges an active tenant-scope template onto direct bindings', async () => {
    const stack = await makeStack();
    await stack.seedUser('dana', ['member']);
    await stack.transactor.within((tx) =>
      stack.directory.defineTenantRole(
        {
          id: 'tr-model',
          tenantId: TENANT,
          name: 'Model Power',
          permissionTemplate: 'model_admin',
          status: 'active'
        },
        tx
      )
    );
    await stack.transactor.within((tx) =>
      stack.directory.assignTenantRole(
        {
          tenantId: TENANT,
          userId: 'dana',
          roleId: 'tr-model',
          scope: 'tenant',
          status: 'active'
        },
        tx
      )
    );
    const access = await stack.service.effectiveFor('dana', {
      kind: 'tenant',
      tenantId: TENANT
    });
    expect(access.roles).toEqual(['member', 'model_admin']);
    expect(access.permissions).toEqual([
      'model.grant',
      'model.manage',
      'usage.view_all',
      'usage.view_self',
      'workflow.author',
      'workspace.access',
      'workspace.content.manage'
    ]);
    // The template really authorizes through the mapped grants.
    const decision = await stack.service.authorize({
      subjectId: 'dana',
      scope: { kind: 'tenant', tenantId: TENANT },
      permission: 'model.manage'
    });
    expect(decision).toEqual({ allowed: true, reason: 'allow' });
  });

  it("template 'none' grants nothing", async () => {
    const stack = await makeStack();
    await stack.seedUser('evan', ['member']);
    await stack.transactor.within((tx) =>
      stack.directory.defineTenantRole(
        {
          id: 'tr-none',
          tenantId: TENANT,
          name: 'No Power',
          permissionTemplate: 'none',
          status: 'active'
        },
        tx
      )
    );
    await stack.transactor.within((tx) =>
      stack.directory.assignTenantRole(
        {
          tenantId: TENANT,
          userId: 'evan',
          roleId: 'tr-none',
          scope: 'tenant',
          status: 'active'
        },
        tx
      )
    );
    const access = await stack.service.effectiveFor('evan', {
      kind: 'tenant',
      tenantId: TENANT
    });
    expect(access.roles).toEqual(['member']);
    expect(access.permissions).toEqual(['usage.view_self', 'workflow.author', 'workspace.access']);
  });

  it('deactivating the role, the assignment, or narrowing the scope revokes the merge', async () => {
    const stack = await makeStack();
    await stack.seedUser('fred', ['member']);
    const define = (status: 'active' | 'inactive') =>
      stack.transactor.within((tx) =>
        stack.directory.defineTenantRole(
          {
            id: 'tr-api',
            tenantId: TENANT,
            name: 'API Power',
            permissionTemplate: 'api_admin',
            status
          },
          tx
        )
      );
    const assign = (status: 'active' | 'inactive', scope: 'tenant' | 'team' = 'tenant') =>
      stack.transactor.within((tx) =>
        stack.directory.assignTenantRole(
          {
            tenantId: TENANT,
            userId: 'fred',
            roleId: 'tr-api',
            scope,
            status
          },
          tx
        )
      );
    await define('active');
    await assign('active');
    expect((await stack.directory.effectiveAccess(TENANT, 'fred')).roles).toEqual([
      'api_admin',
      'member'
    ]);
    // Assignment disabled → revoked.
    await assign('inactive');
    expect((await stack.directory.effectiveAccess(TENANT, 'fred')).roles).toEqual(['member']);
    // Role deactivated → revoked even with an active assignment.
    await assign('active');
    await define('inactive');
    expect((await stack.directory.effectiveAccess(TENANT, 'fred')).roles).toEqual(['member']);
    // Team-scope assignments never merge into tenant permissions.
    await define('active');
    await assign('active', 'team');
    expect((await stack.directory.effectiveAccess(TENANT, 'fred')).roles).toEqual(['member']);
  });

  it('custom roles are tenant-isolated: another tenant sees nothing', async () => {
    const stack = await makeStack();
    await stack.seedUser('dana', ['member']);
    await stack.transactor.within((tx) =>
      stack.directory.defineTenantRole(
        {
          id: 'tr-tenant-a',
          tenantId: TENANT,
          name: 'Tenant A Power',
          permissionTemplate: 'usage_admin',
          status: 'active'
        },
        tx
      )
    );
    await stack.transactor.within((tx) =>
      stack.directory.assignTenantRole(
        {
          tenantId: TENANT,
          userId: 'dana',
          roleId: 'tr-tenant-a',
          scope: 'tenant',
          status: 'active'
        },
        tx
      )
    );
    // The same user resolved under tenant-b gets no template merge, and no
    // binding at all: direct bindings are read through the user's own tenant.
    expect((await stack.directory.effectiveAccess('tenant-b', 'dana')).roles).toEqual([]);
  });
});

describe('tenant status gates the whole directory', () => {
  it('a suspended tenant denies every permission for every member', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.defineTenant(TENANT, { status: 'suspended' });
    const decision = await stack.service.authorize({
      subjectId: 'admin',
      scope: { kind: 'tenant', tenantId: TENANT },
      permission: 'workspace.access'
    });
    expect(decision).toEqual({ allowed: false, reason: 'tenant_suspended' });
    // Platform-scope checks also see the suspension (tenant-bound subjects).
    const platformDecision = await stack.service.authorize({
      subjectId: 'admin',
      scope: { kind: 'platform' },
      permission: 'tenant.manage'
    });
    expect(platformDecision).toEqual({ allowed: false, reason: 'tenant_suspended' });
  });

  it('a tenant without a registered status row is unknown, never assumed active', async () => {
    const stack = await makeStack();
    await stack.seedUser('orphan', ['system_admin'], 'tenant-z', false);
    const decision = await stack.service.authorize({
      subjectId: 'orphan',
      scope: { kind: 'tenant', tenantId: 'tenant-z' },
      permission: 'tenant.manage'
    });
    expect(decision).toEqual({ allowed: false, reason: 'unknown_tenant' });
  });
});

describe('directory transaction semantics', () => {
  it('commits work on success and discards it on failure', async () => {
    const stack = await makeStack();
    await stack.seedUser('alice', ['member']);
    const apiAdmin = await stack.roleId('api_admin');
    const member = await stack.roleId('member');
    await stack.transactor.within(async (tx: DirectoryTx) => {
      await stack.directory.replaceUserRoles({
        tenantId: TENANT,
        userId: 'alice',
        roleIds: [apiAdmin],
        tx
      });
    });
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['api_admin']);
    await expect(
      stack.transactor.within(async (tx) => {
        await stack.directory.replaceUserRoles({
          tenantId: TENANT,
          userId: 'alice',
          roleIds: [member],
          tx
        });
        throw new Error('mid-transaction failure');
      })
    ).rejects.toThrow('mid-transaction failure');
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['api_admin']);
    expect(await stack.roleCodes('alice')).toEqual(['api_admin']);
  });

  it('the repository empty-set guard: clearing requires existing bindings', async () => {
    const stack = await makeStack();
    await stack.seedUser('alice', ['member']);
    await stack.seedUser('newbie', []);
    // Clearing existing bindings is a real change.
    await stack.transactor.within((tx) =>
      stack.directory.replaceUserRoles({ tenantId: TENANT, userId: 'alice', roleIds: [], tx })
    );
    expect((await stack.users.getUser('alice'))?.roles).toEqual([]);
    // An empty set on a user who never had bindings is the legacy no-op
    // guard's not-found.
    await expect(
      stack.transactor.within((tx) =>
        stack.directory.replaceUserRoles({ tenantId: TENANT, userId: 'newbie', roleIds: [], tx })
      )
    ).rejects.toThrow('User not found');
  });

  it('the repository rejects unknown role ids and foreign-tenant users', async () => {
    const stack = await makeStack();
    await stack.seedUser('alice', ['member']);
    await expect(
      stack.transactor.within((tx) =>
        stack.directory.replaceUserRoles({
          tenantId: TENANT,
          userId: 'alice',
          roleIds: ['wizard'],
          tx
        })
      )
    ).rejects.toThrow('Unknown role id');
    const member = await stack.roleId('member');
    await expect(
      stack.transactor.within((tx) =>
        stack.directory.replaceUserRoles({
          tenantId: 'tenant-b',
          userId: 'alice',
          roleIds: [member],
          tx
        })
      )
    ).rejects.toThrow('Unknown role id or user');
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['member']);
    expect(await stack.roleCodes('alice')).toEqual(['member']);
  });
});

describe('review round R1: governance authority boundaries at the write edge', () => {
  it('a suspended actor cannot replace roles and nothing is audited (probe 1)', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('matt', ['member']);
    await stack.users.setUserStatus('admin', 'suspended', FIXED_NOW.toISOString());
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'matt',
        roles: ['model_admin']
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'subject_inactive' });
    expect((await stack.users.getUser('matt'))?.roles).toEqual(['member']);
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('an archived actor is likewise inactive', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('matt', ['member']);
    await stack.users.setUserStatus('admin', 'archived', FIXED_NOW.toISOString());
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'matt',
        roles: ['member']
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'subject_inactive' });
  });

  it('a suspended tenant blocks role replacement entirely (probe 4)', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    await stack.defineTenant(TENANT, { status: 'suspended' });
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['api_admin']
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'tenant_suspended' });
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['member']);
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('an actor whose tenant has no status row is rejected, never assumed active', async () => {
    const stack = await makeStack();
    await stack.defineTenant(TENANT, { status: 'active' });
    await stack.seedUser('orphan-admin', ['tenant_admin'], 'tenant-x', false);
    await stack.seedUser('target', ['member'], 'tenant-x', false);
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('orphan-admin', 'tenant-x'),
        tenantId: 'tenant-x',
        userId: 'target',
        roles: ['member']
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'unknown_tenant' });
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('an actor claiming a tenant it is not anchored to is rejected', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('b-user', ['member'], 'tenant-b');
    await stack.defineTenant('tenant-b', { status: 'active' });
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('admin', 'tenant-b'),
        tenantId: 'tenant-b',
        userId: 'b-user',
        roles: ['member']
      })
    ).rejects.toMatchObject({ kind: 'forbidden', code: 'scope_mismatch' });
    expect((await stack.users.getUser('b-user'))?.roles).toEqual(['member']);
  });

  it('a vanished actor id is unauthenticated, never a silent pass', async () => {
    const stack = await makeStack();
    await stack.seedUser('alice', ['member']);
    await expect(
      stack.service.replaceUserRoles({
        actor: actorOf('ghost'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['member']
      })
    ).rejects.toMatchObject({ kind: 'unauthenticated', code: 'unauthenticated' });
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('tenant-role permissions never answer platform-scope queries (probe 3)', async () => {
    const stack = await makeStack();
    await stack.seedUser('mig', ['model_admin']);
    expect(
      await stack.service.authorize({
        subjectId: 'mig',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
    expect(
      await stack.service.authorize({
        subjectId: 'mig',
        scope: { kind: 'platform' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'scope_mismatch' });
  });
});

describe('review round R2: tenant templates cannot smuggle platform authority', () => {
  it('defining a tenant role with a platform or unknown template is rejected', async () => {
    const stack = await makeStack();
    await stack.seedUser('dana', ['member']);
    for (const template of [
      'system_admin',
      'platform_operator',
      'license_admin',
      'platform_auditor',
      'wizard',
      ''
    ]) {
      await expect(
        stack.transactor.within((tx) =>
          stack.directory.defineTenantRole(
            {
              id: 'tr-bad',
              tenantId: TENANT,
              name: 'Bad Power',
              permissionTemplate: template,
              status: 'active'
            },
            tx
          )
        )
      ).rejects.toThrow(/template/);
    }
    expect((await stack.directory.effectiveAccess(TENANT, 'dana')).roles).toEqual(['member']);
  });

  it('even the widest tenant template never reaches platform-only permissions', async () => {
    const stack = await makeStack();
    await stack.seedUser('nina', ['member']);
    await stack.transactor.within((tx) =>
      stack.directory.defineTenantRole(
        {
          id: 'tr-max',
          tenantId: TENANT,
          name: 'Max Power',
          permissionTemplate: 'tenant_admin',
          status: 'active'
        },
        tx
      )
    );
    await stack.transactor.within((tx) =>
      stack.directory.assignTenantRole(
        { tenantId: TENANT, userId: 'nina', roleId: 'tr-max', scope: 'tenant', status: 'active' },
        tx
      )
    );
    const access = await stack.service.effectiveFor('nina', { kind: 'tenant', tenantId: TENANT });
    expect(access.roles).toEqual(['member', 'tenant_admin']);
    for (const code of ['platform.catalog.manage', 'tenant.manage', 'platform.audit.view']) {
      const decision = await stack.service.authorize({
        subjectId: 'nina',
        scope: { kind: 'tenant', tenantId: TENANT },
        permission: code
      });
      expect(decision).toEqual({ allowed: false, reason: 'not_granted' });
    }
  });
});

describe('review round R6: transaction and concurrency guarantees', () => {
  it('a closure that fails at COMMIT time rolls the whole transaction back', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    await stack.db.query('PRAGMA foreign_keys=ON');
    const commitTimeFailure: IdentityAuditWriter = {
      record: async (entry, tx) => {
        // The write succeeds; its deferred foreign key fails only at COMMIT.
        const storage = directoryStorage(tx, 'test');
        await storage.query('PRAGMA defer_foreign_keys=ON');
        await storage.query('INSERT INTO identity_user_roles (user_id, role_id) VALUES (?, ?)', [
          'admin',
          'no-such-role'
        ]);
      }
    };
    const strictService = new IdentityAuthorizationService({
      users: stack.users,
      directory: stack.directory,
      transactor: stack.transactor,
      audit: commitTimeFailure,
      now: () => FIXED_NOW
    });
    await expect(
      strictService.replaceUserRoles({
        actor: actorOf('admin'),
        tenantId: TENANT,
        userId: 'alice',
        roles: ['api_admin']
      })
    ).rejects.toThrow(/FOREIGN KEY/);
    // The staged role replacement was UNDONE — no half-committed state.
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['member']);
    expect((await stack.directory.effectiveAccess(TENANT, 'alice')).roles).toEqual(['member']);
    expect(await stack.auditEntries()).toEqual([]);
  });

  it('within() transactions are serialized: one never runs inside another', async () => {
    const stack = await makeStack();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = stack.transactor.within(async () => {
      order.push('first-start');
      await gate;
      order.push('first-end');
    });
    const second = stack.transactor.within(async () => {
      order.push('second-start');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The queued transaction has not started while the first is open.
    expect(order).toEqual(['first-start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-start', 'first-end', 'second-start']);
  });

  it('a concurrent revocation queues behind in-flight governance instead of interleaving', async () => {
    const stack = await makeStack();
    await stack.seedUser('admin', ['tenant_admin']);
    await stack.seedUser('alice', ['member']);
    let releaseAudit!: () => void;
    const auditGate = new Promise<void>((resolve) => {
      releaseAudit = resolve;
    });
    const member = await stack.roleId('member');
    const gatedAudit: IdentityAuditWriter = {
      record: async (entry, tx) => {
        await auditGate;
        await stack.audit.record(entry, tx);
      }
    };
    const gatedService = new IdentityAuthorizationService({
      users: stack.users,
      directory: stack.directory,
      transactor: stack.transactor,
      audit: gatedAudit,
      now: () => FIXED_NOW
    });
    // Governance is in flight (inside its transaction, parked in the audit
    // writer) while a direct revocation of the ACTOR queues behind it.
    const governance = gatedService.replaceUserRoles({
      actor: actorOf('admin'),
      tenantId: TENANT,
      userId: 'alice',
      roles: ['api_admin']
    });
    const revocation = stack.transactor.within((tx) =>
      stack.directory.replaceUserRoles({
        tenantId: TENANT,
        userId: 'admin',
        roleIds: [member],
        tx
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseAudit();
    await governance;
    await revocation;
    // The governance transaction completed as one unit, THEN the revocation.
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['api_admin']);
    expect((await stack.users.getUser('admin'))?.roles).toEqual(['member']);
    expect(await stack.auditEntries()).toHaveLength(1);
  });

  it('mutations and audit writes reject foreign transaction handles', async () => {
    const stack = await makeStack();
    await stack.seedUser('alice', ['member']);
    const foreign = { directoryTx: 'identity-directory-tx' } as unknown as DirectoryTx;
    await expect(
      stack.directory.replaceUserRoles({
        tenantId: TENANT,
        userId: 'alice',
        roleIds: [await stack.roleId('member')],
        tx: foreign
      })
    ).rejects.toThrow(/handle/);
    await expect(
      stack.audit.record(
        {
          tenantId: TENANT,
          actorUserId: 'admin',
          action: 'identity.roles.replace',
          resourceType: 'user',
          resourceId: 'alice',
          payload: { roles: ['member'] },
          at: FIXED_NOW.toISOString()
        },
        foreign
      )
    ).rejects.toThrow(/handle/);
    expect((await stack.users.getUser('alice'))?.roles).toEqual(['member']);
    expect(await stack.auditEntries()).toEqual([]);
  });
});

describe('assignTenantRole target tenant and self-assignment guards', () => {
  function makeExpertStack() {
    const users = new InMemoryIdentityStore();
    const directory = new InMemoryRoleDirectoryStore(users, () => FIXED_NOW);
    const transactor = new MemoryIdentityTransactor();
    const audit = new InMemoryIdentityAuditLog();
    const service = new IdentityAuthorizationService({
      users,
      directory,
      transactor,
      audit,
      customRolesEnabled: true,
      now: () => FIXED_NOW
    });
    return {
      users,
      directory,
      transactor,
      audit,
      service,
      async seedUser(id: string, roles: readonly string[], tenantId = TENANT) {
        directory.defineTenantStatus(tenantId, 'active');
        await users.createUser({
          id,
          tenantId,
          email: `${id}@example.com`,
          displayName: id,
          roles: [...roles],
          passwordHash: 'test-hash'
        });
        return id;
      }
    };
  }

  it('rejects assigning a tenant custom role to a user from another tenant or an unknown user', async () => {
    const stack = makeExpertStack();
    await stack.seedUser('admin-a', ['tenant_admin'], 'tenant-a');
    await stack.seedUser('member-b', ['member'], 'tenant-b');
    const actor = actorOf('admin-a', 'tenant-a');

    await stack.service.defineTenantRole({
      actor,
      id: 'role-a-api',
      code: 'api_specialist',
      name: 'API Specialist',
      permissionTemplate: 'api_admin'
    });
    const auditBefore = stack.audit.entries.length;

    await expect(
      stack.service.assignTenantRole({
        actor,
        userId: 'member-b',
        roleId: 'role-a-api',
        scope: 'tenant'
      })
    ).rejects.toMatchObject({
      name: RoleAdministrationError.name,
      kind: 'not_found',
      code: 'user_not_found'
    });

    await expect(
      stack.service.assignTenantRole({
        actor,
        userId: 'no-such-user',
        roleId: 'role-a-api',
        scope: 'tenant'
      })
    ).rejects.toMatchObject({
      name: RoleAdministrationError.name,
      kind: 'not_found',
      code: 'user_not_found'
    });

    const foreignAccess = await stack.directory.effectiveAccess('tenant-a', 'member-b');
    expect(foreignAccess.roles).not.toContain('api_admin');
    expect(foreignAccess.permissions).not.toContain('api.manage');
    expect(stack.audit.entries).toHaveLength(auditBefore);
  });

  it('rejects self-assignment of a tenant custom role while allowing distinct same-tenant targets', async () => {
    const stack = makeExpertStack();
    await stack.seedUser('admin-a', ['tenant_admin'], 'tenant-a');
    await stack.seedUser('member-a', ['member'], 'tenant-a');
    const actor = actorOf('admin-a', 'tenant-a');

    await stack.service.defineTenantRole({
      actor,
      id: 'role-a-api',
      code: 'api_specialist',
      name: 'API Specialist',
      permissionTemplate: 'api_admin'
    });
    const auditBefore = stack.audit.entries.length;

    await expect(
      stack.service.assignTenantRole({
        actor,
        userId: 'admin-a',
        roleId: 'role-a-api',
        scope: 'tenant'
      })
    ).rejects.toMatchObject({
      name: RoleAdministrationError.name,
      kind: 'forbidden',
      code: 'forbidden'
    });
    expect(stack.audit.entries).toHaveLength(auditBefore);

    await stack.service.assignTenantRole({
      actor,
      userId: 'member-a',
      roleId: 'role-a-api',
      scope: 'tenant'
    });
    const access = await stack.directory.effectiveAccess('tenant-a', 'member-a');
    expect(access.roles).toContain('api_admin');
    expect(access.permissions).toContain('api.manage');
    expect(stack.audit.entries).toHaveLength(auditBefore + 1);
  });
});
