import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { PortableDocumentHostAttachments } from '@keeco/execution-plane/portable';
import { newEntityId } from '@keeco/ids';
import { StandardPluginService } from '@keeco/plugin-platform/portable';
import { releasePluginDeclaration } from '@keeco/contracts';
import {
  mobileDeviceActions,
  mobileDevicePersonal,
  mobileDeviceSuperseded,
  mobileDevicePluginOrigins,
  iosSettingActions,
  mobileDeviceApprovable,
  mobileDeviceExternal,
  mobileDevicePayloads,
  mobileSingleMail,
  mobileDeviceSensitivity,
  mobileDeviceWrites,
  mobileFileOperationScopes,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { systemDevicePlugins } from '@keeco/plugins/composition/system-device';
import { deviceOwners, devicePaths } from '@keeco/plugins/composition/system-ui';
import {
  initializeHostBundle,
  createUIPluginStateReader,
  readHostBundle,
  shippedDeclaration,
  supportsHostPlatform
} from '@keeco/plugins/composition/portable';
import { assembleManifestPackage, manifestPackageSupply } from '@keeco/imports/local-preview';
import { runtimeHostFamily } from '@keeco/plugins/composition';
import { Context } from '@keeco/cordis';
import { openComposition, mobileProfile } from '@keeco/plugins/composition/portable';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openTrustedPluginRegistry } from '../apps/mobile/host/trusted-plugin-registry.js';
import { readDeviceOperations } from '../apps/mobile/host/device-operations.js';
import { registerDeviceBundles } from '../apps/mobile/host/trusted-device-bundles.js';
import {
  openTrustedDevice,
  type DeviceStores
} from '../apps/mobile/host/trusted-device-entries.js';
import { DeviceScopeStore } from '../apps/mobile/host/device-scopes.js';
import { DeviceSignalStore } from '../apps/mobile/host/device-signals.js';
import { DeviceAccessLog } from '../apps/mobile/host/device-access-log.js';
import { validateTrustedInitializePayload } from '../apps/mobile/src/trusted-abi.js';

it('rejects a native mobile OS identity outside the ABI vocabulary', () => {
  expect(validateTrustedInitializePayload({ facilities: { platform: 'desktop' } })).toEqual({
    ok: false,
    reason: 'native platform must be ios or android'
  });
});

it('keeps the macOS calendar read-only and admits phone calendars and messages only on their OS', async () => {
  expect(shippedDeclaration('calendar').capabilities.map((item) => item.id)).toEqual([
    'calendar.macos.list',
    'calendar.macos.read'
  ]);
  for (const name of [
    'calendar',
    'ios-calendar',
    'ios-sms',
    'android-calendar',
    'android-sms'
  ] as const) {
    const bundle = await readHostBundle(name);
    for (const os of [
      'macos',
      'darwin',
      'windows',
      'linux',
      'web',
      'ios',
      'android',
      'mobile',
      'desktop'
    ])
      expect(supportsHostPlatform(bundle, os), name + '/' + os).toBe(
        name === 'calendar' ? os === 'macos' || os === 'darwin' : name.startsWith(os + '-')
      );
  }
});

it('admits only manifest-declared mobile systems, independently of the mobile runtime entry', async () => {
  const device = await readHostBundle('computer');
  expect(releasePluginDeclaration(device.supply)).toMatchObject({ platforms: ['android'] });
  expect(supportsHostPlatform(device, 'android')).toBe(true);
  expect(supportsHostPlatform(device, 'ios')).toBe(false);
  expect(supportsHostPlatform(device, 'mobile')).toBe(false);
  const directory = await readHostBundle('directory');
  for (const platform of ['ios', 'android', 'mobile', 'win32', 'darwin', 'linux', 'web'])
    expect(supportsHostPlatform(directory, platform), platform).toBe(true);
  const unsupported = await readHostBundle('whiteboard');
  expect(supportsHostPlatform({ ...unsupported, platforms: ['mobile'] }, 'ios')).toBe(false);
  expect(supportsHostPlatform({ ...unsupported, platforms: ['mobile'] }, 'android')).toBe(false);
});

it('honors separate Windows and macOS declarations without bypassing the runtime family', async () => {
  const bundle = await readHostBundle('directory');
  const declaration = releasePluginDeclaration(bundle.supply)!;
  const components = bundle.supply.components.map((component) => ({
    ...component,
    descriptor: { ...component.descriptor, declaration: { ...declaration, platforms: ['macos'] } }
  }));
  const restricted = { ...bundle, supply: { ...bundle.supply, components } };
  expect(supportsHostPlatform(restricted, 'darwin')).toBe(true);
  expect(supportsHostPlatform(restricted, 'win32')).toBe(false);
  expect(supportsHostPlatform(restricted, 'ios')).toBe(false);
  expect(supportsHostPlatform({ ...restricted, platforms: ['web'] }, 'darwin')).toBe(false);
});

it('maps each host operating system to the runtime family an installed Bundle declares', () => {
  for (const platform of ['darwin', 'win32', 'linux'])
    expect(runtimeHostFamily(platform), platform).toBe('desktop');
  for (const platform of ['ios', 'android'])
    expect(runtimeHostFamily(platform), platform).toBe('mobile');
  expect(runtimeHostFamily('web')).toBe('web');
});

