import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  apiProfile,
  hostRosters,
  openComposition,
  workerCapabilityProfile,
  type HostBundle
} from '@keeco/plugins/composition';
import personalBundles from '@keeco/plugins/composition/bindings/personal.bundle';
import platformServices from '@keeco/plugins/composition/bindings/platform.service';
import { inheritedMobileStops } from '@keeco/plugins/composition/portable';
import sessionsPlugin from '@keeco/plugins/sessions';
import { toBundlePackageSupply } from '@keeco/imports';
import { assembleManifestPackage, manifestPackageSupply } from '@keeco/imports/local-preview';
import {
  permissionControlPlugin,
  permissionControlProjection
} from '@keeco/plugins/permission-control';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { SessionCommandPlugins } from '../apps/api/src/session-command-plugins.js';
import { systemOneAdmission } from '../apps/api/src/system-one-admission.js';
import { createLocalSkillServices } from '../apps/api/src/local-skills.js';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  InMemoryPluginPlatformStore,
  StandardPluginService,
  openSqliteStandardPluginStore,
  type SqlStandardPluginStore,
  type StandardActor,
  type StandardAssetRecord,
  type StandardPluginStore,
  type StandardPackageSupply,
  type StandardResourceOwner
} from '@keeco/plugin-platform';
import {
  HostBundleOwner,
  initializeHostBundle,
  readHostBundle,
  restoreLocalBundleResources
} from '../apps/api/src/builtin-bundles.js';

it('seeds System One once per scope and rejects stopped or removed installations independently', async () => {
  const bundle = await readHostBundle('system-one');
  const composition = openComposition(new Context(), bundle.entries);
  const owner: HostBundleOwner = new HostBundleOwner({
    bundles: [bundle],
    composition,
    platform: 'web',
    ownership: 'shared',
    service: (): StandardPluginService => service
  });
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: { 'bundle-host': owner }
  });
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const other = { ...actor, tenantId: newEntityId(), subjectId: newEntityId() };
  let installs = 0;
  const access = (subject: StandardActor, scopeKind: 'user' | 'tenant') =>
    systemOneAdmission(
      service,
      subject,
      scopeKind,
      () => {
        installs++;
        return initializeHostBundle(service, subject, bundle, { scopeKind });
      },
      (row, id) => owner.ready(row.installation.id, id)
    );
  try {
    await composition.mount({ name: bundle.supply.packageKey, plugin: { apply() {} } });
    const before = await access(actor, 'user');
    const shared = await access(other, 'tenant');
    expect(before).toBeTruthy();
    expect(shared).toBeTruthy();
    expect(await access(actor, 'user')).toBe(before);
    const { installation } = (await service.listInstallations(actor))[0]!;
    const stopped = await service.disable(actor, installation.id, installation.controlVersion);
    expect(await access(actor, 'user')).toBeUndefined();
    const enabled = await service.enable(actor, stopped.id, stopped.controlVersion);
    const after = await access(actor, 'user');
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    const disabled = await service.disable(actor, enabled.id, enabled.controlVersion);
    await service.revoke(actor, disabled.id, disabled.controlVersion, 'uninstall');
    expect(await access(actor, 'user')).toBeUndefined();
    expect(await access(other, 'tenant')).toBe(shared);
    expect(installs).toBe(2);
  } finally {
    await composition.dispose();
  }
});

it('provisions the template library independently of Office and preserves the user choice on restart', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const bundle = await readHostBundle('templates');
  const registration = platformServices
    .map((provider) => provider.registration(true))
    .find((registration) => registration.name === bundle.supply.packageKey)!;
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
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: { 'bundle-host': owner }
  });
  const provision = () => initializeHostBundle(service, actor, bundle, { enabled: true });
  const projection = () => composition.snapshot()[0]?.runtime;
  try {
    expect(personalBundles).toContainEqual(
      expect.objectContaining({ packageKey: registration.name, prepareOnStart: true })
    );
    await composition.mountAll([registration]);
    expect(projection()?.ui?.active).toBe(false);
    const installed = await provision();
    expect(projection()).toMatchObject({ key: 'keeco.templates', ui: { active: true } });
    const stopped = await service.disable(actor, installed.id, installed.controlVersion);
    expect(await provision()).toEqual(stopped);
    expect(projection()?.ui?.active).toBe(false);
    const enabled = await service.enable(actor, stopped.id, stopped.controlVersion);
    expect(projection()?.ui?.active).toBe(true);
    const removed = await service.revoke(actor, enabled.id, enabled.controlVersion, 'uninstall');
    expect(await provision()).toEqual(removed);
    expect(projection()?.ui?.active).toBe(false);
  } finally {
    await composition.dispose();
    await context.fiber.dispose();
  }
});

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

