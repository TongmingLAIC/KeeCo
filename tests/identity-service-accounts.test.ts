import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  IdentityAuthorizationService,
  ServiceAccountError,
  ServiceAccountService,
  createServiceAccountPlugin,
  type IdentityAuditWriter,
  type IdentityAuthorizationDeps,
  type ServiceAccountWriteInput
} from '@keeco/identity';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

/**
 * Tenant service accounts over a throwaway SQLite identity directory:
 * api.manage gate, owner-held writes, legacy cleanStrings/normalizeStatus
 * semantics, same-transaction audit with rollback, the transaction-handle
 * discipline at every write port, the machine read authority, and the
 * Cordis lifecycle.
 */

const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const TENANT = 'tenant-a';

interface Stack extends IdentityDirectory {
  accounts: ServiceAccountService;
  store: IdentityDirectory['serviceAccounts'];
}

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((directory) => directory.close()));
});

async function makeStack(depsOver: Partial<IdentityAuthorizationDeps> = {}): Promise<Stack> {
  const h = await openIdentityDirectory({ now: () => FIXED_NOW });
  opened.push(h);
  const service = new IdentityAuthorizationService({
    users: h.users,
    directory: h.directory,
    transactor: h.transactor,
    audit: h.audit,
    now: () => FIXED_NOW,
    ...depsOver
  });
  const accounts = new ServiceAccountService({
    store: h.serviceAccounts,
    authorization: service,
    transactor: h.transactor,
    audit: h.audit,
    now: () => FIXED_NOW
  });
  return Object.assign(h, { accounts, store: h.serviceAccounts });
}

const baseInput: ServiceAccountWriteInput = {
  tenantId: TENANT,
  name: 'CI Bot'
};

async function makeWorld(depsOver: Partial<IdentityAuthorizationDeps> = {}): Promise<Stack> {
  const stack = await makeStack(depsOver);
  await stack.seedUser({ id: 'manager', tenantId: TENANT, roles: ['api_admin'] });
  await stack.seedUser({ id: 'plain', tenantId: TENANT, roles: ['member'] });
  await stack.seedUser({ id: 'colleague', tenantId: TENANT, roles: ['member'] });
  await stack.seedUser({
    id: 'suspended-owner',
    tenantId: TENANT,
    roles: ['member'],
    status: 'suspended'
  });
  await stack.seedUser({ id: 'foreign-owner', tenantId: 'tenant-b', roles: ['member'] });
  return stack;
}

const manager = { userId: 'manager', tenantId: TENANT };