it('does not register or list Android-only or desktop-only plugins on iOS', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-platforms-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const context = new Context();
  const composition = openComposition(context, mobileProfile);
  try {
    const owner = await ensureTestLocalOwner(db);
    const registry = await openTrustedPluginRegistry({
      platform: 'ios',
      driver: db,
      runs: await SqliteRunStore.open(db),
      permissions: { attachApplications() {} },
      resolve: async () => ({
        ...owner,
        accountLinks: [],
        scope: { userId: owner.userId, tenantId: owner.tenantId, status: 'active' }
      }),
      composition,
      context
    });
    const admission = await registry.register('computer', {
      destination: 'device',
      active: () => true,
      async probe() {}
    });
    expect(registry.supports('computer')).toBe(false);
    expect(registry.supports('directory')).toBe(true);
    expect(
      composition.snapshot().find((row) => row.id === 'keeco-device-execution')?.registered
    ).toBe(false);
    await expect(admission.current()).rejects.toThrow('plugin_host_unavailable');
    const result = (await registry.entries.get('plugin.packages.list')!({
      inventory: 'cordis'
    })) as {
      items: { package?: { key: string } }[];
    };
    expect(result.items.some((row) => row.package?.key === '@keeco/plugins/directory')).toBe(true);
    for (const key of ['computer', 'whiteboard', 'feishu', 'android-provider', 'android-downloads'])
      expect(result.items.some((row) => row.package?.key === '@keeco/plugins/' + key)).toBe(false);
    // A build without the signed File Provider extension still has ordinary file access.
    const admit = await registerDeviceBundles(
      registry,
      { call: () => JSON.stringify({ value: { actions: ['file.export'] } }) },
      () => true,
      readDeviceOperations('ios')
    );
    const { packages } = (await registry.entries.get('plugin.packages.list')!(null)) as {
      packages: { packageKey: string; builtin?: string; declaredCapabilities?: { id: string }[] }[];
    };
    const inventory = (await registry.entries.get('plugin.packages.list')!({
      inventory: 'cordis'
    })) as typeof result;
    for (const key of [
      'ios-provider',
      'ios-alarms',
      'ios-health',
      'ios-launcher',
      'calendar',
      'sms',
      'ios-calendar',
      'ios-sms'
    ]) {
      const name = '@keeco/plugins/' + key;
      expect(packages.some((entry) => entry.packageKey === name)).toBe(false);
      expect(inventory.items.some((entry) => entry.package?.key === name)).toBe(false);
    }
    expect(
      packages
        .find((entry) => entry.builtin === 'ios-files')
        ?.declaredCapabilities?.map((operation) => operation.id)
    ).toEqual(['file.export']);
    expect(inventory.items.some((entry) => entry.package?.key === '@keeco/plugins/ios-files')).toBe(
      true
    );
    expect(packages.some((entry) => entry.packageKey === '@keeco/plugins/directory')).toBe(true);
    await expect(admit('provider.publish')).rejects.toThrow('device_plugin_unavailable');
  } finally {
    await composition.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

const sharedActions = {
  contacts: ['contact.pick', 'contacts.read', 'contact.create', 'contact.update', 'contact.delete'],
  photos: ['media.pick', 'photo.save', 'photos.read', 'photo.fetch', 'albums.read'],
  'device-actions': [
    'status.read',
    'access.read',
    'access.request',
    'access.select',
    'access.minimum',
    'scope.read',
    'scope.write',
    'accesses.read'
  ],
  clipboard: ['clipboard.write'],
  dial: ['phone.dial'],
  browser: ['browser.open'],
  mail: ['mail.compose'],
  'nfc-reader': ['nfc.read'],
  'wifi-info': ['wifi.read'],
  calendar: [
    'calendar.list',
    'calendar.create',
    'calendar.read',
    'calendars.read',
    'event.create',
    'event.update',
    'event.delete'
  ],
  camera: ['camera.capture'],
  files: ['file.export', 'files.export'],
  health: ['health.summary', 'health.steps'],
  provider: ['provider.publish', 'provider.list', 'provider.remove'],
  recording: ['audio.record', 'screen.record'],
  speech: ['speech.recognize', 'speech.speak'],
  notifications: ['notifications.read', 'notification.cancel']
} as const;
const nativeActions = {
  ios: {
    ...sharedActions,
    location: ['location.read', 'maps.open', 'maps.search', 'maps.route'],
    'phone-settings': ['settings.read', 'settings.set'],
    music: ['music.read', 'music.status', 'music.control'],
    bluetooth: ['bluetooth.pick'],
    'scheduled-notifications': ['notification.schedule'],
    'reading-list': ['readingList.add'],
    'document-scanner': ['document.scan'],
    translation: ['text.translate'],
    sms: ['sms.compose'],
    launcher: ['systemSearch.status', 'systemSearch.set'],
    print: ['print.pdf'],
    wifi: ['wifiNetwork.status', 'wifiNetwork.join'],
    focus: ['focus.read'],
    dialer: ['dialer.status', 'dialer.settings', 'dialer.call', 'dialer.history'],
    'carrier-messaging': ['carrier.status', 'carrier.settings', 'carrier.open'],
    'screen-time': ['screenTime.status', 'screenTime.configure', 'screenTime.stop'],
    shortcuts: ['shortcut.run'],
    alarms: ['appAlarms.read', 'appAlarm.cancel']
  },
  android: {
    ...sharedActions,
    'device-actions': [...sharedActions['device-actions'], 'access.expand'],
    location: ['location.read', 'maps.open'],
    'phone-settings': ['settings.read', 'settings.set', 'settings.open'],
    music: ['music.read'],
    bluetooth: ['bluetooth.pick', 'bluetooth.read'],
    alarms: ['notification.schedule', 'alarms.read', 'alarm.cancel', 'timer.start'],
    signals: ['signals.read'],
    sms: ['sms.compose', 'sms.read', 'mms.read', 'code.copy'],
    nfc: ['nfcTag.status', 'nfcTag.write'],
    wifi: ['wifiSetup.status', 'wifiSetup.settings', 'wifiSetup.save'],
    'bluetooth-le': ['ble.status', 'ble.battery'],
    apps: ['app.open'],
    'call-screening': [
      'screening.status',
      'screening.request',
      'screening.settings',
      'screening.save',
      'screening.remove'
    ],
    'package-installer': [
      'installer.status',
      'installer.settings',
      'installer.install',
      'installer.jobs'
    ],
    assistant: ['assistant.status', 'assistant.request', 'assistant.settings', 'assistant.take'],
    accessibility: ['magnifier.status', 'magnifier.settings', 'magnifier.set', 'magnifier.reset'],
    'device-policy': ['devicePolicy.status', 'devicePolicy.capture'],
    phone: ['phoneApp.status', 'phoneApp.request', 'phoneApp.settings', 'phoneApp.open'],
    messaging: [
      'messageApp.status',
      'messageApp.request',
      'messageApp.settings',
      'messageApp.open'
    ],
    clock: ['clock.alarm'],
    notes: ['note.create'],
    maps: ['maps.lookup'],
    print: ['print.pdf', 'print.jobs', 'print.cancel'],
    downloads: [
      'downloads.save',
      'downloads.open',
      'downloads.start',
      'downloads.list',
      'downloads.cancel'
    ],
    steps: ['steps.counter'],
    usb: ['usb.read', 'usb.pick'],
    media: ['mediaSessions.read', 'media.control'],
    launcher: ['launcher.status', 'shortcut.pin', 'widget.pin', 'tile.add']
  }
} as const satisfies Record<string, Record<string, readonly MobileDeviceAction[]>>;

const launcherActions = [...nativeActions.ios.launcher, ...nativeActions.android.launcher];

it('keeps single export distinct from a bounded list of unique attachments, with the same review scope', () => {
  const ids = Array.from(
    { length: 9 },
    (_, index) => '019a15af-3605-7400-91ec-ffc8191cc66' + index
  );
  const attachmentId = ids[0]!;
  const batch = mobileDeviceActions['files.export'];
  const single = mobileDeviceActions['file.export'];
  expect(single.safeParse({ attachmentId }).success).toBe(true);
  expect(batch.safeParse({ attachmentId }).success).toBe(false);
  for (const count of [2, 8]) {
    const input = { attachmentId, additionalAttachmentIds: ids.slice(1, count) };
    expect(batch.safeParse(input).success).toBe(true);
    expect(single.safeParse(input).success).toBe(false);
    expect(batch.safeParse({ ...input, destination: '/private' }).success).toBe(false);
  }
  for (const additionalAttachmentIds of [
    [],
    ids.slice(1),
    ['invalid'],
    [attachmentId.toUpperCase()],
    [ids[1], ids[1]!.toUpperCase()]
  ])
    expect(batch.safeParse({ attachmentId, additionalAttachmentIds }).success).toBe(false);
  for (const action of sharedActions.files) {
    expect(mobileFileOperationScopes[action]).toBe('attachment');
    expect(mobileDeviceApprovable).not.toContain(action);
  }
});

function deviceTools(
  platform: 'ios' | 'android',
  actions: readonly (MobileDeviceAction | 'signals.pull')[] = launcherActions,
  features?: { multiMail?: boolean; multiPrint?: boolean; foldersSession?: boolean },
  stores?: DeviceStores
) {
  const meta = new InMemoryArtifactMetaStore();
  const artifacts = new ArtifactService(meta, new InMemoryBlobStore());
  const host = openTrustedDevice(
    {
      call: (op) => JSON.stringify({ value: op === 'describe' ? { actions, ...features } : null })
    },
    { artifacts, attachments: new PortableDocumentHostAttachments(artifacts, meta) },
    async () => null,
    Date.now,
    undefined,
    undefined,
    readDeviceOperations(platform),
    undefined,
    stores
  );
  try {
    return host.tools.filter((tool) => actions.some((id) => tool.id === 'device.' + id));
  } finally {
    host.close();
  }
}

it('binds each device contribution to its manifest owner and keeps personal actions out of model tools', () => {
  const all = Object.keys(mobileDeviceActions) as MobileDeviceAction[];
  const covered = new Set<MobileDeviceAction>();
  for (const platform of ['android', 'ios'] as const) {
    const declared = readDeviceOperations(platform);
    const tools = deviceTools(platform, [...all, 'signals.pull'], { foldersSession: true });
    const expected: string[] = [];
    for (const [action, { domain }] of declared) {
      covered.add(action);
      const owner = deviceOwners[platform][action];
      expect(owner, action).toBe('@keeco/plugins/' + domain);
      expect(devicePaths[owner!], domain).toMatch(new RegExp('^' + platform + '/'));
      const newer = mobileDeviceSuperseded[action];
      if (
        (newer && declared.has(newer)) ||
        (mobileDevicePersonal as readonly string[]).includes(action)
      )
        continue;
      expect(
        systemDevicePlugins[domain]?.actions?.[action]?.guide,
        domain + '/' + action
      ).toBeTruthy();
      expected.push('device.' + action);
    }
    expect(tools.map((tool) => tool.id).sort(), platform).toEqual(expected.sort());
    for (const domain of new Set([...declared.values()].map((row) => row.domain))) {
      const plugin = systemDevicePlugins[domain];
      for (const key of Object.keys(plugin?.actions ?? {}))
        expect(declared.get(key as MobileDeviceAction)?.domain, key).toBe(domain);
      if (plugin?.handoff) expect(declared.get(plugin.handoff.action)?.domain).toBe(domain);
    }
  }
  expect([...covered].sort()).toEqual(all.sort());
});

it.each(['ios', 'android'] as const)(
  'keeps %s launcher preferences and status out of task tools and desktop profiles',
  async (platform) => {
    const bundle = await readHostBundle(`${platform}-launcher`);
    for (const os of ['ios', 'android', 'win32', 'darwin', 'linux', 'web', 'mobile', 'desktop'])
      expect(supportsHostPlatform(bundle, os), os).toBe(os === platform);
    expect(
      deviceTools(platform)
        .map((tool) => tool.id)
        .sort()
    ).toEqual(
      platform === 'android' ? ['device.shortcut.pin', 'device.tile.add', 'device.widget.pin'] : []
    );
    for (const action of nativeActions[platform].launcher) {
      const input = action === 'systemSearch.set' ? { enabled: false } : {};
      expect(mobileDevicePayloads['device.start'].safeParse({ action, input }).success).toBe(false);
      expect(
        mobileDevicePayloads['device.start'].safeParse({
          action,
          input,
          target: { ownerId: newEntityId(), installationId: newEntityId() }
        }).success
      ).toBe(true);
    }
  }
);

it('limits launchers to public destinations and only offers home on an older Android bridge', () => {
  const set = mobileDeviceActions['systemSearch.set'];
  for (const input of [{}, { enabled: 1 }, { enabled: true, title: 'private' }])
    expect(set.safeParse(input).success).toBe(false);
  const old = deviceTools('android', ['shortcut.pin', 'widget.pin', 'tile.add']);
  expect(old).toHaveLength(3);
  for (const tool of old) {
    expect(tool.schema.safeParse({}).success).toBe(true);
    expect(tool.schema.safeParse({ destination: 'file' }).success).toBe(false);
  }
  for (const tool of deviceTools('android')) {
    expect(tool.schema.safeParse({}).success).toBe(true);
    for (const destination of ['photo', 'photos', 'file'])
      expect(tool.schema.safeParse({ destination }).success).toBe(tool.id !== 'device.widget.pin');
    for (const input of [{ destination: 'home' }, { destination: 'file', path: '/private' }])
      expect(tool.schema.safeParse(input).success).toBe(false);
  }
});

it('keeps a USB selection personal and hides it on a read-only Android bridge', async () => {
  expect(mobileDevicePersonal).toContain('usb.pick');
  expect(deviceTools('android', nativeActions.android.usb).map(({ id }) => id)).toEqual([
    'device.usb.read'
  ]);
  const { registry, dispose } = await mobileRegistry('android');
  try {
    const admit = await registerDeviceBundles(
      registry,
      { call: () => JSON.stringify({ value: { actions: ['usb.read'] } }) },
      () => true,
      readDeviceOperations('android')
    );
    const catalog = (await registry.entries.get('plugin.packages.list')!(null)) as {
      packages: { builtin?: string; declaredCapabilities: { id: string }[] }[];
    };
    expect(
      JSON.stringify(catalog.packages.find((item) => item.builtin === 'android-usb'))
    ).not.toMatch(/接口|interfaces/);
    expect(
      catalog.packages
        .find((item) => item.builtin === 'android-usb')
        ?.declaredCapabilities.map(({ id }) => id)
    ).toEqual(['usb.read']);
    await expect(admit('usb.pick')).rejects.toThrow('device_plugin_unavailable');
    expect((await (await admit('usb.read'))()).binding.packageKey).toBe(
      '@keeco/plugins/android-usb'
    );
  } finally {
    await dispose();
  }
});

it.each([
  ['ios', {}],
  ['ios', { multiMail: true }],
  ['ios', { multiPrint: true }],
  ['android', { multiMail: true, multiPrint: true }]
] as const)('offers only the attachment inputs advertised by %s %j', async (platform, features) => {
  const { registry, db, dispose } = await mobileRegistry(platform);
  try {
    const actions = ['mail.compose', 'print.pdf'] as const;
    await registerDeviceBundles(
      registry,
      { call: () => JSON.stringify({ value: { actions, ...features } }) },
      () => true,
      readDeviceOperations(platform)
    );
    const { packages } = (await registry.entries.get('plugin.packages.list')!(null)) as {
      packages: {
        builtin?: string;
        declaredCapabilities: { id: string; description: string; input: { properties: object } }[];
        i18n: { translations: { en: { summary: string } } };
      }[];
    };
    const engine = sqliteEngine(db);
    const tools = deviceTools(platform, actions, features, {
      platform,
      scopes: new DeviceScopeStore(engine),
      signals: new DeviceSignalStore(engine),
      accesses: new DeviceAccessLog(engine),
      uiAvailability: registry.uiAvailability
    });
    const ids = Array.from({ length: 9 }, () => newEntityId());
    for (const action of actions) {
      const mail = action === 'mail.compose';
      const multiple =
        platform === 'ios' && (mail ? 'multiMail' in features : 'multiPrint' in features);
      const domain = mail
        ? platform === 'ios'
          ? 'ios-mail'
          : 'android-mail'
        : platform === 'ios'
          ? 'ios-print'
          : 'android-print';
      const entry = packages.find((item) => item.builtin === domain)!;
      const capability = entry.declaredCapabilities.find((operation) => operation.id === action)!;
      expect(Object.hasOwn(capability.input.properties, 'additionalAttachmentIds')).toBe(multiple);
      if (platform === 'ios') {
        expect(capability.description.includes('目前')).toBe(!multiple);
        expect(entry.i18n.translations.en.summary.includes('After updating')).toBe(!multiple);
        const source = shippedDeclaration(domain).capabilities.find(
          (operation) => operation.id === action
        )!;
        expect(source.input?.properties).toHaveProperty('additionalAttachmentIds');
      }
      const schema = tools.find((tool) => tool.id === 'device.' + action)!.schema;
      const message = mail ? { to: 'user@example.org', subject: 'Review', body: '' } : {};
      const input = { ...message, attachmentId: ids[0] };
      expect(schema.safeParse(input).success).toBe(true);
      expect(schema.safeParse({ ...message, additionalAttachmentIds: [ids[1]] }).success).toBe(
        false
      );
      expect(schema.safeParse({ ...input, additionalAttachmentIds: ids.slice(1, 8) }).success).toBe(
        multiple
      );
      for (const additionalAttachmentIds of [[], [ids[0]!.toUpperCase()], ids.slice(1)])
        expect(schema.safeParse({ ...input, additionalAttachmentIds }).success).toBe(false);
    }
  } finally {
    await dispose();
  }
});

it('publishes each former shared operation only through its declared OS and owner', async () => {
  expect(readDeviceOperations(undefined).size).toBe(0);
  for (const domain of Object.keys(
    mobileDevicePluginOrigins
  ) as (keyof typeof mobileDevicePluginOrigins)[]) {
    const os = domain.startsWith('ios-') ? 'ios' : 'android';
    const group: Record<string, readonly MobileDeviceAction[]> = nativeActions[os];
    const expected = group[domain.slice(os.length + 1)]!;
    const declaration = shippedDeclaration(domain);
    expect(declaration.platforms, domain).toEqual([os]);
    expect(declaration.capabilities.map((op) => op.id).sort(), domain).toEqual(
      [...expected].sort()
    );
    for (const op of declaration.capabilities) {
      expect(op.entry).toBe('keeco-system-' + domain);
      expect(op.permissions).toEqual([{ resourceType: 'device', action: op.id }]);
    }
    const bundle = await readHostBundle(domain);
    for (const host of ['ios', 'android', 'darwin', 'linux', 'win32', 'web', 'mobile'])
      expect(supportsHostPlatform(bundle, host), domain + '/' + host).toBe(host === os);
  }
  expect(mobileDevicePluginOrigins['ios-scheduled-notifications']).toBe('alarms');
  expect(Object.hasOwn(mobileDevicePluginOrigins, 'ios-alarms')).toBe(false);
});

it('retains only existing KeeCo alarms and keeps Android Clock separate from notifications', () => {
  const ids = (
    domain:
      | 'android-alarms'
      | 'ios-scheduled-notifications'
      | 'ios-alarms'
      | 'android-clock'
      | 'ios-shortcuts'
  ) =>
    shippedDeclaration(domain)
      .capabilities.map((item) => item.id)
      .sort();
  expect(ids('ios-scheduled-notifications')).toEqual(['notification.schedule']);
  expect(ids('android-alarms')).toEqual([
    'alarm.cancel',
    'alarms.read',
    'notification.schedule',
    'timer.start'
  ]);
  expect(ids('ios-alarms')).toEqual(['appAlarm.cancel', 'appAlarms.read']);
  expect(ids('android-clock')).toEqual(['clock.alarm']);
  expect(ids('ios-shortcuts')).toEqual(['shortcut.run']);
  for (const action of ['alarm.set', 'appAlarm.create', 'appTimer.start'])
    expect(Object.hasOwn(mobileDeviceActions, action)).toBe(false);
  for (const action of [
    'alarm.cancel',
    'appAlarm.cancel',
    'appAlarms.read',
    'shortcut.run',
    'provider.publish',
    'provider.remove',
    'downloads.save',
    'downloads.start',
    'downloads.cancel',
    'print.cancel',
    'notification.cancel'
  ])
    expect(mobileDeviceApprovable).not.toContain(action);
});

it('requires a scoped update and keeps native review for changes to contacts and events', () => {
  const event = mobileDeviceActions['event.update'];
  const contact = mobileDeviceActions['contact.update'];
  const ref = 'existing-record';
  const startAt = '2026-01-01T09:00:00Z';
  const endAt = '2026-01-01T10:00:00Z';
  for (const action of ['event.update', 'contact.update'] as const) {
    const schema = mobileDeviceActions[action];
    expect(schema.safeParse({ ref }).success).toBe(false);
    expect(mobileDeviceWrites).toContain(action);
    expect(mobileDeviceApprovable).not.toContain(action);
  }
  expect(event.safeParse({ ref, title: '改期' }).success).toBe(true);
  expect(event.safeParse({ ref, startAt, endAt }).success).toBe(true);
  expect(event.safeParse({ ref, startAt, location: '公司' }).success).toBe(false);
  expect(event.safeParse({ ref, endAt }).success).toBe(false);
  expect(event.safeParse({ ref, startAt: endAt, endAt: startAt }).success).toBe(false);
  expect(contact.safeParse({ ref, addEmailAddress: 'new@example.com' }).success).toBe(true);
  expect(contact.safeParse({ ref, addPhoneNumber: '+8613800000000' }).success).toBe(true);
  expect(contact.safeParse({ ref, phoneNumbers: [] }).success).toBe(false);
  expect(contact.safeParse({ ref, emailAddresses: [] }).success).toBe(false);
});

async function mobileRegistry(platform: 'ios' | 'android', artifacts?: ArtifactService) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-device-plugins-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const context = new Context();
  const composition = openComposition(context, mobileProfile);
  const dispose = async () => {
    await composition.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  };
  const owner = await ensureTestLocalOwner(db);
  const registry = await openTrustedPluginRegistry({
    platform,
    ...(artifacts && { artifacts }),
    driver: db,
    runs: await SqliteRunStore.open(db),
    permissions: { attachApplications() {} },
    resolve: async () => ({
      ...owner,
      accountLinks: [],
      scope: { userId: owner.userId, tenantId: owner.tenantId, status: 'active' }
    }),
    composition,
    context
  });
  const actor = { tenantId: owner.tenantId, subjectKind: 'user' as const, subjectId: owner.userId };
  const ui = createUIPluginStateReader('test', composition.snapshot);
  async function views() {
    const { bindings } = ui();
    await registry.filterUI(bindings);
    return bindings;
  }
  return { registry, actor, db, dispose, views };
}

function previousHost(
  registry: Awaited<ReturnType<typeof openTrustedPluginRegistry>>,
  artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore())
) {
  // Only the previous host can activate its installation on the same database.
  return new StandardPluginService(registry.store, {
    artifacts,
    authority: { authorize: async () => true },
    owners: {
      'bundle-host': {
        acquire: async (context) => ({
          resourceId: newEntityId(),
          acquisitionKey: context.acquisitionKey
        }),
        release: async () => {}
      }
    }
  });
}