it('reinstalls a rebuilt bundle by superseding its earlier revision head', async () => {
  const actor = {
    tenantId: newEntityId(),
    subjectId: newEntityId(),
    subjectKind: 'user' as const
  };
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true }
  });
  const original = await readHostBundle('permission-control');
  const rebuilt = {
    ...original,
    supply: toBundlePackageSupply([
      ...original.supply.files,
      { path: 'release-note.txt', content: new TextEncoder().encode('rebuilt') }
    ])
  };
  expect(rebuilt.supply.digest).not.toBe(original.supply.digest);

  const installed = await initializeHostBundle(service, actor, original, { enabled: false });
  await service.revoke(actor, installed.id, installed.controlVersion, 'uninstall');
  const options = { enabled: false, reinstallKey: 'rebuilt-reinstall' };
  const reinstalled = await initializeHostBundle(service, actor, rebuilt, options);

  expect(reinstalled.id).not.toBe(installed.id);
  expect(reinstalled.packageId).not.toBe(installed.packageId);
  expect(reinstalled.observedState).toBe('installed_disabled');
  expect(
    (await service.listRevisions(actor))
      .filter((revision) => revision.packageKey === original.supply.packageKey)
      .map((revision) => revision.digest)
  ).toEqual([rebuilt.supply.digest, original.supply.digest]);
  expect(await initializeHostBundle(service, actor, rebuilt, options)).toEqual(reinstalled);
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
    const store = await openSqliteStandardPluginStore(db, async () => identity);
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
  const store = await openSqliteStandardPluginStore(db, async () => identity);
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
    const readBinding = (from: SqlStandardPluginStore, userId = actor.subjectId) =>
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
    const migrated = await openSqliteStandardPluginStore(db, async () => identity);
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
    ).rejects.toThrow('当前账号无权执行此操作。');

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

it('retains the retired iOS wallet installation without restoring or admitting its component', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const store = new InMemoryPluginPlatformStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const service = await bundleStart(store, artifacts, true);
  const packageKey = '@keeco/plugins/ios-wallet';
  const { supply } = await readHostBundle('ios-reading-list');
  const old = await previousInstallation(
    store,
    actor,
    artifacts,
    { ...supply, packageKey, files: [] },
    'host:' + packageKey,
    'enabled'
  );
  const history = () => store.readStandard(actor.tenantId, (state) => state);
  const before = await history();
  expect(await service.restoreProcessResources(['bundle-host'])).toEqual({
    restored: 0,
    failed: 0
  });
  expect(await service.listRevisions(actor, packageKey)).toEqual([]);
  expect(await service.installationContext(actor, 'bundle-host')).toEqual([]);
  expect(await service.listInstallations(actor)).toEqual([]);
  await expect(service.componentBinding(actor, old.id, 'host')).rejects.toMatchObject({
    code: 'invalid_package'
  });
  await expect(service.enable(actor, old.id, old.controlVersion)).rejects.toMatchObject({
    code: 'invalid_package'
  });
  expect(await history()).toEqual(before);
});

it('keeps directory installations for Web and Worker while retiring local contacts', async () => {
  const bundle = await readHostBundle('directory');
  for (const profile of [apiProfile, workerCapabilityProfile])
    expect(profile).toContainEqual(bundle.entries[0]);
  expect(hostRosters.desktop).not.toContain('directory');
  expect(hostRosters.mobile).not.toContain('directory');
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const store = new InMemoryPluginPlatformStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const old = await previousInstallation(
    store,
    actor,
    artifacts,
    bundle.supply,
    'host:' + bundle.supply.packageKey,
    'enabled'
  );
  const composition = openComposition(new Context(), []);
  try {
    for (const platform of ['darwin', 'android', 'web']) {
      const owner: HostBundleOwner = new HostBundleOwner({
        bundles: platform === 'web' ? [bundle] : [],
        composition,
        platform,
        service: () => service
      });
      const service: StandardPluginService = new StandardPluginService(store, {
        artifacts,
        authority: { authorize: async () => true },
        owners: { 'bundle-host': owner }
      });
      if (platform === 'web') {
        expect(await service.listInstallations(actor)).toMatchObject([
          { installation: { id: old.id } }
        ]);
        continue;
      }
      expect(await service.listInstallations(actor)).toEqual([]);
      expect(await service.restoreProcessResources(['bundle-host'])).toEqual({
        restored: 0,
        failed: 0
      });
      await expect(service.enable(actor, old.id, old.controlVersion)).rejects.toMatchObject({
        code: 'invalid_package'
      });
    }
  } finally {
    await composition.dispose();
  }
});

