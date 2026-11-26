import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { openComposition } from '@keeco/plugins/composition';
import { toBundlePackageSupply } from '@keeco/imports';
import {
  permissionControlPlugin,
  permissionControlProjection
} from '@keeco/plugins/permission-control';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { SessionCommandPlugins } from '../apps/api/src/session-command-plugins.js';
import { createLocalSkillServices } from '../apps/api/src/local-skills.js';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  InMemoryPluginPlatformStore,
  StandardPluginService,
  SqliteStandardPluginStore,
  type StandardActor,
  type StandardAssetRecord,
  type StandardPluginStore,
  type StandardPackageSupply
} from '@keeco/plugin-platform';
import {
  HostBundleOwner,
  initializeHostBundle,
  readHostBundle,
  restoreLocalBundleResources
} from '../apps/api/src/builtin-bundles.js';

it('preserves the permission plugin stop and uninstall across provisioning and allows explicit reinstall', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const bundle = await readHostBundle('permission-control');
  const context = new Context();
  const composition = openComposition(
    context,
    bundle.entries.map((entry) => ({ ...entry, disabled: true }))
  );
  const owner: HostBundleOwner = new HostBundleOwner({
    bundles: [bundle],
    composition,
    platform: 'desktop',
    service: (): StandardPluginService => service
  });
  const commands = new SessionCommandPlugins(
    context,
    (id) => owner.lifetime(bundle.supply.packageKey, id).active
  );
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: { 'bundle-host': owner, 'session-command': commands }
  });
  commands.setService(service);
  const permissionCommand = async () =>
    (await commands.list(actor)).find((command) => command.id === 'permission');
  const activityAvailable = () => composition.snapshot()[0]?.runtime?.ui?.active;
  try {
    await composition.mountAll([
      {
        name: bundle.supply.packageKey,
        plugin: permissionControlPlugin,
        projection: permissionControlProjection
      }
    ]);
    expect(activityAvailable()).toBe(false);
    expect(await permissionCommand()).toBeUndefined();
    const installed = await initializeHostBundle(service, actor, bundle);
    expect(installed.observedState).toBe('active');
    expect(activityAvailable()).toBe(true);
    expect(await permissionCommand()).toMatchObject({
      command: '/permission',
      plugin: bundle.supply.packageKey
    });
    expect(
      (await service.listInstallations(actor)).map(({ revision }) => revision.packageKey)
    ).not.toContain('keeco-command-permission');

    const stopped = await service.disable(actor, installed.id, installed.controlVersion);
    expect(activityAvailable()).toBe(false);
    expect(await permissionCommand()).toBeUndefined();
    expect(await initializeHostBundle(service, actor, bundle)).toEqual(stopped);

    const removed = await service.revoke(actor, stopped.id, stopped.controlVersion, 'uninstall');
    expect(await initializeHostBundle(service, actor, bundle)).toEqual(removed);
    expect(activityAvailable()).toBe(false);

    const options = { enabled: false, reinstallKey: 'explicit-reinstall' };
    const reinstalled = await initializeHostBundle(service, actor, bundle, options);
    expect(reinstalled.id).not.toBe(installed.id);
    expect(reinstalled.observedState).toBe('installed_disabled');
    expect(await initializeHostBundle(service, actor, bundle, options)).toEqual(reinstalled);
    await service.enable(actor, reinstalled.id, reinstalled.controlVersion);
    expect(activityAvailable()).toBe(true);
    expect(await permissionCommand()).toBeDefined();
  } finally {
    await composition.dispose();
    await context.fiber.dispose();
  }
});