async function installPriorBundle(
  registry: Awaited<ReturnType<typeof openTrustedPluginRegistry>>,
  ...args: Parameters<typeof initializeHostBundle>
) {
  const row = await initializeHostBundle(...args);
  await registry.store.transactStandard(row.tenantId, (state) => {
    delete state.controls.find((control) => control.installationId === row.id)!.releasePolicy;
  });
  return row;
}

type PreviousControlVersion = '1.0.0' | '1.1.0';

function previousControlManifest(source: string, version: PreviousControlVersion) {
  const previous = source
    .replace(/^ {2}version:.+$/m, '  version: ' + version)
    .replace(/^ {4}access\.(?:minimum|expand):[\s\S]*?(?=^ {4}\S)/gm, '');
  return version === '1.0.0'
    ? previous.replace(/^ {4}access\.select:[\s\S]*?(?=^ {4}\S)/m, '')
    : previous;
}

async function sharedPhoneBundle(
  name:
    | 'calendar'
    | 'sms'
    | 'contacts'
    | 'phone-settings'
    | 'photos'
    | 'bluetooth'
    | 'music'
    | 'location'
    | 'alarms'
    | 'device-actions',
  narrow = false
) {
  const bundle = await readHostBundle(`android-${name}`);
  const clipboard =
    name === 'device-actions' && narrow
      ? (await readHostBundle('android-clipboard')).supply.files
      : undefined;
  const files = bundle.supply.files
    .filter(({ path }) => !path.endsWith('.generated.patch.json'))
    .map((file) => {
      const sibling = clipboard?.find((item) => item.path === file.path);
      if (file.path === 'schemas/operations.json' && (narrow || name === 'device-actions')) {
        const data = JSON.parse(new TextDecoder().decode(file.content));
        if (name === 'calendar') delete data.$defs['event.create'].properties.chooseOnDevice;
        else if (name === 'sms') data.$defs['sms.compose'].properties.recipients.maxItems = 1;
        else if (name === 'device-actions') {
          delete data.$defs['access.select'];
          delete data.$defs['access.minimum'];
          delete data.$defs['access.expand'];
          data.$defs['access.request'] = z.toJSONSchema(mobileDeviceActions['access.request']);
          data.$defs['wallet.add'] = z.toJSONSchema(mobileDeviceActions['file.export']);
          if (sibling) {
            data.$defs['accesses.read'].properties.actions.maxItems = 60;
            Object.assign(data.$defs, JSON.parse(new TextDecoder().decode(sibling.content)).$defs);
          }
        } else if (name === 'phone-settings')
          data.$defs['settings.set'].properties.key.enum = ['sound.volume.media'];
        else throw new Error('missing test restriction');
        return { path: file.path, content: new TextEncoder().encode(JSON.stringify(data)) };
      }
      if (file.path !== 'keeco.yaml' && file.path !== 'package.json') return file;
      let source = new TextDecoder()
        .decode(file.content)
        .replaceAll('android-' + name, name)
        .replace('platforms: [android]', 'platforms: [ios, android]');
      if (name === 'device-actions')
        source =
          file.path === 'keeco.yaml'
            ? previousControlManifest(source, '1.0.0') +
              `
    wallet.add:
      kind: application
      entry: keeco-system-device-actions
      version: 1.0.0
      title: 添加到钱包
      description: 预览票证。
      operation: wallet.add
      availability: host
      effect: external-unknown
      input: { $ref: "schemas/operations.json#/$defs/wallet.add" }
      permissions:
        device: { resourceType: device, action: wallet.add }
`
            : JSON.stringify({ ...JSON.parse(source), version: '1.0.0' });
      if (file.path === 'keeco.yaml' && sibling)
        source += new TextDecoder()
          .decode(sibling.content)
          .split('  operations:\n')[1]!
          .replaceAll('android-clipboard', name);
      return { path: file.path, content: new TextEncoder().encode(source) };
    });
  return {
    ...bundle,
    supply: manifestPackageSupply(
      files,
      assembleManifestPackage(files, { generateBundlePatch: true })
    )
  };
}

