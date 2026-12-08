import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  appStoreManifestSchema,
  type AppStoreKind,
  type AppStoreManifest,
  type AppStoreOwner
} from '@keeco/contracts';
import {
  AppStoreManagementService,
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { isolatedAppStorePg } from './helpers/app-store-pg.js';
import { testHost, testScope, testReceipt } from './helpers/app-store-preparation.js';
import { registerPluginResourceRoutes } from '../apps/api/dist/plugin-resources.js';

const legacy: AppStoreManifest = {
  schemaVersion: 1,
  hosts: ['desktop'],
  capabilities: [],
  permissions: []
};
function composed(
  position = 'standalone',
  display = 'application',
  contains: { itemId: string; versionId: string }[] = [],
  requires: { itemId: string; versionId: string }[] = []
) {
  return appStoreManifestSchema.parse({
    ...legacy,
    schemaVersion: 2,
    application: { position, display, domains: ['research'] },
    composition: {
      type: 'app-composition-v1',
      provides: [
        { key: 'agent', kind: 'agent', locator: { kind: 'export', symbol: 'agent' } },
        { key: 'agent2', kind: 'agent', locator: { kind: 'export', symbol: 'agent2' } }
      ],
      contains: contains.map(({ itemId, versionId }, i) => ({
        itemId,
        versionId,
        key: `part-${i}`
      })),
      requires: requires.map(({ itemId, versionId }) => ({ itemId, versionId })),
      uses: [{ key: 'model', kind: 'resource', capabilityKey: 'model.inference' }],
      entrypoints: [{ key: 'start', componentKey: 'agent', action: 'run' }]
    }
  });
}
async function fixture(backend: 'sqlite' | 'pg') {
  const owner: AppStoreOwner = { kind: 'account', id: newEntityId() };
  let catalog: AppStoreCatalog, store: AppStoreInstallations, close: () => Promise<void>;
  if (backend === 'pg') ({ catalog, store, close } = await isolatedAppStorePg());
  else {
    const root = await mkdtemp(join(tmpdir(), 'composition-catalog-'));
    const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
    store = await openSqliteAppStoreInstallations(db);
    close = async () => {
      await db.close();
      await rm(root, { recursive: true, force: true });
    };
  }
  const service = new AppStoreManagementService(catalog, store, {});
  async function publish(
    manifest: AppStoreManifest,
    kind: AppStoreKind = 'skill',
    subject = owner,
    visibility: 'public' | 'owner' = 'public',
    itemId?: string
  ) {
    const item = itemId
      ? (await catalog.getItem(subject, itemId))!
      : await catalog.createItem(subject, {
          kind,
          name: 'Research',
          summary: 'Published application',
          publisherName: 'Isolated',
          visibility
        });
    const version = await catalog.appendVersion(subject, item.id, {
      label: `${item.head.revision}`,
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest
    });
    // Trusted storage fixture, not scanner or real runtime readiness evidence.
    await catalog.publish(subject, item.id, version.id, item.head.revision);
    return { itemId: item.id, versionId: version.id };
  }
  return { owner, catalog, service, store, publish, close };
}
for (const backend of ['sqlite', 'pg'] as const) {
  it(`${backend}: exposes composition positioning through the original authenticated HTTP catalog`, async () => {
    const f = await fixture(backend);
    const app = Fastify();
    try {
      registerPluginResourceRoutes(app, {
        service: f.service,
        principal: () => ({ owner: f.owner }),
        preparationTarget: async () => testHost
      });
      await f.publish(composed('external', 'component'));
      const root = await f.publish(composed('external'));
      const response = await app.inject(
        '/api/v1/plugin-resources/items?category=external-app&limit=1'
      );
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject([
        {
          item: { id: root.itemId, kind: 'skill' },
          application: { position: 'external', display: 'application' },
          compositionTypes: ['agent']
        }
      ]);
      expect(response.json()).toHaveLength(1);
      const detail = await app.inject(`/api/v1/plugin-resources/items/${root.itemId}`);
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        version: { id: root.versionId },
        application: { position: 'external' },
        compositionTypes: ['agent'],
        installAvailable: false,
        installationHosts: []
      });
    } finally {
      await app.close();
      await f.close();
    }
  });
  it(`${backend}: derives update visibility from the candidate application instead of historical kind`, async () => {
    const f = await fixture(backend);
    try {
      const old = await f.publish(legacy, 'system-app');
      const plan = await f.store.createPlan(
        f.owner,
        { ...old, host: 'desktop', versionPolicy: 'fixed', configuration: [] },
        testHost
      );
      await f.store.commit(f.owner, plan.id, 'install');
      const operation = await f.store.claimPreparation(30000, await testScope(f.store, f.owner));
      expect(
        await f.store.completePreparation(
          operation!.id,
          operation!.attempt,
          testReceipt(operation, { kind: 'domain', reference: 'protocol-fixture' }),
          await testScope(f.store, f.owner)
        )
      ).toBe(true);
      const before = await f.store.list(f.owner);
      await f.publish(composed('external'), 'system-app', f.owner, 'public', old.itemId);
      expect(await f.service.updates(f.owner)).toEqual({ itemIds: [old.itemId] });
      await f.publish(composed('builtin'), 'system-app', f.owner, 'public', old.itemId);
      expect(await f.service.updates(f.owner)).toEqual({ itemIds: [] });
      await f.publish(
        composed('standalone', 'component'),
        'system-app',
        f.owner,
        'public',
        old.itemId
      );
      expect(await f.service.updates(f.owner)).toEqual({ itemIds: [] });
      expect(await f.store.list(f.owner)).toEqual(before);
    } finally {
      await f.close();
    }
  });
  for (const withPublishedHead of [false, true]) {
    it(`${backend}: rejects an unpublished contained version (published sibling: ${withPublishedHead})`, async () => {
      const f = await fixture(backend);
      try {
        const item = await f.catalog.createItem(f.owner, {
          kind: 'model',
          name: 'Private draft',
          summary: '',
          publisherName: 'Isolated',
          visibility: 'public'
        });
        if (withPublishedHead) await f.publish(legacy, 'model', f.owner, 'public', item.id);
        const draft = await f.catalog.appendVersion(f.owner, item.id, {
          label: 'draft',
          artifactDigest: `sha256:${'a'.repeat(64)}`,
          manifest: legacy
        });
        const root = await f.publish(
          composed('standalone', 'application', [{ itemId: item.id, versionId: draft.id }])
        );
        await expect(f.service.detail(f.owner, root.itemId)).rejects.toMatchObject({
          code: 'app_store_unpublished'
        });
      } finally {
        await f.close();
      }
    });
  }
  it(`${backend}: returns the same published version used to filter a page during a head change`, async () => {
    const f = await fixture(backend);
    try {
      const old = await f.publish(legacy, 'os-app');
      const getVersion = f.catalog.getVersion.bind(f.catalog);
      let changed = false;
      f.catalog.getVersion = async (owner, itemId, versionId) => {
        const captured = await getVersion(owner, itemId, versionId);
        if (!changed && itemId === old.itemId && versionId === old.versionId) {
          changed = true;
          await f.publish(composed('external'), 'os-app', f.owner, 'public', old.itemId);
        }
        return captured;
      };
      const page = await f.service.browse(f.owner, { category: 'os-app' });
      expect(page.map((row) => row.version.id)).toEqual([old.versionId]);
      expect(page[0]).toMatchObject({ application: { position: 'os' } });
    } finally {
      await f.close();
    }
  });
  it(`${backend}: rejects a withdrawn contained publication without hiding the root`, async () => {
    const f = await fixture(backend);
    try {
      const child = await f.publish(legacy);
      const root = await f.publish(composed('standalone', 'application', [child]));
      await f.catalog.withdraw(f.owner, child.itemId, 1);
      await expect(f.service.detail(f.owner, root.itemId)).rejects.toMatchObject({
        code: 'app_store_unpublished'
      });
      expect((await f.catalog.getItem(f.owner, root.itemId))?.head.versionId).toBe(root.versionId);
    } finally {
      await f.close();
    }
  });
  it(`${backend}: filters application position before cursor pagination despite historical kind`, async () => {
    const f = await fixture(backend);
    try {
      await f.publish(composed('standalone'), 'external-app');
      await f.publish(composed('external', 'component'));
      const first = await f.publish(composed('external'));
      await f.publish(composed('standalone'));
      const second = await f.publish(composed('external'), 'agent');
      const page = await f.service.browse(f.owner, { category: 'external-app', limit: 1 });
      expect(page.map((r) => r.item.id)).toEqual([first.itemId]);
      expect(page[0]).toMatchObject({
        application: { position: 'external', display: 'application', domains: ['research'] },
        compositionTypes: ['agent']
      });
      await f.catalog.withdraw(f.owner, first.itemId, 1);
      expect(
        (
          await f.service.browse(f.owner, {
            category: 'external-app',
            limit: 1,
            after: first.itemId
          })
        ).map((r) => r.item.id)
      ).toEqual([second.itemId]);
    } finally {
      await f.close();
    }
  });
  it(`${backend}: projects all application positions without rewriting legacy category semantics`, async () => {
    const f = await fixture(backend);
    try {
      const builtin = await f.publish(composed('builtin'));
      const os = await f.publish(composed('os'));
      const old = await f.publish(legacy, 'system-app');
      expect(
        (await f.service.browse(f.owner, { category: 'builtin-app' })).map((r) => r.item.id)
      ).toEqual([builtin.itemId, old.itemId]);
      expect(
        (await f.service.browse(f.owner, { category: 'os-app' })).map((r) => r.item.id)
      ).toEqual([os.itemId]);
      expect((await f.catalog.getItem(f.owner, builtin.itemId))?.kind).toBe('skill');
      expect(
        (await f.service.browse(f.owner, { kind: 'system-app' })).map((r) => r.item.id)
      ).toEqual([old.itemId]);
    } finally {
      await f.close();
    }
  });
  it(`${backend}: projects delivered types from pinned contained versions without dependency or usage tags`, async () => {
    const f = await fixture(backend);
    try {
      const model = await f.publish(legacy, 'model');
      const skill = await f.publish({ ...legacy, dependencies: [model] }, 'skill');
      const workflowManifest = composed('standalone', 'component');
      if (workflowManifest.schemaVersion !== 2) throw new Error('v2 required');
      workflowManifest.composition.provides = [
        { key: 'flow', kind: 'workflow', locator: { kind: 'export', symbol: 'flow' } }
      ];
      workflowManifest.composition.entrypoints = [];
      const workflow = await f.publish(workflowManifest, 'plugin');
      const root = await f.publish(
        composed('standalone', 'application', [skill, workflow], [model]),
        'plugin'
      );
      await f.publish(
        composed('standalone', 'component'),
        'skill',
        f.owner,
        'public',
        skill.itemId
      );
      expect(await f.service.detail(f.owner, root.itemId)).toMatchObject({
        compositionTypes: ['agent', 'skill', 'workflow'],
        installAvailable: false
      });
      expect(
        (await f.service.browse(f.owner, {})).find((r) => r.item.id === root.itemId)
          ?.compositionTypes
      ).toEqual(['agent', 'skill', 'workflow']);
      expect(await f.service.detail(f.owner, workflow.itemId)).toMatchObject({
        catalogListed: false,
        compositionTypes: ['workflow']
      });
      expect((await f.service.browse(f.owner, {})).some((r) => r.item.id === workflow.itemId)).toBe(
        false
      );
    } finally {
      await f.close();
    }
  });
  it(`${backend}: rejects revoked contained versions instead of returning partial tags`, async () => {
    const f = await fixture(backend);
    try {
      const child = await f.publish(legacy);
      const root = await f.publish(composed('standalone', 'application', [child]));
      await f.catalog.revokeVersion(f.owner, child.itemId, child.versionId, 1);
      await expect(f.service.detail(f.owner, root.itemId)).rejects.toMatchObject({
        code: 'app_store_version_revoked'
      });
    } finally {
      await f.close();
    }
  });
  it(`${backend}: rejects foreign private contained versions without leaking their types`, async () => {
    const f = await fixture(backend);
    try {
      const foreign: AppStoreOwner = { kind: 'account', id: newEntityId() };
      const child = await f.publish(legacy, 'model', foreign, 'owner');
      const root = await f.publish(composed('standalone', 'application', [child]));
      await expect(f.service.detail(f.owner, root.itemId)).rejects.toMatchObject({
        code: 'app_store_not_found'
      });
    } finally {
      await f.close();
    }
  });
}
