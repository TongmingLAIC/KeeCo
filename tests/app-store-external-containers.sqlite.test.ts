import { expect, it, vi } from 'vitest';
import { AsyncResource } from 'node:async_hooks';
import { testReceipt } from './helpers/app-store-preparation.js';
import { credentialKey } from '@keeco/credentials';
import { openSqliteAppStoreInstallations } from '@keeco/plugin-platform/resources';
import {
  SqliteExternalAppContainers,
  type ExternalAppContainerAccess,
  type ExternalAppContainerData
} from '../apps/api/src/plugin-resource-external-containers.js';
import { credentialConsumptionFixture } from './helpers/app-store-credential-consumption.js';

async function fixture() {
  const f = await credentialConsumptionFixture();
  try {
    const installations = await openSqliteAppStoreInstallations(f.db);
    const target = {
      kind: 'local-device' as const,
      host: 'desktop' as const,
      hostId: f.local.deviceId
    };
    const plan = await installations.createPlan(
      f.owner,
      {
        itemId: f.item.id,
        versionId: f.item.head.versionId!,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: [
          { itemId: f.item.id, values: { credential: { secretRef: f.use.secretRef } } }
        ]
      },
      target
    );
    const { installation } = await installations.commit(f.owner, plan.id, 'install-container');
    const scope = {
      owner: f.owner,
      target,
      supported: plan.graph.map(({ itemId, versionId }) => ({ itemId, versionId }))
    };
    const operation = (await installations.claimPreparation(10_000, scope))!;
    const open = () =>
      SqliteExternalAppContainers.open(
        f.db,
        installations,
        f.authority,
        f.credentials,
        (_owner, task) => task()
      );
    const containers = await open();
    const key = credentialKey('external-app-data-key', installation.id);
    return { ...f, installations, installation, operation, scope, plan, containers, open, key };
  } catch (error) {
    await f.close();
    throw error;
  }
}

async function readyFixture() {
  const f = await fixture();
  try {
    const binding = await f.containers.prepare(f.operation, f.scope);
    expect(
      await f.installations.completePreparation(
        f.operation.id,
        f.operation.attempt,
        testReceipt(f.operation, { kind: 'cordis', reference: 'isolated-container-consumption' }),
        f.scope
      )
    ).toBe(true);
    const installation = (await f.installations.get(f.owner, f.installation.id))!;
    await f.db.query('CREATE TABLE isolated_domain_grants(allowed INTEGER)');
    await f.db.query('INSERT INTO isolated_domain_grants VALUES(1)');
    let resourceCalls = 0;
    const access: ExternalAppContainerAccess = {
      resources: [{ partition: '', resourceKey: 'calendar:one', actions: ['read', 'write'] }],
      withResource: async (_resource, task) => {
        resourceCalls++;
        return f.db.withReadConsumerGuard(() =>
          f.db.withCommitGuard(
            [
              {
                sql: 'SELECT allowed FROM isolated_domain_grants WHERE allowed=1',
                expectRows: 1,
                beforeCommit: true
              }
            ],
            task
          )
        );
      }
    };
    const use = {
      owner: f.owner,
      installationId: installation.id,
      revisionId: installation.effectiveRevisionId!,
      scope: f.scope
    };
    return { ...f, binding, credentialUse: f.use, use, access, resourceCalls: () => resourceCalls };
  } catch (error) {
    await f.close();
    throw error;
  }
}

it('consumes only the original installed container through each exact resource authority interval', async () => {
  const f = await readyFixture();
  try {
    await f.containers.withData(f.use, f.access, async ({ binding, data }) => {
      expect(binding).toEqual(f.binding);
      await data.write(binding, '', 'calendar:one', new TextEncoder().encode('private calendar'));
      expect(new TextDecoder().decode((await data.read(binding, '', 'calendar:one'))!)).toBe(
        'private calendar'
      );
      await expect(data.read(binding, '', 'calendar:other')).rejects.toThrow();
      await expect(
        data.read({ ...binding, installationId: f.plan.id }, '', 'calendar:one')
      ).rejects.toThrow();
    });
    expect(f.resourceCalls()).toBe(2);
    const rows = (await f.db.query('SELECT sealed_data FROM plugin_resource_data_records')).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('private calendar');
    await (
      await f.open()
    ).withData(f.use, f.access, async ({ binding, data }) => {
      expect(await data.read(binding, '', 'calendar:one')).not.toBeNull();
    });
  } finally {
    await f.close();
  }
});