it.each(['ios', 'android'] as const)(
  'transfers only covered %s actions and keeps an older, narrower permission grant pending',
  async (platform) => {
    const { registry, actor, dispose } = await mobileRegistry(platform);
    try {
      const previous = previousHost(registry);
      const old = await sharedPhoneBundle('device-actions', true);
      const installation = await installPriorBundle(registry, previous, actor, old);
      const actions = [
        'accesses.read',
        'status.read',
        'mail.compose',
        'clipboard.write',
        'wallet.add'
      ];
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions } }) },
        () => true,
        readDeviceOperations(platform)
      );
      const clipboard = (await (await admit('clipboard.write'))()).binding;
      expect(clipboard.packageKey).toBe('@keeco/plugins/' + platform + '-clipboard');
      expect(clipboard.installationId).not.toBe(installation.id);
      await expect(admit('status.read')).rejects.toThrow();
      await expect(admit('accesses.read')).rejects.toThrow();
      await expect(admit('mail.compose')).rejects.toThrow();
      await expect(admit('wallet.add' as MobileDeviceAction)).rejects.toThrow(
        'device_plugin_unavailable'
      );
      expect(Object.hasOwn(mobileDevicePluginOrigins, 'ios-wallet')).toBe(false);
      expect(Object.hasOwn(mobileDeviceActions, 'wallet.add')).toBe(false);
      expect((await previous.inspect(actor, installation.id)).installation).toEqual(installation);
    } finally {
      await dispose();
    }
  }
);

it.each([true, false])(
  'keeps the iOS legacy alarms installation independent of scheduled notifications (enabled: %s)',
  async (scheduled) => {
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const { registry, actor, dispose } = await mobileRegistry('ios', artifacts);
    try {
      const previous = previousHost(registry, artifacts);
      await initializeHostBundle(previous, actor, await sharedPhoneBundle('alarms'), {
        enabled: scheduled
      });
      await initializeHostBundle(previous, actor, await readHostBundle('ios-alarms'), {
        enabled: !scheduled
      });
      const actions = ['notification.schedule', 'appAlarms.read', 'appAlarm.cancel'];
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions } }) },
        () => true,
        readDeviceOperations('ios')
      );
      const available = await registry.uiAvailability();
      expect(available('ios-scheduled-notifications')).toBe(scheduled);
      expect(available('ios-alarms')).toBe(!scheduled);
      await expect(admit(scheduled ? 'appAlarms.read' : 'notification.schedule')).rejects.toThrow();
      const check = await admit(scheduled ? 'notification.schedule' : 'appAlarms.read');
      expect((await check()).binding.packageKey).toBe(
        scheduled ? '@keeco/plugins/ios-scheduled-notifications' : '@keeco/plugins/ios-alarms'
      );
    } finally {
      await dispose();
    }
  }
);

it.each([
  ['ios', 'sms', 'enabled'],
  ['ios', 'calendar', 'disabled'],
  ['ios', 'sms', 'uninstalled'],
  ['android', 'calendar', 'enabled'],
  ['android', 'sms', 'revoked'],
  ['ios', 'sms', 'narrow'],
  ['android', 'calendar', 'narrow'],
  ['android', 'sms', 'manual'],
  ['ios', 'contacts', 'disabled'],
  ['android', 'contacts', 'enabled'],
  ['ios', 'photos', 'uninstalled'],
  ['android', 'location', 'revoked'],
  ['ios', 'phone-settings', 'enabled'],
  ['ios', 'phone-settings', 'narrow'],
  ['android', 'bluetooth', 'revoked'],
  ['android', 'music', 'enabled'],
  ['android', 'alarms', 'disabled'],
  ['ios', 'device-actions', 'enabled'],
  ['android', 'device-actions', 'enabled'],
  ['ios', 'device-actions', 'revoked'],
  ['android', 'device-actions', 'disabled'],
  ['android', 'device-actions', 'narrow']
] as const)(
  'respects the %s owner when replacing the shared %s installation (%s)',
  async (platform, name, state) => {
    const { registry, actor, dispose } = await mobileRegistry(platform);
    try {
      const previous = previousHost(registry);
      const old = await sharedPhoneBundle(name, state === 'narrow');
      if (state === 'manual') {
        const revision = await previous.importPackage(actor, old.supply, 'manual-import');
        await previous.install(actor, {
          packageId: revision.packageId,
          scopeKind: 'user',
          scopeId: actor.subjectId,
          idempotencyKey: 'manual-install'
        });
      } else {
        const installed = await installPriorBundle(registry, previous, actor, old, {
          enabled: state !== 'disabled'
        });
        if (state === 'revoked')
          await previous.setCodeApproval(actor, installed.packageId, old.supply.digest, false);
        if (state === 'uninstalled')
          await previous.revoke(actor, installed.id, installed.controlVersion, 'uninstall');
      }
      const history = () =>
        registry.service.listInstallations(actor, 'bundle-host', old.supply.packageKey);
      const before = await history();
      const domain = `${platform}-${name}` as const;
      const bundle = await readHostBundle(domain);
      const { packageKey, digest } = bundle.supply;
      const actions = nativeActions[platform][name];
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions } }) },
        () => true,
        readDeviceOperations(platform)
      );
      const allowed = state === 'enabled' || state === 'manual';
      expect((await registry.uiAvailability())(domain)).toBe(allowed);
      const { packages } = (await registry.entries.get('plugin.packages.list')!(null)) as {
        packages: { packageKey: string; builtin?: string }[];
      };
      expect(packages.find((pkg) => pkg.packageKey === packageKey)?.builtin).toBe(domain);
      expect(packages.some((pkg) => pkg.packageKey === old.supply.packageKey)).toBe(false);
      if (state !== 'manual')
        expect(await registry.entries.get('plugin.installations.list')!(null)).toEqual([]);
      if (!allowed) {
        await expect(admit(actions[0])).rejects.toThrow();
        expect(await registry.service.listInstallations(actor, 'bundle-host', packageKey)).toEqual(
          []
        );
        const control = registry.entries.get('plugin.installations.control')!;
        const installed = (await control({ action: 'install', builtin: domain, digest })) as {
          id: string;
          controlVersion: number;
        };
        expect(installed).toMatchObject({ observedState: 'installed_disabled' });
        const enable = {
          action: 'enable',
          id: installed.id,
          expectedControlVersion: installed.controlVersion
        };
        expect(await control({ ...enable, approvedDigest: old.supply.digest })).toMatchObject({
          ok: false
        });
        expect(await control({ ...enable, approvedDigest: digest })).toMatchObject({
          observedState: 'active'
        });
      }
      const { binding } = await (await admit(actions[0]))();
      expect(binding).toMatchObject({ packageKey, packageDigest: digest });
      if (name === 'device-actions')
        for (const action of nativeActions[platform]['device-actions'])
          expect((await (await admit(action))()).binding).toEqual(binding);
      expect(binding.installationId).not.toBe(before[0]!.installation.id);
      expect(await history()).toEqual(before);
    } finally {
      await dispose();
    }
  }
);

async function priorDeviceControls(
  platform: 'ios' | 'android',
  version: PreviousControlVersion,
  state = 'enabled'
) {
  const current = await readHostBundle(`${platform}-device-actions`);
  const files = current.supply.files
    .filter(({ path }) => !path.endsWith('.generated.patch.json'))
    .map((file) => {
      const { path } = file;
      if (path !== 'keeco.yaml' && path !== 'package.json' && path !== 'schemas/operations.json')
        return file;
      let source = new TextDecoder().decode(file.content);
      if (path === 'keeco.yaml') {
        source = previousControlManifest(source, version);
        if (state === 'wrong-version')
          source = source.replace(/(^ {4}access\.request:[\s\S]*?version:) 1\.0\.0/m, '$1 2.0.0');
      } else if (path === 'package.json') {
        source = JSON.stringify({ ...JSON.parse(source), version });
      } else {
        const schema = JSON.parse(source);
        if (version === '1.0.0') delete schema.$defs['access.select'];
        delete schema.$defs['access.minimum'];
        delete schema.$defs['access.expand'];
        if (state === 'missing-grant') {
          const permission = schema.$defs['access.request'].properties.permission;
          const omitted =
            version === '1.0.0'
              ? platform === 'ios'
                ? 'contacts'
                : 'photos'
              : platform === 'ios'
                ? 'calendar'
                : 'location';
          permission.enum = permission.enum.filter((name: string) => name !== omitted);
        }
        source = JSON.stringify(schema);
      }
      return { path, content: new TextEncoder().encode(source) };
    });
  return {
    ...current,
    supply: manifestPackageSupply(
      files,
      assembleManifestPackage(files, { generateBundlePatch: true })
    )
  };
}

