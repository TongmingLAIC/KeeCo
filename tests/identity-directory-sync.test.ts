import { afterEach, describe, expect, it } from 'vitest';
import { IdentityAuthorizationService, type AuthorizationScope } from '@keeco/identity';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

/**
 * Provisioning ↔ directory sync: createUser — the legacy provisioning path —
 * maintains the directory facts the authorization plane reads in the same
 * transaction: the tenant-anchor upsert and the binding insert.
 *
 * Direction contract under test: bindings are the authority, the
 * identity_users.roles projection is derived from them, and nothing a
 * provisioning path writes can resurrect a role the directory revoked.
 */

const FIXED_NOW = new Date('2026-09-20T00:00:00Z');
const TENANT = 'tenant-sync';

interface Stack {
  service: IdentityAuthorizationService;
  identity: IdentityDirectory;
  directory: IdentityDirectory['directory'];
  users: IdentityDirectory['users'];
}

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  for (const identity of opened.splice(0)) await identity.close();
});

/** The directory reads users through the same database the service creates them in. */
async function makeStack(): Promise<Stack> {
  const identity = await openIdentityDirectory({ now: () => FIXED_NOW });
  opened.push(identity);
  const service = new IdentityAuthorizationService({
    users: identity.users,
    directory: identity.directory,
    transactor: identity.transactor,
    audit: identity.audit,
    now: () => FIXED_NOW
  });
  return { service, identity, directory: identity.directory, users: identity.users };
}

async function createUser(
  stack: Stack,
  id: string,
  roles: readonly string[],
  tenantId = TENANT
): Promise<void> {
  await stack.users.createUser({
    id,
    tenantId,
    email: `${id}@example.com`,
    displayName: id,
    roles: [...roles],
    passwordHash: 'test-hash'
  });
}

const tenantScope = (tenantId = TENANT): AuthorizationScope => ({ kind: 'tenant', tenantId });

describe('directory provisioning sync', () => {
  it('createUser(tenant_admin) authorizes on the first call — no manual tenant registration', async () => {
    const stack = await makeStack();
    await createUser(stack, 'admin', ['tenant_admin']);
    expect(await stack.directory.getTenantStatus(TENANT)).toBe('active');
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'model.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
  });

  it('createUser(member) is denied not_granted — the tenant is known, the grant is absent', async () => {
    const stack = await makeStack();
    await createUser(stack, 'member', ['member']);
    expect(
      await stack.service.authorize({
        subjectId: 'member',
        scope: tenantScope(),
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'not_granted' });
  });

  it('the projection equals the bindings and rewriting it is a no-op', async () => {
    const stack = await makeStack();
    await createUser(stack, 'admin', ['tenant_admin', 'member']);
    const access = await stack.directory.effectiveAccess(TENANT, 'admin');
    expect(access.roles).toEqual(['member', 'tenant_admin']);
    // The projection is the binding set verbatim.
    expect(await stack.identity.roleCodes('admin')).toEqual(['member', 'tenant_admin']);
    expect([...((await stack.users.getUser('admin'))?.roles ?? [])].sort()).toEqual([
      'member',
      'tenant_admin'
    ]);
  });

  it('a tenant suspended before the create stays suspended — the anchor never flips it back', async () => {
    const stack = await makeStack();
    await stack.identity.defineTenant(TENANT, { status: 'suspended' });
    await createUser(stack, 'admin', ['tenant_admin']);
    expect(await stack.directory.getTenantStatus(TENANT)).toBe('suspended');
    expect(
      await stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'tenant_suspended' });
  });

  it('suspending the tenant or the account after provisioning gates the next decision', async () => {
    const stack = await makeStack();
    await createUser(stack, 'admin', ['tenant_admin']);
    const ask = () =>
      stack.service.authorize({
        subjectId: 'admin',
        scope: tenantScope(),
        permission: 'model.manage'
      });
    expect(await ask()).toEqual({ allowed: true, reason: 'allow' });
    await stack.users.setUserStatus('admin', 'suspended', FIXED_NOW.toISOString());
    expect(await ask()).toEqual({ allowed: false, reason: 'subject_inactive' });
    await stack.users.setUserStatus('admin', 'active', FIXED_NOW.toISOString());
    await stack.identity.defineTenant(TENANT, { status: 'suspended' });
    expect(await ask()).toEqual({ allowed: false, reason: 'tenant_suspended' });
  });

  it('a directory revocation is never resurrected by later provisioning', async () => {
    const stack = await makeStack();
    await createUser(stack, 'root', ['tenant_admin']);
    await createUser(stack, 'victim', ['tenant_admin']);
    const ask = () =>
      stack.service.authorize({
        subjectId: 'victim',
        scope: tenantScope(),
        permission: 'model.manage'
      });
    expect(await ask()).toEqual({ allowed: true, reason: 'allow' });
    // Governance revocation: bindings replaced, projection rewritten in the
    // same transaction — the authority direction.
    await stack.service.replaceUserRoles({
      actor: { userId: 'root', tenantId: TENANT },
      tenantId: TENANT,
      userId: 'victim',
      roles: ['member']
    });
    expect(await ask()).toEqual({ allowed: false, reason: 'not_granted' });
    expect((await stack.users.getUser('victim'))?.roles).toEqual(['member']);
    // A subsequent provisioning create in the same tenant must not resurrect
    // the revoked role: it maintains only its OWN user's bindings/anchor.
    await createUser(stack, 'newcomer', ['tenant_admin']);
    expect(await ask()).toEqual({ allowed: false, reason: 'not_granted' });
    expect(await stack.identity.roleCodes('victim')).toEqual(['member']);
  });

  it('platform users are judged through the platform anchor — never a tenant row', async () => {
    const stack = await makeStack();
    await createUser(stack, 'sys', ['system_admin'], '');
    // '' is structurally never anchored.
    expect(await stack.directory.getTenantStatus('')).toBeNull();
    expect(
      (await stack.identity.engine.query("SELECT id FROM identity_tenants WHERE id = ''")).rows
    ).toHaveLength(0);
    expect(
      await stack.service.authorize({
        subjectId: 'sys',
        scope: { kind: 'platform' },
        permission: 'model.manage'
      })
    ).toEqual({ allowed: true, reason: 'allow' });
  });

  it('a user whose tenant row is gone is judged unknown_tenant', async () => {
    const stack = await makeStack();
    await createUser(stack, 'orphan', ['system_admin'], 'tenant-none');
    await stack.identity.removeTenant('tenant-none');
    expect(await stack.directory.getTenantStatus('tenant-none')).toBeNull();
    expect(
      await stack.service.authorize({
        subjectId: 'orphan',
        scope: tenantScope('tenant-none'),
        permission: 'model.manage'
      })
    ).toEqual({ allowed: false, reason: 'unknown_tenant' });
  });
});