async function reducedDeviceActions() {
  const bundle = await readHostBundle('android-device-actions');
  const files = bundle.supply.files
    .filter((file) => !file.path.endsWith('.generated.patch.json'))
    .map((file) => {
      if (file.path !== 'package.json' && file.path !== 'keeco.yaml') return file;
      const source = new TextDecoder()
        .decode(file.content)
        .replaceAll('android-device-actions', 'device-actions')
        .replace('platforms: [android]', 'platforms: [ios, android]');
      return { path: file.path, content: new TextEncoder().encode(source) };
    });
  const assembly = assembleManifestPackage(files, { generateBundlePatch: true });
  return { ...bundle, supply: manifestPackageSupply(files, assembly) };
}

it.each([
  ['android-print', 'device-actions', 'revoked', true],
  ['ios-print', 'device-actions', 'disabled', false],
  ['ios-print', 'device-actions', 'enabled', false],
  ['ios-print', 'device-actions', 'enabled', true],
  ['ios-files', 'folders', 'disabled', false],
  ['ios-files', 'device-actions', 'disabled', true],
  ['android-files', 'folders', 'enabled', false],
  ['android-files', 'folders', 'revoked', false],
  ['android-files', 'device-actions', 'revoked', false],
  ['ios-share', 'device-actions', 'disabled', true],
  ['android-share', 'device-actions', 'enabled', true]
] as const)(
  'provisions %s separately from the %s installation that was %s (updated first: %s)',
  async (domain, previous, intent, updateFirst) => {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const store = new InMemoryPluginPlatformStore();
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const service = await bundleStart(store, artifacts, true);
    const bundle = await readHostBundle(domain);
    const packageKey = '@keeco/plugins/' + previous;
    const previousSupply =
      domain === 'ios-print' ? (await readHostBundle('android-print')).supply : bundle.supply;
    const old = await previousInstallation(
      store,
      actor,
      artifacts,
      { ...previousSupply, packageKey, files: [] },
      'host:' + packageKey,
      intent
    );
    if (updateFirst) {
      await store.transactStandard(actor.tenantId, (state) => {
        state.controls.find((c) => c.installationId === old.id)!.manifestBindings = [
          {
            packageId: old.packageId,
            digest: previousSupply.digest,
            version: previousSupply.originalVersion,
            providers: {},
            uses: []
          }
        ];
      });
      await initializeHostBundle(service, actor, await reducedDeviceActions());
    }
    const snapshot = await service.installationContext(actor, 'bundle-host');
    const stopped = await inheritedMobileStops(
      service,
      actor,
      [bundle.supply.packageKey],
      snapshot
    );
    const needsReview = domain === 'ios-print';
    const allowed = intent === 'enabled' && !needsReview;
    expect(stopped.has(bundle.supply.packageKey)).toBe(!allowed);
    expect(await service.installationContext(actor, 'bundle-host')).toEqual(snapshot);
    const installed = await initializeHostBundle(service, actor, bundle);
    expect(installed.id).not.toBe(old.id);
    expect(installed.packageId).not.toBe(old.packageId);
    expect(installed.desiredState).toBe(allowed ? 'enabled' : 'disabled');
    if (previous === 'folders') {
      expect(await service.listInstallations(actor, 'bundle-host', packageKey)).toEqual([]);
      const share = await readHostBundle(domain === 'ios-files' ? 'ios-share' : 'android-share');
      expect((await initializeHostBundle(service, actor, share)).desiredState).toBe('enabled');
    }
    if (needsReview) {
      expect(
        await service.listInstallations(actor, 'bundle-host', bundle.supply.packageKey)
      ).toMatchObject([{ installation: { id: installed.id }, codeApproved: false }]);
      await service.setCodeApproval(actor, installed.packageId, bundle.supply.digest, true);
    }
    if (!allowed) await service.enable(actor, installed.id, installed.controlVersion);
    expect((await initializeHostBundle(service, actor, bundle)).observedState).toBe('active');
  }
);