it.each([
  ['android', 'access.select', 'wider selector'],
  ['android', 'access.select', 'resource'],
  ['android', 'access.select', 'effect'],
  ['android', 'access.minimum', 'wider selector'],
  ['ios', 'access.minimum', 'wider selector'],
  ['ios', 'access.minimum', 'resource'],
  ['android', 'access.minimum', 'effect'],
  ['android', 'access.expand', 'wider selector'],
  ['android', 'access.expand', 'additional from level'],
  ['android', 'access.expand', 'optional from'],
  ['android', 'access.expand', 'resource'],
  ['android', 'access.expand', 'effect']
] as const)('requires approval for a new %s %s %s', async (platform, action, change) => {
  const { registry, actor, dispose } = await mobileRegistry(platform);
  try {
    const previous = previousHost(registry);
    const old = await priorDeviceControls(platform, action === 'access.select' ? '1.0.0' : '1.1.0');
    const installed = await installPriorBundle(registry, previous, actor, old);
    const bundle = await readHostBundle(`${platform}-device-actions`);
    const files = bundle.supply.files
      .filter(({ path }) => !path.endsWith('.generated.patch.json'))
      .map((file) => {
        const changeInput = change !== 'resource' && change !== 'effect';
        if (changeInput && file.path === 'schemas/operations.json') {
          const schema = JSON.parse(new TextDecoder().decode(file.content));
          const input = schema.$defs[action];
          if (change === 'optional from') input.required = ['permission'];
          else if (change === 'additional from level') input.properties.from.enum.push('denied');
          else
            input.properties.permission.enum.push(
              action === 'access.select' ? 'contacts' : 'camera'
            );
          return { path: file.path, content: new TextEncoder().encode(JSON.stringify(schema)) };
        }
        if (changeInput || file.path !== 'keeco.yaml') return file;
        const source = new TextDecoder()
          .decode(file.content)
          .replace(/^ {4}access\.(?:select|minimum|expand):[\s\S]*?(?=^ {4}\S)/gm, (operation) =>
            !operation.includes('    ' + action + ':')
              ? operation
              : change === 'effect'
                ? operation.replace('effect: external-unknown', 'effect: none')
                : operation.replace('resourceType: device', 'resourceType: contacts')
          );
        return { path: file.path, content: new TextEncoder().encode(source) };
      });
    const changed = {
      ...bundle,
      supply: manifestPackageSupply(
        files,
        assembleManifestPackage(files, { generateBundlePatch: true })
      )
    };
    expect(changed.supply.digest).not.toBe(bundle.supply.digest);
    expect(await initializeHostBundle(previous, actor, changed)).toMatchObject({
      id: installed.id,
      observedState: 'installed_disabled',
      desiredState: 'disabled'
    });
  } finally {
    await dispose();
  }
});

it.each(
  (['1.0.0', '1.1.0'] as const).flatMap((version) =>
    (
      [
        ['ios', 'enabled'],
        ['android', 'enabled'],
        ['ios', 'old-bridge'],
        ['android', 'old-bridge'],
        ['ios', 'missing-grant'],
        ['android', 'missing-grant'],
        ['ios', 'wrong-version'],
        ['android', 'disabled'],
        ['ios', 'revoked']
      ] as const
    ).map(([platform, state]) => [platform, version, state] as const)
  )
)(
  'keeps the approved %s device controls from %s when adding personal prompts (%s)',
  async (platform, version, state) => {
    const { registry, actor, dispose } = await mobileRegistry(platform);
    try {
      const domain = `${platform}-device-actions` as const;
      const current = await readHostBundle(domain);
      const old = await priorDeviceControls(platform, version, state);
      const previous = previousHost(registry);
      const installed = await installPriorBundle(registry, previous, actor, old, {
        enabled: state !== 'disabled'
      });
      if (state === 'revoked')
        await previous.setCodeApproval(actor, installed.packageId, old.supply.digest, false);
      const actions = nativeActions[platform]['device-actions'].filter(
        (action) =>
          state !== 'old-bridge' ||
          (action !== 'access.minimum' &&
            action !== 'access.expand' &&
            (version === '1.1.0' || action !== 'access.select'))
      );
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions } }) },
        () => true,
        readDeviceOperations(platform)
      );
      const allowed = state === 'enabled' || state === 'old-bridge';
      expect(mobileDevicePersonal).toEqual(
        expect.arrayContaining([
          'access.request',
          'access.select',
          'access.minimum',
          'access.expand'
        ])
      );
      expect((await registry.uiAvailability())(domain)).toBe(allowed);
      expect(await registry.entries.get('plugin.installations.list')!(null)).toMatchObject([
        {
          installation: {
            id: installed.id,
            observedState: allowed ? 'active' : 'installed_disabled'
          },
          revision: { digest: current.supply.digest },
          codeApproved: allowed
        }
      ]);
      const { providers } = (await registry.entries.get('plugin.packages.list')!({
        inventory: 'runtime-capabilities'
      })) as { providers: { installationId: string; digest: string }[] };
      expect(
        providers.some(
          (p) => p.installationId === installed.id && p.digest === current.supply.digest
        )
      ).toBe(allowed);
      for (const action of nativeActions[platform]['device-actions']) {
        if (!allowed || !actions.includes(action)) await expect(admit(action)).rejects.toThrow();
        else
          expect((await (await admit(action))()).binding).toMatchObject({
            installationId: installed.id,
            packageDigest: current.supply.digest
          });
      }
    } finally {
      await dispose();
    }
  }
);

it.each(['ios-calendar', 'android-sms', 'android-contacts', 'ios-clipboard'] as const)(
  'restores an approved %s through the same native owner regardless of installation source',
  async (domain) => {
    const platform = domain.startsWith('ios-') ? 'ios' : 'android';
    const action = shippedDeclaration(domain).capabilities[0]!.id as MobileDeviceAction;
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const { registry, actor, dispose } = await mobileRegistry(platform, artifacts);
    try {
      const previous = previousHost(registry, artifacts);
      const bundle = await readHostBundle(domain);
      const manual = await previous.importPackage(actor, bundle.supply, 'import-from-disk');
      const row = await previous.install(actor, {
        packageId: manual.packageId,
        scopeKind: 'user',
        scopeId: actor.subjectId,
        idempotencyKey: 'manual-' + domain
      });
      await previous.enable(actor, row.id, row.controlVersion, manual.digest);
      const before = await registry.service.listInstallations(actor);
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions: [action] } }) },
        () => true,
        readDeviceOperations(platform)
      );
      expect((await registry.uiAvailability())(domain)).toBe(true);
      const { packages } = (await registry.entries.get('plugin.packages.list')!(null)) as {
        packages: { packageId: string; hostKey?: string }[];
      };
      const item = packages.find((entry) => entry.packageId === manual.packageId);
      expect(item).toBeDefined();
      expect(item?.hostKey).toBe(domain);
      const check = await admit(action);
      expect((await check()).binding).toMatchObject({
        installationId: row.id,
        packageId: manual.packageId,
        packageDigest: manual.digest
      });
      expect(await registry.service.listInstallations(actor)).toEqual(before);
    } finally {
      await dispose();
    }
  }
);

it('signs the owner in when one installed plugin cannot be restored', async () => {
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const { registry, actor, dispose } = await mobileRegistry('android', artifacts);
  try {
    const previous = previousHost(registry, artifacts);
    for (const domain of ['android-clipboard', 'android-camera'] as const) {
      const bundle = await readHostBundle(domain);
      const manual = await previous.importPackage(actor, bundle.supply, 'import-' + domain);
      const row = await previous.install(actor, {
        packageId: manual.packageId,
        scopeKind: 'user',
        scopeId: actor.subjectId,
        idempotencyKey: 'manual-' + domain
      });
      await previous.enable(actor, row.id, row.controlVersion, manual.digest);
    }
    const { service } = registry;
    const restore = service.restoreProcessResources.bind(service);
    const failing = vi
      .spyOn(service, 'restoreProcessResources')
      .mockImplementation(async (kinds, filter, packageKey) => {
        if (packageKey === '@keeco/plugins/android-clipboard') throw new Error('unavailable');
        return restore(kinds, filter, packageKey);
      });
    const admit = await registerDeviceBundles(
      registry,
      { call: () => JSON.stringify({ value: { actions: ['clipboard.write', 'camera.capture'] } }) },
      () => true,
      readDeviceOperations('android')
    );
    await registry.bootstrap();
    await expect((await admit('camera.capture'))()).resolves.toBeDefined();
    await expect(admit('clipboard.write').then((check) => check())).rejects.toThrow('unavailable');
    failing.mockRestore();
    await expect((await admit('clipboard.write'))()).resolves.toBeDefined();
  } finally {
    await dispose();
  }
});

it('upgrades an installed mobile release, retains its dependency fence and refuses replacement native code', async () => {
  const { registry, actor, dispose } = await mobileRegistry('android');
  try {
    const { service } = registry;
    const admit = await registerDeviceBundles(
      registry,
      { call: () => JSON.stringify({ value: { actions: ['clipboard.write', 'camera.capture'] } }) },
      () => true,
      readDeviceOperations('android')
    );
    const camera = (await (await admit('camera.capture'))()).binding;
    const before = await admit('clipboard.write');
    const original = (await before()).binding;
    const bundle = await readHostBundle('android-clipboard');
    const release = async (version: string, head: string, changeCode = false) => {
      const files = bundle.supply.files
        .filter(({ path }) => !path.endsWith('.generated.patch.json'))
        .map(({ path, content }) => {
          if (path === 'dist/mobile.mjs' && changeCode)
            return { path, content: new TextEncoder().encode('throw new Error("unexpected")') };
          if (path !== 'package.json' && path !== 'keeco.yaml') return { path, content };
          const source = new TextDecoder().decode(content);
          const updated =
            path === 'package.json'
              ? JSON.stringify({ ...JSON.parse(source), version })
              : source
                  .replace(/^ {2}version:.+$/m, '  version: ' + version)
                  .replace(
                    'spec:\n',
                    'spec:\n  requires:\n    - {kind: application, id: camera.capture, version: "^1.0.0"}\n'
                  );
          return { path, content: new TextEncoder().encode(updated) };
        });
      const supply = manifestPackageSupply(
        files,
        assembleManifestPackage(files, { generateBundlePatch: true })
      );
      return service.importPackage(actor, supply, 'update-' + version, head);
    };
    const target = await release('1.1.0', original.packageDigest);
    const control = registry.entries.get('plugin.installations.control')!;
    const id = original.installationId;
    const staged = (await control({
      action: 'upgrade',
      id,
      expectedControlVersion: original.controlVersion,
      targetPackageId: target.packageId
    })) as { controlVersion: number };
    expect(staged).toMatchObject({
      id,
      packageId: target.packageId,
      observedState: 'installed_disabled'
    });
    await expect(before()).rejects.toThrow();
    expect(
      await control({
        action: 'enable',
        id,
        expectedControlVersion: staged.controlVersion,
        approvedDigest: target.digest
      })
    ).toMatchObject({ observedState: 'active' });
    await registry.resumeInstalled();
    const next = await admit('clipboard.write');
    const { binding } = await next();
    expect(binding).toMatchObject({
      installationId: id,
      packageId: target.packageId,
      packageDigest: target.digest
    });
    const untrusted = await release('1.2.0', target.digest, true);
    expect(
      await control({
        action: 'upgrade',
        id,
        expectedControlVersion: binding.controlVersion,
        targetPackageId: untrusted.packageId
      })
    ).toMatchObject({ ok: false, status: 409 });
    expect((await next()).binding).toEqual(binding);
    const stopped = await service.disable(actor, camera.installationId, camera.controlVersion);
    await expect(next()).rejects.toThrow();
    expect((await registry.uiAvailability())('android-clipboard')).toBe(false);
    await service.enable(actor, stopped.id, stopped.controlVersion);
    expect((await next()).binding).toEqual(binding);
  } finally {
    await dispose();
  }
});

