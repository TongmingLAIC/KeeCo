import { expect, it } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { toBundlePackageSupply } from '@keeco/imports';
import {
  InMemoryPluginPlatformStore,
  StandardPluginService,
  type StandardPackageSupply,
  type PluginInstallationRecord
} from '@keeco/plugin-platform';
import type { PluginCapabilityRequirement } from '@keeco/contracts';
import { readHostBundle } from '../apps/api/src/builtin-bundles.js';

const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
const needs = (id: string): PluginCapabilityRequirement => ({
  kind: 'application',
  id,
  version: '^1.0.0'
});

function bundle(
  name: string,
  id: string,
  requires: PluginCapabilityRequirement[] = [],
  version = '1.0.0'
) {
  const declaration = {
    specVersion: '1.1',
    purpose: 'content',
    displayName: name,
    summary: name,
    requires,
    capabilities: [
      {
        kind: 'application',
        id,
        entry: 'entry',
        title: id,
        description: id,
        version,
        service: 'example',
        operation: 'list',
        permissions: []
      }
    ]
  };
  return toBundlePackageSupply(
    Object.entries({
      'package.json': JSON.stringify({
        name,
        version,
        type: 'module',
        exports: './index.js',
        keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } } }
      }),
      'cordis.patch.yml': JSON.stringify([
        { keeco: declaration },
        { insert: [{ id: 'entry', name }] }
      ]),
      'index.js': 'export default { apply() {} }'
    }).map(([path, content]) => ({ path, content: Buffer.from(content) }))
  );
}

function setup(onAcquire?: (id: string) => Promise<void>) {
  const store = new InMemoryPluginPlatformStore();
  const hidden = new Set<string>();
  const offline = new Set<string>();
  const service = new StandardPluginService(store, {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: {
      authorize: async (_, action, target) =>
        action !== 'read' || !hidden.has(target.installationId ?? '')
    },
    owners: {
      'bundle-host': {
        capabilityReady: (id) => !offline.has(id),
        acquire: async ({ installationId, acquisitionKey }) => {
          await onAcquire?.(installationId);
          return { acquisitionKey, resourceId: newEntityId() };
        },
        release: async () => {}
      }
    }
  });
  async function install(supply: StandardPackageSupply, scopeId?: string) {
    const rev = await service.importPackage(actor, supply, newEntityId());
    return service.install(actor, {
      packageId: rev.packageId,
      idempotencyKey: newEntityId(),
      ...(scopeId ? { scopeKind: 'user', scopeId } : {})
    });
  }
  async function start(row: PluginInstallationRecord) {
    const { revision } = await service.inspect(actor, row.id);
    return service.enable(actor, row.id, row.controlVersion, revision.digest);
  }
  return { service, install, start, hidden, offline };
}

it('rechecks the whole chain against shipped and subsequently installed releases in one host', async () => {
  const { service, install, start } = setup();
  const report = bundle('reports', 'report.list', [needs('projects.list')]);
  const consumer = await install(report, actor.subjectId);
  const discovery = () => service.runtimeCapabilities(actor);
  expect((await discovery()).dependencies).toMatchObject([{ issue: 'missing' }]);
  await expect(start(consumer)).rejects.toMatchObject({ reason: 'manifest_dependency_unresolved' });
  const shipped = (await readHostBundle('projects')).supply;
  const projects = await install(shipped);
  await expect(start(consumer)).rejects.toThrow('inactive');
  const provider = await start(projects);
  const active = await start(consumer);
  const client = await start(
    await install(bundle('dashboard', 'home', [needs('report.list')]), actor.subjectId)
  );
  const access = () => service.componentBinding(actor, client.id, 'host');
  const pin = {
    installationId: active.id,
    controlVersion: active.controlVersion,
    digest: report.digest
  };
  const resolve = () =>
    service.resolveRuntimeCapability(actor, pin, 'application', 'projects.list');
  expect(await resolve()).toMatchObject({
    installationId: provider.id,
    controlVersion: provider.controlVersion
  });
  await expect(
    service.resolveRuntimeCapability(actor, pin, 'application', 'projects.create')
  ).rejects.toMatchObject({ code: 'unauthorized' });
  await access();
  const stopped = await service.disable(actor, provider.id, provider.controlVersion);
  expect((await discovery()).providers).toEqual([]);
  await expect(access()).rejects.toMatchObject({ reason: 'manifest_dependency_unresolved' });
  const resumed = await start(stopped);
  expect(await resolve()).toMatchObject({
    installationId: provider.id,
    controlVersion: resumed.controlVersion
  });
  await access();
  await service.revoke(actor, resumed.id, resumed.controlVersion, 'uninstall');
  await expect(access()).rejects.toMatchObject({ reason: 'manifest_dependency_unresolved' });
  const later = await start(await install(bundle('third-party', 'projects.list')));
  expect(await resolve()).toMatchObject({ installationId: later.id });
  await access();
  const next = await service.importPackage(
    actor,
    bundle('third-party', 'projects.list', [], '2.0.0'),
    newEntityId(),
    (await service.inspect(actor, later.id)).revision.digest
  );
  const upgraded = await service.upgrade(actor, later.id, later.controlVersion, next.packageId);
  await start(upgraded);
  expect((await discovery()).dependencies).toContainEqual(
    expect.objectContaining({ installationId: consumer.id, issue: 'incompatible' })
  );
  await expect(access()).rejects.toMatchObject({ reason: 'manifest_dependency_unresolved' });
});