it.each([
  ['@keeco/bundle-calendar', 'calendar'],
  ['@keeco/sms', 'sms'],
  ['@keeco/contacts', 'contacts'],
  ['@keeco/bundle-photos', 'photos'],
  ['@keeco/device-actions', 'device-actions']
] as const)(
  'preserves a withdrawn host approval at the older %s coordinate for its owner only',
  async (packageKey, name) => {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const store = new InMemoryPluginPlatformStore();
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const service = await bundleStart(store, artifacts, true);
    const bundle = await readHostBundle(`android-${name}`);
    const old = await previousInstallation(
      store,
      actor,
      artifacts,
      { ...bundle.supply, packageKey, files: [] },
      'host:' + packageKey,
      'revoked'
    );
    const keys = [
      'android-calendar',
      'ios-calendar',
      'android-sms',
      'ios-sms',
      'ios-photos',
      'android-photos',
      'ios-contacts',
      'android-contacts',
      'ios-device-actions',
      'android-device-actions',
      'android-files'
    ].map((key) => '@keeco/plugins/' + key);
    const expected = new Set(['@keeco/plugins/ios-' + name, '@keeco/plugins/android-' + name]);
    const before = await service.installationContext(actor, 'bundle-host');
    expect(await inheritedMobileStops(service, actor, keys, before)).toEqual(expected);
    expect(
      await inheritedMobileStops(service, { ...actor, subjectId: newEntityId() }, keys)
    ).toEqual(new Set());
    expect(await service.installationContext(actor, 'bundle-host')).toEqual(before);
    const installed = await initializeHostBundle(service, actor, bundle);
    expect(installed.id).not.toBe(old.id);
    expect(installed.observedState).toBe('installed_disabled');
    expect(
      (await service.listInstallations(actor, 'bundle-host', bundle.supply.packageKey))[0]
        ?.codeApproved
    ).toBe(false);
  }
);

it('keeps file, sharing and printing plugins independent of the reduced system actions plugin', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const service = await bundleStart(
    new InMemoryPluginPlatformStore(),
    new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    true
  );
  await initializeHostBundle(service, actor, await reducedDeviceActions(), {
    enabled: false
  });
  for (const domain of [
    'ios-files',
    'ios-share',
    'ios-print',
    'android-files',
    'android-share',
    'android-print'
  ] as const) {
    const installed = await initializeHostBundle(service, actor, await readHostBundle(domain));
    expect(installed.desiredState).toBe('enabled');
  }
});

it.each(
  (
    [
      'ios-device-actions',
      'android-device-actions',
      'ios-scheduled-notifications',
      'android-alarms',
      'ios-alarms',
      'android-clock',
      'ios-shortcuts',
      'calendar',
      'ios-calendar',
      'android-calendar',
      'ios-sms',
      'android-sms',
      'ios-contacts',
      'android-contacts',
      'ios-clipboard',
      'android-signals'
    ] as const
  ).flatMap((domain) =>
    (['disabled', 'revoked'] as const).map((intent) => [domain, intent] as const)
  )
)(
  'preserves the %s installation when %s across mobile package revisions',
  async (domain, intent) => {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const service = await bundleStart(
      new InMemoryPluginPlatformStore(),
      new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
      true
    );
    const current = await readHostBundle(domain);
    const prior = {
      ...current,
      supply: toBundlePackageSupply([
        ...current.supply.files,
        { path: 'release-note.txt', content: new TextEncoder().encode('previous release') }
      ])
    };
    const first = await initializeHostBundle(service, actor, prior);
    expect(first.observedState).toBe('active');
    if (intent === 'disabled') await service.disable(actor, first.id, first.controlVersion);
    else await service.setCodeApproval(actor, first.packageId, prior.supply.digest, false);
    const updated = await initializeHostBundle(service, actor, current);
    expect(updated).toMatchObject({
      id: first.id,
      desiredState: 'disabled',
      observedState: 'installed_disabled'
    });
    expect(updated.packageId).toBe(first.packageId);
    expect(await initializeHostBundle(service, actor, current)).toEqual(updated);
    await expect(service.componentBinding(actor, updated.id, 'host')).rejects.toThrow();
  }
);