const reviewed = {
  'android-launcher': {
    platform: 'android',
    actions: nativeActions.android.launcher,
    added: 'launcher.status'
  },
  'ios-files': { platform: 'ios', actions: sharedActions.files, added: 'files.export' },
  'ios-mail': { platform: 'ios', actions: nativeActions.ios.mail, added: 'mail.compose' },
  'ios-print': { platform: 'ios', actions: nativeActions.ios.print, added: 'print.pdf' },
  'android-usb': { platform: 'android', actions: nativeActions.android.usb, added: 'usb.pick' },
  'android-files': { platform: 'android', actions: sharedActions.files, added: 'files.export' }
} as const;

async function priorBundle(
  domain: keyof typeof reviewed,
  scope: 'home' | 'missing-file' | 'same' | 'single'
) {
  const bundle = await readHostBundle(domain);
  const files = bundle.supply.files
    .filter((file) => !file.path.endsWith('.generated.patch.json'))
    .map((file) => {
      if (
        file.path !== 'keeco.yaml' &&
        file.path !== 'schemas/operations.json' &&
        file.path !== 'package.json'
      )
        return file;
      let source = new TextDecoder().decode(file.content);
      if (domain !== 'android-launcher') {
        if (file.path === 'keeco.yaml') {
          source = source.replace(/^ {2}version:.+$/m, '  version: 1.0.0');
          if (scope === 'single' && domain === 'android-usb')
            source = source.replace(/^ {4}usb\.pick:[\s\S]*$/m, '');
          else if (scope === 'single')
            source = source.replace(/^ {4}files\.export:[\s\S]*?(?=^ {4}folder\.grant:)/m, '');
        } else if (file.path === 'package.json') {
          source = JSON.stringify({ ...JSON.parse(source), version: '1.0.0' });
        } else if (scope === 'single') {
          const inputs = JSON.parse(source);
          if (domain === 'ios-mail' || domain === 'ios-print')
            delete inputs.$defs[reviewed[domain].added].properties.additionalAttachmentIds;
          else delete inputs.$defs[reviewed[domain].added];
          source = JSON.stringify(inputs);
        }
      } else if (file.path === 'keeco.yaml') {
        source = source.replace(/^ {2}description:.+$/m, '  description: 在桌面添加 KeeCo 入口。');
        if (scope === 'home')
          source = source.replace(/^ {4}launcher\.status:[\s\S]*?(?=^ {4}shortcut\.pin:)/m, '');
      } else if (file.path === 'schemas/operations.json') {
        if (scope === 'same') return file;
        const inputs = JSON.parse(source);
        if (scope === 'home') delete inputs.$defs['launcher.status'];
        for (const action of ['shortcut.pin', 'tile.add']) {
          const request = inputs.$defs[action];
          if (scope === 'home') request.properties = {};
          if (scope === 'missing-file') request.properties.destination.enum = ['photo', 'photos'];
        }
        source = JSON.stringify(inputs);
      }
      return { path: file.path, content: new TextEncoder().encode(source) };
    });
  const assembly = assembleManifestPackage(files, { generateBundlePatch: true });
  return { ...bundle, supply: manifestPackageSupply(files, assembly) };
}

it.each([
  ['android-launcher', 'manual'],
  ['android-launcher', 'uninstalled'],
  ['ios-print', 'manual'],
  ['ios-mail', 'uninstalled'],
  ['android-usb', 'manual'],
  ['ios-files', 'manual'],
  ['ios-files', 'uninstalled'],
  ['android-files', 'manual'],
  ['android-files', 'uninstalled']
] as const)(
  'leaves %s untouched after a manual import or uninstall (%s)',
  async (domain, origin) => {
    const { platform, actions, added } = reviewed[domain];
    const { registry, actor, dispose } = await mobileRegistry(platform);
    try {
      const { service } = registry;
      const old = await priorBundle(domain, domain === 'android-launcher' ? 'home' : 'single');
      if (origin === 'manual') {
        const { packageId } = await service.importPackage(actor, old.supply, 'manual-import');
        await service.install(actor, {
          packageId,
          scopeKind: 'user',
          scopeId: actor.subjectId,
          idempotencyKey: 'manual-' + domain
        });
      } else {
        const installed = await installPriorBundle(registry, service, actor, old, {
          enabled: false
        });
        await service.revoke(actor, installed.id, installed.controlVersion, 'uninstall');
      }
      const before = await service.listInstallations(actor);
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions } }) },
        () => true,
        readDeviceOperations(platform)
      );
      expect((await registry.uiAvailability())(domain)).toBe(false);
      const { packages } = (await registry.entries.get('plugin.packages.list')!(null)) as {
        packages: { digest: string; hostKey?: string; declaredCapabilities: { id: string }[] }[];
      };
      const row = packages.find((item) => item.digest === old.supply.digest)!;
      expect(row.hostKey).toBeUndefined();
      if (domain !== 'ios-print' && domain !== 'ios-mail')
        expect(row.declaredCapabilities.map(({ id }) => id)).not.toContain(added);
      expect(await service.listInstallations(actor)).toEqual(before);
      expect(await service.listRevisions(actor, old.supply.packageKey)).toHaveLength(1);
      await expect(admit(added)).rejects.toThrow();
    } finally {
      await dispose();
    }
  }
);

it.each([
  ['android-launcher', 'home', 'enabled'],
  ['android-launcher', 'home', 'disabled'],
  ['android-launcher', 'home', 'revoked'],
  ['android-launcher', 'missing-file', 'enabled'],
  ['android-launcher', 'same', 'enabled'],
  ['ios-print', 'single', 'enabled'],
  ['ios-print', 'single', 'disabled'],
  ['ios-print', 'same', 'enabled'],
  ['ios-mail', 'single', 'enabled'],
  ['ios-mail', 'single', 'revoked'],
  ['ios-mail', 'same', 'enabled'],
  ['android-usb', 'single', 'enabled'],
  ['android-usb', 'single', 'revoked'],
  ['android-usb', 'same', 'enabled'],
  ['ios-files', 'single', 'enabled'],
  ['ios-files', 'single', 'disabled'],
  ['ios-files', 'single', 'revoked'],
  ['ios-files', 'same', 'enabled'],
  ['android-files', 'single', 'enabled'],
  ['android-files', 'single', 'disabled'],
  ['android-files', 'single', 'revoked'],
  ['android-files', 'same', 'enabled']
] as const)(
  'keeps the %s installation without expanding %s rights (%s)',
  async (domain, scope, intent) => {
    const { platform, actions, added } = reviewed[domain];
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const { registry, actor, dispose } = await mobileRegistry(platform, artifacts);
    try {
      const previous = previousHost(registry, artifacts);
      const old = await priorBundle(domain, scope);
      const installed = await installPriorBundle(registry, previous, actor, old, {
        enabled: intent === 'enabled'
      });
      if (intent === 'revoked')
        await previous.setCodeApproval(actor, installed.packageId, old.supply.digest, false);
      const { service } = registry;
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions } }) },
        () => true,
        readDeviceOperations(platform)
      );
      const current = await readHostBundle(domain);
      const selected = scope === 'same' ? old : current;
      const [catalog, rows] = await Promise.all([
        registry.entries.get('plugin.packages.list')!(null),
        registry.entries.get('plugin.installations.list')!(null),
        registry.uiAvailability()
      ]);
      expect(catalog).toMatchObject({
        packages: expect.arrayContaining([
          expect.objectContaining({
            hostKey: domain,
            digest: selected.supply.digest,
            declaredCapabilities: expect.arrayContaining([expect.objectContaining({ id: added })])
          })
        ])
      });
      expect(rows).toMatchObject([
        {
          installation: { id: installed.id },
          revision: { digest: selected.supply.digest },
          codeApproved: scope === 'same'
        }
      ]);
      const info = await service.inspect(actor, installed.id);
      const updated = info.installation;
      expect(updated.id).toBe(installed.id);
      expect(updated.packageId === installed.packageId).toBe(scope === 'same');
      expect(info.revision.digest).toBe(selected.supply.digest);
      expect((await registry.uiAvailability())(domain)).toBe(scope === 'same');
      if (scope !== 'same') {
        expect(updated.observedState).toBe('installed_disabled');
        for (const action of actions) await expect(admit(action)).rejects.toThrow();
        const enable = (approvedDigest: string) =>
          registry.entries.get('plugin.installations.control')!({
            action: 'enable',
            id: updated.id,
            expectedControlVersion: updated.controlVersion,
            approvedDigest
          });
        expect(await enable(old.supply.digest)).toMatchObject({ ok: false });
        expect(await enable(selected.supply.digest)).toMatchObject({
          id: installed.id,
          observedState: 'active'
        });
      }
      for (const action of actions)
        expect((await (await admit(action))()).binding).toMatchObject({
          installationId: installed.id,
          packageDigest: selected.supply.digest,
          packageId: updated.packageId
        });
    } finally {
      await dispose();
    }
  }
);

