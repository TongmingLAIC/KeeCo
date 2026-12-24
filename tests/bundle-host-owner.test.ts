import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  BundleHostOwner,
  InMemoryPluginPlatformStore,
  StandardPluginService
} from '@keeco/plugin-platform';
import { PackageStore } from '@keeco/harness';
import { HarnessBootstrap } from '@keeco/execution-plane';
import { toBundlePackageSupply } from '@keeco/imports';
import { Context } from '@keeco/cordis';
import {
  HostBundleOwner,
  initializeHostBundle,
  openComposition,
  runtimeHostFamily
} from '@keeco/plugins/composition';
import { fixtureResolver } from './fixtures/dsh-run-path/helpers.js';
import { nativeBundleFiles } from './helpers/native-bundle-fixture.js';

it('switches a preinstalled factory to an approved package generation and back on the same host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-release-'));
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'upgrade-test' });
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const actor = { tenantId: 'owner', subjectId: 'operator', subjectKind: 'user' as const };
  const name = '@example/report';
  const release = (version: string, code: string) =>
    toBundlePackageSupply(
      nativeBundleFiles(name, version, code, 'report', []).map(({ path, bytes }) => ({
        path,
        content: bytes
      }))
    );
  const seed = {
    supply: release('1.0.0', 'export function apply() {}'),
    entries: [{ id: 'report', name }],
    platforms: ['desktop']
  };
  const composition = openComposition(
    new Context(),
    [{ id: 'report', name, disabled: true }],
    [seed]
  );
  const runtime: BundleHostOwner = new BundleHostOwner({
    host,
    store: new PackageStore(join(root, 'content')),
    runtimeRoot: join(root, 'runtime'),
    hostPeers: [],
    service: () => service,
    read: async (context, id) => {
      const { stream } = await artifacts.open(context.actor.tenantId, id);
      const chunks = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    }
  });
  const owner: HostBundleOwner = new HostBundleOwner({
    bundles: [seed],
    composition,
    platform: 'desktop',
    runtime,
    service: () => service
  });
  const service: StandardPluginService = new StandardPluginService(
    new InMemoryPluginPlatformStore(),
    {
      artifacts,
      authority: { authorize: async () => true },
      owners: { 'bundle-host': owner }
    }
  );
  try {
    await composition.mountAll([{ name, plugin: { apply() {} } }]);
    const original = await initializeHostBundle(service, actor, seed);
    expect(owner.lifetime(name, original.id).active).toBe(true);
    const changed = release('2.0.0', 'export function apply() { return () => {}; }');
    const target = await service.importPackage(actor, changed, 'new', seed.supply.digest);
    await service.setCodeApproval(actor, target.packageId, target.digest, true);
    const active = await service.upgrade(
      actor,
      original.id,
      original.controlVersion,
      target.packageId
    );
    expect(active.observedState).toBe('active');
    expect(owner.lifetime(name, original.id).active).toBe(false);
    expect(runtime.isReady(original.id)).toBe(true);
    expect(await initializeHostBundle(service, actor, seed)).toEqual(active);
    const restored = await service.upgrade(
      actor,
      active.id,
      active.controlVersion,
      original.packageId
    );
    expect(restored.observedState).toBe('active');
    expect(runtime.isReady(original.id)).toBe(false);
    expect(owner.lifetime(name, original.id).active).toBe(true);
    await service.disable(actor, original.id, restored.controlVersion);
  } finally {
    await runtime.close();
    await composition.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('activates separate exports and replaces one without changing its npm version', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-exports-'));
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'export-test' });
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const actor = { tenantId: 'owner', subjectId: 'operator', subjectKind: 'user' as const };
  const owner: BundleHostOwner = new BundleHostOwner({
    host,
    store: new PackageStore(join(root, 'content')),
    runtimeRoot: join(root, 'runtime'),
    hostPeers: [],
    service: () => service,
    read: async (context, id) => {
      const { stream } = await artifacts.open(context.actor.tenantId, id);
      const chunks = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    }
  });
  const service: StandardPluginService = new StandardPluginService(
    new InMemoryPluginPlatformStore(),
    {
      artifacts,
      authority: { authorize: async () => true },
      owners: { 'bundle-host': owner }
    }
  );
  try {
    const installations = [];
    for (const slug of ['a', 'b']) {
      const name = '@example/plugins/' + slug;
      const files = nativeBundleFiles(name, '1.0.0', 'export function apply() {}', slug, []).map(
        ({ path, bytes }) => {
          if (path !== 'package.json') return { path, content: bytes };
          const manifest = JSON.parse(bytes.toString('utf8'));
          manifest.name = '@example/plugins';
          manifest.exports = { ['./' + slug]: './index.js' };
          manifest.keeco.runtime.bundle.entry = './' + slug;
          return { path, content: Buffer.from(JSON.stringify(manifest)) };
        }
      );
      const revision = await service.importPackage(actor, toBundlePackageSupply(files), slug);
      expect(revision.packageKey).toBe(name);
      const installed = await service.install(actor, {
        packageId: revision.packageId,
        idempotencyKey: slug
      });
      await service.setCodeApproval(actor, revision.packageId, revision.digest, true);
      const active = await service.enable(actor, installed.id, installed.controlVersion);
      installations.push(installed.id);
      if (slug === 'a') {
        const changedFiles = files.map((file) =>
          file.path === 'index.js'
            ? { ...file, content: Buffer.from('export function apply() { return () => {}; }') }
            : file
        );
        const replacement = await service.importPackage(
          actor,
          toBundlePackageSupply(changedFiles),
          'replacing-a',
          revision.digest
        );
        expect(replacement.originalVersion).toBe(revision.originalVersion);
        const updated = await service.upgrade(
          actor,
          installed.id,
          active.controlVersion,
          replacement.packageId
        );
        const reenabled = await service.enable(
          actor,
          updated.id,
          updated.controlVersion,
          replacement.digest
        );
        expect(reenabled.packageId).toBe(replacement.packageId);
        expect(reenabled.observedState).toBe('active');
      }
    }
    expect(installations.every((id) => owner.isReady(id))).toBe(true);
  } finally {
    await owner.close();
    await host.closeAndConfirm();
    await rm(root, { recursive: true, force: true });
  }
});