it.each(['enabled', 'disabled', 'revoked'] as const)(
  'keeps the %s connection choice when Starweave takes over both services',
  async (intent) => {
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    const store = new InMemoryPluginPlatformStore();
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const service = await bundleStart(store, artifacts, true);
    const bundle = await readHostBundle('starmap');
    const prior = await readHostBundle('permission-control');
    const original = await previousInstallation(
      store,
      actor,
      artifacts,
      { ...prior.supply, packageKey: bundle.supply.packageKey },
      'host:' + bundle.supply.packageKey,
      'enabled'
    );
    for (const key of ['@keeco/plugins/device-link', '@keeco/enterprise-link']) {
      await previousInstallation(
        store,
        actor,
        artifacts,
        { ...bundle.supply, packageKey: key, files: [] },
        'host:' + key,
        key.endsWith('device-link') ? intent : 'enabled'
      );
    }
    const merged = await initializeHostBundle(service, actor, bundle);
    expect(merged.id).toBe(original.id);
    expect(merged.desiredState).toBe(intent === 'enabled' ? 'enabled' : 'disabled');
    expect(
      (await service.listInstallations(actor)).map((item) => item.revision.packageKey)
    ).toEqual([bundle.supply.packageKey]);
    if (intent !== 'enabled') {
      await service.setCodeApproval(actor, merged.packageId, bundle.supply.digest, true);
      await service.enable(actor, merged.id, merged.controlVersion);
    }
    expect((await initializeHostBundle(service, actor, bundle)).observedState).toBe('active');
  }
);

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
      const store = await openSqliteStandardPluginStore(db, async () => identity);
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
              keeco: {
                runtime: {
                  schemaVersion: 1,
                  bundle: { patch: ['keeco.v1alpha1.generated.patch.json'] }
                }
              }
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
      const updated = await initializeHostBundle(service, actor, bundle);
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
      expect(await initializeHostBundle(service, actor, bundle)).toEqual(updated);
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
  expect(await service.updatablePackages(actor)).toEqual([]);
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
  const store = await openSqliteStandardPluginStore(db, async (tenant) => identities.get(tenant)!);
  const bundle = await readHostBundle('sessions');
  const composition = openComposition(new Context(), bundle.entries);
  let starts = 0,
    stops = 0;
  await composition.mountAll([
    {
      name: bundle.entries[0]!.name!,
      plugin: {
        name: 'shared-sessions',
        session: sessionsPlugin.session,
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
    const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-bundle-'));
    const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
    let service: StandardPluginService;
    try {
      const store = await openSqliteStandardPluginStore(db, async () => ({
        kind: 'local-owner',
        id: actor.subjectId
      }));
      const artifacts = new ArtifactService(
        new InMemoryArtifactMetaStore(),
        new InMemoryBlobStore()
      );
      await SqliteRunStore.open(db);
      const skills = await createLocalSkillServices(db, artifacts);
      service = new StandardPluginService(store, {
        artifacts,
        authority: { authorize: async () => true },
        owners: { 'bundle-host': host, 'agent-skill': skills.owner }
      });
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
      await db.close();
      await rm(root, { recursive: true, force: true });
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
                  keeco: {
                    runtime: {
                      schemaVersion: 1,
                      bundle: { patch: ['keeco.v1alpha1.generated.patch.json'] }
                    }
                  }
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

// One service per host start over one durable store. A start that cannot acquire its Bundle
// fails the restore, and the regular cleanup then stops the installation without an actor.
async function bundleStart(
  store: StandardPluginStore,
  artifacts: ArtifactService,
  acquirable: boolean
): Promise<StandardPluginService> {
  const owner: StandardResourceOwner = acquirable
    ? {
        acquire: async (context) => ({
          resourceId: newEntityId(),
          acquisitionKey: context.acquisitionKey
        }),
        release: async () => {}
      }
    : {
        acquire: async () => {
          throw new Error('Host Bundle entry is unavailable or already owned');
        },
        release: async () => {}
      };
  return new StandardPluginService(store, {
    artifacts,
    authority: { authorize: async () => true },
    owners: { 'bundle-host': owner }
  });
}

async function systemCleanup(
  service: StandardPluginService,
  actor: StandardActor,
  bundle: HostBundle,
  id: string
) {
  await restoreLocalBundleResources(service, actor, [bundle]);
  expect((await service.inspect(actor, id)).control.phase).toBe('activation_failed');
  expect(await service.reconcileTransitions()).toMatchObject({ completed: 1, failed: [] });
  expect((await service.inspect(actor, id)).installation).toMatchObject({
    desiredState: 'disabled',
    observedState: 'installed_disabled'
  });
  expect(await service.stoppedByActivationCleanup(actor, id)).toBe(true);
}

async function systemStopped(actor: StandardActor, artifacts: ArtifactService, bundle: HostBundle) {
  const store = new InMemoryPluginPlatformStore();
  const installed = await initializeHostBundle(
    await bundleStart(store, artifacts, true),
    actor,
    bundle
  );
  expect(installed.observedState).toBe('active');
  await systemCleanup(await bundleStart(store, artifacts, false), actor, bundle, installed.id);
  return { store, installed };
}

it('restores a Bundle that the system cleanup stopped, while an actor stop stands', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const bundle = await readHostBundle('permission-control');
  const store = new InMemoryPluginPlatformStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  type Started = {
    service: StandardPluginService;
    active: () => boolean;
    close: () => Promise<void>;
  };
  // Each host start has its own composition, owner and service over the durable store.
  const opens: Started[] = [];
  const start = async (withEntry: boolean): Promise<Started> => {
    const context = new Context();
    const composition = openComposition(
      context,
      bundle.entries.map((entry) => ({ ...entry, disabled: true }))
    );
    if (withEntry)
      await composition.mountAll([
        {
          name: bundle.supply.packageKey,
          plugin: permissionControlPlugin,
          projection: permissionControlProjection
        }
      ]);
    const owner: HostBundleOwner = new HostBundleOwner({
      bundles: [bundle],
      composition,
      platform: 'desktop',
      service: () => service
    });
    const service = new StandardPluginService(store, {
      artifacts,
      authority: { authorize: async () => true },
      owners: { 'bundle-host': owner }
    });
    let closing: Promise<void> | undefined;
    const row: Started = {
      service,
      active: () => composition.snapshot()[0]?.active === true,
      close: () =>
        (closing ??= (async () => {
          await composition.dispose();
          await context.fiber.dispose();
        })())
    };
    opens.push(row);
    return row;
  };
  try {
    const first = await start(true);
    const installed = await initializeHostBundle(first.service, actor, bundle);
    expect(installed.observedState).toBe('active');
    await first.close();

    // The next start has no entry for the Bundle: its restore fails and the system stops it.
    const second = await start(false);
    await systemCleanup(second.service, actor, bundle, installed.id);
    // Nothing can be acquired in that start. Provisioning tries once and keeps the stop.
    expect(await initializeHostBundle(second.service, actor, bundle)).toMatchObject({
      desiredState: 'enabled',
      observedState: 'failed'
    });
    await second.service.reconcileTransitions();
    expect(await initializeHostBundle(second.service, actor, bundle)).toMatchObject({
      desiredState: 'disabled',
      observedState: 'installed_disabled'
    });
    expect(
      await store.readStandard(actor.tenantId, (state) =>
        state.audits.filter(
          (row) => row.installationId === installed.id && row.action === 'enable_requested'
        )
      )
    ).toHaveLength(2);
    await second.close();

    // With its entry back, the next start restores the Bundle without an actor.
    const third = await start(true);
    const restored = await initializeHostBundle(third.service, actor, bundle);
    expect(restored).toMatchObject({
      id: installed.id,
      desiredState: 'enabled',
      observedState: 'active'
    });
    expect(third.active()).toBe(true);
    expect(
      await third.service.codeApproved({
        actor,
        packageId: installed.packageId,
        revisionDigest: bundle.supply.digest
      })
    ).toBe(true);
    const stopped = await third.service.disable(actor, installed.id, restored.controlVersion);
    await third.close();

    // An actor's stop still stands across provisioning.
    const fourth = await start(true);
    expect(await initializeHostBundle(fourth.service, actor, bundle)).toEqual(stopped);
    expect(fourth.active()).toBe(false);
  } finally {
    for (const opened of opens) await opened.close();
  }
});

it('keeps a Bundle stopped when its trust was withdrawn after the system cleanup', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const bundle = await readHostBundle('permission-control');
  const { store, installed } = await systemStopped(actor, artifacts, bundle);
  // No installation is active, so the withdrawal leaves no disable request of its own.
  const withdrawn = await bundleStart(store, artifacts, false);
  await withdrawn.setCodeApproval(actor, installed.packageId, bundle.supply.digest, false);
  const next = await bundleStart(store, artifacts, true);
  expect(await next.stoppedByActivationCleanup(actor, installed.id)).toBe(false);
  expect(await initializeHostBundle(next, actor, bundle)).toMatchObject({
    desiredState: 'disabled',
    observedState: 'installed_disabled'
  });
});

it('waits for an available Bundle before restoring what the system cleanup stopped', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const bundle = await readHostBundle('permission-control');
  const { store, installed } = await systemStopped(actor, artifacts, bundle);
  const withheld = await bundleStart(store, artifacts, true);
  expect(
    await initializeHostBundle(withheld, actor, bundle, { recoverSystemCleanup: false })
  ).toMatchObject({ desiredState: 'disabled', observedState: 'installed_disabled' });
  // Without an explicit decision, availability follows the first-time selection.
  const unselected = await bundleStart(store, artifacts, true);
  expect(await initializeHostBundle(unselected, actor, bundle, { enabled: false })).toMatchObject({
    desiredState: 'disabled',
    observedState: 'installed_disabled'
  });
  const available = await bundleStart(store, artifacts, true);
  expect(await initializeHostBundle(available, actor, bundle)).toMatchObject({
    id: installed.id,
    desiredState: 'enabled',
    observedState: 'active'
  });
});

it('restores an installation under an import key when it carries the shipped bytes', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const bundle = await readHostBundle('permission-control');
  const store = new InMemoryPluginPlatformStore();
  const first = await bundleStart(store, artifacts, true);
  const revision = await first.importPackage(actor, bundle.supply, 'folder-import');
  expect(revision.digest).toBe(bundle.supply.digest);
  await first.setCodeApproval(actor, revision.packageId, revision.digest, true);
  const installed = await first.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: 'plugin-import',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  expect((await first.enable(actor, installed.id, installed.controlVersion)).observedState).toBe(
    'active'
  );
  await systemCleanup(await bundleStart(store, artifacts, false), actor, bundle, installed.id);
  const next = await bundleStart(store, artifacts, true);
  expect(await initializeHostBundle(next, actor, bundle)).toMatchObject({
    id: installed.id,
    desiredState: 'enabled',
    observedState: 'active'
  });
});

it('restores a system-migrated permission plugin across successive host updates', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const store = new InMemoryPluginPlatformStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const seed = await readHostBundle('permission-control');
  const image = (text: string) => ({
    ...seed,
    supply: toBundlePackageSupply([
      ...seed.supply.files,
      { path: 'release-note.txt', content: new TextEncoder().encode(text) }
    ])
  });
  const first = await bundleStart(store, artifacts, true);
  const installed = await initializeHostBundle(first, actor, image('first'));
  for (const bundle of [image('second'), image('third')]) {
    expect(await restoreLocalBundleResources(first, actor, [bundle])).toEqual({
      restored: 0,
      failed: 0
    });
    const updated = await initializeHostBundle(first, actor, bundle);
    expect(updated).toMatchObject({ id: installed.id, observedState: 'active' });
    expect((await first.inspect(actor, installed.id)).revision.digest).toBe(bundle.supply.digest);
  }
  await store.transactStandard(actor.tenantId, (state) => {
    delete state.controls[0]!.releasePolicy;
    delete state.audits.find((audit) => audit.action === 'upgrade_requested')!.detail.initiatedBy;
  });
  expect(await restoreLocalBundleResources(first, actor, [seed])).toEqual({
    restored: 0,
    failed: 0
  });
  await systemCleanup(
    await bundleStart(store, artifacts, false),
    actor,
    image('third'),
    installed.id
  );
  const restarted = await bundleStart(store, artifacts, true);
  const restored = await initializeHostBundle(restarted, actor, seed);
  expect(restored).toMatchObject({ id: installed.id, observedState: 'active' });
  expect((await restarted.inspect(actor, restored.id)).revision.digest).toBe(seed.supply.digest);
});