async function previousHealthBundle() {
  const bundle = await sharedPhoneBundle('device-actions');
  const schema = z.toJSONSchema(mobileDeviceActions['health.summary']);
  delete schema.properties?.includeSources;
  const files = bundle.supply.files
    .filter((file) => !file.path.endsWith('.generated.patch.json'))
    .map((file) => {
      if (file.path !== 'keeco.yaml' && file.path !== 'schemas/operations.json') return file;
      const source = new TextDecoder().decode(file.content);
      if (file.path === 'schemas/operations.json') {
        const inputs = JSON.parse(source);
        inputs.$defs['health.summary'] = schema;
        return { path: file.path, content: new TextEncoder().encode(JSON.stringify(inputs)) };
      }
      const previous = source
        .replace(/^ {2}description:.+$/m, '  description: 支持读取 NFC 标签和健康汇总。')
        .replace(/^ {6}description:.+$/m, '      description: Read NFC tags and health summaries.');
      const operation = `
    health.summary:
      kind: application
      entry: keeco-system-device-actions
      version: 1.0.0
      title: 查看健康数据汇总
      description: 查看心率、睡眠、体重或锻炼汇总。
      operation: health.summary
      availability: host
      effect: external-unknown
      input:
        $ref: schemas/operations.json#/$defs/health.summary
      permissions:
        device: {resourceType: device, action: health.summary}
`;
      return { path: file.path, content: new TextEncoder().encode(previous + operation) };
    });
  const assembly = assembleManifestPackage(files, { generateBundlePatch: true });
  return { ...bundle, supply: manifestPackageSupply(files, assembly) };
}

it('does not grant host identity or inherit a stop from a manually installed lookalike', async () => {
  const { registry, actor, dispose } = await mobileRegistry('ios');
  try {
    const { service } = registry;
    const old = await previousHealthBundle();
    const imported = await service.importPackage(actor, old.supply, 'manual-import');
    const installation = await service.install(actor, {
      packageId: imported.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: 'manual-install'
    });
    const admit = await registerDeviceBundles(
      registry,
      { call: () => JSON.stringify({ value: { actions: sharedActions.health } }) },
      () => true,
      readDeviceOperations('ios')
    );
    const catalog = (await registry.entries.get('plugin.packages.list')!(null)) as {
      packages: { packageId: string; builtin?: string; hostKey?: string }[];
    };
    const entry = catalog.packages.find((item) => item.packageId === imported.packageId);
    expect(entry?.builtin).toBeUndefined();
    expect(entry?.hostKey).toBeUndefined();
    expect((await registry.uiAvailability())('ios-health')).toBe(true);
    const { binding } = await (await admit('health.summary'))();
    expect(binding.packageKey).toBe('@keeco/plugins/ios-health');
    expect(binding.installationId).not.toBe(installation.id);
    expect((await service.inspect(actor, installation.id)).installation.observedState).toBe(
      'installed_disabled'
    );
  } finally {
    await dispose();
  }
});

it.each([
  ['ios', 'disabled', false],
  ['android', 'revoked', true]
] as const)(
  'keeps %s health unavailable after system actions were %s (upgraded first: %s)',
  async (platform, intent, upgraded) => {
    const { registry, actor, dispose } = await mobileRegistry(platform);
    try {
      const { service } = registry;
      const old = await previousHealthBundle();
      const installed = await installPriorBundle(registry, service, actor, old, { enabled: false });
      if (intent === 'revoked')
        await service.setCodeApproval(actor, installed.packageId, old.supply.digest, false);
      if (upgraded) {
        const updated = await initializeHostBundle(
          service,
          actor,
          await sharedPhoneBundle('device-actions')
        );
        expect(updated.id).toBe(installed.id);
        expect(updated.packageId).not.toBe(installed.packageId);
      }
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions: sharedActions.health } }) },
        () => true,
        readDeviceOperations(platform)
      );
      const key = `${platform}-health` as const;
      const packages = () =>
        service.listInstallations(actor, 'bundle-host', '@keeco/plugins/' + key);
      expect((await registry.uiAvailability())(key)).toBe(false);
      const catalog = (await registry.entries.get('plugin.packages.list')!(null)) as {
        packages: {
          packageKey: string;
          declaredCapabilities: { id: string }[];
          summary?: unknown;
          i18n?: unknown;
        }[];
      };
      const common = catalog.packages.filter((item) => item.packageKey === old.supply.packageKey);
      for (const item of common) {
        expect(item.declaredCapabilities.map((operation) => operation.id)).not.toContain(
          'health.summary'
        );
        expect(JSON.stringify([item.summary, item.i18n])).not.toMatch(/健康|health/iu);
      }
      const previous = (await service.listRevisions(actor, old.supply.packageKey)).find(
        (revision) => revision.packageId === installed.packageId
      )!;
      expect(releasePluginDeclaration(previous)?.capabilities.map((cap) => cap.id)).toContain(
        'health.summary'
      );
      expect(await packages()).toHaveLength(0);
      for (const action of sharedActions.health) {
        expect(mobileDeviceSensitivity[action]).toBe('L2');
        expect(mobileDeviceExternal).toContain(action);
        expect(mobileDeviceApprovable).not.toContain(action);
        expect(mobileDeviceWrites).not.toContain(action);
        await expect(admit(action)).rejects.toThrow();
      }
      const { installation } = (await packages())[0]!;
      expect(installation.observedState).toBe('installed_disabled');
      await service.enable(actor, installation.id, installation.controlVersion);
      expect((await registry.uiAvailability())(key)).toBe(true);
      for (const action of sharedActions.health)
        expect((await (await admit(action))()).binding.installationId).toBe(installation.id);
    } finally {
      await dispose();
    }
  }
);