it('activates an installed Bundle that declares the desktop runtime family', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-family-'));
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'family-test' });
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const actor = { tenantId: 'owner', subjectId: 'operator', subjectKind: 'user' as const };
  const owners: BundleHostOwner[] = [];
  const open = (role: string) => {
    const owner: BundleHostOwner = new BundleHostOwner({
      host,
      store: new PackageStore(join(root, role, 'content')),
      runtimeRoot: join(root, role, 'runtime'),
      hostPeers: [],
      service: () => service,
      hostRole: role,
      read: async (context, id) => {
        const { stream } = await artifacts.open(context.actor.tenantId, id);
        const chunks = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      }
    });
    owners.push(owner);
    const service: StandardPluginService = new StandardPluginService(
      new InMemoryPluginPlatformStore(),
      {
        artifacts,
        authority: { authorize: async () => true },
        owners: { 'bundle-host': owner }
      }
    );
    return { owner, service };
  };
  const files = nativeBundleFiles(
    '@example/family',
    '1.0.0',
    'export function apply() {}',
    'family',
    []
  ).map(({ path, bytes }) => {
    if (path !== 'package.json') return { path, content: bytes };
    const manifest = JSON.parse(bytes.toString('utf8'));
    manifest.keeco.runtime.bundle.platforms = ['desktop'];
    return { path, content: Buffer.from(JSON.stringify(manifest)) };
  });
  const enable = async (service: StandardPluginService) => {
    const revision = await service.importPackage(actor, toBundlePackageSupply(files), 'family');
    const installed = await service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'family'
    });
    await service.setCodeApproval(actor, revision.packageId, revision.digest, true);
    await service.enable(actor, installed.id, installed.controlVersion);
    return installed.id;
  };
  try {
    const family = open(runtimeHostFamily(process.platform));
    expect(family.owner.isReady(await enable(family.service))).toBe(true);
    // The operating system alone is not the family an installed Bundle declares.
    const operatingSystem = open(process.platform);
    await expect(enable(operatingSystem.service)).rejects.toThrow(
      'Plugin component operation failed'
    );
  } finally {
    for (const owner of owners) await owner.close();
    await host.closeAndConfirm();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'disposes the approved Bundle scope without releasing another owner’s replacement (replacement=%s)',
  async (replace) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-bundle-owner-'));
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'isolated-test-host' });
    host.useInstallationServices(async () => {
      throw new Error('A different owner must not supply services');
    });
    let mountedServices = 0;
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const actor = { tenantId: 'owner', subjectId: 'operator', subjectKind: 'user' as const };
    const owner: BundleHostOwner = new BundleHostOwner({
      host,
      store: new PackageStore(join(root, 'packages')),
      runtimeRoot: join(root, 'runtime'),
      service: () => service,
      hostPeers: ['cordis', 'harness'].map((name) => ({
        name: '@keeco/' + name,
        version: '0.1.0',
        directory: resolve('packages', name)
      })),
      services: () => [
        {
          name: 'bundle-owned-services',
          apply(ctx) {
            ctx.effect(() => {
              mountedServices++;
              return () => {
                mountedServices--;
              };
            });
          }
        }
      ],
      read: async (context, id) => {
        const { stream } = await artifacts.open(context.actor.tenantId, id);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      }
    });
    const service: StandardPluginService = new StandardPluginService(
      new InMemoryPluginPlatformStore(),
      { artifacts, authority: { authorize: async () => true }, owners: { 'bundle-host': owner } }
    );
    try {
      const supply = toBundlePackageSupply([
        {
          path: 'package.json',
          content: Buffer.from(
            JSON.stringify({
              name: '@test/owned-bundle',
              version: '1.0.0',
              type: 'module',
              exports: './index.js',
              peerDependencies: { '@keeco/harness': '0.1.0' },
              keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } } }
            })
          )
        },
        {
          path: 'cordis.patch.yml',
          content: Buffer.from(
            JSON.stringify([
              {
                keeco: {
                  specVersion: '1.1',
                  displayName: 'Double',
                  summary: 'Double a number',
                  purpose: 'content',
                  capabilities: [
                    {
                      kind: 'tool',
                      id: 'bundle_double',
                      entry: 'example',
                      version: '1.0.0',
                      title: 'Double',
                      description: 'Double',
                      input: {
                        type: 'object',
                        properties: { value: { type: 'number' } },
                        required: ['value']
                      },
                      output: { type: 'number' },
                      effect: 'none',
                      permissions: []
                    }
                  ]
                }
              },
              { insert: [{ id: 'example', name: '@test/owned-bundle' }] }
            ])
          )
        },
        {
          path: 'index.js',
          content: Buffer.from(`export const inject=['tools']; export function apply(ctx) {
          ctx.tools.bind('bundle_double',({value})=>value*2);
        }`)
        }
      ]);
      const revision = await service.importPackage(actor, supply, 'source');
      const installed = await service.install(actor, {
        packageId: revision.packageId,
        idempotencyKey: 'install'
      });
      await service.setCodeApproval(actor, revision.packageId, revision.digest, true);
      const active = await service.enable(actor, installed.id, installed.controlVersion);
      expect(active.observedState).toBe('active');
      expect(owner.isReady(active.id)).toBe(true);
      expect(mountedServices).toBe(1);
      const unrelatedOwner = new BundleHostOwner({
        host,
        store: new PackageStore(join(root, 'unrelated-packages')),
        runtimeRoot: join(root, 'unrelated-runtime'),
        service: () => service,
        hostPeers: [],
        read: async () => {
          throw new Error('Unrelated owner must not read these assets');
        }
      });
      expect(unrelatedOwner.isReady(active.id)).toBe(false);
      await unrelatedOwner.close();
      expect(owner.isReady(active.id)).toBe(true);
      const generation = host.installationGeneration(active.id)!;
      expect(generation.internalContext().tools.get('bundle_double')).toBeDefined();
      expect(host.activeGeneration).toBeUndefined();
      const replacement = replace
        ? await host.mountCandidate({
            role: 'api',
            ownerId: host.ownerId,
            installationId: active.id,
            publicationId: 'replacement-publication',
            candidateId: 'replacement',
            entries: [],
            moduleResolver: fixtureResolver(new Map()),
            spec: { hostServices: [] }
          })
        : undefined;
      if (replacement) {
        host.switchInstallation(active.id, 'replacement', {
          publicationId: replacement.publicationId
        });
        expect(owner.isReady(active.id)).toBe(false);
      }
      await service.setCodeApproval(actor, revision.packageId, revision.digest, false);
      expect(host.installationGeneration(active.id)).toBe(replacement);
      if (replacement) expect(replacement.state).toBe('active');
      expect(owner.isReady(active.id)).toBe(false);
      expect((await service.inspect(actor, active.id)).installation.observedState).toBe(
        'installed_disabled'
      );
      expect(generation.state).toBe('released');
      expect(mountedServices).toBe(0);
    } finally {
      await owner.close();
      await host.closeAndConfirm();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('restores an enabled Bundle from its immutable revision after host shutdown, and rechecks the original actor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-bundle-restore-'));
  const store = new InMemoryPluginPlatformStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const actor = { tenantId: 'owner', subjectId: 'operator', subjectKind: 'user' as const };
  let allowed = true;
  const opened: { host: HarnessBootstrap; owner: BundleHostOwner }[] = [];
  const open = (index: number) => {
    const host = new HarnessBootstrap({ role: 'api', ownerId: 'exclusive-personal-host' });
    const owner: BundleHostOwner = new BundleHostOwner({
      host,
      store: new PackageStore(join(root, String(index), 'content')),
      runtimeRoot: join(root, String(index), 'runtime'),
      hostPeers: [],
      service: () => service,
      read: async (context, id) => {
        const { stream } = await artifacts.open(context.actor.tenantId, id);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      }
    });
    const service: StandardPluginService = new StandardPluginService(store, {
      artifacts,
      authority: { authorize: async () => allowed },
      owners: { 'bundle-host': owner }
    });
    opened.push({ host, owner });
    return { service, owner, host };
  };
  try {
    const first = open(1);
    const revision = await first.service.importPackage(
      actor,
      toBundlePackageSupply([
        {
          path: 'package.json',
          content: Buffer.from(
            JSON.stringify({
              name: 'restart-fixture',
              version: '1.0.0',
              keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'patch.json' } } }
            })
          )
        },
        {
          path: 'patch.json',
          content: Buffer.from(
            '- keeco: {specVersion: "1.1", displayName: Restart, summary: Restart fixture, purpose: platform, capabilities: []}'
          )
        }
      ]),
      'import'
    );
    const installed = await first.service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'install'
    });
    await first.service.setCodeApproval(actor, revision.packageId, revision.digest, true);
    await first.service.enable(actor, installed.id, installed.controlVersion);
    const oldGeneration = first.host.installationGeneration(installed.id)!.id;
    await first.owner.close();
    await first.host.closeAndConfirm();
    const second = open(2);
    expect(await second.service.restoreProcessResources(['bundle-host'])).toEqual({
      restored: 1,
      failed: 0
    });
    expect(second.owner.isReady(installed.id)).toBe(true);
    const restored = await second.service.inspect(actor, installed.id);
    expect(restored.control.acquisitions[0]!.resourceId).toBe(
      second.host.installationGeneration(installed.id)!.id
    );
    expect(restored.control.acquisitions[0]!.resourceId).not.toBe(oldGeneration);
    await second.owner.close();
    await second.host.closeAndConfirm();
    allowed = false;
    const third = open(3);
    expect(await third.service.restoreProcessResources(['bundle-host'])).toEqual({
      restored: 0,
      failed: 1
    });
    expect(third.owner.isReady(installed.id)).toBe(false);
    allowed = true;
    expect((await third.service.inspect(actor, installed.id)).installation.observedState).toBe(
      'failed'
    );
  } finally {
    for (const item of opened) {
      await item.owner.close();
      await item.host.closeAndConfirm();
    }
    await rm(root, { recursive: true, force: true });
  }
});
