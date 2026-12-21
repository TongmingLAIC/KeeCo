import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import type { AgendaReminderBatch } from '@keeco/contracts';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { assembleManifestPackage, manifestPackageSupply } from '@keeco/imports/local-preview';
import { StandardPluginService, openSqliteStandardPluginStore } from '@keeco/plugin-platform';
import {
  HostBundleOwner,
  initializeHostBundle,
  openComposition,
  personalLocalProfile,
  readHostBundle,
  shippedDeclaration
} from '@keeco/plugins/composition';
import { SqliteDatabase } from '@keeco/storage';
import { bindSystemAudio } from '../apps/api/src/desktop-system-audio.js';
import { desktopNotificationSync } from '../apps/api/src/desktop-notification-plugin.js';
import { mountDesktopSystemPlugins } from '../apps/api/src/desktop-system-plugins.js';
import { mountDesktopFilePlugins } from '../apps/api/src/desktop-file-plugins.js';
import { LocalPluginAuthority } from '../apps/api/src/local-plugin-authority.js';
import type { LocalHostKeyChannel } from '../apps/api/src/local-entry.js';

const operations = {
  computer: ['computer.open', 'computer.observe', 'computer.act', 'computer.close'],
  terminal: [
    'terminal.environment',
    'terminal.list',
    'terminal.create',
    'terminal.read',
    'terminal.attach',
    'terminal.write',
    'terminal.resize',
    'terminal.rename'
  ],
  search: ['local.paths.search'],
  'system-audio': ['system.audio.capture'],
  notifications: ['system.notifications.deliver']
};

async function setup(platform: 'macos' | 'windows') {
  const root = await mkdtemp(join(tmpdir(), 'keeco-desktop-installations-'));
  const database = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const ctx = new Context();
  const composition = openComposition(ctx, personalLocalProfile);
  onTestFinished(async () => {
    await composition.dispose();
    await ctx.fiber.dispose();
    await database.close();
    await rm(root, { recursive: true, force: true });
  });
  const owner = {
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    userId: newEntityId(),
    tenantId: newEntityId()
  };
  const actor = { subjectKind: 'user' as const, subjectId: owner.userId, tenantId: owner.tenantId };
  const store = await openSqliteStandardPluginStore(database, async () => ({
    kind: 'local-owner',
    id: owner.ownerId
  }));
  const domains = (Object.keys(operations) as (keyof typeof operations)[]).map(
    (slug) => `${platform}-${slug}` as const
  );
  const bundles = await Promise.all(domains.map((domain) => readHostBundle(domain)));
  const host = new HostBundleOwner({
    bundles,
    composition,
    platform,
    service: (): StandardPluginService => service
  });
  const service = new StandardPluginService(store, {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: { 'bundle-host': host }
  });
  const ids = new Map<string, string>();
  let current = owner;
  const channel: LocalHostKeyChannel = {
    id: 'test',
    state: async () => 'available',
    current: async () => ({ keyId: 'test', key: new Uint8Array(32) }),
    historical: async () => null,
    close: async () => {},
    chooseProjectDirectory: async () => null,
    userTerminalsAvailable: async () => true,
    systemAudioAvailable: async () => true,
    syncAgendaReminders: async () => ({ supported: true, shown: [], failed: [] })
  };
  const input = {
    platform: platform === 'macos' ? 'darwin' : 'win32',
    composition,
    channel,
    nativeComputer: true,
    store: () => store,
    owner: async () => current,
    installationId: (key: string) => ids.get(key),
    authority: (key: string) =>
      new LocalPluginAuthority({
        packageKey: key,
        database,
        currentOwner: async () => current,
        store: () => store,
        service: () => service,
        host: () => host,
        lifetime: () => host.lifetime(key),
        async prepare(actor, key) {
          if (ids.has(key)) return;
          const bundle = bundles.find((item) => item.supply.packageKey === key)!;
          ids.set(key, (await initializeHostBundle(service, actor, bundle)).id);
        }
      })
  };
  const gates = await mountDesktopSystemPlugins(input);
  const files = await mountDesktopFilePlugins(input);
  return {
    actor,
    service,
    ids,
    owner,
    domains,
    gates,
    files,
    composition,
    changeDevice: () => {
      current = { ...owner, deviceId: newEntityId() };
    }
  };
}

it.each(['macos', 'windows'] as const)(
  'binds each %s operation to its own live installation and device',
  async (platform) => {
    const { actor, service, owner, domains, gates, files, composition, ids, changeDevice } =
      await setup(platform);
    expect(
      composition
        .snapshot()
        .filter((row) => row.registered)
        .map((row) => row.name)
        .sort()
    ).toEqual(domains.map((domain) => '@keeco/plugins/' + domain).sort());
    expect(gates.canUseTool('computer.open')).toBe(true);
    await expect(gates.terminal!.acquire('computer.open')).rejects.toThrow();
    expect(ids.size).toBe(0);
    for (const domain of domains) {
      const slug = domain.slice(platform.length + 1) as keyof typeof operations;
      const declaration = shippedDeclaration(domain);
      expect(declaration.platforms).toEqual([platform]);
      expect(declaration.capabilities.map((item) => item.id).sort()).toEqual(
        [...operations[slug]].sort()
      );
      expect(declaration.publicActions?.map((item) => item.id).sort()).toEqual(
        [...operations[slug]].sort()
      );
      if (slug === 'search') {
        expect(files?.hasDelivery).toBe(false);
        await expect(files!.pathSearch!.read(owner, async () => 42)).resolves.toBe(42);
        expect(files?.pathSearch?.packageKey).toBe('@keeco/plugins/' + domain);
        continue;
      }
      const gate = gates[slug === 'system-audio' ? 'audio' : slug]!;
      for (const operation of operations[slug]) {
        const use = await gate.acquire(operation);
        expect(use.binding.packageKey).toBe('@keeco/plugins/' + domain);
        await use.assert();
      }
    }
    expect(new Set(ids.values()).size).toBe(5);
    const computer = await gates.computer!.acquire('computer.open');
    const audio = await gates.audio!.acquire('system.audio.capture');
    const stopped = await service.disable(
      actor,
      computer.binding.installationId,
      computer.binding.controlVersion
    );
    expect(computer.signal.aborted).toBe(true);
    expect(gates.canUseTool('computer.act')).toBe(false);
    expect(gates.canUseTool('local.paths.search')).toBe(true);
    await expect(gates.computer!.acquire('computer.open')).rejects.toThrow();
    await audio.assert();
    await service.enable(actor, stopped.id, stopped.controlVersion);
    await expect(computer.assert()).rejects.toThrow();
    expect((await gates.computer!.acquire('computer.open')).binding.resourceId).not.toBe(
      computer.binding.resourceId
    );
    changeDevice();
    await expect(audio.assert()).rejects.toThrow();
  }
);