it.each(['ios', 'android'] as const)(
  'binds only %s native actions and rejects previously admitted calls after a stop',
  async (platform) => {
    const { registry, actor, dispose } = await mobileRegistry(platform);
    try {
      const declared = readDeviceOperations(platform);
      const unknown = readDeviceOperations(undefined);
      const actions = new Set(Object.keys(mobileDeviceActions));
      const revokePublications = vi.fn();
      // Even a facility advertising both systems cannot override the live host's platform.
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions: [...actions] } }) },
        () => true,
        declared,
        revokePublications
      );
      for (const os of ['ios', 'android'] as const) {
        for (const [name, actions] of Object.entries<readonly MobileDeviceAction[]>(
          nativeActions[os]
        )) {
          for (const action of actions) {
            expect(unknown.has(action), action).toBe(false);
            if (os !== platform) {
              if (
                !Object.values<readonly MobileDeviceAction[]>(nativeActions[platform]).some((ops) =>
                  ops.includes(action)
                )
              )
                expect(declared.has(action), action).toBe(false);
              continue;
            }
            const read =
              (action.endsWith('.read') && action !== 'nfc.read') ||
              action.endsWith('.status') ||
              [
                'steps.counter',
                'photo.fetch',
                'calendar.list',
                ...sharedActions.health,
                'provider.list',
                'downloads.list',
                'print.jobs',
                'installer.jobs',
                'dialer.history'
              ].includes(action);
            const operation = declared.get(action);
            expect(operation, action).toMatchObject({
              domain: platform + '-' + name,
              effect: read ? 'none' : action === 'scope.write' ? 'idempotent' : 'external-unknown'
            });
            const entry = shippedDeclaration(operation!.domain).capabilities.find(
              (item) => item.id === action
            );
            const schema =
              platform === 'ios' && (action === 'settings.set' || action === 'settings.read')
                ? iosSettingActions[action]
                : platform === 'android' && action === 'mail.compose'
                  ? mobileSingleMail
                  : platform === 'android' && action === 'print.pdf'
                    ? mobileDeviceActions['file.export']
                    : mobileDeviceActions[action];
            if (
              action === 'access.select' ||
              action === 'access.minimum' ||
              action === 'access.expand'
            ) {
              const permissions =
                action === 'access.select'
                  ? platform === 'ios'
                    ? ['photos', 'contacts']
                    : ['photos']
                  : platform === 'ios'
                    ? ['calendar', 'photos']
                    : ['calendar', 'contacts', 'location'];
              expect(entry?.input).toMatchObject({
                properties: { permission: { enum: permissions } }
              });
              expect(operation!.requestable).toEqual(permissions);
              if (action === 'access.expand') {
                expect(platform).toBe('android');
                expect(entry?.input).toMatchObject({
                  required: ['permission', 'from'],
                  properties: { from: { type: 'string', enum: ['read', 'write', 'approximate'] } },
                  additionalProperties: false
                });
              }
            } else if (action === 'access.request') {
              const permissions =
                platform === 'ios'
                  ? [
                      'calendar',
                      'contacts',
                      'photos',
                      'reminders',
                      'location',
                      'notifications',
                      'motion',
                      'music',
                      'home',
                      'focus',
                      'bluetooth',
                      'camera',
                      'microphone',
                      'speech',
                      'app-alarms'
                    ]
                  : [
                      'calendar',
                      'contacts',
                      'photos',
                      'location',
                      'sms',
                      'calls',
                      'notifications',
                      'notification-access',
                      'alarms',
                      'settings-write',
                      'do-not-disturb',
                      'usage',
                      'music',
                      'bluetooth',
                      'bluetooth-scan',
                      'camera',
                      'microphone',
                      'motion'
                    ];
              expect(entry?.input).toMatchObject({
                properties: { permission: { enum: permissions } }
              });
              expect(operation!.requestable).toEqual(permissions);
            } else if (
              platform === 'ios' &&
              (action === 'scope.read' || action === 'scope.write')
            ) {
              expect(entry?.input).toMatchObject({
                properties: { domain: { enum: ['calendar', 'location', 'recipients'] } }
              });
            } else if (action === 'music.control' || action === 'readingList.add')
              expect(entry?.input, action).toMatchObject(z.toJSONSchema(schema));
            else expect(entry?.input, action).toEqual(z.toJSONSchema(schema));
            const { binding } = await (await admit(action))();
            expect(binding.packageKey).toBe('@keeco/plugins/' + platform + '-' + name);
          }
        }
      }
      for (const [action, domain] of [
        ['contact.update', `${platform}-contacts`],
        ['event.update', `${platform}-calendar`],
        ['sms.compose', `${platform}-sms`]
      ] as const) {
        expect(declared.get(action)).toEqual({ domain, effect: 'external-unknown' });
        const entry = shippedDeclaration(domain).capabilities.find((item) => item.id === action);
        expect(entry?.input).toEqual(z.toJSONSchema(mobileDeviceActions[action]));
        const check = await admit(action);
        const { binding } = await check();
        expect(binding.packageKey).toBe('@keeco/plugins/' + domain);
        await registry.service.disable(actor, binding.installationId, binding.controlVersion);
        await expect(check()).rejects.toThrow();
        await expect(admit(action)).rejects.toThrow();
      }
      const scheduled = await admit('notification.schedule');
      const alarm = (await scheduled()).binding;
      const systemAction = platform === 'ios' ? 'shortcut.run' : 'clock.alarm';
      const independent = (await (await admit(systemAction))()).binding;
      await expect(admit(systemAction, alarm)).rejects.toThrow('device_plugin_changed');
      await registry.service.disable(actor, alarm.installationId, alarm.controlVersion);
      await expect(scheduled()).rejects.toThrow();
      await expect(admit('notification.schedule')).rejects.toThrow();
      for (const action of ['alarms.read', 'alarm.cancel', 'timer.start'] as const)
        await expect(admit(action)).rejects.toThrow();
      expect((await (await admit(systemAction))()).binding).toEqual(independent);
      if (platform === 'ios') {
        const legacy = (await (await admit('appAlarms.read'))()).binding;
        await registry.service.disable(actor, legacy.installationId, legacy.controlVersion);
        await expect(admit('appAlarms.read')).rejects.toThrow();
        await expect(admit('appAlarm.cancel')).rejects.toThrow();
      }
      const check = await admit('camera.capture');
      const camera = (await check()).binding;
      const stopped = await registry.service.disable(
        actor,
        camera.installationId,
        camera.controlVersion
      );
      await expect(check()).rejects.toThrow();
      await expect(admit('camera.capture')).rejects.toThrow();
      const packageKey = '@keeco/plugins/' + platform + '-camera';
      const catalog = await registry.entries.get('plugin.packages.list')!(null);
      expect(catalog).toMatchObject({
        packages: expect.arrayContaining([
          expect.objectContaining({
            packageKey,
            packageId: camera.packageId,
            digest: camera.packageDigest,
            declaredCapabilities: [expect.objectContaining({ id: 'camera.capture' })]
          })
        ])
      });
      const inventory = await registry.entries.get('plugin.packages.list')!({
        inventory: 'cordis'
      });
      expect(inventory).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            package: expect.objectContaining({ key: packageKey })
          })
        ])
      });
      await registry.entries.get('plugin.installations.control')!({
        action: 'enable',
        id: camera.installationId,
        expectedControlVersion: stopped.controlVersion
      });
      expect((await (await admit('camera.capture'))()).binding.installationId).toBe(
        camera.installationId
      );
      await expect(check()).rejects.toThrow('device_plugin_changed');
      const live = await admit('provider.publish');
      const provider = (await live()).binding;
      const files = (await (await admit('file.export'))()).binding;
      const batch = await admit('files.export');
      expect((await batch()).binding).toEqual(files);
      const share = await admit('file.share');
      await expect(admit('files.export', (await share()).binding)).rejects.toThrow(
        'device_plugin_changed'
      );
      await expect(admit('files.export', provider)).rejects.toThrow('device_plugin_changed');
      await expect(admit('file.share', files)).rejects.toThrow('device_plugin_changed');
      expect(mobileDeviceExternal).toContain('provider.list');
      await expect(admit('provider.publish', files)).rejects.toThrow('device_plugin_changed');
      for (const action of sharedActions.provider) {
        actions.delete(action);
        await expect(admit(action)).rejects.toThrow('device_plugin_unavailable');
      }
      await expect(live()).rejects.toThrow('device_plugin_unavailable');
      for (const action of sharedActions.provider) actions.add(action);
      expect(revokePublications).not.toHaveBeenCalled();
      await registry.service.disable(actor, provider.installationId, provider.controlVersion);
      expect(revokePublications).toHaveBeenCalledOnce();
      await expect(live()).rejects.toThrow();
      for (const action of sharedActions.provider) {
        expect(mobileDeviceSensitivity[action]).toBe('L2');
        await expect(admit(action)).rejects.toThrow();
      }
      expect((await (await admit('file.export'))()).binding).toEqual(files);
      if (platform === 'android') {
        const downloads = (await (await admit('downloads.save'))()).binding;
        await expect(admit('files.export', downloads)).rejects.toThrow('device_plugin_changed');
        await expect(admit('downloads.save', files)).rejects.toThrow('device_plugin_changed');
        await registry.service.disable(actor, downloads.installationId, downloads.controlVersion);
        for (const action of nativeActions.android.downloads)
          await expect(admit(action)).rejects.toThrow();
        expect((await (await admit('file.export'))()).binding).toEqual(files);
      }
      expect((await batch()).binding).toEqual(files);
      await registry.service.disable(actor, files.installationId, files.controlVersion);
      await expect(batch()).rejects.toThrow();
      await expect(admit('files.export')).rejects.toThrow();
      expect((await share()).binding.packageKey).toBe('@keeco/plugins/' + platform + '-share');
      const { binding } = await (await admit('mail.compose'))();
      await registry.service.setCodeApproval(
        actor,
        binding.packageId,
        binding.packageDigest,
        false
      );
      const print = await admit('print.pdf');
      const installation = (await print()).binding;
      expect(installation.packageKey).toBe('@keeco/plugins/' + platform + '-print');
      await registry.service.disable(
        actor,
        installation.installationId,
        installation.controlVersion
      );
      await expect(print()).rejects.toThrow();
      for (const action of nativeActions[platform].print)
        await expect(admit(action)).rejects.toThrow();
      await expect(admit('mail.compose')).rejects.toThrow();
      await expect(admit('nfc.read', binding)).rejects.toThrow('device_plugin_changed');
      const reader = (await (await admit('nfc.read'))()).binding;
      expect(reader.packageKey).toBe('@keeco/plugins/' + platform + '-nfc-reader');
      expect(reader.installationId).not.toBe(binding.installationId);
      const status = (await (await admit('status.read'))()).binding;
      await registry.service.disable(actor, status.installationId, status.controlVersion);
      await expect(admit('access.request')).rejects.toThrow();
      expect((await (await admit('nfc.read'))()).binding).toEqual(reader);
      expect((await (await admit('clipboard.write'))()).binding.packageKey).toBe(
        '@keeco/plugins/' + platform + '-clipboard'
      );
      const health = await admit('health.summary');
      const steps = await admit('health.steps');
      const healthBinding = (await health()).binding;
      expect((await steps()).binding).toEqual(healthBinding);
      await registry.service.disable(
        actor,
        healthBinding.installationId,
        healthBinding.controlVersion
      );
      await expect(health()).rejects.toThrow();
      await expect(steps()).rejects.toThrow();
      for (const action of sharedActions.health) await expect(admit(action)).rejects.toThrow();
      if (platform === 'android')
        expect((await (await admit('steps.counter'))()).binding.packageKey).toBe(
          '@keeco/plugins/android-steps'
        );
      expect((await (await admit('speech.speak'))()).binding.packageKey).toBe(
        '@keeco/plugins/' + platform + '-speech'
      );
    } finally {
      await dispose();
    }
  }
);

it.each(['ios', 'android', 'macos', 'windows', 'linux'] as const)(
  'offers only the %s file and share pair and never advertises it on a generic host',
  async (os) => {
    const files = await readHostBundle(`${os}-files`);
    const share = await readHostBundle(`${os}-share`);
    const mobile = os === 'ios' || os === 'android';
    for (const bundle of [files, share]) {
      if (!mobile) {
        const declaration = releasePluginDeclaration(bundle.supply)!;
        if (declaration.specVersion !== '1.1') throw Error(os);
        const operations = declaration.capabilities.map((item) => item.id).sort();
        expect(declaration.publicActions?.map((item) => item.id).sort()).toEqual(operations);
        for (const action of declaration.publicActions ?? []) {
          expect(action.requirements).toBeTruthy();
          expect(action.translations?.en?.requirements).toBeTruthy();
        }
      }
      for (const platform of [
        'ios',
        'android',
        'macos',
        'windows',
        'linux',
        'web',
        'desktop',
        'mobile'
      ]) {
        expect(
          supportsHostPlatform(bundle, platform),
          bundle.supply.packageKey + ' on ' + platform
        ).toBe(platform === os);
      }
    }
    const fileActions = releasePluginDeclaration(files.supply)!.capabilities;
    const shareActions = releasePluginDeclaration(share.supply)!.capabilities;
    expect(fileActions.map((action) => action.id).sort()).toEqual(
      mobile
        ? [
            'file.export',
            'file.pick',
            'files.export',
            'folder.fetch',
            'folder.grant',
            'folder.list',
            'folder.revoke',
            'folders.read'
          ]
        : [
            'file.export',
            'file.open',
            'file.reveal',
            ...(os === 'linux' ? ['local.paths.search'] : []),
            'os.files.inspect',
            'os.files.open',
            'os.files.reveal'
          ]
    );
    expect(shareActions.map((action) => action.id).sort()).toEqual(
      mobile ? ['file.share', 'share.receive', 'share.text'] : ['file.share', 'os.share.file']
    );
    for (const action of [...fileActions, ...shareActions]) {
      expect(action.permissions.map((permission) => permission.action).sort()).toEqual(
        mobile
          ? [action.id]
          : action.id.startsWith('os.')
            ? ['projects.files.read', 'sessions.files.read']
            : action.id === 'local.paths.search'
              ? ['sessions.files.read']
              : action.id === 'file.reveal'
                ? ['files.list', 'files.read']
                : ['files.read']
      );
    }
  }
);

it.each(['ios', 'android'] as const)(
  'publishes %s device views only for a live installation and retires their generation on a stop',
  async (platform) => {
    const { registry, views, actor, dispose } = await mobileRegistry(platform);
    try {
      const admit = await registerDeviceBundles(
        registry,
        { call: () => JSON.stringify({ value: { actions: ['health.steps'] } }) },
        () => true,
        readDeviceOperations(platform)
      );
      const key = 'keeco.' + platform + '-health';
      const view = async () => (await views()).find((row) => row.pluginKey === key);
      expect(await view()).toMatchObject({ active: false, generation: null });
      const check = await admit('health.steps');
      const { binding } = await check();
      const live = await view();
      expect(live).toMatchObject({ active: true, generation: expect.any(String) });
      await registry.service.disable(actor, binding.installationId, binding.controlVersion);
      expect(await view()).toMatchObject({ active: false, generation: null });
      const stopped = await registry.service.inspect(actor, binding.installationId);
      await registry.service.enable(
        actor,
        binding.installationId,
        stopped.installation.controlVersion
      );
      expect(await view()).toMatchObject({ active: true, generation: expect.any(String) });
      expect((await view())?.generation).not.toEqual(live?.generation);
      await expect(check()).rejects.toThrow();
    } finally {
      await dispose();
    }
  }
);