it('recovers a pre-index installation from identical bundle bytes without changing its identity or intent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-host-index-'));
  const db = await SqliteDatabase.open(join(dir, 'test.sqlite'));
  try {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const identity = { kind: 'local-owner' as const, id: newEntityId() };
    const store = await SqliteStandardPluginStore.open(db, async () => identity);
    const service = new StandardPluginService(store, {
      artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
      authority: { authorize: async () => true }
    });
    const bundle = await readHostBundle('codex');
    const legacy = structuredClone(bundle);
    delete legacy.supply.manifestIndex;
    const installed = await initializeHostBundle(service, actor, legacy, { enabled: false });
    const snapshot = await service.inspect(actor, installed.id);
    expect(snapshot.revision.manifestIndex?.root).toBe('Agent/keeco/codex');
    expect(snapshot.control.manifestBindings).toHaveLength(1);
    for (const replay of ['startup', 'completed import']) {
      await store.transactStandard(actor.tenantId, (state) => {
        delete state.revisions[0]!.manifestIndex;
        delete state.controls[0]!.manifestBindings;
      });
      if (replay === 'startup') await initializeHostBundle(service, actor, bundle);
      else await service.importPackage(actor, bundle.supply, 'host:' + bundle.supply.digest);
      const repaired = await service.inspect(actor, installed.id);
      expect(repaired.revision.manifestIndex).toEqual(snapshot.revision.manifestIndex);
      expect(repaired.installation).toEqual(installed);
      expect(repaired.control.manifestBindings).toEqual(snapshot.control.manifestBindings);
    }
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('assembles a host Bundle with the original Loader and fences reads/writes after a stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-builtin-bundle-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const identity = { kind: 'local-owner' as const, id: newEntityId() };
  const store = await SqliteStandardPluginStore.open(db, async () => identity);
  const bundle = await readHostBundle('data');
  const context = new Context();
  const composition = openComposition(
    context,
    bundle.entries.map((entry) => ({ ...entry, disabled: true }))
  );
  let starts = 0,
    stops = 0;
  let finishRelease: (() => void) | undefined;
  let beganRelease: (() => void) | undefined;
  let releaseGate: Promise<void> | undefined;
  await composition.mountAll([
    {
      name: '@keeco/plugins/data',
      plugin: {
        name: 'data-probe',
        apply(scope) {
          starts++;
          scope.effect(() => async () => {
            beganRelease?.();
            await releaseGate;
            stops++;
          });
        }
      }
    }
  ]);
  const owner: HostBundleOwner = new HostBundleOwner({
    bundles: [bundle],
    composition,
    platform: 'desktop',
    service: (): StandardPluginService => service
  });
  const service: StandardPluginService = new StandardPluginService(store, {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: {
      authorize: async (current) =>
        current.subjectId === actor.subjectId && current.tenantId === actor.tenantId
    },
    owners: { 'bundle-host': owner }
  });
  try {
    expect(starts).toBe(0);
    const installation = await initializeHostBundle(service, actor, bundle);
    expect(installation.observedState).toBe('active');
    expect(starts).toBe(1);
    const binding = await service.componentBinding(actor, installation.id, 'host');
    expect(owner.ready(installation.id, binding.resourceId)).toBe(true);
    expect(binding.packageKey).toBe('@keeco/plugins/data');
    const readBinding = (from: SqliteStandardPluginStore, userId = actor.subjectId) =>
      from.resolveUserComponent(
        actor.tenantId,
        userId,
        binding.packageKey,
        'host',
        installation.id
      );
    const admitted = await readBinding(store);
    expect(admitted?.binding).toEqual(binding);
    expect(admitted?.assets.length).toBeGreaterThan(0);
    // Reopen a populated v1 database with its original projection.
    await db.query('ALTER TABLE plugin_component_admissions DROP COLUMN assets');
    await db.query('ALTER TABLE plugin_component_admissions DROP COLUMN user_scope_id');
    await db.query(
      "DELETE FROM keeco_domain_migrations WHERE domain='standard-plugins' AND version>1"
    );
    await db.query("UPDATE keeco_schema_versions SET version=1 WHERE domain='standard-plugins'");
    const migrated = await SqliteStandardPluginStore.open(db, async () => identity);
    expect(await readBinding(migrated)).toEqual(admitted);
    expect(await readBinding(migrated, newEntityId())).toBeNull();
    expect(await migrated.installationScope(actor.tenantId, installation.id)).toEqual({
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    await db.query('CREATE TABLE example (value TEXT NOT NULL)');
    const guard = await store.componentUseGuard(actor.tenantId, binding);
    await db.withCommitGuard([guard], () =>
      db.query('INSERT INTO example(value) VALUES(?)', ['before'])
    );
    await expect(
      service.componentBinding({ ...actor, subjectId: newEntityId() }, installation.id, 'host')
    ).rejects.toThrow('authorized');

    releaseGate = new Promise<void>((resolve) => {
      finishRelease = resolve;
    });
    const releasing = new Promise<void>((resolve) => {
      beganRelease = resolve;
    });
    let settled = false;
    const stopping = service
      .disable(actor, installation.id, installation.controlVersion)
      .then((row) => {
        settled = true;
        return row;
      });
    await releasing;
    expect(settled).toBe(false);
    expect(owner.ready(installation.id, binding.resourceId)).toBe(false);
    await expect(
      db.withCommitGuard([guard], () => db.query('INSERT INTO example(value) VALUES(?)', ['stale']))
    ).rejects.toThrow('compare_and_swap');
    finishRelease!();
    const stopped = await stopping;
    expect(stopped.observedState).toBe('installed_disabled');
    expect(stops).toBe(1);
    expect(await readBinding(migrated)).toBeNull();
    expect((await db.query('SELECT value FROM example')).rows).toEqual([{ value: 'before' }]);
    expect((await initializeHostBundle(service, actor, bundle)).desiredState).toBe('disabled');
    expect(starts).toBe(1);
    const enabled = await service.enable(actor, installation.id, stopped.controlVersion);
    expect(enabled.observedState).toBe('active');
    expect(starts).toBe(2);
    const next = await service.componentBinding(actor, installation.id, 'host');
    expect(next.resourceId).not.toBe(binding.resourceId);
    await expect(db.withCommitGuard([guard], () => db.query('SELECT 1'))).rejects.toThrow(
      'compare_and_swap'
    );
    await db.withCommitGuard([await store.componentUseGuard(actor.tenantId, next)], () =>
      db.query('SELECT 1')
    );
    await service.setCodeApproval(actor, next.packageId, next.packageDigest, false);
    expect(owner.ready(installation.id, next.resourceId)).toBe(false);
    expect((await initializeHostBundle(service, actor, bundle)).desiredState).toBe('disabled');
  } finally {
    finishRelease?.();
    await composition.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Seed the previous release's durable records. New imports and installations reject these coordinates.
async function previousInstallation(
  store: StandardPluginStore,
  actor: StandardActor,
  artifacts: ArtifactService,
  supply: StandardPackageSupply,
  idempotencyKey: string,
  intent: 'enabled' | 'disabled' | 'revoked'
) {
  const owner = await store.ownerOf(actor.tenantId);
  const common = { owner, tenantId: actor.tenantId, createdAt: new Date().toISOString() };
  const id = newEntityId(),
    packageId = newEntityId();
  const assets: StandardAssetRecord[] = [];
  for (const file of supply.files) {
    const { record } = await artifacts.put({
      tenantId: actor.tenantId,
      createdBy: actor.subjectId,
      name: file.path,
      mediaType: file.mediaType,
      idempotencyKey: 'previous:' + file.path,
      expectedDigest: file.digest,
      content: (async function* () {
        yield file.content;
      })()
    });
    assets.push({
      path: file.path,
      digest: file.digest,
      artifactId: record.id,
      sizeBytes: file.content.length
    });
  }
  const active = intent === 'enabled';
  await store.transactStandard(actor.tenantId, (state) => {
    const { packageKey, digest, originalVersion, originalManifest, directories, components } =
      supply;
    state.revisions.push({
      ...common,
      packageId,
      packageKey,
      digest,
      originalVersion,
      originalManifest,
      directories,
      components,
      assets,
      sequence: 1
    });
    state.packages.push({
      ...common,
      id: packageId,
      packageKey,
      digest,
      sourceNamespace: 'bundle',
      version: 'content:' + digest,
      kind: 'bundle',
      trust: 'untrusted',
      manifest: { originalVersion, originalManifest },
      dependencies: [],
      status: 'available'
    });
    state.installations.push({
      ...common,
      id,
      packageId,
      idempotencyKey,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      desiredState: active ? 'enabled' : 'disabled',
      observedState: active ? 'active' : 'installed_disabled',
      controlVersion: active ? 2 : 1,
      activatedAt: active ? common.createdAt : null,
      revokedAt: null,
      revokeReason: null,
      lastError: null,
      updatedAt: common.createdAt
    });
    state.controls.push({
      installationId: id,
      tenantId: actor.tenantId,
      phase: 'idle',
      operationId: null,
      operation: null,
      targetPackageId: null,
      reason: null,
      acquisitions: active
        ? [
            {
              key: id + ':2:host',
              componentId: 'host',
              packageId,
              controlVersion: 2,
              resourceId: newEntityId(),
              released: false
            }
          ]
        : []
    });
    state.audits.push({
      id: newEntityId(),
      tenantId: actor.tenantId,
      actorId: actor.subjectId,
      actorKind: actor.subjectKind,
      installationId: null,
      packageId: null,
      at: common.createdAt,
      action: intent === 'revoked' ? 'code_revoked' : 'code_approved',
      detail: { packageId, digest }
    });
  });
  return { id, packageId, controlVersion: active ? 2 : 1 };
}

it.each(['enabled', 'disabled', 'revoked'] as const)(
  'synchronizes shipped content on the original %s desktop installation',
  async (intent) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-bundle-update-'));
    const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
    try {
      const actor = {
        tenantId: newEntityId(),
        subjectId: newEntityId(),
        subjectKind: 'user' as const
      };
      const identity = { kind: 'local-owner' as const, id: newEntityId() };
      const store = await SqliteStandardPluginStore.open(db, async () => identity);
      const artifacts = new ArtifactService(
        new InMemoryArtifactMetaStore(),
        new InMemoryBlobStore()
      );
      await SqliteRunStore.open(db);
      const skills = await createLocalSkillServices(db, artifacts);
      const service = new StandardPluginService(store, {
        artifacts,
        authority: { authorize: async () => true },
        owners: {
          'agent-skill': skills.owner,
          'bundle-host': {
            acquire: async (context) => ({
              resourceId: newEntityId(),
              acquisitionKey: context.acquisitionKey
            }),
            release: async () => {}
          }
        }
      });
      const bundle = await readHostBundle('klein');
      const oldSupply = toBundlePackageSupply([
        ...bundle.supply.files.filter((file) => file.path !== 'package.json'),
        {
          path: 'package.json',
          content: new TextEncoder().encode(
            JSON.stringify({
              ...bundle.supply.originalManifest,
              name: '@keeco/bundle-klein',
              keeco: { runtime: { schemaVersion: 1, bundle: { patch: ['cordis.patch.yml'] } } }
            })
          )
        },
        { path: 'release-note.txt', content: new TextEncoder().encode('Earlier desktop release') }
      ]);
      const original = await previousInstallation(
        store,
        actor,
        artifacts,
        oldSupply,
        'host:' + oldSupply.packageKey,
        intent
      );
      // On restart the old host factory is gone. Trying its persisted receipt
      // before syncing the shipped revision would let recovery disable the installation.
      expect(await restoreLocalBundleResources(service, actor, [bundle])).toEqual({
        restored: 0,
        failed: 0
      });
      const updated = await initializeHostBundle(service, actor, bundle, {
        syncShippedRevision: true
      });
      expect(updated).toMatchObject({
        id: original.id,
        desiredState: intent === 'enabled' ? 'enabled' : 'disabled',
        observedState: intent === 'enabled' ? 'active' : 'installed_disabled'
      });
      const versions = await service.listRevisions(actor);
      expect(new Set(versions.map((version) => version.digest))).toEqual(
        new Set([bundle.supply.digest, oldSupply.digest])
      );
      expect(versions.find((version) => version.packageId === updated.packageId)?.digest).toBe(
        bundle.supply.digest
      );
      expect(await restoreLocalBundleResources(service, actor, [bundle])).toEqual({
        restored: intent === 'enabled' ? 1 : 0,
        failed: 0
      });
      expect(
        await initializeHostBundle(service, actor, bundle, { syncShippedRevision: true })
      ).toEqual(updated);
      expect(await service.listInstallations(actor)).toMatchObject([
        { codeApproved: intent === 'enabled' }
      ]);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each([
  'appweave-mcp',
  '@keeco/plugins/http-request',
  '@keeco/bundle-http-request',
  '@keeco/http-request'
])('does not restore or advertise a retired installation at %s', async (packageKey) => {
  const actor: StandardActor = {
    tenantId: newEntityId(),
    subjectKind: 'user',
    subjectId: newEntityId()
  };
  const store = new InMemoryPluginPlatformStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const service = new StandardPluginService(store, {
    artifacts,
    authority: { authorize: async () => true }
  });
  const fixture = await readHostBundle('klein');
  const supply = { ...fixture.supply, packageKey };
  const row = await previousInstallation(
    store,
    actor,
    artifacts,
    supply,
    'native-weave',
    'enabled'
  );
  expect(await service.listRevisions(actor)).toEqual([]);
  expect(await service.listInstallations(actor)).toEqual([]);
  expect(await service.updatablePackages(actor, new Map())).toEqual([]);
  expect(await service.restoreProcessResources(['bundle-host'])).toEqual({
    restored: 0,
    failed: 0
  });
  await expect(service.enable(actor, row.id, row.controlVersion)).rejects.toMatchObject({
    code: 'invalid_package'
  });
  await expect(service.importPackage(actor, supply, 'native-reimport')).rejects.toMatchObject({
    code: 'invalid_package'
  });
  expect((await service.inspect(actor, row.id)).revision.packageKey).toBe(packageKey);
});

it('isolates account Bundle admission while retaining the host-owned shared service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-shared-bundle-'));
  const db = await SqliteDatabase.open(join(root, 'owners.sqlite'));
  const actors = [0, 1].map(() => ({
    tenantId: newEntityId(),
    subjectId: newEntityId(),
    subjectKind: 'user' as const
  }));
  const identities = new Map(
    actors.map((actor) => [actor.tenantId, { kind: 'account' as const, id: newEntityId() }])
  );
  const store = await SqliteStandardPluginStore.open(db, async (tenant) => identities.get(tenant)!);
  const bundle = await readHostBundle('sessions');
  const composition = openComposition(new Context(), bundle.entries);
  let starts = 0,
    stops = 0;
  await composition.mountAll([
    {
      name: bundle.entries[0]!.name!,
      plugin: {
        name: 'shared-sessions',
        apply(ctx) {
          starts++;
          ctx.effect(() => () => {
            stops++;
          });
        }
      }
    }
  ]);
  const owner = new HostBundleOwner({
    bundles: [bundle],
    composition,
    platform: 'web',
    ownership: 'shared',
    service: () => service
  });
  const service: StandardPluginService = new StandardPluginService(store, {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: {
      authorize: async (actor) =>
        actors.some(
          (current) => current.tenantId === actor.tenantId && current.subjectId === actor.subjectId
        )
    },
    owners: { 'bundle-host': owner }
  });
  try {
    const installations = [];
    for (const actor of actors)
      installations.push(await initializeHostBundle(service, actor, bundle));
    const first = await service.componentBinding(actors[0]!, installations[0]!.id, 'host');
    const second = await service.componentBinding(actors[1]!, installations[1]!.id, 'host');
    const lifetime = owner.lifetime(bundle.supply.packageKey, first.installationId);
    let released = false;
    lifetime.onDispose(() => {
      released = true;
    });
    await service.disable(actors[0]!, first.installationId, first.controlVersion);
    expect(released).toBe(true);
    expect(lifetime.active).toBe(false);
    expect(owner.ready(first.installationId, first.resourceId)).toBe(false);
    expect(owner.ready(second.installationId, second.resourceId)).toBe(true);
    expect(composition.snapshot()[0]!.active).toBe(true);
    expect(starts).toBe(1);
    expect(stops).toBe(0);
    await expect(
      db.withCommitGuard([await store.componentUseGuard(actors[0]!.tenantId, second)], () =>
        db.query('SELECT 1')
      )
    ).rejects.toThrow('compare_and_swap');
    await db.withCommitGuard([await store.componentUseGuard(actors[1]!.tenantId, second)], () =>
      db.query('SELECT 1')
    );
    await service.disable(actors[1]!, second.installationId, second.controlVersion);
    expect(stops).toBe(0);
    await composition.dispose();
    expect(stops).toBe(1);
  } finally {
    await composition.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['preinstalled', 'imported'] as const)(
  'runs the same packaged Feishu module when %s',
  async (source) => {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const bundle = await readHostBundle('feishu');
    const directory = join(process.cwd(), 'dist/plugins/feishu');
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    const entry = await import(pathToFileURL(join(directory, manifest.main)).href);
    const context = new Context();
    const directoryReader = async () => ({ users: [], departments: [] });
    context.provide('@keeco/plugins/feishu.facilities', [
      { kind: 'web', connections: false, directory: directoryReader }
    ]);
    const composition = openComposition(
      context,
      bundle.entries.map((row) => ({ ...row, disabled: true }))
    );
    const host = new HostBundleOwner({
      bundles: [bundle],
      composition,
      platform: 'web',
      service: () => service
    });
    const service: StandardPluginService = new StandardPluginService(
      new InMemoryPluginPlatformStore(),
      {
        artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
        authority: { authorize: async () => true },
        owners: { 'bundle-host': host }
      }
    );
    try {
      await composition.mountAll([{ name: bundle.supply.packageKey, plugin: entry.default }]);
      if (source === 'imported') {
        const files = await Promise.all(
          bundle.supply.files.map(async ({ path }) => ({
            path,
            content: await readFile(join(directory, path))
          }))
        );
        const revision = await service.importPackage(
          actor,
          toBundlePackageSupply(files),
          'local-folder'
        );
        expect(revision.digest).toBe(bundle.supply.digest);
        await service.setCodeApproval(actor, revision.packageId, revision.digest, true);
        const installed = await service.install(actor, {
          packageId: revision.packageId,
          scopeKind: 'user',
          scopeId: actor.subjectId,
          idempotencyKey: 'imported-feishu'
        });
        await service.enable(actor, installed.id, installed.controlVersion);
      }
      const installed = await initializeHostBundle(service, actor, bundle);
      expect(await service.listInstallations(actor)).toHaveLength(1);
      expect(installed.observedState).toBe('active');
      expect(context.feishuDirectory).toBe(directoryReader);
      await service.disable(actor, installed.id, installed.controlVersion);
      expect(context.get('feishuDirectory')).toBeUndefined();
    } finally {
      await composition.dispose();
      await context.fiber.dispose();
    }
  }
);

it.each(['@keeco/bundle-feishu', '@keeco/feishu'])(
  'keeps a stored %s installation under manual control across the package rename',
  async (previousName) => {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const store = new InMemoryPluginPlatformStore();
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const service = new StandardPluginService(store, {
      artifacts,
      authority: { authorize: async () => true }
    });
    const bundle = await readHostBundle('feishu');
    const oldSupply = toBundlePackageSupply(
      bundle.supply.files.map((file) =>
        file.path === 'package.json'
          ? {
              ...file,
              content: new TextEncoder().encode(
                JSON.stringify({
                  ...bundle.supply.originalManifest,
                  name: previousName,
                  keeco: { runtime: { schemaVersion: 1, bundle: { patch: ['cordis.patch.yml'] } } }
                })
              )
            }
          : file
      )
    );
    await expect(service.importPackage(actor, oldSupply, 'folder-import')).rejects.toMatchObject({
      code: 'invalid_package'
    });
    expect(await service.listRevisions(actor)).toHaveLength(0);
    const installed = await previousInstallation(
      store,
      actor,
      artifacts,
      oldSupply,
      'manual-install',
      'disabled'
    );
    await expect(
      service.install(actor, {
        packageId: installed.packageId,
        scopeKind: 'user',
        scopeId: actor.subjectId,
        idempotencyKey: 'new-install'
      })
    ).rejects.toMatchObject({ code: 'invalid_package' });
    await expect(
      service.enable(actor, installed.id, installed.controlVersion)
    ).rejects.toMatchObject({ code: 'invalid_package' });
    expect(await initializeHostBundle(service, actor, bundle)).toMatchObject({
      id: installed.id,
      packageId: installed.packageId
    });
    const current = (await service.listRevisions(actor)).find(
      (r) => r.digest === bundle.supply.digest
    )!;
    const upgraded = await service.upgrade(
      actor,
      installed.id,
      installed.controlVersion,
      current.packageId
    );
    expect(upgraded).toMatchObject({
      id: installed.id,
      packageId: current.packageId,
      desiredState: 'disabled'
    });
    expect(await service.listInstallations(actor)).toHaveLength(1);
    await service.revoke(actor, upgraded.id, upgraded.controlVersion, 'uninstall');
    const reinstalled = await service.install(actor, {
      packageId: current.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: 'manual-reinstall'
    });
    expect(await initializeHostBundle(service, actor, bundle)).toEqual(reinstalled);
  }
);