describe('service account governance (C1)', () => {
  it('creates an account with legacy normalization and audits in the same transaction', async () => {
    const world = await makeWorld();
    const created = await world.accounts.create(manager, {
      ...baseInput,
      description: '  deploy bot  ',
      scopes: ['models.read', 'models.read', ' models.write '],
      endpointScope: ['chat', ''],
      status: 'enabled'
    });
    expect(created).toMatchObject({
      tenantId: TENANT,
      ownerUserId: 'manager',
      name: 'CI Bot',
      description: 'deploy bot',
      status: 'active',
      scopes: ['models.read', 'models.write'],
      endpointScope: ['chat']
    });
    expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const entries = await world.auditEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tenantId: TENANT,
      actorUserId: 'manager',
      action: 'identity.service_accounts.create',
      resourceType: 'service_account',
      resourceId: created.id
    });
  });

  it('gates every operation on api.manage; a plain member creates and lists nothing', async () => {
    const world = await makeWorld();
    const denial = await world.accounts
      .create({ userId: 'plain', tenantId: TENANT }, baseInput)
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(denial).toBeInstanceOf(ServiceAccountError);
    expect(denial).toMatchObject({ kind: 'forbidden', code: 'api_manage_required' });
    expect(await world.store.list(TENANT)).toEqual([]);
    const listed = await world.accounts.list({ userId: 'plain', tenantId: TENANT }).then(
      () => null,
      (error: unknown) => error
    );
    expect(listed).toMatchObject({ kind: 'forbidden', code: 'api_manage_required' });
    expect(await world.auditEntries()).toHaveLength(0);
  });

  it('rejects cross-tenant create and update attempts with zero writes or audits', async () => {
    const world = await makeWorld();
    world.users.createUser({
      id: 'manager-b',
      tenantId: 'tenant-b',
      email: 'manager-b@example.com',
      displayName: 'Manager B',
      roles: ['api_admin'],
      passwordHash: 'test-hash'
    });
    const managerB = { userId: 'manager-b', tenantId: 'tenant-b' };
    const tenantBAccount = await world.accounts.create(managerB, {
      tenantId: 'tenant-b',
      ownerUserId: 'foreign-owner',
      name: 'Tenant B Bot'
    });
    const auditCountBefore = (await world.auditEntries()).length;

    const crossCreate = await world.accounts
      .create(manager, {
        tenantId: 'tenant-b',
        ownerUserId: 'foreign-owner',
        name: 'Cross-Tenant Bot'
      })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(crossCreate).toBeInstanceOf(ServiceAccountError);
    expect(crossCreate).toMatchObject({ kind: 'forbidden', code: 'api_manage_required' });
    expect(await world.store.list('tenant-b')).toHaveLength(1);

    const crossUpdate = await world.accounts
      .update(manager, tenantBAccount.id, {
        tenantId: 'tenant-b',
        ownerUserId: 'foreign-owner',
        name: 'Hijacked Bot',
        status: 'disabled'
      })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(crossUpdate).toBeInstanceOf(ServiceAccountError);
    expect(crossUpdate).toMatchObject({ kind: 'forbidden', code: 'api_manage_required' });
    expect(await world.store.list('tenant-b')).toMatchObject([
      { id: tenantBAccount.id, name: 'Tenant B Bot', status: 'active', revision: 1 }
    ]);
    expect(await world.auditEntries()).toHaveLength(auditCountBefore);
  });

  it('rejects blank names and unknown/suspended/cross-tenant owners with zero writes', async () => {
    const world = await makeWorld();
    const blank = await world.accounts.create(manager, { ...baseInput, name: '   ' }).then(
      () => null,
      (error: unknown) => error
    );
    expect(blank).toMatchObject({ kind: 'invalid', code: 'invalid_service_account_request' });
    for (const ownerUserId of ['ghost', 'suspended-owner', 'foreign-owner']) {
      const bad = await world.accounts.create(manager, { ...baseInput, ownerUserId }).then(
        () => null,
        (error: unknown) => error
      );
      expect(bad).toMatchObject({ kind: 'invalid', code: 'invalid_owner' });
    }
    expect(await world.store.list(TENANT)).toEqual([]);
    expect(await world.auditEntries()).toHaveLength(0);
  });

  it('updates accounts, revalidates the owner and reports unknown ids', async () => {
    const world = await makeWorld();
    const created = await world.accounts.create(manager, {
      ...baseInput,
      ownerUserId: 'colleague'
    });
    expect(created.ownerUserId).toBe('colleague');
    const updated = await world.accounts.update(manager, created.id, {
      ...baseInput,
      name: 'CI Bot v2',
      status: 'disabled',
      modelScope: ['gpt-x']
    });
    expect(updated).toMatchObject({ name: 'CI Bot v2', status: 'disabled', modelScope: ['gpt-x'] });
    const suspended = await world.accounts
      .update(manager, created.id, { ...baseInput, ownerUserId: 'suspended-owner' })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(suspended).toMatchObject({ kind: 'invalid', code: 'invalid_owner' });
    const missing = await world.accounts.update(manager, 'nosuchaccount0', baseInput).then(
      () => null,
      (error: unknown) => error
    );
    expect(missing).toMatchObject({ kind: 'not_found', code: 'service_account_not_found' });
    const actions = (await world.auditEntries()).map((entry) => entry.action);
    expect(actions).toEqual([
      'identity.service_accounts.create',
      'identity.service_accounts.update'
    ]);
  });

  it('rolls the whole create back when the audit sink fails', async () => {
    const world = await makeWorld();
    const broken: IdentityAuditWriter = {
      record: async () => {
        throw new Error('audit sink down');
      }
    };
    const failing = new ServiceAccountService({
      store: world.store,
      authorization: new IdentityAuthorizationService({
        users: world.users,
        directory: world.directory,
        transactor: world.transactor,
        audit: world.audit,
        now: () => FIXED_NOW
      }),
      transactor: world.transactor,
      audit: broken,
      now: () => FIXED_NOW
    });
    await expect(failing.create(manager, baseInput)).rejects.toThrow('audit sink down');
    expect(await world.store.list(TENANT)).toEqual([]);
    expect(await world.auditEntries()).toHaveLength(0);
  });

  it('rejects null, undefined and foreign transaction handles at every write port', async () => {
    const world = await makeWorld();
    const badHandles = [undefined, null, { directoryTx: 'identity-directory-tx' }] as const;
    for (const tx of badHandles) {
      const handle = tx as unknown as Parameters<typeof world.store.create>[1];
      await expect(
        world.store.create({ ...baseInput, ownerUserId: 'manager' }, handle)
      ).rejects.toThrow('transaction handle required by SqlServiceAccountStore');
      await expect(
        world.store.update('id0000000000', { ...baseInput, ownerUserId: 'manager' }, handle)
      ).rejects.toThrow('transaction handle required by SqlServiceAccountStore');
    }
    expect(await world.store.list(TENANT)).toEqual([]);
  });

  it('authority.read re-reads facts; authorize grants only active accounts', async () => {
    const world = await makeWorld();
    const created = await world.accounts.create(manager, baseInput);
    const principal = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: created.id
    });
    expect(principal).toMatchObject({
      kind: 'service',
      id: created.id,
      tenantId: TENANT,
      status: 'active',
      ownerUserId: 'manager'
    });
    expect(await world.store.authorize(TENANT, created.id)).toMatchObject({
      ownerUserId: 'manager'
    });
    await world.accounts.update(manager, created.id, { ...baseInput, status: 'disabled' });
    const disabled = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: created.id
    });
    expect(disabled).toMatchObject({ status: 'disabled' });
    expect(await world.store.authorize(TENANT, created.id)).toBeNull();
    expect(
      await world.accounts.authority.read({ tenantId: 'tenant-b', subjectId: created.id })
    ).toBeNull();
  });

  it('a dependency failure is unavailable, never a deny-then-write', async () => {
    // Null directory wiring: the permission authority cannot answer.
    const world = await makeStack({ directory: null });
    await world.seedUser({ id: 'manager', tenantId: TENANT, roles: ['api_admin'] });
    const unavailable = await world.accounts.create(manager, baseInput).then(
      () => null,
      (error: unknown) => error
    );
    expect(unavailable).toBeInstanceOf(ServiceAccountError);
    expect(unavailable).toMatchObject({ kind: 'unavailable', code: 'identity_unavailable' });
    expect(await world.store.list(TENANT)).toEqual([]);
  });

  it('the Cordis plugin exposes the host and waits for disposal', async () => {
    const world = await makeWorld();
    const app = new Context();
    const fiber = app.plugin(
      createServiceAccountPlugin({
        store: world.store,
        authorization: new IdentityAuthorizationService({
          users: world.users,
          directory: world.directory,
          transactor: world.transactor,
          audit: world.audit,
          now: () => FIXED_NOW
        }),
        transactor: world.transactor,
        audit: world.audit,
        now: () => FIXED_NOW
      })
    );
    await fiber;
    const host = app.serviceAccounts;
    try {
      expect(host.accounts.closed).toBe(false);
      const created = await host.accounts.create(manager, baseInput);
      expect(created.name).toBe('CI Bot');
    } finally {
      await fiber.dispose();
    }
    expect(host.accounts.closed).toBe(true);
    const afterClose = await host.accounts.create(manager, baseInput).then(
      () => null,
      (error: unknown) => error
    );
    expect(afterClose).toMatchObject({ kind: 'unavailable', code: 'service_closed' });
  });
});