it.each(['installation', 'credential', 'domain', 'host'] as const)(
  'refuses container reads after current %s revocation',
  async (kind) => {
    const f = await readyFixture();
    const outside = new AsyncResource('container-revocation');
    try {
      await expect(
        f.containers.withData(f.use, f.access, async ({ binding, data }) => {
          await data.write(binding, '', 'calendar:one', new Uint8Array([1]));
          await outside.runInAsyncScope(async () => {
            if (kind === 'installation') {
              const current = (await f.installations.get(f.owner, f.installation.id))!;
              await f.installations.control(f.owner, current.id, {
                action: 'disable',
                expectedRevision: current.controlRevision,
                idempotencyKey: 'revoke-container-use'
              });
            } else if (kind === 'credential')
              await f.references.revoke(f.owner, f.credentialUse.secretRef);
            else if (kind === 'domain')
              await f.db.query('UPDATE isolated_domain_grants SET allowed=0');
            else f.containers.close();
          });
          await data.read(binding, '', 'calendar:one');
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
      await f.close();
    }
  }
);

it('rejects a retained container object and a later undeclared write after the use callback closes', async () => {
  const f = await readyFixture();
  let retained: ExternalAppContainerData | undefined;
  try {
    await f.containers.withData(f.use, f.access, async (value) => {
      retained = value;
    });
    await expect(retained!.data.read(retained!.binding, '', 'calendar:one')).rejects.toThrow();
    await expect(
      retained!.data.write(retained!.binding, '', 'calendar:one', new Uint8Array([1]))
    ).rejects.toThrow();
    expect((await f.db.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('rolls back ciphertext when the domain right changes inside the actual write transaction', async () => {
  const f = await readyFixture();
  try {
    await f.db.query(
      'CREATE TRIGGER revoke_domain AFTER INSERT ON plugin_resource_data_records BEGIN UPDATE isolated_domain_grants SET allowed=0; END'
    );
    await expect(
      f.containers.withData(f.use, f.access, async ({ binding, data }) => {
        await data.write(binding, '', 'calendar:one', new Uint8Array([1]));
      })
    ).rejects.toThrow();
    expect((await f.db.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
    expect((await f.db.query('SELECT allowed FROM isolated_domain_grants')).rows).toEqual([
      { allowed: 1 }
    ]);
  } finally {
    await f.close();
  }
});

it('snapshots write bytes before awaiting the original resource authorization', async () => {
  const f = await readyFixture();
  const bytes = new Uint8Array([1, 2]);
  try {
    const access: ExternalAppContainerAccess = {
      ...f.access,
      withResource: async (resource, task) => {
        if (resource.action === 'write') bytes.fill(9);
        return f.access.withResource(resource, task);
      }
    };
    await f.containers.withData(f.use, access, async ({ binding, data }) => {
      await data.write(binding, '', 'calendar:one', bytes);
      expect(await data.read(binding, '', 'calendar:one')).toEqual(new Uint8Array([1, 2]));
    });
  } finally {
    await f.close();
  }
});

it('rejects detached writes as soon as the callback returns while original credential tail checks are still pending', async () => {
  const f = await readyFixture();
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };
  const entered = gate(),
    resource = gate(),
    callbackReturned = gate(),
    tail = gate();
  const original = f.authority.consume.bind(f.authority);
  const spy = vi.spyOn(f.authority, 'consume').mockImplementation((owner, use, task) =>
    original(owner, use, async (reference) => {
      const result = await task(reference);
      callbackReturned.release();
      await tail.promise;
      return result;
    })
  );
  let pending: Promise<boolean> | undefined;
  const completion = f.containers
    .withData(
      f.use,
      {
        ...f.access,
        withResource: (scope, task) =>
          f.access.withResource(scope, async () => {
            entered.release();
            await resource.promise;
            return task();
          })
      },
      async ({ binding, data }) => {
        pending = data.write(binding, '', 'calendar:one', new Uint8Array([7])).then(
          () => true,
          () => false
        );
        await entered.promise;
      }
    )
    .then(
      () => true,
      () => false
    );
  try {
    await callbackReturned.promise;
    resource.release();
    expect(await pending).toBe(false);
    tail.release();
    await completion;
    expect((await f.db.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
  } finally {
    resource.release();
    tail.release();
    await pending;
    await completion;
    spy.mockRestore();
    await f.close();
  }
});

it('does not expand a read-only resource declaration when its caller mutates the input', async () => {
  const f = await readyFixture();
  const actions: ('read' | 'write')[] = ['read'];
  const access = {
    ...f.access,
    resources: [{ partition: '', resourceKey: 'calendar:one', actions }]
  };
  try {
    await f.containers.withData(f.use, access, async ({ binding, data }) => {
      actions.push('write');
      await expect(data.write(binding, '', 'calendar:one', new Uint8Array([1]))).rejects.toThrow();
      expect(await data.read(binding, '', 'calendar:one')).toBeNull();
    });
    expect(f.resourceCalls()).toBe(1);
  } finally {
    await f.close();
  }
});

it('retains an accepted revision after a later installation update without dropping current revocation checks', async () => {
  const f = await readyFixture();
  try {
    const plan = await f.installations.createPlan(
      f.owner,
      {
        installationId: f.installation.id,
        itemId: f.item.id,
        versionId: f.plan.versionId,
        host: 'desktop',
        versionPolicy: 'follow-installed',
        configuration: [
          { itemId: f.item.id, values: { credential: { secretRef: f.credentialUse.secretRef } } }
        ]
      },
      f.scope.target
    );
    await f.installations.commit(f.owner, plan.id, 'update-container-policy');
    const operation = (await f.installations.claimPreparation(10_000, f.scope))!;
    await f.containers.prepare(operation, f.scope);
    expect(
      await f.installations.completePreparation(
        operation.id,
        operation.attempt,
        testReceipt(operation, { kind: 'cordis', reference: 'isolated-updated-container' }),
        f.scope
      )
    ).toBe(true);
    const current = (await f.installations.get(f.owner, f.installation.id))!;
    expect(current.effectiveRevisionId).not.toBe(f.use.revisionId);
    await f.containers.withData(f.use, f.access, async ({ binding, data }) => {
      await data.write(binding, '', 'calendar:one', new Uint8Array([5]));
    });
    await f.containers.withData(
      { ...f.use, revisionId: current.effectiveRevisionId! },
      f.access,
      async ({ binding, data }) => {
        expect(await data.read(binding, '', 'calendar:one')).toEqual(new Uint8Array([5]));
      }
    );
    await f.references.revoke(f.owner, f.credentialUse.secretRef);
    await expect(f.containers.withData(f.use, f.access, async () => undefined)).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it.each(['owner', 'target', 'revision'] as const)(
  'rejects a container use with a different %s before calling its consumer',
  async (change) => {
    const f = await readyFixture();
    let called = false;
    try {
      const use = structuredClone(f.use);
      if (change === 'owner') use.owner.id = f.plan.id;
      else if (change === 'target') use.scope.target.hostId = f.plan.id;
      else use.revisionId = f.plan.id;
      await expect(
        f.containers.withData(use, f.access, async () => {
          called = true;
        })
      ).rejects.toThrow();
      expect(called).toBe(false);
    } finally {
      await f.close();
    }
  }
);

it('does not open the container key when original domain authorization refuses the read', async () => {
  const f = await readyFixture();
  let keyOpened = false;
  try {
    f.beforeCommit(async () => {
      keyOpened = true;
    });
    await expect(
      f.containers.withData(
        f.use,
        {
          ...f.access,
          withResource: async () => {
            throw new Error('domain_permission_denied');
          }
        },
        async ({ binding, data }) => data.read(binding, '', 'calendar:one')
      )
    ).rejects.toThrow('domain_permission_denied');
    expect(keyOpened).toBe(false);
  } finally {
    await f.close();
  }
});

it('derives the encrypted container identity from the original pending installation and reference, and reopens idempotently', async () => {
  const f = await fixture();
  try {
    const binding = await f.containers.prepare(f.operation, f.scope);
    expect(binding).toEqual({
      installationId: f.installation.id,
      owner: f.owner,
      tenantId: f.local.tenantId,
      providerAppId: f.app.appId,
      externalAccountId: f.account.id
    });
    const before = await f.credentials.readRecord(f.local.tenantId, f.key);
    expect(before).toMatchObject({ state: 'active', binding });
    expect(await (await f.open()).prepare(f.operation, f.scope)).toEqual(binding);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toEqual(before);
    expect((await f.installations.get(f.owner, f.installation.id))?.realizationState).toBe(
      'pending'
    );
  } finally {
    await f.close();
  }
});

it('recovers after the binding is saved but key preparation fails', async () => {
  const f = await fixture();
  try {
    f.beforeCommit(async () => {
      throw new Error('host-key-unavailable');
    });
    await expect(f.containers.prepare(f.operation, f.scope)).rejects.toThrow(
      'host-key-unavailable'
    );
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toBeUndefined();
    await (await f.open()).prepare(f.operation, f.scope);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toMatchObject({
      state: 'active'
    });
  } finally {
    await f.close();
  }
});

it('cleans up a partially prepared installation after reference and source revocation without restoring access', async () => {
  const f = await fixture();
  try {
    const binding = await f.containers.prepare(f.operation, f.scope);
    await f.references.revoke(f.owner, f.use.secretRef);
    await f.catalog.revokeVersion(f.owner, f.item.id, f.item.head.versionId!, f.item.head.revision);
    await f.installations.control(f.owner, f.installation.id, {
      action: 'uninstall',
      expectedRevision: f.installation.controlRevision,
      idempotencyKey: 'uninstall-container'
    });
    const cleanup = (await f.installations.claimPreparation(10_000, f.scope))!;
    await (await f.open()).cleanup(cleanup, f.scope);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toEqual({
      version: 1,
      state: 'destroyed',
      binding
    });
    await (await f.open()).cleanup(cleanup, f.scope);
    await expect(f.containers.prepare(f.operation, f.scope)).rejects.toThrow();
    expect((await f.installations.get(f.owner, f.installation.id))?.admissionOpen).toBe(false);
  } finally {
    await f.close();
  }
});

it('rejects preparation after control changes at the actual encrypted key commit', async () => {
  const f = await fixture();
  let changed = false;
  try {
    f.beforeCommit(async () => {
      await f.installations.control(f.owner, f.installation.id, {
        action: 'disable',
        expectedRevision: f.installation.controlRevision,
        idempotencyKey: 'disable-container'
      });
      changed = true;
    });
    await expect(f.containers.prepare(f.operation, f.scope)).rejects.toThrow();
    expect(changed).toBe(true);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toBeUndefined();
  } finally {
    await f.close();
  }
});

it('does not reuse an existing container for a different external account on update', async () => {
  const f = await fixture();
  try {
    await f.containers.prepare(f.operation, f.scope);
    const before = await f.credentials.readRecord(f.local.tenantId, f.key);
    // A later domain preparation failed; the original container remains recoverable.
    expect(
      await f.installations.failPreparation(
        f.operation.id,
        f.operation.attempt,
        'domain-unavailable',
        f.scope
      )
    ).toBe(true);
    await f.references.revoke(f.owner, f.use.secretRef);
    const other = await f.core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: f.app.appId,
      subject: 'ou_other',
      tenantKey: 'isolated-tenant',
      label: 'Other user'
    });
    await f.core.updateConnection(f.connection.connectionId, { externalAccountId: other.id });
    const ref = await f.authority.issue(f.principal, f.item.id, f.connection.connectionId);
    const plan = await f.installations.createPlan(
      f.owner,
      {
        itemId: f.item.id,
        versionId: f.plan.versionId,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: [{ itemId: f.item.id, values: { credential: ref } }]
      },
      f.scope.target
    );
    const next = await f.installations.commit(f.owner, plan.id, 'different-account');
    expect(next.installation.id).toBe(f.installation.id);
    const operation = (await f.installations.claimPreparation(10_000, f.scope))!;
    await expect(f.containers.prepare(operation, f.scope)).rejects.toThrow('app_store_forbidden');
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toEqual(before);
  } finally {
    await f.close();
  }
});

it('retains data on disable and retries uninstall after ciphertext deletion fails without restoring its key', async () => {
  const f = await fixture();
  try {
    const binding = await f.containers.prepare(f.operation, f.scope);
    const before = await f.credentials.readRecord(f.local.tenantId, f.key);
    await f.db.query('INSERT INTO plugin_resource_data_records VALUES(?,?,?,?)', [
      f.installation.id,
      '',
      'isolated-ciphertext-row',
      'sealed-fixture'
    ]);
    const disabled = await f.installations.control(f.owner, f.installation.id, {
      action: 'disable',
      expectedRevision: f.installation.controlRevision,
      idempotencyKey: 'preserve-container'
    });
    await f.containers.cleanup((await f.installations.claimPreparation(10_000, f.scope))!, f.scope);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toEqual(before);
    await f.installations.control(f.owner, f.installation.id, {
      action: 'uninstall',
      expectedRevision: disabled.installation.controlRevision,
      idempotencyKey: 'erase-container'
    });
    const cleanup = (await f.installations.claimPreparation(10_000, f.scope))!;
    await f.db.query(
      "CREATE TRIGGER refuse_ciphertext_delete BEFORE DELETE ON plugin_resource_data_records BEGIN SELECT RAISE(ABORT,'storage-unavailable'); END"
    );
    await expect(f.containers.cleanup(cleanup, f.scope)).rejects.toThrow('storage-unavailable');
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toEqual({
      version: 1,
      state: 'destroyed',
      binding
    });
    await f.db.query('DROP TRIGGER refuse_ciphertext_delete');
    await (await f.open()).cleanup(cleanup, f.scope);
    expect((await f.db.query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toEqual({
      version: 1,
      state: 'destroyed',
      binding
    });
  } finally {
    await f.close();
  }
});

it('revokes the service lifetime at the real key commit and refuses its retained object', async () => {
  const f = await fixture();
  try {
    f.beforeCommit(async () => {
      f.containers.close();
    });
    await expect(f.containers.prepare(f.operation, f.scope)).rejects.toThrow();
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toBeUndefined();
    await expect(f.containers.prepare(f.operation, f.scope)).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('uninstalls after binding persistence when no key was ever committed', async () => {
  const f = await fixture();
  try {
    f.beforeCommit(async () => {
      throw new Error('host-key-unavailable');
    });
    await expect(f.containers.prepare(f.operation, f.scope)).rejects.toThrow();
    await f.installations.control(f.owner, f.installation.id, {
      action: 'uninstall',
      expectedRevision: f.installation.controlRevision,
      idempotencyKey: 'empty-container-cleanup'
    });
    await f.containers.cleanup((await f.installations.claimPreparation(10_000, f.scope))!, f.scope);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toBeUndefined();
  } finally {
    await f.close();
  }
});

it('requires the original owner proof at the actual uninstall key commit', async () => {
  const f = await fixture();
  let changed = false;
  try {
    await f.containers.prepare(f.operation, f.scope);
    await f.installations.control(f.owner, f.installation.id, {
      action: 'uninstall',
      expectedRevision: f.installation.controlRevision,
      idempotencyKey: 'owner-cleanup'
    });
    const cleanup = (await f.installations.claimPreparation(10_000, f.scope))!;
    // The key is opened right before the transaction that commits the tombstone.
    f.beforeCommit(async () => {
      await f.db.query("UPDATE identity_users SET status='inactive' WHERE id=?", [f.local.userId]);
      changed = true;
    });
    await expect(f.containers.cleanup(cleanup, f.scope)).rejects.toThrow();
    expect(changed).toBe(true);
    await f.db.query("UPDATE identity_users SET status='active' WHERE id=?", [f.local.userId]);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toMatchObject({
      state: 'active'
    });
    await f.containers.cleanup(cleanup, f.scope);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toMatchObject({
      state: 'destroyed'
    });
  } finally {
    await f.close();
  }
});

// The cleanup receipt is a ledger protocol fixture; real container crypto is exercised.
it('reinstall uses a fresh installation and key without reviving the old container tombstone', async () => {
  const f = await fixture();
  try {
    await f.containers.prepare(f.operation, f.scope);
    const oldKey = await f.credentials.readRecord(f.local.tenantId, f.key);
    await f.installations.control(f.owner, f.installation.id, {
      action: 'uninstall',
      expectedRevision: 1,
      idempotencyKey: 'remove-before-reinstall'
    });
    const cleanup = (await f.installations.claimPreparation(10_000, f.scope))!;
    await f.containers.cleanup(cleanup, f.scope);
    expect(
      await f.installations.completePreparation(
        cleanup.id,
        cleanup.attempt,
        testReceipt(cleanup, { kind: 'content', reference: 'container-cleanup-protocol-only' }),
        f.scope
      )
    ).toBe(true);
    const tombstone = await f.credentials.readRecord(f.local.tenantId, f.key);
    expect(tombstone).toMatchObject({ state: 'destroyed' });
    const plan = await f.installations.createPlan(
      f.owner,
      {
        itemId: f.plan.itemId,
        versionId: f.plan.versionId,
        host: f.plan.host,
        versionPolicy: f.plan.versionPolicy,
        configuration: f.plan.configuration
      },
      f.scope.target
    );
    const fresh = await f.installations.commit(f.owner, plan.id, 'fresh-container');
    expect(fresh.installation.id).not.toBe(f.installation.id);
    const operation = (await f.installations.claimPreparation(10_000, f.scope))!;
    const binding = await f.containers.prepare(operation, f.scope);
    expect(binding.installationId).toBe(fresh.installation.id);
    const newKey = await f.credentials.readRecord(
      f.local.tenantId,
      credentialKey('external-app-data-key', fresh.installation.id)
    );
    expect(newKey).toMatchObject({ state: 'active', binding });
    expect(oldKey).toHaveProperty('key');
    expect(newKey).not.toHaveProperty('key', (oldKey as { key: string }).key);
    expect(await f.credentials.readRecord(f.local.tenantId, f.key)).toEqual(tombstone);
    await expect(f.containers.prepare(f.operation, f.scope)).rejects.toThrow();
  } finally {
    await f.close();
  }
});