it('keeps optional consumers available, scopes providers, and refuses ambiguous matches', async () => {
  const { service, install, start } = setup();
  const supply = bundle('review', 'review', [{ ...needs('helper'), optional: true }]);
  const consumer = await start(await install(supply, actor.subjectId));
  const resolve = () =>
    service.resolveRuntimeCapability(
      actor,
      {
        installationId: consumer.id,
        controlVersion: consumer.controlVersion,
        digest: supply.digest
      },
      'application',
      'helper'
    );
  await start(await install(bundle('hidden', 'helper'), newEntityId()));
  expect(await resolve()).toBeNull();
  const one = await start(await install(bundle('first', 'helper')));
  expect(await resolve()).toMatchObject({ installationId: one.id });
  await start(await install(bundle('second', 'helper')));
  expect(await resolve()).toBeNull();
  expect((await service.runtimeCapabilities(actor)).dependencies[0]?.issue).toBe('ambiguous');
  const own = await start(await install(bundle('mine', 'helper'), actor.subjectId));
  expect(await resolve()).toMatchObject({ installationId: own.id });
  expect(
    (await service.runtimeCapabilities({ ...actor, subjectId: newEntityId() })).dependencies
  ).toEqual([]);
  await service.setCodeApproval(
    actor,
    own.packageId,
    (await service.inspect(actor, own.id)).revision.digest,
    false
  );
  expect(await resolve()).toBeNull();
});

it('diagnoses circular requirements even before either installation starts', async () => {
  const { install, start } = setup();
  const a = await install(bundle('first', 'first', [needs('second')]));
  await install(bundle('second', 'second', [needs('first')]));
  const other = await install(bundle('dependent', 'dependent', [needs('first')]));
  await expect(start(a)).rejects.toThrow('cycle');
  await expect(start(other)).rejects.toThrow('blocked');
});

it('checks actor visibility and process readiness again before admitting a dependent operation', async () => {
  const { service, install, start, hidden, offline } = setup();
  const provider = await start(await install(bundle('service', 'lookup')));
  const report = await install(bundle('report', 'report', [needs('lookup')]));
  hidden.add(provider.id);
  await expect(start(report)).rejects.toThrow('missing');
  hidden.clear();
  await start(report);
  const access = () => service.componentBinding(actor, report.id, 'host');
  hidden.add(provider.id);
  await expect(access()).rejects.toThrow('missing');
  hidden.clear();
  offline.add(provider.id);
  await expect(access()).rejects.toThrow('inactive');
  expect((await service.runtimeCapabilities(actor)).providers).toEqual([]);
  expect(
    (await service.activeComponents(actor.tenantId, 'bundle-host')).map((row) => row.installationId)
  ).not.toContain(report.id);
  offline.clear();
  await access();
});

it('rechecks shipped optional calendar capabilities without blocking local agenda operations', async () => {
  const { service, install, start } = setup();
  const agenda = await start(await install((await readHostBundle('agenda')).supply));
  const calendar = await start(await install((await readHostBundle('tencent-meeting')).supply));
  const lookup = async () =>
    (await service.runtimeCapabilities(actor)).dependencies.find(
      (edge) =>
        edge.installationId === agenda.id &&
        edge.requires.id === 'tencent-meeting-calendar.read-events'
    );
  expect((await lookup())?.provider?.installationId).toBe(calendar.id);
  await service.disable(actor, calendar.id, calendar.controlVersion);
  expect(await lookup()).toMatchObject({ provider: null, issue: 'inactive' });
  await service.componentBinding(actor, agenda.id, 'host');
});

it('closes admission when a required provider stops during acquisition and allows recovery', async () => {
  let interrupt: (() => Promise<void>) | undefined;
  const { service, install, start } = setup(async () => {
    await interrupt?.();
  });
  let provider = await start(await install(bundle('storage', 'storage')));
  const consumer = await install(bundle('index', 'index', [needs('storage')]));
  interrupt = async () => {
    provider = await service.disable(actor, provider.id, provider.controlVersion);
    interrupt = undefined;
  };
  await expect(start(consumer)).rejects.toMatchObject({ reason: 'manifest_dependency_unresolved' });
  expect((await service.runtimeCapabilities(actor)).providers).toEqual([]);
  const { installation, control } = await service.inspect(actor, consumer.id);
  expect(control.phase).toBe('activation_failed');
  const recovered = await service.recover(actor, consumer.id, installation.controlVersion);
  await start(provider);
  expect((await start(recovered)).observedState).toBe('active');
});

it('leaves an upgraded release disabled if its new requirement is absent', async () => {
  const { service, install, start } = setup();
  const first = bundle('exporter', 'export');
  const active = await start(await install(first));
  const next = await service.importPackage(
    actor,
    bundle('exporter', 'export', [needs('storage')], '1.1.0'),
    newEntityId(),
    first.digest
  );
  await service.setCodeApproval(actor, next.packageId, next.digest, true);
  const changed = await service.upgrade(actor, active.id, active.controlVersion, next.packageId);
  expect(changed).toMatchObject({
    packageId: next.packageId,
    observedState: 'installed_disabled',
    lastError: 'manifest_dependency_unresolved'
  });
  await start(await install(bundle('storage', 'storage')));
  expect((await start(changed)).observedState).toBe('active');
});
