import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  appStoreManifestSchema,
  type AppStoreManifest,
  type AppStoreOperation,
  type AppStoreOwner
} from '@keeco/contracts';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { isolatedAppStorePg, pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { testHost, testScope, testReceipt } from './helpers/app-store-preparation.js';
import { preparationReceipt } from '../packages/plugin-platform/dist/resources/preparation-binding.js';

const legacy: AppStoreManifest = {
  schemaVersion: 1,
  hosts: ['desktop'],
  capabilities: [],
  permissions: []
};
function composed(child: { itemId: string; versionId: string }) {
  return appStoreManifestSchema.parse({
    ...legacy,
    schemaVersion: 2,
    application: { position: 'standalone', display: 'application', domains: [] },
    composition: {
      type: 'app-composition-v1',
      provides: [
        { key: 'agent', kind: 'agent', locator: { kind: 'export', symbol: 'agent' } },
        { key: 'flow', kind: 'workflow', locator: { kind: 'export', symbol: 'flow' } }
      ],
      contains: [{ ...child, key: 'skill' }],
      requires: [],
      uses: [],
      entrypoints: []
    }
  });
}
async function fixture(backend: 'sqlite' | 'pg') {
  const owner: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
  let catalog: AppStoreCatalog, store: AppStoreInstallations;
  let close: () => Promise<void>, reopen: () => Promise<void>;
  let saveRetainedOperation: (operation: AppStoreOperation) => Promise<void>;
  if (backend === 'pg') {
    const f = await isolatedAppStorePg();
    ({ catalog, store, close } = f);
    saveRetainedOperation = async (operation) => {
      await f.pool.query(
        'UPDATE plugin_resource_install_operations SET record_json=$1,event_id=$3 WHERE id=$2',
        [JSON.stringify(operation), operation.id, newEntityId()]
      );
    };
    reopen = async () => {
      store = pgAppStoreInstallations(f.peer, f.options);
    };
  } else {
    const root = await mkdtemp(join(tmpdir(), 'composition-receipt-'));
    let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
    store = await openSqliteAppStoreInstallations(db);
    saveRetainedOperation = async (operation) => {
      await db.query(
        'UPDATE plugin_resource_install_operations SET record_json=?,event_id=? WHERE id=?',
        [JSON.stringify(operation), newEntityId(), operation.id]
      );
    };
    reopen = async () => {
      await db.close();
      db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
      catalog = await openSqliteAppStoreCatalog(db);
      store = await openSqliteAppStoreInstallations(db);
    };
    close = async () => {
      await db.close();
      await rm(root, { recursive: true, force: true });
    };
  }
  async function publish(manifest: AppStoreManifest, itemId?: string) {
    const item = itemId
      ? (await catalog.getItem(owner, itemId))!
      : await catalog.createItem(owner, {
          kind: 'skill',
          name: 'Receipt protocol',
          summary: '',
          publisherName: 'Isolated',
          visibility: 'owner'
        });
    const version = await catalog.appendVersion(owner, item.id, {
      label: `${item.head.revision}`,
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest
    });
    await catalog.publish(owner, item.id, version.id, item.head.revision);
    return { itemId: item.id, versionId: version.id };
  }
  async function prepare(ref: { itemId: string; versionId: string }, key: string) {
    const plan = await store.createPlan(
      owner,
      { ...ref, host: 'desktop', versionPolicy: 'fixed', configuration: [] },
      testHost
    );
    const pending = await store.commit(owner, plan.id, key);
    const scope = await testScope(store, owner);
    const operation = (await store.claimPreparation(30000, scope))!;
    return { pending, scope, operation, plan };
  }
  return {
    owner,
    get catalog() {
      return catalog;
    },
    get store() {
      return store;
    },
    close,
    reopen,
    publish,
    prepare,
    saveRetainedOperation
  };
}
type Part = { itemId: string; versionId: string; componentKey: string | null };
function receipt(operation: AppStoreOperation, parts?: Part[]) {
  const evidence = testReceipt(operation, {
    kind: 'cordis',
    reference: 'composition-protocol-only'
  });
  return {
    ...evidence,
    preparation: {
      ...evidence.preparation!,
      implementations: evidence.preparation!.implementations.map((implementation) => ({
        ...implementation,
        ...(parts ? { parts } : {})
      }))
    }
  };
}
function parts(
  root: { itemId: string; versionId: string },
  child: { itemId: string; versionId: string }
): Part[] {
  return [
    { ...root, componentKey: 'agent' },
    { ...root, componentKey: 'flow' },
    { ...child, componentKey: null }
  ];
}
for (const backend of ['sqlite', 'pg'] as const) {
  it(`${backend}: keeps failed composition obligations available for cleanup after source revocation`, async () => {
    const f = await fixture(backend);
    try {
      const child = await f.publish(legacy),
        root = await f.publish(composed(child));
      const c = await f.prepare(root, 'install');
      expect(
        await f.store.failPreparation(c.operation.id, c.operation.attempt, 'part_failed', c.scope)
      ).toBe(true);
      await f.catalog.revokeVersion(f.owner, child.itemId, child.versionId, 1);
      const installed = (await f.store.get(f.owner, c.pending.installation.id))!;
      expect(installed.effectiveRevisionId).toBeNull();
      await f.store.control(f.owner, installed.id, {
        action: 'uninstall',
        expectedRevision: installed.controlRevision,
        idempotencyKey: 'failed-cleanup'
      });
      const scope = await testScope(f.store, f.owner);
      const cleanup = (await f.store.claimPreparation(30000, scope))!;
      await expect(
        f.store.completePreparation(
          cleanup.id,
          cleanup.attempt,
          receipt(cleanup, parts(root, child).slice(0, 2)),
          scope
        )
      ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      expect(
        await f.store.completePreparation(
          cleanup.id,
          cleanup.attempt,
          receipt(cleanup, parts(root, child)),
          scope
        )
      ).toBe(true);
      expect((await f.store.get(f.owner, installed.id))?.realizationState).toBe('uninstalled');
    } finally {
      await f.close();
    }
  });
  it(`${backend}: refuses a whole-graph v1 receipt for a composed operation`, async () => {
    const f = await fixture(backend);
    try {
      const child = await f.publish(legacy),
        root = await f.publish(composed(child));
      const c = await f.prepare(root, 'install');
      await expect(
        f.store.completePreparation(
          c.operation.id,
          c.operation.attempt,
          receipt(c.operation),
          c.scope
        )
      ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      expect(
        (await f.store.get(f.owner, c.pending.installation.id))?.effectiveRevisionId
      ).toBeNull();
      expect((await f.store.getOperation(f.owner, c.operation.id))?.phase).toBe('preparing');
    } finally {
      await f.close();
    }
  });
  it(`${backend}: persists exact component obligations and rejects missing, duplicate or foreign part receipts`, async () => {
    const f = await fixture(backend);
    try {
      const child = await f.publish(legacy),
        root = await f.publish(composed(child));
      const c = await f.prepare(root, 'install');
      expect(c.operation.preparationBindings?.find((b) => b.itemId === root.itemId)).toMatchObject({
        components: [
          { key: 'agent', kind: 'agent' },
          { key: 'flow', kind: 'workflow' }
        ]
      });
      const expected = parts(root, child);
      for (const bad of [
        expected.slice(1),
        expected.slice(0, 2),
        [...expected, expected[0]!],
        [...expected, { ...root, componentKey: 'unknown' }],
        expected.map((p, i) => (i === 0 ? { ...p, versionId: newEntityId() } : p)),
        expected.map((p, i) => (i === 0 ? { ...p, componentKey: null } : p))
      ]) {
        await expect(
          f.store.completePreparation(
            c.operation.id,
            c.operation.attempt,
            receipt(c.operation, bad),
            c.scope
          )
        ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      }
      await f.reopen();
      expect((await f.store.getOperation(f.owner, c.operation.id))?.preparationBindings).toEqual(
        c.operation.preparationBindings
      );
      const valid = receipt(c.operation, expected);
      const implementation = valid.preparation.implementations[0]!;
      valid.preparation.implementations = [
        { ...implementation, parts: expected.slice(0, 1) },
        { ...implementation, incarnation: newEntityId(), parts: expected.slice(1) }
      ];
      expect(
        await f.store.completePreparation(c.operation.id, c.operation.attempt, valid, c.scope)
      ).toBe(true);
      const installed = await f.store.get(f.owner, c.pending.installation.id);
      expect(
        (await f.store.getRevision(f.owner, installed!.effectiveRevisionId!))?.evidence
      ).toEqual(valid);
    } finally {
      await f.close();
    }
  });
  it(`${backend}: retains the old effective revision until all update parts are acknowledged`, async () => {
    const f = await fixture(backend);
    try {
      const old = await f.publish(legacy),
        child = await f.publish(legacy);
      const initial = await f.prepare(old, 'install');
      expect(
        await f.store.completePreparation(
          initial.operation.id,
          initial.operation.attempt,
          receipt(initial.operation),
          initial.scope
        )
      ).toBe(true);
      const prior = await f.store.get(f.owner, initial.pending.installation.id);
      const root = await f.publish(composed(child), old.itemId);
      const update = await f.prepare(root, 'update');
      const all = parts(root, child);
      await expect(
        f.store.completePreparation(
          update.operation.id,
          update.operation.attempt,
          receipt(update.operation, all.slice(1)),
          update.scope
        )
      ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      expect((await f.store.get(f.owner, prior!.id))?.effectiveRevisionId).toBe(
        prior!.effectiveRevisionId
      );
      expect(
        await f.store.completePreparation(
          update.operation.id,
          update.operation.attempt,
          receipt(update.operation, all),
          update.scope
        )
      ).toBe(true);
      expect((await f.store.get(f.owner, prior!.id))?.effectiveRevisionId).not.toBe(
        prior!.effectiveRevisionId
      );
      const current = (await f.store.get(f.owner, prior!.id))!;
      await f.store.control(f.owner, current.id, {
        action: 'uninstall',
        expectedRevision: current.controlRevision,
        idempotencyKey: 'uninstall'
      });
      const scope = await testScope(f.store, f.owner);
      const cleanup = (await f.store.claimPreparation(30000, scope))!;
      // Cleanup covers both the retained old version and the new composed graph.
      await expect(
        f.store.completePreparation(cleanup.id, cleanup.attempt, receipt(cleanup, all), scope)
      ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      await f.reopen();
      expect(
        await f.store.completePreparation(
          cleanup.id,
          cleanup.attempt,
          receipt(cleanup, [...all, { ...old, componentKey: null }]),
          scope
        )
      ).toBe(true);
      expect((await f.store.get(f.owner, current.id))?.realizationState).toBe('uninstalled');
    } finally {
      await f.close();
    }
  });
  it(`${backend}: refuses an implementation with no acknowledged part in a composed receipt`, async () => {
    const f = await fixture(backend);
    try {
      const child = await f.publish(legacy),
        root = await f.publish(composed(child));
      const c = await f.prepare(root, 'install');
      const value = receipt(c.operation, parts(root, child));
      value.preparation.implementations.push({
        ...receipt(c.operation).preparation.implementations[0]!,
        incarnation: newEntityId()
      });
      await expect(
        f.store.completePreparation(c.operation.id, c.operation.attempt, value, c.scope)
      ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
    } finally {
      await f.close();
    }
  });
  it(`${backend}: derives missing composition metadata from the immutable plan without rewriting retained bindings`, async () => {
    const f = await fixture(backend);
    try {
      const child = await f.publish(legacy),
        root = await f.publish(composed(child));
      const c = await f.prepare(root, 'install');
      const retained = {
        ...c.operation,
        preparationBindings: c.operation.preparationBindings!.map(
          ({ itemId, versionId, artifactDigest }) => ({ itemId, versionId, artifactDigest })
        )
      };
      expect(() => preparationReceipt(retained, receipt(retained), c.plan)).toThrow(
        'app_store_receipt_invalid'
      );
      const value = receipt(retained, parts(root, child));
      expect(preparationReceipt(retained, value, c.plan)).toEqual(value);
      await f.saveRetainedOperation(retained);
      expect(await f.store.completePreparation(retained.id, retained.attempt, value, c.scope)).toBe(
        true
      );
      const installed = (await f.store.get(f.owner, c.pending.installation.id))!;
      await f.store.control(f.owner, installed.id, {
        action: 'uninstall',
        expectedRevision: installed.controlRevision,
        idempotencyKey: 'retained-cleanup'
      });
      const scope = await testScope(f.store, f.owner);
      const cleanup = (await f.store.claimPreparation(30000, scope))!;
      // Also cover cleanup already queued by the earlier protocol version.
      cleanup.preparationBindings = cleanup.preparationBindings!.map(
        ({ itemId, versionId, artifactDigest }) => ({ itemId, versionId, artifactDigest })
      );
      await f.saveRetainedOperation(cleanup);
      await expect(
        f.store.completePreparation(cleanup.id, cleanup.attempt, receipt(cleanup), scope)
      ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      expect(
        await f.store.completePreparation(
          cleanup.id,
          cleanup.attempt,
          receipt(cleanup, parts(root, child)),
          scope
        )
      ).toBe(true);
    } finally {
      await f.close();
    }
  });
}
