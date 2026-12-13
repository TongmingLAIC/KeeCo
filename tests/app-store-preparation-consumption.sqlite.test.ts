import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { credentialKey } from '@keeco/credentials';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import type { AppStoreOperation, AppStorePreparationScope } from '@keeco/contracts';
import { ExternalAppData } from '../apps/api/src/external-app-data.js';
import { openSqliteExternalAppDataStorage } from '../apps/api/src/external-app-data-storage.js';
import { testHost, testScope } from './helpers/app-store-preparation.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

async function fixture(leaseMs = 10_000) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-preparation-consumption-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const outside = new AsyncResource('independent-control');
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  try {
    const catalog = await openSqliteAppStoreCatalog(db);
    const store = await openSqliteAppStoreInstallations(db);
    const item = await catalog.createItem(owner, {
      kind: 'external-app',
      name: 'Isolated application',
      summary: '',
      publisherName: 'Isolated',
      visibility: 'owner'
    });
    const version = await catalog.appendVersion(owner, item.id, {
      label: '1',
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest: { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] }
    });
    await catalog.publish(owner, item.id, version.id, 0);
    const plan = await store.createPlan(
      owner,
      {
        itemId: item.id,
        versionId: version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      },
      testHost
    );
    const { installation } = await store.commit(owner, plan.id, 'isolated-install');
    const scope = await testScope(store, owner);
    const operation = (await store.claimPreparation(leaseMs, scope))!;
    let beforeSecretCommit: (() => Promise<void>) | undefined;
    let armed = false;
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const credentials = await openSqliteCredentialStore(db, async () => {
      // The store opens the current key inside the consumption guard, right
      // before the transaction that commits. Revoke at that exact boundary.
      if (armed) {
        armed = false;
        await beforeSecretCommit?.();
      }
      return box;
    });
    const storage = await openSqliteExternalAppDataStorage(db);
    const binding = {
      owner,
      tenantId: newEntityId(),
      installationId: installation.id,
      providerAppId: newEntityId(),
      externalAccountId: newEntityId()
    };
    const key = credentialKey('external-app-data-key', installation.id);
    // Installation protocol tests: the platform identity is a fixed fixture.
    // Real provider/identity authority is tested separately and must be composed by the host.
    const consume = <T>(
      task: () => Promise<T>,
      op: AppStoreOperation = operation,
      useScope: AppStorePreparationScope = scope
    ) => store.withPreparationCommitGuard!(op, useScope, task);
    const data = new ExternalAppData(
      credentials,
      storage,
      async (candidate) => {
        expect(candidate).toEqual(binding);
      },
      (_binding, _action, _scope, reader, task) =>
        reader
          ? task()
          : consume(() => {
              armed = true;
              return task();
            })
    );
    return {
      db,
      store,
      catalog,
      item,
      version,
      scope,
      operation,
      installation,
      credentials,
      key,
      data,
      binding,
      consume,
      beforeCommit(fn: () => Promise<void>) {
        beforeSecretCommit = fn;
      },
      independently<T>(task: () => Promise<T>): Promise<T> {
        return outside.runInAsyncScope(task);
      },
      async close() {
        outside.emitDestroy();
        await db.close();
        await rm(root, { recursive: true, force: true });
      }
    };
  } catch (error) {
    outside.emitDestroy();
    await db.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

it('guards the original encrypted container key commit and preserves renewal of the same attempt', async () => {
  const f = await fixture();
  try {
    f.beforeCommit(() =>
      f.independently(async () => {
        expect(
          await f.store.renewPreparation(f.operation.id, f.operation.attempt, 10_000, f.scope)
        ).toBe(true);
      })
    );
    await f.data.provision(f.binding);
    expect(await f.credentials.readRecord(f.binding.tenantId, f.key)).toMatchObject({
      binding: f.binding,
      state: 'active'
    });
    expect((await f.store.get(f.binding.owner, f.installation.id))?.realizationState).toBe(
      'pending'
    );
  } finally {
    await f.close();
  }
});

for (const change of ['disable', 'uninstall', 'revoke-version'] as const)
  it(`does not publish a key when ${change} wins before the actual credential commit`, async () => {
    const f = await fixture();
    try {
      f.beforeCommit(() =>
        f.independently(async () => {
          if (change === 'revoke-version')
            await f.catalog.revokeVersion(f.binding.owner, f.item.id, f.version.id, 1);
          else
            await f.store.control(f.binding.owner, f.installation.id, {
              action: change,
              expectedRevision: f.installation.controlRevision,
              idempotencyKey: change
            });
        })
      );
      await expect(f.data.provision(f.binding)).rejects.toThrow();
      expect(await f.credentials.readRecord(f.binding.tenantId, f.key)).toBeUndefined();
    } finally {
      await f.close();
    }
  });

it('rejects wrong owners, targets, bindings and operation snapshots before running a consumer', async () => {
  const f = await fixture();
  let calls = 0;
  const task = async () => {
    calls++;
  };
  try {
    for (const scope of [
      { ...f.scope, owner: { ...f.scope.owner, id: newEntityId() } },
      { ...f.scope, target: { ...f.scope.target, hostId: newEntityId() } },
      { ...f.scope, supported: [{ itemId: f.item.id, versionId: newEntityId() }] }
    ])
      await expect(f.consume(task, f.operation, scope)).rejects.toThrow();
    for (const operation of [
      { ...f.operation, installationId: newEntityId() },
      { ...f.operation, action: 'uninstall' as const },
      { ...f.operation, planId: newEntityId() },
      { ...f.operation, attempt: f.operation.attempt + 1 }
    ])
      await expect(f.consume(task, operation)).rejects.toThrow();
    expect(calls).toBe(0);
  } finally {
    await f.close();
  }
});

it('rejects an expired attempt and prevents its detached consumer from writing after closure', async () => {
  const f = await fixture(1000);
  try {
    let release!: () => void;
    const resumed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late!: Promise<unknown>;
    await f.consume(async () => {
      late = resumed.then(() =>
        f.credentials.modifyRecord(f.binding.tenantId, f.key, () => ({ late: true }))
      );
    });
    const refused = expect(late).rejects.toThrow();
    release();
    await refused;
    expect(await f.credentials.readRecord(f.binding.tenantId, f.key)).toBeUndefined();
    await setTimeout(1100);
    await expect(f.consume(async () => {})).rejects.toThrow();
    const takeover = (await f.store.claimPreparation(10_000, f.scope))!;
    expect(takeover.attempt).toBe(f.operation.attempt + 1);
    await expect(f.consume(async () => {})).rejects.toThrow();
    await f.consume(async () => {}, takeover);
  } finally {
    await f.close();
  }
});

it('rolls back a worker transaction that outlives the preparation lease', async () => {
  const f = await fixture(1000);
  try {
    await f.db.query('CREATE TABLE preparation_effects(value INTEGER)');
    await expect(
      f.consume(() =>
        f.db.transaction([
          { sql: 'INSERT INTO preparation_effects VALUES(1)' },
          {
            sql: 'WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<20000000) SELECT sum(x) FROM n'
          }
        ])
      )
    ).rejects.toThrow();
    expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(f.operation.leaseUntil!));
    expect((await f.db.query('SELECT * FROM preparation_effects')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('keeps original uninstall cleanup available after source revocation without reopening admission', async () => {
  const f = await fixture();
  try {
    await f.data.provision(f.binding);
    await f.catalog.revokeVersion(f.binding.owner, f.item.id, f.version.id, 1);
    await f.store.control(f.binding.owner, f.installation.id, {
      action: 'uninstall',
      expectedRevision: f.installation.controlRevision,
      idempotencyKey: 'cleanup-revoked'
    });
    const cleanup = (await f.store.claimPreparation(10_000, f.scope))!;
    expect(cleanup.action).toBe('uninstall');
    expect(cleanup.planId).toBeNull();
    const data = new ExternalAppData(
      f.credentials,
      await openSqliteExternalAppDataStorage(f.db),
      async (binding, action) => {
        expect(binding).toEqual(f.binding);
        expect(action).toBe('destroy');
      },
      (_binding, _action, _scope, reader, task) => (reader ? task() : f.consume(task, cleanup))
    );
    await f.consume(() => data.destroy(f.binding), cleanup);
    expect(await f.credentials.readRecord(f.binding.tenantId, f.key)).toEqual({
      version: 1,
      state: 'destroyed',
      binding: f.binding
    });
    expect((await f.store.get(f.binding.owner, f.installation.id))?.admissionOpen).toBe(false);
    await expect(f.data.provision(f.binding)).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('uses the renewed deadline of the same current attempt for a slow consumer', async () => {
  const f = await fixture(1000);
  try {
    await f.consume(async () => {
      await f.independently(async () => {
        expect(
          await f.store.renewPreparation(f.operation.id, f.operation.attempt, 5000, f.scope)
        ).toBe(true);
      });
      await setTimeout(1100);
      await f.credentials.modifyRecord(f.binding.tenantId, f.key, () => ({ renewed: true }));
    });
    expect(await f.credentials.readRecord(f.binding.tenantId, f.key)).toEqual({ renewed: true });
  } finally {
    await f.close();
  }
});