it('keeps the selected release and its stop across host upgrades, restarts and a rollback', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const store = new InMemoryPluginPlatformStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const first = await bundleStart(store, artifacts, true);
  const seed = await readHostBundle('permission-control');
  const makeRelease = (text: string) =>
    toBundlePackageSupply([
      ...seed.supply.files,
      { path: 'release-note.txt', content: new TextEncoder().encode(text) }
    ]);
  const installed = await initializeHostBundle(first, actor, seed);
  const next = await first.importPackage(
    actor,
    makeRelease('published'),
    'release',
    seed.supply.digest
  );
  expect(await first.updatablePackages(actor)).toContain(next.packageKey);
  await first.setCodeApproval(actor, next.packageId, next.digest, true);
  const upgraded = await first.upgrade(
    actor,
    installed.id,
    installed.controlVersion,
    next.packageId
  );
  expect(upgraded).toMatchObject({
    id: installed.id,
    observedState: 'active',
    packageId: next.packageId
  });
  const restarted = await bundleStart(store, artifacts, true);
  const newImage = { ...seed, supply: makeRelease('host') };
  expect(await restoreLocalBundleResources(restarted, actor, [newImage])).toMatchObject({
    restored: 1,
    failed: 0
  });
  const restored = await initializeHostBundle(restarted, actor, newImage);
  expect(restored).toMatchObject({
    id: installed.id,
    observedState: 'active',
    packageId: next.packageId
  });
  expect((await restarted.listRevisions(actor, next.packageKey)).map((r) => r.digest)).toEqual([
    next.digest,
    seed.supply.digest
  ]);
  const stopped = await restarted.disable(actor, restored.id, restored.controlVersion);
  const rollback = await restarted.upgrade(
    actor,
    stopped.id,
    stopped.controlVersion,
    installed.packageId
  );
  expect(rollback.observedState).toBe('installed_disabled');
  expect(await initializeHostBundle(restarted, actor, newImage)).toEqual(rollback);
  await store.transactStandard(actor.tenantId, (state) => {
    delete state.controls[0]!.releasePolicy;
  });
  expect(await initializeHostBundle(restarted, actor, newImage)).toEqual(rollback);
  const removed = await restarted.revoke(
    actor,
    rollback.id,
    rollback.controlVersion,
    'uninstalled'
  );
  expect(await initializeHostBundle(restarted, actor, newImage)).toEqual(removed);
});