it.each(['macos', 'windows'] as const)(
  'drains %s OS reminders on stop and drops stale receipts',
  async (platform) => {
    const { actor, service, owner, gates } = await setup(platform);
    const start = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    const calls: AgendaReminderBatch[] = [];
    const gate = gates.notifications!;
    const sync = desktopNotificationSync(gate, async (batch) => {
      calls.push(batch);
      start.resolve();
      await finish.promise;
      return { supported: true, shown: [], failed: [] };
    });
    const batch = {
      accountId: owner.ownerId,
      reminders: [
        {
          eventId: newEntityId(),
          title: 'isolated',
          revision: 'a'.repeat(64),
          startsAt: null,
          announce: true
        }
      ]
    };
    await expect(sync({ ...batch, accountId: newEntityId() })).rejects.toThrow();
    expect(calls).toEqual([]);
    const { binding, signal } = await gate.acquire('system.notifications.deliver');
    const receipt = sync(batch);
    await start.promise;
    const stop = service.disable(actor, binding.installationId, binding.controlVersion);
    try {
      await expect.poll(() => signal.aborted).toBe(true);
    } finally {
      finish.resolve();
    }
    await expect(receipt).rejects.toThrow();
    const disabled = await stop;
    expect(await sync(batch)).toEqual({ supported: false, shown: [], failed: [] });
    expect(calls).toEqual([batch, { accountId: null, reminders: [] }]);
    await service.enable(actor, disabled.id, disabled.controlVersion);
    expect((await sync(batch)).supported).toBe(true);
  }
);

it.each(['macos', 'windows'] as const)(
  'preserves a stop on the former %s combined files and search bundle',
  async (platform) => {
    const { actor, service } = await setup(platform);
    const previous = await readHostBundle(`${platform}-files`);
    const combined = await readHostBundle('linux-files');
    const files = combined.supply.files
      .filter((file) => !file.path.endsWith('.generated.patch.json'))
      .map((file) => {
        if (file.path !== 'keeco.yaml' && file.path !== 'package.json') return file;
        const text = new TextDecoder().decode(file.content).replaceAll('linux', platform);
        return { path: file.path, content: new TextEncoder().encode(text) };
      });
    const supply = manifestPackageSupply(
      files,
      assembleManifestPackage(files, { generateBundlePatch: true })
    );
    await initializeHostBundle(service, actor, { ...previous, supply }, { enabled: false });
    const search = await readHostBundle(`${platform}-search`);
    const stopped = await initializeHostBundle(service, actor, search);
    expect(stopped.observedState).toBe('installed_disabled');
    await initializeHostBundle(service, actor, previous);
    expect((await initializeHostBundle(service, actor, search)).desiredState).toBe('disabled');
    await service.enable(actor, stopped.id, stopped.controlVersion);
    expect((await initializeHostBundle(service, actor, search)).observedState).toBe('active');
  }
);

it.each(['macos', 'windows'] as const)(
  'announces a disabled manual %s audio installation before first capture',
  async (platform) => {
    const { actor, service, gates, ids } = await setup(platform);
    const states: boolean[] = [];
    const audio = bindSystemAudio(gates.audio, (available) => states.push(available));
    const bundle = await readHostBundle(`${platform}-system-audio`);
    const row = await initializeHostBundle(service, actor, bundle, { enabled: false });
    ids.set(bundle.supply.packageKey, row.id);
    gates.installed(bundle.supply.packageKey);
    expect(states).toEqual([true, false]);
    expect(await audio.authorize()).toBe(false);
    const active = await service.enable(actor, row.id, row.controlVersion);
    expect(await audio.authorize()).toBe(true);
    await service.disable(actor, row.id, active.controlVersion);
    expect(states).toEqual([true, false, true, false]);
    expect(await audio.authorize()).toBe(false);
    audio.close();
  }
);

it('can disable system notifications when the OS bridge disconnects', async () => {
  const { actor, service, gates } = await setup('windows');
  const gate = gates.notifications!;
  desktopNotificationSync(gate, async () => {
    throw Error('host disconnected');
  });
  const { binding, signal } = await gate.acquire('system.notifications.deliver');
  const stopped = await service.disable(actor, binding.installationId, binding.controlVersion);
  expect(stopped.observedState).toBe('installed_disabled');
  expect(signal.aborted).toBe(true);
});