describe('service account §4 read port (round 2)', () => {
  it('issues distinct short ids per account (the constant-id regression)', async () => {
    const world = await makeWorld();
    const first = await world.accounts.create(manager, baseInput);
    const second = await world.accounts.create(manager, { ...baseInput, name: 'Another' });
    expect(first.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(second.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(first.id).not.toBe(second.id);
  });

  it('revisions start at 1 and advance once per committed update', async () => {
    const world = await makeWorld();
    const created = await world.accounts.create(manager, baseInput);
    expect(created.revision).toBe(1);
    const first = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: created.id
    });
    expect(first?.revision).toBe(1);

    const once = await world.accounts.update(manager, created.id, {
      ...baseInput,
      name: 'v2'
    });
    expect(once.revision).toBe(2);
    const twice = await world.accounts.update(manager, created.id, {
      ...baseInput,
      name: 'v3'
    });
    expect(twice.revision).toBe(3);

    const reread = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: created.id
    });
    expect(reread?.revision).toBe(3);
    // The update audit carries the revision it produced.
    const updateAudit = (await world.auditEntries())
      .filter((entry) => entry.action === 'identity.service_accounts.update')
      .at(-1);
    expect(updateAudit?.payload).toMatchObject({ revision: 3 });
  });

  it('readPrincipal returns live owner facts; a suspended owner is visible on the next read', async () => {
    const world = await makeWorld();
    const created = await world.accounts.create(manager, {
      ...baseInput,
      ownerUserId: 'colleague'
    });

    const healthy = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: created.id
    });
    expect(healthy?.owner).toEqual({ userId: 'colleague', status: 'active' });

    await world.users.setUserStatus('colleague', 'suspended', FIXED_NOW.toISOString());
    const suspended = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: created.id
    });
    expect(suspended?.owner).toEqual({ userId: 'colleague', status: 'suspended' });
    expect(suspended?.status).toBe('active'); // the ACCOUNT is untouched

    await world.users.setUserStatus('colleague', 'archived', FIXED_NOW.toISOString());
    const archived = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: created.id
    });
    expect(archived?.owner).toEqual({ userId: 'colleague', status: 'archived' });
  });

  it('workspaceAllowed: null without a workspace, boundary verdict with one', async () => {
    const world = await makeWorld();
    const scoped = await world.accounts.create(manager, {
      ...baseInput,
      workspaceScope: ['ws-1', 'ws-2']
    });
    const unrestricted = await world.accounts.create(manager, {
      ...baseInput,
      name: 'Any workspace'
    });

    const noWorkspace = await world.accounts.authority.read({
      tenantId: TENANT,
      subjectId: scoped.id
    });
    expect(noWorkspace?.workspaceAllowed).toBeNull();
    await expect(
      world.accounts.authority.read({ tenantId: TENANT, subjectId: scoped.id, workspaceId: 'ws-1' })
    ).resolves.toMatchObject({ workspaceAllowed: true });
    await expect(
      world.accounts.authority.read({ tenantId: TENANT, subjectId: scoped.id, workspaceId: 'ws-9' })
    ).resolves.toMatchObject({ workspaceAllowed: false });

    // Empty workspaceScope = no restriction recorded (legacy empty semantics).
    await expect(
      world.accounts.authority.read({
        tenantId: TENANT,
        subjectId: unrestricted.id,
        workspaceId: 'ws-anything'
      })
    ).resolves.toMatchObject({ workspaceAllowed: true });

    // The composite lookup never crosses tenants, workspace or not.
    expect(
      await world.accounts.authority.read({
        tenantId: 'tenant-b',
        subjectId: scoped.id,
        workspaceId: 'ws-1'
      })
    ).toBeNull();
  });
});