it('leaves another package under a builtin name to its manual lifecycle', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const bundle = await readHostBundle('permission-control');
  const store = new InMemoryPluginPlatformStore();
  // Same package name and manifest, other bytes.
  const oldSupply = toBundlePackageSupply([
    ...bundle.supply.files,
    { path: 'release-note.txt', content: new TextEncoder().encode('Earlier desktop release') }
  ]);
  expect(oldSupply.digest).not.toBe(bundle.supply.digest);
  const seeded = await previousInstallation(
    store,
    actor,
    artifacts,
    oldSupply,
    'manual-install',
    'disabled'
  );
  // The system cleaned up a later activation of that package.
  await store.transactStandard(actor.tenantId, (state) => {
    const common = {
      tenantId: actor.tenantId,
      actorId: actor.subjectId,
      actorKind: actor.subjectKind,
      installationId: seeded.id,
      packageId: seeded.packageId
    };
    state.audits.push(
      {
        ...common,
        id: newEntityId(),
        at: '2026-11-01T00:00:00.000Z',
        action: 'enable_requested',
        detail: { controlVersion: 1, operationId: 'failed-activation' }
      },
      {
        ...common,
        id: newEntityId(),
        at: '2026-11-01T00:00:01.000Z',
        action: 'activation_cleanup_requested',
        detail: {
          controlVersion: 2,
          operationId: 'cleanup',
          failedOperationId: 'failed-activation',
          initiatedBy: 'system'
        }
      }
    );
  });
  const next = await bundleStart(store, artifacts, true);
  expect(await next.stoppedByActivationCleanup(actor, seeded.id)).toBe(true);
  expect(await initializeHostBundle(next, actor, bundle)).toMatchObject({
    id: seeded.id,
    packageId: seeded.packageId,
    desiredState: 'disabled',
    observedState: 'installed_disabled'
  });
  expect(
    await store.readStandard(actor.tenantId, (state) =>
      state.audits.filter(
        (row) => row.installationId === seeded.id && row.action === 'enable_requested'
      )
    )
  ).toHaveLength(1);
});
