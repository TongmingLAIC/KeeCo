import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, postgresEngine } from '@keeco/storage';
import {
  appStoreManifestSchema,
  type AppStoreManifest,
  type AppStoreOwner
} from '@keeco/contracts';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  SqlAppStoreCatalog,
  publicationBinding,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { isolatedAppStorePg, pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { testHost } from './helpers/app-store-preparation.js';
import { policyEvidence } from './helpers/app-store-admission.js';

const legacy: AppStoreManifest = {
  schemaVersion: 1,
  hosts: ['desktop'],
  capabilities: [],
  permissions: []
};
function composition(
  contains: { itemId: string; versionId: string }[],
  requires: { itemId: string; versionId: string }[],
  position = 'standalone'
) {
  return appStoreManifestSchema.parse({
    ...legacy,
    schemaVersion: 2,
    application: { position, display: 'application', domains: ['research'] },
    composition: {
      type: 'app-composition-v1',
      provides: [
        { key: 'agent', kind: 'agent', locator: { kind: 'artifact-path', path: 'agent.json' } }
      ],
      contains: contains.map(({ itemId, versionId }, i) => ({
        itemId,
        versionId,
        key: `part-${i}`
      })),
      requires: requires.map(({ itemId, versionId }) => ({ itemId, versionId })),
      uses: [{ key: 'model', kind: 'resource', capabilityKey: 'model.inference' }],
      entrypoints: [{ key: 'start', componentKey: 'agent', action: 'use-in-session' }]
    }
  });
}
async function fixture(backend: 'sqlite' | 'pg') {
  const owner: AppStoreOwner = { kind: 'account', id: newEntityId() };
  let catalog: AppStoreCatalog, store: AppStoreInstallations, close: () => Promise<void>;
  let reopen: () => Promise<{
    catalog: AppStoreCatalog;
    store: AppStoreInstallations;
    close(): Promise<void>;
  }>;
  if (backend === 'pg') {
    const f = await isolatedAppStorePg();
    ({ catalog, store, close } = f);
    reopen = async () => ({
      catalog: new SqlAppStoreCatalog(postgresEngine(f.peer)),
      store: pgAppStoreInstallations(f.peer, f.options),
      close: async () => {}
    });
  } else {
    const root = await mkdtemp(join(tmpdir(), 'keeco-composition-'));
    let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
    store = await openSqliteAppStoreInstallations(db);
    reopen = async () => {
      // The local owner is exclusive: restart it instead of opening a second owner.
      await db.close();
      db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
      catalog = await openSqliteAppStoreCatalog(db);
      store = await openSqliteAppStoreInstallations(db);
      return { catalog, store, close: async () => {} };
    };
    close = async () => {
      await db.close();
      await rm(root, { recursive: true, force: true });
    };
  }
  async function version(manifest: AppStoreManifest, itemId?: string) {
    const item = itemId
      ? (await catalog.getItem(owner, itemId))!
      : await catalog.createItem(owner, {
          kind: 'agent',
          name: 'Composition',
          summary: '',
          publisherName: 'Isolated',
          visibility: 'public'
        });
    const value = await catalog.appendVersion(owner, item.id, {
      label: `test-${item.head.revision}`,
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest
    });
    // Trusted storage fixture: no scanner, platform or execution readiness claim.
    await catalog.publish(owner, item.id, value.id, item.head.revision);
    return { itemId: item.id, versionId: value.id, version: value };
  }
  return { owner, catalog, store, close, version, reopen };
}

for (const backend of ['sqlite', 'pg'] as const) {
  it(`${backend}: retains old identity/bytes and includes delivered versions in publication and saved plans`, async () => {
    const f = await fixture(backend);
    try {
      const old = await f.version(legacy),
        child = await f.version(legacy),
        required = await f.version(legacy);
      const before = JSON.stringify(await f.catalog.getVersion(f.owner, old.itemId, old.versionId));
      const root = await f.version(composition([child], [required]), old.itemId);
      const input = { itemId: root.itemId, versionId: root.versionId, host: 'desktop' as const };
      const declarations = await f.store.configurationGraph(f.owner, input, testHost);
      expect(declarations.graph.map((n) => n.itemId)).toEqual([
        root.itemId,
        child.itemId,
        required.itemId
      ]);
      expect(declarations.graph[0]!.dependencies).toEqual(
        [child, required].map(({ itemId, versionId }) => ({ itemId, versionId }))
      );
      const plan = await f.store.createPlan(
        f.owner,
        { ...input, versionPolicy: 'fixed', configuration: [] },
        testHost
      );
      expect(await f.store.getPlan(f.owner, plan.id)).toEqual(plan);
      expect(plan.graph.map((n) => n.itemId)).toEqual(declarations.graph.map((n) => n.itemId));
      const binding = await publicationBinding(f.catalog, f.owner, root.itemId, root.versionId);
      expect(binding.graph.map((n) => n.itemId).sort()).toEqual(
        plan.graph.map((n) => n.itemId).sort()
      );
      expect(JSON.stringify(await f.catalog.getVersion(f.owner, old.itemId, old.versionId))).toBe(
        before
      );
      const reopened = await f.reopen();
      try {
        expect(await reopened.store.getPlan(f.owner, plan.id)).toEqual(plan);
        expect(
          await publicationBinding(reopened.catalog, f.owner, root.itemId, root.versionId)
        ).toEqual(binding);
      } finally {
        await reopened.close();
      }
      await reopened.catalog.revokeVersion(f.owner, child.itemId, child.versionId, 1);
      await expect(
        reopened.store.createPlan(
          f.owner,
          { ...input, versionPolicy: 'fixed', configuration: [] },
          testHost
        )
      ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
      await expect(
        publicationBinding(reopened.catalog, f.owner, root.itemId, root.versionId)
      ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
    } finally {
      await f.close();
    }
  });

  it.each(['builtin', 'os'])(
    `${backend}: a developer proof cannot promote an application to %s infrastructure`,
    async (position) => {
      const f = await fixture(backend);
      try {
        const item = await f.catalog.createItem(f.owner, {
          kind: 'plugin',
          name: 'Claim',
          summary: '',
          publisherName: 'Isolated',
          visibility: 'owner'
        });
        const version = await f.catalog.appendVersion(f.owner, item.id, {
          label: 'draft',
          artifactDigest: `sha256:${'a'.repeat(64)}`,
          manifest: composition([], [], position)
        });
        const binding = await publicationBinding(f.catalog, f.owner, item.id, version.id);
        await expect(
          f.catalog.publishAdmitted(f.owner, item.id, version.id, 0, {
            id: newEntityId(),
            acceptedAt: new Date().toISOString(),
            evidence: policyEvidence(binding)
          })
        ).rejects.toMatchObject({ code: 'app_store_admission_denied' });
        expect((await f.catalog.getItem(f.owner, item.id))!.head.versionId).toBeNull();
      } finally {
        await f.close();
      }
    }
  );
  it.each(['private', 'unpublished'] as const)(
    `${backend}: contained %s versions remain unavailable to the original authority`,
    async (reason) => {
      const f = await fixture(backend);
      try {
        const owner =
          reason === 'private' ? { kind: 'account' as const, id: newEntityId() } : f.owner;
        const item = await f.catalog.createItem(owner, {
          kind: 'skill',
          name: 'Hidden',
          summary: '',
          publisherName: 'Isolated',
          visibility: 'owner'
        });
        const version = await f.catalog.appendVersion(owner, item.id, {
          label: 'hidden',
          artifactDigest: `sha256:${'a'.repeat(64)}`,
          manifest: legacy
        });
        if (reason === 'private') await f.catalog.publish(owner, item.id, version.id, 0);
        const root = await f.version(composition([{ itemId: item.id, versionId: version.id }], []));
        const input = {
          itemId: root.itemId,
          versionId: root.versionId,
          host: 'desktop' as const,
          versionPolicy: 'fixed' as const,
          configuration: []
        };
        const code = reason === 'private' ? 'app_store_not_found' : 'app_store_unpublished';
        await expect(f.store.createPlan(f.owner, input, testHost)).rejects.toMatchObject({ code });
        await expect(
          publicationBinding(f.catalog, f.owner, root.itemId, root.versionId)
        ).rejects.toMatchObject({ code });
      } finally {
        await f.close();
      }
    }
  );
}
