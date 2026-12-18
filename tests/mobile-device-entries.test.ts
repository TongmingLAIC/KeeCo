import { Context } from '@keeco/cordis';
import { openComposition, mobileProfile } from '@keeco/plugins/composition/portable';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { CapabilityPermissions, SqliteCapabilityPermissionStorage } from '@keeco/execution-plane';
import { openTrustedPluginRegistry } from '../apps/mobile/host/trusted-plugin-registry.js';
import { registerDeviceBundles } from '../apps/mobile/host/trusted-device-bundles.js';
import { readDeviceOperations } from '../apps/mobile/host/device-operations.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  mobileDeviceActions,
  mobileDevicePayloads,
  mobileSettingChange,
  mobileSettingsSnapshot
} from '../packages/contracts/src/mobile-device.js';
import { openTrustedDevice } from '../apps/mobile/host/trusted-device-entries.js';
import { DeviceScopeStore, deviceScopesTable } from '../apps/mobile/host/device-scopes.js';
import {
  DeviceSignalStore,
  deviceSignalCursorsTable,
  deviceSignalsTable
} from '../apps/mobile/host/device-signals.js';
import { DeviceAccessLog, deviceAccessLogTable } from '../apps/mobile/host/device-access-log.js';
import { applyDeviceDataSchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
import { openTrustedAttachments } from '../apps/mobile/host/trusted-attachment-entries.js';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';
import type { TrustedDeviceFacility } from '../apps/mobile/src/trusted-device.js';
import { nativeBytes } from './helpers/mobile-artifact-native.js';

it('rejects arbitrary URLs, telephony control codes and unbounded device requests', () => {
  const start = (action: string, input: unknown) =>
    mobileDevicePayloads['device.start'].safeParse({ action, input }).success;
  expect(start('browser.open', { url: 'https://example.com/page' })).toBe(true);
  for (const url of [
    'file:///private/a',
    'javascript:alert(1)',
    'https://user:pass@example.com/',
    'intent://anything'
  ])
    expect(start('browser.open', { url })).toBe(false);
  for (const number of ['*123#', '10086;123', '10086?body=bad'])
    expect(start('phone.dial', { number })).toBe(false);
  expect(start('sms.compose', { recipients: ['+86 13800138000'], body: 'hello' })).toBe(true);
  expect(start('sms.compose', { recipients: ['10086'], body: 'x'.repeat(8001) })).toBe(false);
  expect(start('sms.read', { number: '1069', startAt: '2026-12-01T00:00:00+08:00' })).toBe(true);
  expect(start('sms.read', { box: 'drafts' })).toBe(false);
  expect(
    start('calls.read', { startAt: '2026-12-02T00:00:00Z', endAt: '2026-12-01T00:00:00Z' })
  ).toBe(false);
  expect(start('systemNotifications.read', { app: 'com.tencent.mm' })).toBe(true);
  expect(start('systemNotifications.read', { app: '../x' })).toBe(false);
  expect(start('settings.read', { keys: ['display.brightness', 'network.wifi'] })).toBe(true);
  expect(start('settings.read', { keys: ['screen_brightness'] })).toBe(false);
  expect(start('settings.set', { key: 'display.brightness', value: 60 })).toBe(true);
  expect(start('settings.set', { key: 'display.brightness', value: true })).toBe(false);
  expect(start('settings.set', { key: 'sound.ringer-mode', value: 'loud' })).toBe(false);
  expect(start('settings.open', { key: 'security.lock-screen' })).toBe(false);
  // A setting this device cannot read has no value; a value of another setting's kind is refused.
  expect(
    mobileSettingsSnapshot.safeParse({
      settings: [{ key: 'display.brightness', value: 40 }, { key: 'network.mobile-data' }]
    }).success
  ).toBe(true);
  expect(
    mobileSettingChange.safeParse({ key: 'display.brightness', previous: 40, current: 'silent' })
      .success
  ).toBe(false);
  expect(start('clipboard.read', {})).toBe(false);
  // A folder path stays inside the folder the person granted.
  expect(start('folder.list', { ref: 'f1', path: 'reports/2026' })).toBe(true);
  for (const path of ['../other', 'a/../../b', '/etc', 'a//b', 'a\\b', './a'])
    expect(start('folder.fetch', { ref: 'f1', path })).toBe(false);
  expect(
    start('steps.read', { startAt: '2026-12-01T00:00:00Z', endAt: '2026-12-09T00:00:00Z' })
  ).toBe(false);
  expect(
    start('usage.read', { startAt: '2026-12-01T00:00:00Z', endAt: '2026-12-08T00:00:00Z' })
  ).toBe(true);
  expect(start('usage.read', {})).toBe(false);
  expect(
    start('event.create', {
      title: 'Review',
      startAt: '2026-12-16T10:00:00+08:00',
      endAt: '2026-12-16T09:00:00+08:00'
    })
  ).toBe(false);
  expect(start('contact.create', { name: 'A', phoneNumbers: ['*123#'] })).toBe(false);
  expect(start('contact.create', { name: 'A', phoneNumbers: ['+86 13800138000'] })).toBe(true);
  expect(start('timer.start', { seconds: 86401, label: 'Tea' })).toBe(false);
  expect(start('access.request', { permission: 'calendar' })).toBe(true);
  expect(start('access.request', { permission: 'accessibility' })).toBe(false);
  expect(start('code.copy', { source: 'email', ref: '1' })).toBe(false);
  const scope = (domain: string, value: unknown) => start('scope.write', { domain, scope: value });
  expect(scope('sms', { days: 7, serviceOnly: false })).toBe(true);
  expect(scope('sms', { days: 0 })).toBe(false);
  expect(scope('calls', { serviceOnly: true })).toBe(false);
  expect(scope('photos', {})).toBe(false);
  expect(start('contact.pick', {})).toBe(true);
  expect(start('contact.pick', { all: true })).toBe(false);
  expect(
    start('calendar.list', {
      startAt: '2026-10-28T08:00:00+08:00',
      endAt: '2026-10-29T08:00:00+08:00'
    })
  ).toBe(true);
  expect(
    start('calendar.list', { startAt: '2026-10-28T08:00:00Z', endAt: '2026-10-27T08:00:00Z' })
  ).toBe(false);
  expect(
    start('calendar.list', { startAt: '2026-10-01T00:00:00Z', endAt: '2026-12-01T00:00:00Z' })
  ).toBe(false);
  expect(
    start('calendar.read', {
      startAt: '2026-10-28T08:00:00+08:00',
      endAt: '2026-10-29T08:00:00+08:00',
      limit: 100,
      cursor: '100'
    })
  ).toBe(true);
  expect(
    start('calendar.read', {
      startAt: '2026-10-28T08:00:00Z',
      endAt: '2026-10-29T08:00:00Z',
      limit: 101
    })
  ).toBe(false);
  expect(start('contacts.read', { name: 'Ada' })).toBe(true);
  expect(start('contacts.read', {})).toBe(true);
  expect(start('contacts.read', { name: 'Ada', phoneNumber: '10086' })).toBe(false);
  expect(start('contacts.read', { cursor: '../x' })).toBe(false);
  expect(start('photos.read', {})).toBe(true);
  expect(start('photos.read', { countOnly: true })).toBe(true);
  expect(start('photos.read', { countOnly: true, includeAlbums: true })).toBe(true);
  expect(start('photos.read', { includeAlbums: true })).toBe(false);
  expect(start('photos.read', { countOnly: true, includeAlbums: true, album: 'one' })).toBe(false);
  expect(start('photos.read', { countOnly: true, cursor: '100' })).toBe(false);
  expect(start('photos.read', { endAt: '2026-10-28T08:00:00Z', limit: 100 })).toBe(true);
  expect(
    start('photos.read', { startAt: '2026-10-28T08:00:00Z', endAt: '2026-10-27T08:00:00Z' })
  ).toBe(false);
  expect(start('photo.fetch', { ref: 'opaque' })).toBe(true);
  expect(start('photo.fetch', { ref: 'opaque', path: '/private/x' })).toBe(false);
  expect(start('status.read', {})).toBe(true);
  expect(start('location.read', { precise: true })).toBe(false);
  const point = { latitude: 1.28, longitude: 103.86 };
  expect(start('maps.route', { ...point, mode: 'walk' })).toBe(true);
  expect(start('maps.route', { ...point, mode: 'walk', approximate: false })).toBe(false);
  expect(start('maps.open', { ...point, latitude: 91, mode: 'drive' })).toBe(false);
  expect(start('music.control', { command: 'queue' })).toBe(false);
  expect(start('music.control', { command: 'queue', ref: '119' })).toBe(true);
  expect(start('music.control', { command: 'pause', ref: '119' })).toBe(false);
  expect(
    start('reminder.location', {
      ...point,
      place: 'Shop',
      title: 'Pick up item',
      proximity: 'leave'
    })
  ).toBe(true);
  expect(start('readingList.add', { url: 'https://user:secret@example.com/' })).toBe(false);
  expect(
    start('mail.compose', { to: 'a@example.com', subject: 'Hi\nCc:b@example.com', body: 'test' })
  ).toBe(false);
  expect(start('nfc.read', { open: true })).toBe(false);
  expect(start('bluetooth.pick', { connect: true })).toBe(false);
  expect(
    start('health.summary', {
      kind: 'sleep',
      startAt: '2026-12-01T00:00:00Z',
      endAt: '2026-12-09T00:00:00Z'
    })
  ).toBe(false);
  expect(
    start('alarm.set', { at: '2026-12-16T07:00:00+08:00', label: 'Wake up', shortcut: 'other' })
  ).toBe(false);
  expect(start('reminder.create', { title: 'Buy milk', dueAt: '2026-12-16T08:00:00+08:00' })).toBe(
    true
  );
  expect(start('reminder.create', { title: ' ' })).toBe(false);
  expect(start('alarm.set', { at: '2026-12-16T07:00:00+08:00', label: 'Wake up' })).toBe(true);
  expect(start('alarm.set', { at: '07:00', label: 'Wake up' })).toBe(false);
  expect(start('alarm.cancel', { ref: 'not-a-uuid' })).toBe(false);
  expect(
    start('notification.schedule', { at: '2026-12-16T07:00:00Z', title: 'x'.repeat(101) })
  ).toBe(false);
  expect(
    start('calendar.create', {
      title: 'meeting',
      startAt: '2026-10-28T08:00:00',
      endAt: '2026-10-28T09:00:00'
    })
  ).toBe(false);
  expect(
    start('file.export', { attachmentId: newEntityId(), destination: '/private/anything' })
  ).toBe(false);
  expect(start('photo.save', { attachmentId: newEntityId(), path: '/secret' })).toBe(false);
});

it('isolates jobs by account, imports into the real artifact owner once, and exports only authorized bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mobile-device-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite3'));
  const owner = await ensureTestLocalOwner(db);
  const account: TrustedLocalOwnerView = {
    kind: 'local-owner',
    accountLinks: [],
    ownerId: owner.ownerId,
    deviceId: owner.deviceId,
    deviceName: owner.deviceName,
    scope: { tenantId: owner.tenantId, userId: owner.userId, status: 'active' }
  };
  let current: TrustedLocalOwnerView | null = account;
  let now = Date.now();
  // Protocol-only facility double. No model is involved and this is not native UI acceptance.
  const media = Buffer.alloc(90000, 42);
  const calls: { operation: string; input: Record<string, unknown> }[] = [];
  let nativeSequence = 0;
  const nativeActions = new Map<number, string>();
  let photoPage: Record<string, unknown> = {};
  let invalidCalendar = false;
  let arriving: unknown[] = [];
  const facility: TrustedDeviceFacility = {
    call(operation, raw) {
      const input = JSON.parse(raw);
      calls.push({ operation, input });
      let value: unknown = null;
      if (operation === 'describe')
        value = {
          actions: [...Object.keys(mobileDeviceActions), 'signals.pull'],
          photoBreakdown: true
        };
      if (operation === 'start') {
        value = ++nativeSequence;
        nativeActions.set(nativeSequence, input.action);
      }
      if (operation === 'poll')
        value = {
          status: 'completed',
          sizeBytes: media.length,
          mediaType: 'image/png',
          name: 'photo.png'
        };
      if (operation === 'poll' && nativeActions.get(input.id) === 'document.scan')
        value = { status: 'completed', data: { text: 'Sample', pages: 1, truncated: false } };
      if (operation === 'poll' && nativeActions.get(input.id) === 'mail.compose')
        value = { status: 'completed', code: 'draft_saved' };
      if (operation === 'poll' && nativeActions.get(input.id) === 'maps.route')
        value = { status: 'completed', data: { distanceMeters: 1331, durationSeconds: 942 } };
      if (operation === 'poll' && nativeActions.get(input.id) === 'contact.pick')
        value = {
          status: 'completed',
          contact: { name: 'Selected contact', phoneNumber: '+86 13800138000' }
        };
      if (operation === 'poll' && nativeActions.get(input.id) === 'calendar.list')
        value = {
          status: 'completed',
          events: invalidCalendar
            ? Array(101).fill({})
            : [
                {
                  title: 'Selected period',
                  startMs: 1793174400000,
                  endMs: 1793178000000,
                  allDay: false,
                  location: ''
                }
              ],
          truncated: false
        };
      if (operation === 'poll' && nativeActions.get(input.id) === 'photos.read')
        value = { status: 'completed', records: [], ...photoPage };
      if (operation === 'poll' && nativeActions.get(input.id) === 'calendar.read')
        value = {
          status: 'completed',
          records: [
            {
              ref: 'event-1|1793174400000',
              calendar: 'Work',
              title: 'Selected period',
              startsAt: '2026-10-28T16:00:00+08:00',
              endsAt: '2026-10-28T17:00:00+08:00',
              allDay: false,
              location: '',
              notes: ''
            }
          ],
          cursor: invalidCalendar ? '../1' : '1'
        };
      if (operation === 'poll' && nativeActions.get(input.id) === 'status.read')
        value = {
          status: 'completed',
          data: {
            charging: false,
            lowPowerMode: false,
            network: 'wifi',
            networkMetered: false,
            thermal: 'nominal',
            timeZone: 'Asia/Shanghai',
            locale: 'zh_CN',
            model: 'iPhone',
            system: 'iOS 26.5',
            ...(invalidCalendar ? { serial: 'X' } : {})
          }
        };
      if (operation === 'poll' && nativeActions.get(input.id) === 'sms.read')
        value = {
          status: 'completed',
          records: [
            {
              ref: 'sms:2',
              number: '10690000',
              at: '2026-12-15T10:00:00+08:00',
              body: '【银行】验证码 482913，5分钟内有效。尾号1234的账户。',
              read: false,
              direction: 'received'
            },
            {
              ref: 'sms:1',
              number: '+8613800138000',
              at: '2026-12-15T09:00:00+08:00',
              body: '明天 1030 到，房间 2046',
              read: true,
              direction: 'received'
            }
          ]
        };
      if (operation === 'poll' && nativeActions.get(input.id) === 'systemNotifications.read')
        value = { status: 'completed', records: [] };
      if (operation === 'poll' && nativeActions.get(input.id) === 'signals.pull')
        value = { status: 'completed', data: { sms: arriving, calls: [], notifications: [] } };
      if (operation === 'poll' && nativeActions.get(input.id) === 'location.read')
        value = {
          status: 'completed',
          data: {
            latitude: 31.230416,
            longitude: 121.473701,
            accuracyMeters: 12,
            place: '上海市黄浦区',
            capturedAt: '2026-12-15T10:00:00+08:00'
          }
        };
      if (operation === 'poll' && nativeActions.get(input.id) === 'alarm.set')
        value = { status: 'completed', ref: 'c1f6a0f4-6c62-4a0b-9d0e-0d6f6f0a3b11' };
      if (operation === 'read')
        value = media.subarray(input.offset, input.offset + 65536).toString('base64');
      return JSON.stringify({ value });
    }
  };
  const artifacts = await openTrustedAttachments(db, nativeBytes().facility, async () => current);
  const composition = openComposition(new Context(), mobileProfile);
  const runs = await SqliteRunStore.open(db);
  const permissions = new CapabilityPermissions(
    await SqliteCapabilityPermissionStorage.open(db, runs)
  );
  const resolveOwner = vi.fn(async () => current);
  const plugins = await openTrustedPluginRegistry({
    platform: 'android',
    driver: db,
    runs,
    permissions,
    resolve: resolveOwner,
    composition
  });
  const declared = readDeviceOperations();
  const admit = await registerDeviceBundles(plugins, facility, () => true, declared);
  const accesses: unknown[] = [];
  await applyDeviceDataSchema(db, {
    scopes: deviceScopesTable,
    signals: deviceSignalsTable,
    cursors: deviceSignalCursorsTable,
    accesses: deviceAccessLogTable
  });
  let arrived = 0;
  let approved = false;
  const host = openTrustedDevice(
    facility,
    artifacts.attachments,
    async () => current,
    () => now,
    async () => approved,
    admit,
    declared,
    async (run, access) => {
      accesses.push({ runId: run.id, ...access });
    },
    {
      scopes: new DeviceScopeStore(sqliteEngine(db)),
      signals: new DeviceSignalStore(sqliteEngine(db)),
      accesses: new DeviceAccessLog(sqliteEngine(db)),
      async arrived(_owner, count) {
        arrived += count;
      }
    }
  );
  const call = async (name: string, input: unknown = {}) =>
    (await host.entries.get(name)!(input)) as Record<string, unknown>;
  try {
    const listPackages = plugins.entries.get('plugin.packages.list')!;
    expect(await listPackages({ inventory: 'cordis' })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ entryId: 'keeco-system-photos' })])
    });
    expect(await listPackages(null)).toMatchObject({
      packages: expect.arrayContaining([
        expect.objectContaining({ packageKey: '@keeco/plugins/photos', hostKey: 'photos' }),
        expect.objectContaining({ packageKey: '@keeco/plugins/contacts', hostKey: 'contacts' })
      ])
    });
    calls.length = 0;
    // An action whose plugin this platform does not ship never reaches the native side.
    expect(await call('device.start', { action: 'reminders.read', input: {} })).toMatchObject({
      ok: false
    });
    expect(calls.some((call) => call.operation === 'start')).toBe(false);
    let { id } = await call('device.start', { action: 'media.pick', input: {} });
    current = { ...account, ownerId: newEntityId() };
    expect(await call('device.poll', { id })).toMatchObject({ ok: false });
    expect(calls.filter((call) => call.operation === 'poll')).toHaveLength(0);
    current = account;
    ({ id } = await call('device.start', { action: 'media.pick', input: {} }));
    const result = await call('device.poll', { id });
    expect(result.status).toBe('completed');
    expect(await call('device.poll', { id })).toEqual(result);
    expect(calls.filter((call) => call.operation === 'poll')).toHaveLength(1);
    const actor = { tenantId: account.scope!.tenantId, userId: account.scope!.userId };
    expect((await artifacts.attachments.read(actor, String(result.attachmentId))).content).toEqual(
      new Uint8Array(media)
    );
    const saved = await call('device.start', {
      action: 'photo.save',
      input: { attachmentId: result.attachmentId }
    });
    expect(saved.id).toBeTypeOf('string');
    const chunks = calls.filter((call) => call.operation === 'append');
    expect(
      Buffer.concat(chunks.map((call) => Buffer.from(String(call.input.data), 'base64')))
    ).toEqual(media);
    expect(calls.filter((call) => call.operation === 'present')).toHaveLength(1);
    const otherId = newEntityId();
    expect(
      await call('device.start', { action: 'photo.save', input: { attachmentId: otherId } })
    ).toMatchObject({ ok: false });
    expect(calls.filter((call) => call.operation === 'present')).toHaveLength(1);
    await call('device.cancel', { id: saved.id });
    const exported = await call('device.start', {
      action: 'file.export',
      input: { attachmentId: result.attachmentId }
    });
    expect(exported.id).toBeTypeOf('string');
    expect(calls.filter((call) => call.operation === 'present')).toHaveLength(2);
    await call('device.cancel', { id: exported.id });
    for (const action of ['print.pdf', 'wallet.add']) {
      const invalid = await call('device.start', {
        action,
        input: { attachmentId: result.attachmentId }
      });
      expect(await call('device.poll', { id: invalid.id })).toEqual({
        status: 'failed',
        code: action === 'print.pdf' ? 'invalid_pdf' : 'invalid_pass'
      });
      await call('device.cancel', { id: invalid.id });
    }
    expect(calls.filter((call) => call.operation === 'present')).toHaveLength(2);
    const mail = await call('device.start', {
      action: 'mail.compose',
      input: {
        attachmentId: result.attachmentId,
        to: 'recipient@example.com',
        subject: 'Sample',
        body: 'See attachment'
      }
    });
    expect(calls.filter((call) => call.operation === 'present')).toHaveLength(3);
    expect(await call('device.poll', { id: mail.id })).toEqual({
      status: 'completed',
      code: 'draft_saved'
    });
    await call('device.cancel', { id: mail.id });
    const scan = await call('device.start', { action: 'document.scan', input: { format: 'text' } });
    expect(await call('device.poll', { id: scan.id })).toEqual({
      status: 'completed',
      data: { text: 'Sample', pages: 1, truncated: false }
    });
    await call('device.cancel', { id: scan.id });
    const invalidPDF = await call('device.start', {
      action: 'document.scan',
      input: { format: 'pdf' }
    });
    expect(await call('device.poll', { id: invalidPDF.id })).toMatchObject({ status: 'failed' });
    await call('device.cancel', { id: invalidPDF.id });
    const route = await call('device.start', {
      action: 'maps.route',
      input: { mode: 'walk', latitude: 1.28, longitude: 103.86 }
    });
    expect(calls.filter((call) => call.operation === 'start').at(-1)?.input.input).toMatchObject({
      approximate: true
    });
    expect(await call('device.poll', { id: route.id })).toEqual({
      status: 'completed',
      data: { distanceMeters: 1331, durationSeconds: 942 }
    });
    await call('device.cancel', { id: route.id });
    const picked = await call('device.start', { action: 'file.pick', input: {} });
    expect(await call('device.poll', { id: picked.id })).toMatchObject({
      status: 'completed',
      attachmentId: expect.any(String)
    });
    await call('device.cancel', { id: picked.id });
    const contact = await call('device.start', { action: 'contact.pick', input: {} });
    expect(await call('device.poll', { id: contact.id })).toEqual({
      status: 'completed',
      contact: { name: 'Selected contact', phoneNumber: '+86 13800138000' }
    });
    await call('device.cancel', { id: contact.id });
    const calendarInput = {
      startAt: '2026-10-28T08:00:00+08:00',
      endAt: '2026-10-29T08:00:00+08:00'
    };
    const calendar = await call('device.start', { action: 'calendar.list', input: calendarInput });
    expect(calls.filter((call) => call.operation === 'start').at(-1)?.input.input).toMatchObject({
      startMs: Date.parse(calendarInput.startAt),
      endMs: Date.parse(calendarInput.endAt)
    });
    expect(await call('device.poll', { id: calendar.id })).toMatchObject({
      status: 'completed',
      events: [expect.objectContaining({ title: 'Selected period' })],
      truncated: false
    });
    await call('device.cancel', { id: calendar.id });
    invalidCalendar = true;
    const invalid = await call('device.start', { action: 'calendar.list', input: calendarInput });
    expect(await call('device.poll', { id: invalid.id })).toEqual({
      status: 'failed',
      code: 'device_operation_failed'
    });
    await call('device.cancel', { id: invalid.id });
    now += 300001;
    expect(await call('device.poll', { id })).toMatchObject({ ok: false });
    const pending = await call('device.start', { action: 'media.pick', input: {} });
    const pluginActor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const photo = (await plugins.service.listInstallations(pluginActor)).find(
      (row) => row.revision.packageKey === '@keeco/plugins/photos'
    )!;
    const proof = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!proof.ok) throw new Error('owner proof unavailable');
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: proof.facts.localOwnerAuthentication!
    };
    const tool = {
      capability: 'device.media.pick',
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    };
    const component = await plugins.components.resolve(principal, tool);
    expect(component?.installationId).toBe(photo.installation.id);
    const photoTools = [
      'media.pick',
      'photo.save',
      'photos.read',
      'photo.fetch',
      'albums.read'
    ].map((action) => ({ ...tool, capability: 'device.' + action, component: component! }));
    const guards = vi.spyOn(db, 'withCommitGuard');
    const resolveAll = plugins.components.resolveAll!;
    resolveOwner.mockClear();
    await resolveAll(principal, photoTools.slice(0, 1));
    const oneResolution = resolveOwner.mock.calls.length;
    resolveOwner.mockClear();
    expect(await resolveAll(principal, photoTools)).toEqual(photoTools.map(() => component));
    expect(resolveOwner.mock.calls.length).toBe(oneResolution);
    const commit = async (tools: typeof photoTools) => {
      resolveOwner.mockClear();
      await plugins.components.withCommitGuard(principal, tools, () => db.query('SELECT 1'));
      return resolveOwner.mock.calls.length;
    };
    const single = await commit(photoTools.slice(0, 1));
    expect(await commit(photoTools)).toBe(single);
    expect(guards.mock.lastCall?.[0]).toHaveLength(1);
    const calendarTool = { ...tool, capability: 'device.calendar.read' };
    await expect(
      resolveAll(principal, [...photoTools, { ...calendarTool, component: component! }])
    ).rejects.toThrow('plugin_component_changed');
    await commit([
      ...photoTools,
      { ...calendarTool, component: (await plugins.components.resolve(principal, calendarTool))! }
    ]);
    expect(guards.mock.lastCall?.[0]).toHaveLength(2);
    guards.mockRestore();
    await expect(
      commit([...photoTools, { ...calendarTool, component: component! }])
    ).rejects.toThrow('plugin_component_changed');
    // The manifest states each operation's effect: reading the calendar is not an outbound action.
    expect(
      host.tools.filter((item) => item.sideEffect !== 'external-unknown').map((item) => item.id)
    ).toEqual([
      'device.contacts.read',
      'device.calendar.read',
      'device.calendars.read',
      'device.photos.read',
      'device.albums.read',
      'device.photo.fetch',
      'device.status.read',
      'device.location.read',
      'device.reminders.read',
      'device.usage.read',
      'device.bluetooth.read',
      'device.steps.read',
      'device.music.read',
      'device.folders.read',
      'device.folder.list',
      'device.folder.fetch',
      'device.folder.revoke',
      'device.mms.read',
      'device.alarms.read',
      'device.sms.read',
      'device.calls.read',
      'device.systemNotifications.read',
      'device.signals.read',
      'device.weather.read',
      'device.wifi.read',
      'device.home.read',
      'device.access.read',
      'device.settings.read'
    ]);
    // A host that can page the calendar offers the agent that read, not the older list.
    expect(host.tools.some((item) => item.id === 'device.calendar.list')).toBe(false);
    const readCalendar = host.tools.find((item) => item.id === 'device.calendar.read')!;
    const runOf = async (capability: string) =>
      ({
        id: newEntityId(),
        tenantId: owner.tenantId,
        input: { principal },
        binding: {
          tools: [
            {
              capability,
              component: await plugins.components.resolve(principal, { ...tool, capability })
            }
          ]
        }
      }) as never as Parameters<typeof readCalendar.run>[1];
    // A value the contract does not name never leaves the host.
    const readStatus = host.tools.find((item) => item.id === 'device.status.read')!;
    const statusRun = await runOf('device.status.read');
    expect(await readStatus.run({}, statusRun)).toMatchObject({ status: 'failed' });
    const reading = await runOf('device.calendar.read');
    await expect(
      readCalendar.run(calendarInput, reading, undefined, { callId: 'call-0' })
    ).resolves.toMatchObject({ status: 'failed', code: 'device_operation_failed' });
    invalidCalendar = false;
    expect(
      await readCalendar.run(calendarInput, reading, undefined, { callId: 'call-1' })
    ).toMatchObject({
      status: 'completed',
      records: [{ ref: 'event-1|1793174400000', title: 'Selected period' }],
      cursor: '1'
    });
    expect(calls.filter((call) => call.operation === 'start').at(-1)?.input.input).toMatchObject({
      startMs: Date.parse(calendarInput.startAt),
      limit: 50
    });
    const compose = host.tools.find((item) => item.id === 'device.sms.compose')!;
    await compose.run(
      { recipients: ['10086'], body: 'hello' },
      await runOf('device.sms.compose'),
      undefined,
      { callId: 'call-2' }
    );
    expect(await readStatus.run({}, statusRun, undefined, { callId: 'call-3' })).toMatchObject({
      status: 'completed',
      data: { network: 'wifi' }
    });
    // A verification code is removed on the device, before the run can see the message.
    const readSms = host.tools.find((item) => item.id === 'device.sms.read')!;
    const smsRun = await runOf('device.sms.read');
    expect(await readSms.run({}, smsRun, undefined, { callId: 'call-sms' })).toMatchObject({
      status: 'completed',
      records: [
        { body: '【银行】验证码 ••••，5分钟内有效。尾号••••的账户。', redacted: true },
        { body: '明天 1030 到，房间 2046' }
      ]
    });
    const started = () => calls.filter((call) => call.operation === 'start').at(-1)!.input;
    // A domain the person has not set reads within its default; the caller can only narrow it.
    expect(started().input).toMatchObject({ startMs: now - 30 * 86400000, serviceOnly: true });
    const perform = async (action: string, input: unknown) => {
      const job = await call('device.start', { action, input });
      const result = await call('device.poll', { id: job.id });
      await call('device.cancel', { id: job.id });
      return result;
    };
    const summary = {
      totalCount: 20,
      photoCount: 16,
      videoCount: 4,
      albums: [{ title: 'test', count: 5 }]
    };
    photoPage = summary;
    expect(await perform('photos.read', { countOnly: true, includeAlbums: true })).toEqual({
      status: 'completed',
      records: [],
      ...summary
    });
    expect(await perform('photos.read', { countOnly: true })).toEqual({
      status: 'completed',
      records: [],
      totalCount: 20
    });
    for (const bad of [
      { photoCount: 2 },
      { albums: [{ title: 'test', count: 5, ref: 'hidden' }] },
      { albums: Array(101).fill(summary.albums[0]) }
    ]) {
      photoPage = { ...summary, ...bad };
      expect(await perform('photos.read', { countOnly: true, includeAlbums: true })).toEqual({
        status: 'failed',
        code: 'device_operation_failed'
      });
    }
    for (const totalCount of [0, 2400]) {
      photoPage = { totalCount };
      expect(await perform('photos.read', { countOnly: true, kind: 'photo' })).toEqual({
        status: 'completed',
        records: [],
        totalCount
      });
      expect(started().input).toMatchObject({ countOnly: true, kind: 'photo' });
    }
    const record = {
      ref: 'sample',
      takenAt: '2026-12-16T10:00:00Z',
      width: 400,
      height: 300,
      favorite: false,
      screenshot: false,
      kind: 'photo'
    };
    for (const page of [
      {},
      { totalCount: -1 },
      { totalCount: 1.5 },
      { totalCount: 2, cursor: '1' },
      { totalCount: 2, records: [record] }
    ]) {
      photoPage = page;
      expect(await perform('photos.read', { countOnly: true })).toEqual({
        status: 'failed',
        code: 'device_operation_failed'
      });
    }
    photoPage = { totalCount: 2, records: [record], cursor: '1' };
    expect(await perform('photos.read', { limit: 1 })).toEqual({
      status: 'completed',
      ...photoPage
    });
    const readBackSms = () =>
      host.assertReadback(smsRun, 'device.sms.read', async () => ({ days: 30, serviceOnly: true }));
    await expect(readBackSms()).resolves.toBeUndefined();
    const nativeCalls = calls.length;
    expect(await perform('scope.write', { domain: 'sms', scope: { days: 7 } })).toEqual({
      status: 'completed',
      data: { scope: { days: 7 } }
    });
    expect(await perform('scope.read', { domain: 'sms' })).toMatchObject({
      data: { scope: { days: 7 } }
    });
    // The host keeps the scope itself: setting it never reaches the native side as a job.
    expect(calls.slice(nativeCalls).some((call) => call.operation !== 'describe')).toBe(false);
    await expect(readBackSms()).rejects.toThrow('device_scope_changed');
    const recent = new Date(now - 86400000).toISOString();
    for (const [input, startMs] of [
      [{ startAt: '2020-01-01T00:00:00Z' }, now - 7 * 86400000],
      [{ startAt: recent }, Date.parse(recent)]
    ] as const) {
      await readSms.run(input, smsRun, undefined, { callId: 'call-sms' });
      expect(started().input).toMatchObject({ startMs });
      expect(started().input).not.toHaveProperty('serviceOnly');
    }
    accesses.splice(-2);
    const locate = host.tools.find((item) => item.id === 'device.location.read')!;
    expect(await locate.run({}, await runOf('device.location.read'))).toMatchObject({
      data: { latitude: 31.23, longitude: 121.47, accuracyMeters: 1000 }
    });
    await perform('scope.write', { domain: 'location', scope: { approximate: false } });
    expect(await locate.run({}, await runOf('device.location.read'))).toMatchObject({
      data: { latitude: 31.230416, accuracyMeters: 12 }
    });
    accesses.splice(-2);
    const setAlarm = host.tools.find((item) => item.id === 'device.alarm.set')!;
    const alarmInput = { at: '2026-12-16T07:00:00+08:00', label: 'Wake up' };
    expect(await setAlarm.run(alarmInput, await runOf('device.alarm.set'))).toEqual({
      status: 'completed',
      ref: 'c1f6a0f4-6c62-4a0b-9d0e-0d6f6f0a3b11'
    });
    expect(started().input).toMatchObject({ atMs: Date.parse(alarmInput.at) });
    expect(started()).not.toHaveProperty('approved');
    // Only an operation fully described by the person's approval can skip device confirmation.
    approved = true;
    await setAlarm.run(alarmInput, await runOf('device.alarm.set'));
    expect(started()).toMatchObject({ action: 'alarm.set', approved: true });
    const cancelAlarm = host.tools.find((item) => item.id === 'device.alarm.cancel')!;
    await cancelAlarm.run(
      { ref: 'c1f6a0f4-6c62-4a0b-9d0e-0d6f6f0a3b11' },
      await runOf('device.alarm.cancel'),
      undefined,
      { callId: newEntityId() }
    );
    expect(started().action).toBe('alarm.cancel');
    expect(started()).not.toHaveProperty('approved');
    await readSms.run({}, smsRun, undefined, { callId: 'call-sms' });
    expect(started()).not.toHaveProperty('approved');
    accesses.splice(-1);
    approved = false;
    // No application's notifications are readable until the person adds that application.
    const readNotices = host.tools.find((item) => item.id === 'device.systemNotifications.read')!;
    const noticeRun = await runOf('device.systemNotifications.read');
    const outside = { status: 'failed', code: 'outside_scope' };
    expect(await readNotices.run({}, noticeRun)).toEqual(outside);
    await perform('scope.write', { domain: 'notifications', scope: { apps: ['com.bank'] } });
    expect(await readNotices.run({ app: 'com.chat' }, noticeRun)).toEqual(outside);
    expect(await readNotices.run({}, noticeRun)).toMatchObject({
      status: 'completed',
      sensitivity: 'L2',
      trust: 'external'
    });
    expect(started().input).toMatchObject({ apps: ['com.bank'] });
    // A model the person has not named never receives personal data; other data still flows.
    await perform('scope.write', { domain: 'recipients', scope: { models: ['local-model'] } });
    await expect(readBackSms()).rejects.toThrow('model_not_allowed');
    expect(await readSms.run({}, smsRun)).toEqual({ status: 'failed', code: 'model_not_allowed' });
    const named = {
      ...smsRun,
      binding: { ...smsRun.binding, model: { identifier: 'local-model' } }
    };
    expect(await readSms.run({}, named as never)).toMatchObject({ status: 'completed' });
    expect(await readStatus.run({}, statusRun)).toMatchObject({
      status: 'completed',
      sensitivity: 'L1',
      trust: 'owner'
    });
    await perform('scope.write', { domain: 'recipients', scope: {} });
    accesses.splice(-3);
    // A subscribed source is collected in the background, masked like a read, and handed over once.
    const pulls = () =>
      calls.filter((call) => call.input.action === 'signals.pull').map((call) => call.input.input);
    await perform('scope.write', { domain: 'sms', scope: { days: 30, subscribed: true } });
    await vi.waitFor(() => expect(pulls().at(-1)).toEqual({ sms: { sinceMs: now + 1 } }));
    const second = Math.floor((now + 2000) / 1000) * 1000;
    now += 5000;
    arriving = [
      {
        ref: 'sms:3',
        number: '10690000',
        at: new Date(second).toISOString(),
        body: '验证码 771204，请勿泄露。',
        read: false,
        direction: 'received'
      }
    ];
    await call('device.describe');
    await vi.waitFor(() => expect(arrived).toBe(1));
    // A record's time has no milliseconds, so the next collection starts after its whole second.
    arriving = [];
    await call('device.describe');
    await vi.waitFor(() => expect(pulls().at(-1)).toEqual({ sms: { sinceMs: second + 1000 } }));
    const readSignals = host.tools.find((item) => item.id === 'device.signals.read')!;
    const signalRun = await runOf('device.signals.read');
    expect(await readSignals.run({}, signalRun)).toMatchObject({
      status: 'completed',
      records: [{ source: 'sms', record: { body: '验证码 ••••，请勿泄露。', redacted: true } }],
      trust: 'external'
    });
    expect(await readSignals.run({}, signalRun)).toMatchObject({ records: [] });
    accesses.splice(-2);
    // The person sees what was read and when, never the content.
    const log = await perform('accesses.read', { actions: ['sms.read', 'signals.read'] });
    if (!Array.isArray(log.records)) throw new Error('Expected access records');
    expect(
      log.records.map((item: { action: string; count: number }) => [item.action, item.count])
    ).toEqual([
      ['signals.read', 0],
      ['signals.read', 1],
      ['sms.read', 2],
      ['sms.read', 2],
      ['sms.read', 2],
      ['sms.read', 2],
      ['sms.read', 2]
    ]);
    expect(JSON.stringify(log)).not.toContain('验证码');
    // Only the person starts these, from the app's own pages.
    for (const id of [
      'device.access.request',
      'device.accesses.read',
      'device.apps.read',
      'device.code.copy',
      'device.share.receive',
      'device.scope.write'
    ])
      expect(host.tools.some((item) => item.id === id)).toBe(false);
    // One record for each completed read, holding its scope and count and none of the content.
    // A write is not a read and leaves none.
    expect(accesses).toEqual([
      {
        runId: reading.id,
        domain: 'calendar',
        action: 'calendar.read',
        scope: calendarInput,
        count: 1,
        truncated: true,
        sensitivity: 'L2',
        callId: 'call-1'
      },
      {
        runId: statusRun.id,
        domain: 'device-actions',
        action: 'status.read',
        scope: {},
        count: 1,
        sensitivity: 'L1',
        callId: 'call-3'
      },
      {
        runId: smsRun.id,
        domain: 'sms',
        action: 'sms.read',
        scope: { days: 30, serviceOnly: true },
        count: 2,
        sensitivity: 'L2',
        callId: 'call-sms'
      }
    ]);
    const page = async (run: typeof reading, input: Record<string, unknown>) => {
      const result = await readCalendar.run(input, run, undefined, { callId: newEntityId() });
      expect(result).toMatchObject({ status: 'completed', cursor: '1' });
      return started();
    };
    const paging = await runOf(calendarTool.capability);
    const next = { ...calendarInput, cursor: '1', limit: 3 };
    approved = true;
    const first = await page(paging, calendarInput);
    expect(first).toMatchObject({ action: 'calendar.read', approved: true });
    expect(first).not.toHaveProperty('continuation');
    approved = false;
    await perform('calendar.read', next);
    expect(started()).not.toHaveProperty('continuation');
    expect(started()).not.toHaveProperty('approved');
    expect(
      await call('device.start', { action: 'calendar.read', input: next, continuation: true })
    ).toMatchObject({ ok: false });
    const continued = await page(paging, next);
    expect(continued).toMatchObject({ continuation: true, input: { cursor: '1', limit: 3 } });
    expect(continued).not.toHaveProperty('approved');
    // The facility returned the same cursor again. Replaying it must require confirmation.
    expect(await page(paging, next)).not.toHaveProperty('continuation');
    await page(paging, calendarInput);
    expect(await page(paging, { ...next, cursor: '2' })).not.toHaveProperty('continuation');
    await page(paging, calendarInput);
    now += 5 * 60 * 1000 + 1;
    expect(await page(paging, next)).not.toHaveProperty('continuation');
    await page(paging, calendarInput);
    const otherModel = { ...paging, binding: { ...paging.binding, model: named.binding.model } };
    expect(await page(otherModel as never, next)).not.toHaveProperty('continuation');
    await page(paging, calendarInput);
    expect(await page(await runOf(calendarTool.capability), next)).not.toHaveProperty(
      'continuation'
    );
    expect(await page(paging, next)).toMatchObject({ continuation: true });
    await page(paging, calendarInput);
    expect(await page(paging, { ...next, endAt: '2026-10-29T09:00:00+08:00' })).not.toHaveProperty(
      'continuation'
    );
    await page(paging, calendarInput);
    await perform('scope.write', { domain: 'calendar', scope: { calendars: ['Work'] } });
    const changed = await page(paging, next);
    expect(changed.input).toMatchObject({ calendars: ['Work'] });
    expect(changed).not.toHaveProperty('continuation');
    await plugins.components.revalidate(principal, { ...tool, component: component! });
    await expect(
      plugins.components.resolve(
        { ...principal, subject: { kind: 'user', id: newEntityId() } },
        tool
      )
    ).rejects.toThrow('plugin_owner_changed');
    const stopped = await plugins.service.disable(
      pluginActor,
      photo.installation.id,
      photo.installation.controlVersion
    );
    const polls = calls.filter((call) => call.operation === 'poll').length;
    expect(await call('device.poll', { id: pending.id })).toMatchObject({ ok: false });
    expect(calls.filter((call) => call.operation === 'poll')).toHaveLength(polls);
    expect(await call('device.start', { action: 'media.pick', input: {} })).toMatchObject({
      ok: false
    });
    await plugins.service.enable(pluginActor, photo.installation.id, stopped.controlVersion);
    await expect(
      plugins.components.revalidate(principal, { ...tool, component: component! })
    ).rejects.toThrow('plugin_component_changed');
    await expect(admit('media.pick', component!)).rejects.toThrow('device_plugin_changed');
    const reenabled = await plugins.components.resolve(principal, tool);
    expect(reenabled).not.toEqual(component);
    await expect(
      commit([{ ...tool, component: reenabled! }, ...photoTools.slice(1)])
    ).rejects.toThrow('plugin_component_changed');
    expect(await call('device.poll', { id: pending.id })).toMatchObject({ ok: false });
    expect(await call('device.start', { action: 'media.pick', input: {} })).toHaveProperty('id');
    current = null;
    expect(
      await call('device.start', { action: 'share.text', input: { text: 'hello' } })
    ).toMatchObject({ ok: false });
  } finally {
    host.close();
    await composition.dispose();
    await artifacts.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
