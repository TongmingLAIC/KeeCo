import { Context } from '@keeco/cordis';
import { sha256BytesHex } from '@keeco/contracts/sha256';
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
  mobileAccessRecord,
  mobileAccess,
  mobileDeviceActions,
  mobileDeviceFileChunk,
  mobileDeviceImagePreview,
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
import { mobileOriginalAccess } from '../apps/mobile/host/mobile-originals.js';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';
import type { TrustedDeviceFacility } from '../apps/mobile/src/trusted-device.js';
import { nativeBytes } from './helpers/mobile-artifact-native.js';

it('binds stable file and share actions to one native provider only on an identified OS', () => {
  const files = [
    'file.pick',
    'file.export',
    'files.export',
    'folder.grant',
    'folders.read',
    'folder.list',
    'folder.fetch',
    'folder.revoke'
  ] as const;
  const share = ['file.share', 'share.text', 'share.receive'] as const;
  for (const platform of ['ios', 'android'] as const) {
    const actions = readDeviceOperations(platform);
    for (const action of files) expect(actions.get(action)?.domain).toBe(platform + '-files');
    for (const action of share) expect(actions.get(action)?.domain).toBe(platform + '-share');
  }
  const unknown = readDeviceOperations(undefined);
  for (const action of [...files, ...share]) expect(unknown.has(action)).toBe(false);
  expect(unknown.size).toBe(0);
  for (const os of ['ios', 'android'] as const) {
    const declared = readDeviceOperations(os);
    expect(declared.get('access.request')?.requestable).toContain('camera');
    expect(declared.get('access.request')?.requestable).not.toContain(
      os === 'ios' ? 'sms' : 'reminders'
    );
    for (const [action, key] of [
      ['contact.pick', 'contacts'],
      ['media.pick', 'photos'],
      ['phone.dial', 'dial'],
      ['clipboard.write', 'clipboard'],
      ['nfc.read', 'nfc-reader'],
      ['wifi.read', 'wifi-info'],
      ['browser.open', 'browser'],
      ['mail.compose', 'mail'],
      ['accesses.read', 'device-actions']
    ] as const)
      expect(declared.get(action)?.domain).toBe(os + '-' + key);
  }
  const ios = readDeviceOperations('ios');
  const android = readDeviceOperations('android');
  for (const action of [
    'camera.capture',
    'audio.record',
    'speech.recognize',
    'notifications.read'
  ] as const) {
    expect(ios.get(action)?.domain).toMatch(/^ios-/);
    expect(android.get(action)?.domain).toMatch(/^android-/);
    expect(unknown.has(action)).toBe(false);
  }
  for (const action of ['provider.publish', 'provider.remove', 'provider.list'] as const) {
    expect(ios.get(action)?.domain).toBe('ios-provider');
    expect(android.get(action)?.domain).toBe('android-provider');
    expect(unknown.has(action)).toBe(false);
  }
  for (const action of [
    'downloads.save',
    'downloads.open',
    'downloads.start',
    'downloads.list',
    'downloads.cancel',
    'print.jobs',
    'print.cancel',
    'clock.alarm',
    'usb.read',
    'usb.pick',
    'media.control'
  ] as const) {
    expect(ios.has(action)).toBe(false);
    expect(android.get(action)?.domain).toMatch(/^android-/);
  }
  for (const action of [
    'appAlarm.cancel',
    'appAlarms.read',
    'shortcut.run',
    'focus.read'
  ] as const) {
    expect(ios.get(action)?.domain).toMatch(/^ios-/);
    expect(android.has(action)).toBe(false);
  }
});

it('rejects arbitrary URLs, telephony control codes and unbounded device requests', () => {
  const start = (action: string, input: unknown) =>
    mobileDevicePayloads['device.start'].safeParse({ action, input }).success;
  const primary = newEntityId();
  const secondary = newEntityId();
  for (const ids of [
    [],
    [primary.toUpperCase()],
    [secondary, secondary],
    Array.from({ length: 8 }, () => newEntityId())
  ])
    for (const action of ['file.share', 'files.export'])
      expect(start(action, { attachmentId: primary, additionalAttachmentIds: ids })).toBe(false);
  expect(start('files.export', { attachmentId: primary })).toBe(false);
  expect(
    start('files.export', {
      attachmentId: primary,
      additionalAttachmentIds: [secondary],
      target: '/path'
    })
  ).toBe(false);
  const batch = { attachmentId: primary, additionalAttachmentIds: [secondary] };
  expect(start('files.export', batch)).toBe(true);
  expect(start('files.export', { ...batch, expiresAt: Date.now() + 10000 })).toBe(false);
  expect(start('file.share', { attachmentId: primary, additionalAttachmentIds: [secondary] })).toBe(
    true
  );
  expect(
    start('file.export', { attachmentId: primary, additionalAttachmentIds: [secondary] })
  ).toBe(false);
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
  const day = {
    title: '休假',
    allDay: true,
    startAt: '2026-12-16T00:00:00+14:00',
    endAt: '2026-12-17T00:00:00+14:00'
  };
  expect(start('event.create', day)).toBe(true);
  expect(start('event.create', { ...day, endAt: '2026-12-16T00:00:00Z' })).toBe(false);
  expect(start('event.create', { ...day, endAt: '2026-12-17T00:00:00.100+14:00' })).toBe(false);
  expect(start('event.create', { ...day, endAt: '2026-12-17T11:00:00+14:00' })).toBe(false);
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
  expect(start('folder.list', { ref: 'f1', preview: true })).toBe(false);
  expect(start('file.pick', { importCopy: true })).toBe(false);
  expect(
    mobileDevicePayloads['device.start'].safeParse({
      action: 'media.pick',
      input: {},
      importCopy: true
    }).success
  ).toBe(false);
  for (const path of ['../other', 'a/../../b', '/etc', 'a//b', 'a\\b', './a'])
    expect(start('folder.fetch', { ref: 'f1', path })).toBe(false);
  for (const [action, input] of [
    ['folder.grant', {}],
    ['folders.read', {}],
    ['folder.list', { ref: 'f1' }],
    ['folder.fetch', { ref: 'f1', path: 'a.txt' }],
    ['folder.revoke', { ref: 'f1' }]
  ] as const) {
    expect(start(action, input)).toBe(true);
    expect(start(action, { ...input, accountScope: primary })).toBe(false);
    expect(
      mobileDevicePayloads['device.start'].safeParse({ action, input, accountScope: primary })
        .success
    ).toBe(false);
  }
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
  for (const [permission, from, valid] of [
    ['calendar', 'read', true],
    ['contacts', 'write', true],
    ['location', 'approximate', true],
    ['calendar', 'approximate', false],
    ['location', 'read', false],
    ['photos', 'add', false],
    ['camera', 'read', false]
  ] as const) {
    expect(start('access.expand', { permission, from })).toBe(valid);
    expect(
      mobileAccess.safeParse({
        access: [{ permission, state: 'limited', limitedTo: from, canExpand: true }]
      }).success
    ).toBe(valid);
  }
  expect(start('access.expand', { permission: 'calendar' })).toBe(false);
  expect(start('access.expand', { permission: 'contacts', from: 'read', approved: true })).toBe(
    false
  );
  expect(start('access.minimum', { permission: 'calendar' })).toBe(true);
  expect(start('access.minimum', { permission: 'camera' })).toBe(false);
  expect(start('access.minimum', { permission: 'calendar', write: true })).toBe(false);
  for (const [permission, limitedTo, valid] of [
    ['calendar', 'add', true],
    ['photos', 'add', true],
    ['contacts', 'add', false],
    ['location', 'approximate', true],
    ['calendar', 'approximate', false],
    ['photos', 'images', true],
    ['photos', 'videos', true],
    ['calendar', 'read', true],
    ['contacts', 'write', true],
    ['photos', 'write', false],
    ['photos', 'read', false]
  ] as const) {
    const row = { permission, state: 'limited', limitedTo };
    expect(mobileAccess.safeParse({ access: [row] }).success).toBe(valid);
    for (const extra of [{ canSelect: true }, { state: 'granted' }, { canRequestMinimum: true }]) {
      expect(mobileAccess.safeParse({ access: [{ ...row, ...extra }] }).success).toBe(false);
    }
  }
  for (const [permission, state, valid] of [
    ['calendar', 'not-determined', true],
    ['calendar', 'limited', false],
    ['camera', 'not-determined', false]
  ] as const)
    expect(
      mobileAccess.safeParse({ access: [{ permission, state, canRequestMinimum: true }] }).success
    ).toBe(valid);
  expect(start('access.select', { permission: 'photos' })).toBe(true);
  expect(start('access.select', { permission: 'calendar' })).toBe(false);
  expect(start('access.select', { permission: 'photos', ref: 'private' })).toBe(false);
  for (const [permission, state, valid] of [
    ['photos', 'limited', true],
    ['contacts', 'limited', true],
    ['photos', 'granted', false],
    ['contacts', 'denied', false],
    ['location', 'limited', false]
  ] as const)
    expect(
      mobileAccess.safeParse({ access: [{ permission, state, canSelect: true }] }).success
    ).toBe(valid);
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
  expect(start('photo.fetch', { ref: 'opaque', preview: true })).toBe(false);
  const file = { mode: 'replace', text: 'abc', expectedDigest: '0'.repeat(64) };
  const targetFile = { action: 'folder.fetch', input: { ref: 'opaque', path: 'notes.txt' } };
  expect(start(targetFile.action, { ...targetFile.input, file })).toBe(false);
  for (const request of [
    { ...targetFile, file, preview: true },
    { action: 'photo.fetch', input: { ref: 'opaque' }, file },
    { ...targetFile, file: { ...file, expectedDigest: '' } },
    { ...targetFile, file: { ...file, text: '字'.repeat(22000) } }
  ])
    expect(mobileDevicePayloads['device.start'].safeParse(request).success).toBe(false);
  expect(
    mobileDevicePayloads['device.start'].safeParse({
      action: 'media.pick',
      input: {},
      preview: true
    }).success
  ).toBe(false);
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
  expect(start('alarm.set', { at: '2026-12-16T07:00:00+08:00', label: 'Wake up' })).toBe(false);
  expect(start('clock.alarm', { hour: 7, minute: 0, label: 'Wake up' })).toBe(true);
  const edit = {
    ref: 'opaque',
    startAt: '2026-12-16T07:00:00+08:00',
    endAt: '2026-12-16T08:00:00+08:00'
  };
  expect(start('event.update', edit)).toBe(true);
  expect(start('event.update', { ...edit, endAt: edit.startAt })).toBe(false);
  expect(start('event.update', { ref: 'opaque', startAt: edit.startAt })).toBe(false);
  expect(start('event.update', { ref: 'opaque' })).toBe(false);
  expect(start('contact.update', { ref: 'opaque' })).toBe(false);
  expect(start('contact.update', { ref: 'opaque', addEmailAddress: 'a@example.com' })).toBe(true);
  expect(start('contact.update', { ref: 'opaque', addPhoneNumber: 'tel:*123#' })).toBe(false);
  expect(start('alarm.set', { at: '07:00', label: 'Wake up' })).toBe(false);
  expect(start('alarm.cancel', { ref: 'not-a-uuid' })).toBe(false);
  for (const [action, input] of [
    ['clock.alarm', { hour: 24, minute: 0, label: 'later' }],
    ['appTimer.start', { seconds: 0, label: 'now' }],
    ['app.open', { packageName: 'intent://example' }],
    ['media.control', { packageName: 'com.example.player', command: 'arbitrary' }],
    ['screen.record', { seconds: 61 }],
    ['audio.record', { seconds: 1.5 }],
    ['shortcut.run', { name: 'run\nother' }],
    ['speech.speak', { text: ' '.repeat(3) }],
    ['camera.capture', { kind: 'photo', path: '/private' }],
    ['provider.publish', { attachmentId: newEntityId(), publicationRef: newEntityId() }],
    ['notifications.read', { accountScope: newEntityId() }]
  ] as const)
    expect(start(action, input)).toBe(false);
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
  const source = { url: 'https://files.example.org/handout.pdf', name: '讲义.pdf' };
  expect(start('downloads.start', source)).toBe(true);
  for (const url of [
    'file:///etc/hosts',
    'http://files.example.org/data',
    'https://name@files.example.org/data',
    'https://files.example.org:9000/file',
    'https://files.example.org/?key=private',
    'https://files.example.org/file#secret',
    'https://127.0.0.1/x',
    'https://localhost/x',
    'https://host.local/x',
    'https://[::1]/x',
    'https://a..b.com/'
  ])
    expect(start('downloads.start', { ...source, url }), url).toBe(false);
  for (const name of ['../x', 'a/b', 'a\\b', '.hidden', 'file\u202e.pdf', ' foo', 'foo. '])
    expect(start('downloads.start', { ...source, name }), name).toBe(false);
  expect(start('downloads.start', { ...source, accountScope: newEntityId() })).toBe(false);
  for (const action of ['print.cancel', 'downloads.cancel']) {
    expect(start(action, { ref: '12' })).toBe(false);
    expect(start(action, { ref: newEntityId() })).toBe(true);
  }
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
  let media = Buffer.alloc(90000, 42);
  const calls: { operation: string; input: Record<string, unknown> }[] = [];
  let nativeSequence = 0;
  const nativeActions = new Map<number, string>();
  const replies = new Map<string, unknown>();
  let exportStatus = 'pending';
  let tagRelease = 'nfc_session_expired';
  let photoPage: Record<string, unknown> = {};
  let invalidCalendar = false;
  let arriving: unknown[] = [];
  let holdSignals = false;
  let communicationsPaused = false;
  let claimExpired = false;
  const facility: TrustedDeviceFacility = {
    call(operation, raw) {
      const input = JSON.parse(raw);
      calls.push({ operation, input });
      let value: unknown = null;
      if (operation === 'describe')
        value = {
          actions: [...Object.keys(mobileDeviceActions), 'signals.pull'],
          signalsClear: true,
          shared: true,
          shareSession: true,
          systemSearchSession: true,
          handoffStops: true,
          foldersSession: true,
          directFiles: true,
          linkOriginals: true,
          jobsSession: true,
          assistantSession: true,
          screeningSession: true,
          installerSession: true,
          dialerSession: true,
          devicePolicySession: true,
          nfcTagSession: true,
          wifiNetworkSession: true,
          wifiSetupSession: true,
          bleSession: true,
          magnifierSession: true,
          phoneAppSession: true,
          messageAppSession: true,
          carrierSession: true,
          ...(communicationsPaused ? { communicationSignalsPaused: true } : {}),
          assistantPending: true,
          multiMail: true,
          multiPrint: true,
          multiShare: true,
          photoBreakdown: true
        };
      if (operation === 'original.retain') value = input.index === 0;
      if (operation === 'original.open') {
        value = ++nativeSequence;
        nativeActions.set(nativeSequence, 'original.open');
      }
      if (operation === 'start') {
        value = ++nativeSequence;
        nativeActions.set(nativeSequence, input.action);
      }
      if (operation === 'release') {
        const action = nativeActions.get(input.id);
        if (
          [
            'photo.save',
            'event.update',
            'event.delete',
            'home.set',
            'settings.set',
            'reminder.create',
            'reminder.location',
            'reminder.complete',
            'notification.schedule'
          ].includes(String(action))
        )
          value = 'write_unverified';
        if (action === 'assistant.take') value = claimExpired ? 'failed' : 'completed';
        if (action === 'file.export' || action === 'files.export') value = exportStatus;
        if (action === 'clock.alarm' || action === 'timer.start') value = 'completed';
        if (action === 'share.text') value = 'opened';
        if (action === 'file.pick' || action === 'media.control') value = 'completed';
        if (action === 'nfcTag.write') value = tagRelease;
        if (action === 'music.control') value = 'opened';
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
      if (operation === 'poll' && replies.has(nativeActions.get(input.id)!))
        value = replies.get(nativeActions.get(input.id)!);
      if (operation === 'poll' && nativeActions.get(input.id) === 'mail.compose')
        value = { status: 'completed', code: 'draft_saved' };
      if (
        operation === 'poll' &&
        nativeActions.get(input.id) === 'share.text' &&
        !replies.has('share.text')
      )
        value = { status: 'opened' };
      if (
        operation === 'poll' &&
        nativeActions.get(input.id) === 'share.receive' &&
        !replies.has('share.receive')
      )
        value = { status: 'failed', code: 'share_unavailable' };
      if (operation === 'poll' && nativeActions.get(input.id) === 'folder.list')
        value = {
          status: 'completed',
          records: [{ name: 'private.txt', path: 'private.txt', kind: 'file' }]
        };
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
        value = holdSignals
          ? { status: 'pending' }
          : { status: 'completed', data: { sms: arriving, calls: [], notifications: [] } };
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
      if (operation === 'poll' && nativeActions.get(input.id) === 'clock.alarm')
        value = { status: 'completed', ref: 'c1f6a0f4-6c62-4a0b-9d0e-0d6f6f0a3b11' };
      if (operation === 'read')
        value = media.subarray(input.offset, input.offset + 65536).toString('base64');
      return JSON.stringify({ value });
    }
  };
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
  const declared = readDeviceOperations('android');
  const revoke = vi.fn(() => host.bindProviderSession());
  const admit = await registerDeviceBundles(
    plugins,
    facility,
    () => true,
    declared,
    revoke,
    () => host.revokeDownloads(),
    (kind, active) => host.setPersonalSession(kind, active),
    () => host.revokeFolders(),
    (source) => host.revokeSignals(source),
    (domain, active) => host.setHandoffSession(domain, active)
  );
  const accesses: unknown[] = [];
  const native = nativeBytes();
  const artifacts = await openTrustedAttachments(
    db,
    native.facility,
    async () => current,
    undefined,
    undefined,
    mobileOriginalAccess(
      facility,
      async () => current,
      admit,
      () => () => current === account
    )
  );
  const operations: unknown[] = [];
  await applyDeviceDataSchema(db, {
    scopes: deviceScopesTable,
    signals: deviceSignalsTable,
    cursors: deviceSignalCursorsTable,
    accesses: deviceAccessLogTable
  });
  let arrived = 0;
  let approved = false;
  const authorize = vi.fn(async () => approved);
  const iosComposition = openComposition(new Context(), mobileProfile);
  const iosRegistry = await openTrustedPluginRegistry({
    platform: 'ios',
    driver: db,
    runs,
    permissions: new CapabilityPermissions(await SqliteCapabilityPermissionStorage.open(db, runs)),
    resolve: resolveOwner,
    composition: iosComposition
  });
  const iosDeclared = readDeviceOperations('ios');
  const iosAdmit = await registerDeviceBundles(
    iosRegistry,
    facility,
    () => true,
    iosDeclared,
    undefined,
    undefined,
    (kind, active) => iosHost.setPersonalSession(kind, active),
    () => iosHost.revokeFolders(),
    undefined,
    (domain, active) => iosHost.setHandoffSession(domain, active)
  );
  const iosHost = openTrustedDevice(
    facility,
    artifacts,
    async () => current,
    () => now,
    authorize,
    iosAdmit,
    iosDeclared,
    async (run, access) => {
      accesses.push({ runId: run.id, ...access });
    },
    {
      scopes: new DeviceScopeStore(sqliteEngine(db)),
      signals: new DeviceSignalStore(sqliteEngine(db)),
      accesses: new DeviceAccessLog(sqliteEngine(db)),
      platform: 'ios',
      uiAvailability: iosRegistry.uiAvailability,
      async recordOperation() {},
      async arrived() {}
    }
  );
  const iosCall = async (name: string, input: unknown = {}) =>
    (await iosHost.entries.get(name)!(input)) as Record<string, unknown>;
  const host = openTrustedDevice(
    facility,
    artifacts,
    async () => current,
    () => now,
    authorize,
    admit,
    declared,
    async (run, access) => {
      accesses.push({ runId: run.id, ...access });
    },
    {
      scopes: new DeviceScopeStore(sqliteEngine(db)),
      signals: new DeviceSignalStore(sqliteEngine(db)),
      accesses: new DeviceAccessLog(sqliteEngine(db)),
      platform: 'android',
      uiAvailability: plugins.uiAvailability,
      async recordOperation(runId, operation) {
        operations.push({ runId, ...operation });
      },
      async arrived(_owner, count) {
        arrived += count;
      }
    }
  );
  const call = async (name: string, input: unknown = {}) =>
    (await host.entries.get(name)!(input)) as Record<string, unknown>;
  try {
    const iosSettings = iosHost.tools.find((item) => item.id === 'device.settings.set')!;
    expect(iosSettings.schema.safeParse({ key: 'display.brightness', value: 45 }).success).toBe(
      true
    );
    expect(iosSettings.schema.safeParse({ key: 'network.wifi', value: true }).success).toBe(false);
    expect(iosSettings.description).not.toContain('settings.open');
    expect(
      await iosCall('device.start', {
        action: 'settings.set',
        input: { key: 'sound.ringer-mode', value: 'silent' }
      })
    ).toMatchObject({ ok: false });
    expect(iosHost.tools.some((item) => item.id === 'device.settings.open')).toBe(false);
    const unidentified = openTrustedDevice(
      facility,
      artifacts,
      async () => current,
      () => now,
      undefined,
      undefined,
      readDeviceOperations(undefined)
    );
    try {
      const description = await unidentified.entries.get('device.describe')!({});
      expect(description).toMatchObject({
        shared: false,
        actions: []
      });
      expect(description).toHaveProperty('actions', expect.not.arrayContaining(['share.receive']));
    } finally {
      unidentified.close();
    }
    const folderActions = [
      'folder.grant',
      'folders.read',
      'folder.list',
      'folder.fetch',
      'folder.revoke'
    ];
    const legacy = openTrustedDevice(
      {
        call(operation, payload) {
          const reply = facility.call(operation, payload);
          if (operation !== 'describe') return reply;
          const parsed = JSON.parse(reply);
          delete parsed.value.foldersSession;
          return JSON.stringify(parsed);
        }
      },
      artifacts,
      async () => current,
      () => now,
      undefined,
      admit,
      declared
    );
    try {
      const description = await legacy.entries.get('device.describe')!({});
      expect(description).toHaveProperty('actions', expect.arrayContaining(['file.pick']));
      for (const action of folderActions) {
        expect(legacy.tools.some((item) => item.id === 'device.' + action)).toBe(false);
        expect(description).toHaveProperty('actions', expect.not.arrayContaining([action]));
      }
    } finally {
      legacy.close();
    }
    const listPackages = plugins.entries.get('plugin.packages.list')!;
    expect(await listPackages({ inventory: 'cordis' })).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ entryId: 'keeco-system-android-photos' })
      ])
    });
    expect(await listPackages(null)).toMatchObject({
      packages: expect.arrayContaining([
        expect.objectContaining({
          packageKey: '@keeco/plugins/android-photos',
          hostKey: 'android-photos'
        }),
        expect.objectContaining({
          packageKey: '@keeco/plugins/android-contacts',
          hostKey: 'android-contacts'
        })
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
    const photoHistory = await call('device.start', {
      action: 'accesses.read',
      input: { actions: ['photo.save'] }
    });
    const photoReceipts = mobileAccessRecord
      .array()
      .parse((await call('device.poll', { id: photoHistory.id })).records);
    expect(photoReceipts.find((entry) => entry.receipt?.requestId === saved.id)).toMatchObject({
      action: 'photo.save',
      receipt: {
        component: { packageKey: '@keeco/plugins/android-photos' },
        status: 'failed',
        failureCode: 'write_unverified'
      }
    });
    await call('device.cancel', { id: photoHistory.id });
    for (const [action, input] of [
      ['event.update', { ref: 'event-ref', title: 'private title' }],
      ['event.delete', { ref: 'event-ref' }],
      ['home.set', { ref: 'light-ref', on: true, brightness: 40 }],
      ['settings.set', { key: 'display.brightness', value: 40 }],
      ['reminder.create', { title: 'private title' }],
      [
        'reminder.location',
        { title: 'private title', place: 'Park', latitude: 31, longitude: 121, proximity: 'enter' }
      ],
      ['reminder.complete', { ref: 'reminder-ref' }],
      ['notification.schedule', { title: 'private title', at: new Date(now + 60000).toISOString() }]
    ] as const) {
      const job = await iosCall('device.start', { action, input });
      expect(job.id).toBeTypeOf('string');
      await iosCall('device.cancel', { id: job.id });
      const accessJob = await iosCall('device.start', {
        action: 'accesses.read',
        input: { actions: [action] }
      });
      const history = await iosCall('device.poll', { id: accessJob.id });
      await iosCall('device.cancel', { id: accessJob.id });
      expect(history.records).toContainEqual(
        expect.objectContaining({
          action,
          receipt: expect.objectContaining({
            requestId: job.id,
            status: 'failed',
            failureCode: 'write_unverified'
          })
        })
      );
      expect(JSON.stringify(history.records)).not.toMatch(/event-ref|reminder-ref|private title/);
    }
    const exported = await call('device.start', {
      action: 'file.export',
      input: { attachmentId: result.attachmentId }
    });
    expect(exported.id).toBeTypeOf('string');
    expect(calls.filter((call) => call.operation === 'present')).toHaveLength(2);
    await call('device.cancel', { id: exported.id });
    expect(
      await iosCall('device.start', {
        action: 'wallet.add',
        input: { attachmentId: result.attachmentId }
      })
    ).toMatchObject({ ok: false });
    const invalidPDF = await call('device.start', {
      action: 'print.pdf',
      input: { attachmentId: result.attachmentId }
    });
    expect(await call('device.poll', { id: invalidPDF.id })).toEqual({
      status: 'failed',
      code: 'invalid_pdf'
    });
    await call('device.cancel', { id: invalidPDF.id });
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
    const scan = await iosCall('device.start', {
      action: 'document.scan',
      input: { format: 'text' }
    });
    expect(await iosCall('device.poll', { id: scan.id })).toEqual({
      status: 'completed',
      data: { text: 'Sample', pages: 1, truncated: false }
    });
    await iosCall('device.cancel', { id: scan.id });
    const invalidScan = await iosCall('device.start', {
      action: 'document.scan',
      input: { format: 'pdf' }
    });
    expect(await iosCall('device.poll', { id: invalidScan.id })).toMatchObject({
      status: 'failed'
    });
    await iosCall('device.cancel', { id: invalidScan.id });
    const route = await iosCall('device.start', {
      action: 'maps.route',
      input: { mode: 'walk', latitude: 1.28, longitude: 103.86 }
    });
    expect(calls.filter((call) => call.operation === 'start').at(-1)?.input.input).toMatchObject({
      approximate: true
    });
    expect(await iosCall('device.poll', { id: route.id })).toEqual({
      status: 'completed',
      data: { distanceMeters: 1331, durationSeconds: 942 }
    });
    await iosCall('device.cancel', { id: route.id });
    const weatherFailure = { status: 'failed', code: 'weather_unavailable' };
    replies.set('weather.read', weatherFailure);
    const weather = await iosCall('device.start', { action: 'weather.read', input: { days: 1 } });
    expect(await iosCall('device.poll', { id: weather.id })).toEqual(weatherFailure);
    await iosCall('device.cancel', { id: weather.id });
    replies.delete('weather.read');
    const weatherHistory = await iosCall('device.start', {
      action: 'accesses.read',
      input: { actions: ['weather.read'] }
    });
    const weatherLog = await iosCall('device.poll', { id: weatherHistory.id });
    expect(mobileAccessRecord.array().parse(weatherLog.records)).toMatchObject([
      { receipt: { status: 'failed', failureCode: 'weather_unavailable' } }
    ]);
    await iosCall('device.cancel', { id: weatherHistory.id });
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
      (row) => row.revision.packageKey === '@keeco/plugins/android-photos'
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
      'device.downloads.list',
      'device.print.jobs',
      'device.provider.list',
      'device.notifications.read',
      'device.steps.counter',
      'device.usb.read',
      'device.mediaSessions.read',
      'device.health.steps',
      'device.health.summary',
      'device.contacts.read',
      'device.calendar.read',
      'device.calendars.read',
      'device.photos.read',
      'device.albums.read',
      'device.photo.fetch',
      'device.status.read',
      'device.location.read',
      'device.usage.read',
      'device.bluetooth.read',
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
      'device.wifi.read',
      'device.access.read',
      'device.settings.read'
    ]);
    // A host that can page the calendar offers the agent that read, not the older list.
    expect(host.tools.some((item) => item.id === 'device.bluetooth.pick')).toBe(true);
    expect(host.tools.some((item) => item.id === 'device.calendar.list')).toBe(false);
    const readCalendar = host.tools.find((item) => item.id === 'device.calendar.read')!;
    const runOf = async (capability: string, registry = plugins) =>
      ({
        id: newEntityId(),
        tenantId: owner.tenantId,
        input: { principal },
        binding: {
          tools: [
            {
              capability,
              component: await registry.components.resolve(principal, { ...tool, capability })
            }
          ]
        }
      }) as never as Parameters<typeof readCalendar.run>[1];
    // A value the contract does not name never leaves the host.
    const readStatus = host.tools.find((item) => item.id === 'device.status.read')!;
    const statusRun = await runOf('device.status.read');
    expect(await readStatus.run({}, statusRun)).toMatchObject({ status: 'failed' });
    const reading = await runOf('device.calendar.read');
    const beforeConsent = nativeSequence;
    expect(await readCalendar.run(calendarInput, reading)).toEqual({
      status: 'failed',
      code: 'model_not_allowed'
    });
    expect(nativeSequence).toBe(beforeConsent);
    await new DeviceScopeStore(sqliteEngine(db)).write(
      owner.ownerId,
      'recipients',
      {},
      new Date(now)
    );
    await expect(
      readCalendar.run(calendarInput, reading, undefined, { callId: 'call-0' })
    ).resolves.toMatchObject({ status: 'failed', code: 'device_operation_failed' });
    invalidCalendar = false;
    expect(
      await readCalendar.run(calendarInput, reading, undefined, { callId: 'call-1' })
    ).toMatchObject({
      status: 'completed',
      records: [{ ref: 'event-1|1793174400000', title: 'Selected period' }],
      trust: 'external',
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
      records: [{ body: '••••', redacted: true }]
    });
    // Signals are pulled in the background at any time.
    const started = () =>
      calls
        .filter((call) => call.operation === 'start' && call.input.action !== 'signals.pull')
        .at(-1)!.input;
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
    const photoRun = await runOf('device.photos.read');
    const listPhotos = host.tools.find((item) => item.id === 'device.photos.read')!;
    const previousAccesses = accesses.length;
    expect(await listPhotos.run({ limit: 1 }, photoRun)).toMatchObject({
      status: 'completed',
      trust: 'external',
      cursor: '1'
    });
    const original = (accesses.at(-1) as { scope: Record<string, unknown> }).scope;
    const readBackPhotos = () =>
      host.assertReadback(photoRun, 'device.photos.read', async () => original);
    await expect(readBackPhotos()).resolves.toBeUndefined();
    const oldPhotos = await call('device.start', { action: 'photos.read', input: {} });
    const select = { action: 'access.select', input: { permission: 'photos' } };
    expect(
      await call('device.start', { action: select.action, input: { permission: 'contacts' } })
    ).toMatchObject({ ok: false });
    replies.set(select.action, { status: 'completed', data: { identifiers: ['private-photo'] } });
    const pendingSelection = await call('device.start', select);
    expect(started()).toEqual({ ...select, personal: true, accountScope: account.ownerId });
    expect(await call('device.start', select)).toMatchObject({ ok: false });
    expect(await call('device.start', { action: 'photos.read', input: {} })).toMatchObject({
      ok: false
    });
    expect(await call('device.poll', pendingSelection)).toEqual({ status: 'opened' });
    await call('device.cancel', pendingSelection);
    expect(await call('device.poll', oldPhotos)).toMatchObject({ ok: false });
    await expect(readBackPhotos()).rejects.toThrow('device_scope_changed');
    const selectionHistory = await perform('accesses.read', { actions: ['access.select'] });
    expect(selectionHistory.records).toMatchObject([
      {
        action: 'access.select',
        count: 0,
        scope: { permission: 'photos' },
        receipt: {
          status: 'opened',
          component: { packageKey: '@keeco/plugins/android-device-actions' }
        }
      }
    ]);
    expect(JSON.stringify(selectionHistory)).not.toContain('private-photo');
    await listPhotos.run({ limit: 1, cursor: '1' }, photoRun);
    expect(started().continuation).toBeUndefined();
    const ask = 'access.minimum';
    const grantRequest = { permission: 'calendar' };
    for (const reply of [
      { status: 'opened' },
      { status: 'completed', data: { permission: 'contacts', state: 'granted' } },
      { status: 'completed', data: { ...grantRequest, state: 'limited', limitedTo: 'write' } },
      { status: 'completed', data: { ...grantRequest, state: 'denied' } }
    ]) {
      replies.set(ask, reply);
      expect(await perform(ask, grantRequest)).toMatchObject({ status: 'failed' });
    }
    replies.set(ask, { status: 'cancelled' });
    expect(await perform(ask, grantRequest)).toEqual({ status: 'cancelled' });
    replies.set(ask, { status: 'completed', data: { ...grantRequest, state: 'granted' } });
    expect(await perform(ask, grantRequest)).toMatchObject({
      status: 'completed',
      data: { ...grantRequest, state: 'granted' }
    });
    const permissions = await perform('accesses.read', { actions: [ask] });
    expect(mobileAccessRecord.array().parse(permissions.records)[0]).toMatchObject({
      scope: { permission: 'calendar', requestedLevel: 'read', state: 'granted' },
      receipt: { status: 'completed' }
    });
    accesses.length = previousAccesses;
    const smsScope = (accesses.at(-1) as { scope: unknown }).scope;
    await expect(
      host.assertReadback(smsRun, 'device.sms.read', async () => ({ days: 30, serviceOnly: true }))
    ).rejects.toThrow('device_scope_changed');
    await expect(
      host.assertReadback(statusRun, 'device.status.read', async () => ({}))
    ).rejects.toThrow('device_scope_changed');
    const readBackSms = () => host.assertReadback(smsRun, 'device.sms.read', async () => smsScope);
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
    const stagedLocation = await call('device.start', { action: 'location.read', input: {} });
    expect(stagedLocation).toHaveProperty('id');
    await perform('scope.write', { domain: 'location', scope: { approximate: false } });
    expect(await call('device.poll', { id: stagedLocation.id })).toMatchObject({ ok: false });
    const replayLocation = await call('device.start', { action: 'location.read', input: {} });
    await perform('scope.write', { domain: 'location', scope: { approximate: true } });
    await perform('scope.write', { domain: 'location', scope: { approximate: false } });
    expect(await call('device.poll', { id: replayLocation.id })).toMatchObject({ ok: false });
    const scopeLog = await perform('accesses.read', { actions: ['scope.write'], limit: 1 });
    expect(scopeLog.records).toMatchObject([
      {
        action: 'scope.write',
        count: 0,
        scope: {
          domain: 'location',
          approximate: false,
          previous: { domain: 'location', approximate: true }
        },
        receipt: {
          platform: 'android',
          status: 'completed',
          component: { packageKey: '@keeco/plugins/android-device-actions' }
        }
      }
    ]);
    expect(await locate.run({}, await runOf('device.location.read'))).toMatchObject({
      data: { latitude: 31.230416, accuracyMeters: 12 }
    });
    accesses.splice(-2);
    const setAlarm = host.tools.find((item) => item.id === 'device.clock.alarm')!;
    const alarmInput = { hour: 7, minute: 0, label: 'Wake up' };
    expect(await setAlarm.run(alarmInput, await runOf('device.clock.alarm'))).toEqual({
      status: 'opened'
    });
    expect(started().input).toEqual(alarmInput);
    expect(started()).not.toHaveProperty('approved');
    // Only an operation fully described by the person's approval can skip device confirmation.
    approved = true;
    const eventInput = {
      title: '项目例会',
      startAt: '2026-12-16T08:00:00Z',
      endAt: '2026-12-16T09:00:00Z'
    };
    expect(
      await call('device.start', {
        action: 'event.create',
        input: { ...eventInput, chooseOnDevice: true }
      })
    ).toMatchObject({ ok: false });
    for (const [name, input] of [
      ['event.create', eventInput],
      ['reminder.create', { title: '喝水' }],
      [
        'reminder.location',
        { title: '运动', place: '公园', latitude: 31, longitude: 121, proximity: 'enter' }
      ]
    ] as const) {
      const capability = 'device.' + name;
      const create = iosHost.tools.find((entry) => entry.id === capability)!;
      replies.set(name, { status: 'completed', data: { ref: 'example-item' } });
      const binding = await runOf(capability, iosRegistry);
      await create.run(input, binding);
      expect(started()).toMatchObject({ action: name, approved: true });
      await create.run({ ...input, chooseOnDevice: true }, binding);
      expect(started()).toMatchObject({ action: name, input: { chooseOnDevice: true } });
      expect(started()).not.toHaveProperty('approved');
      replies.delete(name);
    }
    await setAlarm.run(alarmInput, await runOf('device.clock.alarm'));
    expect(started()).toMatchObject({ action: 'clock.alarm', approved: true });
    expect(operations.at(-1)).toMatchObject({
      action: 'clock.alarm',
      receipt: { status: 'opened', source: { approvedInKeeCo: true } }
    });
    for (const [action, patch] of [
      [
        'event.update',
        {
          ref: 'old-event',
          notes: 'hidden notes',
          startAt: '2030-02-20T08:30:00Z',
          endAt: '2030-02-20T09:30:00Z'
        }
      ],
      [
        'contact.update',
        { ref: 'old-contact', organization: 'hidden org', addPhoneNumber: '+15555550123' }
      ]
    ] as const) {
      const edit = host.tools.find((item) => item.id === 'device.' + action)!;
      const run = await runOf(edit.id);
      replies.set(action, { status: 'completed', ref: 'changed-reference' });
      expect(await edit.run(patch, run, undefined, { callId: 'review-one' })).toEqual({
        status: 'completed',
        ref: 'changed-reference'
      });
      expect(started()).not.toHaveProperty('approved');
      if ('startAt' in patch)
        expect(started().input).toMatchObject({
          startMs: Date.parse(patch.startAt),
          endMs: Date.parse(patch.endAt)
        });
      expect(operations.at(-1)).toMatchObject({
        action,
        receipt: { status: 'completed', source: { callId: 'review-one', approvedInKeeCo: true } }
      });
      expect(JSON.stringify(operations.at(-1))).not.toMatch(
        /hidden|555550123|old-contact|old-event|changed-reference/
      );
      replies.set(action, { status: 'failed', code: 'target_changed' });
      expect(await edit.run(patch, run, undefined, { callId: 'review-two' })).toEqual({
        status: 'failed',
        code: 'target_changed'
      });
      expect(operations.at(-1)).toMatchObject({
        action,
        receipt: { status: 'failed', failureCode: 'target_changed' }
      });
      replies.delete(action);
    }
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
    const otherScopes = new DeviceScopeStore(sqliteEngine(db));
    await otherScopes.write(owner.ownerId, 'notifications', {}, new Date(now));
    expect(await readNotices.run({}, noticeRun)).toEqual(outside);
    await perform('scope.write', { domain: 'notifications', scope: { apps: ['com.bank'] } });
    expect(await readNotices.run({ app: 'com.chat' }, noticeRun)).toEqual(outside);
    expect(await readNotices.run({}, noticeRun)).toMatchObject({
      status: 'completed',
      sensitivity: 'L2',
      trust: 'external'
    });
    expect(started().input).toMatchObject({ apps: ['com.bank'] });
    const noticeScope = (accesses.at(-1) as { scope: unknown }).scope;
    expect(noticeScope).toEqual({
      domain: 'notifications',
      selectedCount: 1,
      subscribed: false,
      scopeVersion: expect.any(String)
    });
    expect(operations.at(-1)).toMatchObject({ scope: noticeScope });
    const noticeHistory = await perform('accesses.read', { actions: ['systemNotifications.read'] });
    expect(JSON.stringify([noticeHistory, accesses, operations])).not.toMatch(
      /com\.bank|com\.chat/
    );
    const readBackNotices = () =>
      host.assertReadback(noticeRun, readNotices.id, async () => noticeScope);
    await expect(readBackNotices()).resolves.toBeUndefined();
    await otherScopes.write(owner.ownerId, 'notifications', { apps: ['com.chat'] }, new Date(now));
    await expect(readBackNotices()).rejects.toThrow('device_scope_changed');
    await otherScopes.write(owner.ownerId, 'notifications', { apps: ['com.bank'] }, new Date(now));
    await expect(readBackNotices()).rejects.toThrow('device_scope_changed');
    // A model the person has not named never receives personal data; other data still flows.
    await perform('scope.write', { domain: 'recipients', scope: { models: ['local-model'] } });
    await expect(readBackSms()).rejects.toThrow('model_not_allowed');
    expect(await readSms.run({}, smsRun)).toEqual({ status: 'failed', code: 'model_not_allowed' });
    const camera = host.tools.find((item) => item.id === 'device.camera.capture')!;
    const cameraRun = await runOf(camera.id);
    const beforeBlocked = calls.filter((c) => c.operation === 'start').length;
    expect(await camera.run({}, cameraRun)).toEqual({
      status: 'failed',
      code: 'model_not_allowed'
    });
    for (const [name, params] of [
      ['device.focus.read', {}],
      ['device.weather.read', { days: 1 }],
      ['device.settings.read', { keys: ['focus.do-not-disturb'] }]
    ] as const) {
      const tool = iosHost.tools.find((item) => item.id === name)!;
      const run = await runOf(name, iosRegistry);
      expect(await tool.run(params, run)).toEqual({ status: 'failed', code: 'model_not_allowed' });
      await expect(iosHost.assertReadback(run, name, async () => ({}))).rejects.toThrow(
        'model_not_allowed'
      );
    }
    for (const [name, params] of [
      ['device.settings.open', { key: 'network.wifi' }],
      ['device.settings.set', { key: 'focus.do-not-disturb', value: false }]
    ] as const) {
      const tool = host.tools.find((item) => item.id === name)!;
      expect(await tool.run(params, await runOf(name))).toEqual({
        status: 'failed',
        code: 'model_not_allowed'
      });
    }
    for (const name of ['device.media.pick', 'device.file.pick']) {
      const picker = host.tools.find((item) => item.id === name)!;
      expect(await picker.run({}, await runOf(name))).toEqual({
        status: 'failed',
        code: 'model_not_allowed'
      });
    }
    expect(calls.filter((c) => c.operation === 'start')).toHaveLength(beforeBlocked);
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
    expect(await call('device.describe')).toMatchObject({ signalInboxActive: false });
    expect(
      await perform('scope.write', { domain: 'sms', scope: { days: 30, subscribed: true } })
    ).toMatchObject({ status: 'failed', code: 'outside_scope' });
    await admit('signals.read');
    expect(await call('device.describe')).toMatchObject({ signalInboxActive: true });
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
    communicationsPaused = true;
    expect(await call('device.describe')).toMatchObject({ communicationSignalsPaused: true });
    await vi.waitFor(() => expect(pulls().at(-1)).toEqual({}));
    expect(
      await perform('scope.write', { domain: 'calls', scope: { days: 3, subscribed: true } })
    ).toEqual({ status: 'failed', code: 'communication_signals_paused' });
    now += 120000;
    communicationsPaused = false;
    await call('device.describe');
    await vi.waitFor(() => expect(pulls().at(-1)).toEqual({ sms: { sinceMs: now + 1 } }));
    const readSignals = host.tools.find((item) => item.id === 'device.signals.read')!;
    const signalRun = await runOf('device.signals.read');
    expect(await readSignals.run({}, signalRun)).toMatchObject({
      status: 'completed',
      records: [{ source: 'sms', record: { body: '••••', redacted: true } }],
      trust: 'external'
    });
    const originalSignals = async () => (accesses.at(-1) as { scope: unknown }).scope;
    const priorSignals = await originalSignals();
    const readBackSignals = () =>
      host.assertReadback(signalRun, 'device.signals.read', async () => priorSignals);
    await expect(readBackSignals()).resolves.toBeUndefined();
    await expect(
      host.assertReadback(signalRun, 'device.signals.read', async () => ({}))
    ).rejects.toThrow('device_scope_changed');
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
      ['sms.read', 1]
    ]);
    expect(JSON.stringify(log)).not.toContain('验证码');
    expect(log.records[1]).toMatchObject({
      action: 'signals.read',
      scope: { sources: ['sms'] },
      receipt: {
        status: 'completed',
        source: { kind: 'run', runId: signalRun.id },
        component: { packageKey: '@keeco/plugins/android-signals' }
      }
    });
    // The inbox plugin stays enabled. Its reads and the native pull still need the original
    // source installation, even if that installation has been re-enabled by the next poll.
    const signalStore = new DeviceSignalStore(sqliteEngine(db));
    const smsSource = (await (await admit('sms.read'))()).binding;
    const smsSignal = {
      ref: 'sms:late',
      number: '10690000',
      at: new Date(now).toISOString(),
      body: 'Private message',
      read: false,
      direction: 'received'
    };
    await signalStore.add(owner.ownerId, 'sms', smsSignal.ref, smsSignal.at, smsSignal);
    const staged = await call('device.start', { action: 'signals.read', input: {} });
    expect(staged).toHaveProperty('id');
    await signalStore.add(owner.ownerId, 'sms', smsSignal.ref, smsSignal.at, smsSignal);
    const beforePull = pulls().length;
    holdSignals = true;
    arriving = [{ ...smsSignal, ref: 'sms:after-revocation' }];
    await perform('scope.write', {
      domain: 'notifications',
      scope: { apps: ['com.bank'], subscribed: true }
    });
    await vi.waitFor(() => expect(pulls()).toHaveLength(beforePull + 1));
    const heldPull = nativeSequence;
    const smsStopped = await plugins.service.disable(
      pluginActor,
      smsSource.installationId,
      smsSource.controlVersion
    );
    const notice = {
      ref: 'notice:1',
      app: 'com.bank',
      appName: 'Bank',
      title: 'Notice',
      text: 'Subscribed',
      at: new Date(now + 1).toISOString()
    };
    await signalStore.add(owner.ownerId, 'notifications', notice.ref, notice.at, notice);
    expect(await perform('signals.read', { source: 'sms' })).toEqual({
      status: 'completed',
      records: []
    });
    expect(await perform('signals.read', { limit: 1 })).toEqual({
      status: 'completed',
      records: [expect.objectContaining({ source: 'notifications', record: notice })]
    });
    await plugins.service.enable(pluginActor, smsSource.installationId, smsStopped.controlVersion);
    expect(await call('device.poll', { id: staged.id })).toMatchObject({ ok: false });
    await expect(readBackSignals()).rejects.toThrow('device_plugin_changed');
    holdSignals = false;
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ operation: 'release', input: { id: heldPull } })
    );
    arriving = [];
    expect(arrived).toBe(1);
    expect(await signalStore.seen(owner.ownerId, 'sms')).toBeUndefined();
    expect(await perform('signals.read', {})).toEqual({ status: 'completed', records: [] });
    await signalStore.add(owner.ownerId, 'notifications', notice.ref, notice.at, notice);
    await perform('scope.write', {
      domain: 'notifications',
      scope: { apps: ['com.travel'], subscribed: true }
    });
    expect(await perform('signals.read', { source: 'notifications' })).toMatchObject({
      records: []
    });
    await perform('scope.write', {
      domain: 'notifications',
      scope: { apps: ['com.bank'], subscribed: true }
    });
    const changes = await perform('accesses.read', { actions: ['scope.write'] });
    expect(JSON.stringify(changes)).not.toMatch(/com\.bank|com\.travel|local-model/);
    await signalStore.add(owner.ownerId, 'notifications', notice.ref, notice.at, notice);
    const stagedNotice = await call('device.start', {
      action: 'signals.read',
      input: { source: 'notifications' }
    });
    expect(stagedNotice).toHaveProperty('id');
    await perform('scope.write', { domain: 'notifications', scope: { apps: ['com.bank'] } });
    expect(await call('device.poll', { id: stagedNotice.id })).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(pulls().at(-1)).toEqual({ sms: { sinceMs: now + 1 } }));
    const inboxGrant = (await (await admit('signals.read'))()).binding;
    const preceding = pulls().length;
    holdSignals = true;
    arriving = [{ ...smsSignal, ref: 'sms:disabled-inbox' }];
    await call('device.describe');
    await vi.waitFor(() => expect(pulls().length).toBeGreaterThan(preceding));
    const pulling = nativeSequence;
    const clears = () => calls.filter((c) => c.operation === 'signals.clear').length;
    const priorClears = clears();
    const stoppedInbox = await plugins.service.disable(
      pluginActor,
      inboxGrant.installationId,
      inboxGrant.controlVersion
    );
    expect(clears()).toBeGreaterThan(priorClears);
    holdSignals = false;
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ operation: 'release', input: { id: pulling } })
    );
    await vi.waitFor(async () =>
      expect(await signalStore.seen(owner.ownerId, 'sms')).toBeUndefined()
    );
    const disabledAt = pulls().length;
    const muted = await call('device.describe');
    expect(muted.actions).not.toContain('signals.read');
    expect(muted.actions).toContain('sms.read');
    expect(arrived).toBe(1);
    expect(pulls().length).toBe(disabledAt);
    arriving = [];
    now += 60000;
    await plugins.service.enable(
      pluginActor,
      inboxGrant.installationId,
      stoppedInbox.controlVersion
    );
    await call('device.describe');
    await vi.waitFor(() => expect(pulls().at(-1)).toEqual({ sms: { sinceMs: now + 1 } }));
    expect(await perform('signals.read', {})).toEqual({ status: 'completed', records: [] });
    const resumedInbox = (await (await admit('signals.read'))()).binding;
    const pausedInbox = await plugins.service.disable(
      pluginActor,
      resumedInbox.installationId,
      resumedInbox.controlVersion
    );
    expect(await signalStore.seen(owner.ownerId, 'sms')).toBeUndefined();
    now += 60000;
    await plugins.service.enable(
      pluginActor,
      resumedInbox.installationId,
      pausedInbox.controlVersion
    );
    await call('device.describe');
    await vi.waitFor(() => expect(pulls().at(-1)).toEqual({ sms: { sinceMs: now + 1 } }));
    // Native notification and communication grants are scoped to a process and to its signed-in account.
    let grant: string | undefined = 'first-grant';
    let cleared = 0;
    let released = 0;
    const requests: Array<{
      action: string;
      input: Record<string, unknown>;
      accountScope?: string;
      expiresAt?: number;
    }> = [];
    const receiver = openTrustedDevice(
      {
        call(method, raw) {
          if (method === 'describe')
            return JSON.stringify({
              value: {
                actions: ['sms.read', 'signals.pull'],
                signalsSession: true,
                signalsClear: true,
                signalGrants: { sms: grant }
              }
            });
          if (method === 'signals.clear') cleared++;
          if (method === 'release') released++;
          if (method === 'start') return JSON.stringify({ value: requests.push(JSON.parse(raw)) });
          if (method === 'poll')
            return JSON.stringify({
              value: { status: 'completed', data: { sms: [], calls: [], notifications: [] } }
            });
          return JSON.stringify({ value: null });
        }
      },
      artifacts,
      async () => current,
      () => now,
      authorize,
      admit,
      declared,
      undefined,
      {
        scopes: new DeviceScopeStore(sqliteEngine(db)),
        signals: signalStore,
        accesses: new DeviceAccessLog(sqliteEngine(db)),
        platform: 'android',
        uiAvailability: plugins.uiAvailability
      }
    );
    const invoke = async (operation: string, payload: unknown = {}) =>
      (await receiver.entries.get('device.' + operation)!(payload)) as Record<string, unknown>;
    const takeSms = async () =>
      invoke('start', { action: 'signals.read', input: { source: 'sms' } });
    try {
      expect(await invoke('describe')).not.toHaveProperty('signalGrants');
      expect(requests).toHaveLength(0);
      receiver.bindOwnerSession(owner.ownerId, new Date(now + 60000).toISOString());
      await invoke('describe');
      await vi.waitFor(() => expect(released).toBeGreaterThan(0));
      expect(requests[0]).toMatchObject({
        action: 'signals.pull',
        accountScope: owner.ownerId,
        expiresAt: now + 60000,
        input: { sms: { sinceMs: now + 1 } }
      });
      await signalStore.add(
        owner.ownerId,
        'sms',
        smsSignal.ref,
        new Date(now).toISOString(),
        smsSignal
      );
      const old = await takeSms();
      grant = undefined;
      expect(await invoke('poll', { id: old.id })).toMatchObject({ ok: false });
      await signalStore.add(
        owner.ownerId,
        'sms',
        smsSignal.ref,
        new Date(now).toISOString(),
        smsSignal
      );
      grant = 'replacement';
      const next = await takeSms();
      expect(await invoke('poll', { id: next.id })).toMatchObject({
        status: 'completed',
        records: []
      });
      await invoke('cancel', { id: next.id });
      await signalStore.add(
        owner.ownerId,
        'sms',
        smsSignal.ref,
        new Date(now).toISOString(),
        smsSignal
      );
      const saved = await takeSms();
      receiver.bindOwnerSession(owner.ownerId, new Date(now + 1000).toISOString());
      expect(cleared).toBeGreaterThan(0);
      expect(await invoke('poll', { id: saved.id })).toMatchObject({ ok: false });
      receiver.bindOwnerSession();
      expect(cleared).toBeGreaterThan(1);
    } finally {
      receiver.close();
    }
    // Only the person starts these, from the app's own pages.
    for (const id of [
      'device.access.request',
      'device.access.select',
      'device.access.minimum',
      'device.access.expand',
      'device.accesses.read',
      'device.apps.read',
      'device.code.copy',
      'device.share.receive',
      'device.scope.write'
    ])
      expect(host.tools.some((item) => item.id === id)).toBe(false);
    for (const client of [host, iosHost])
      expect(
        client.tools.some(({ id }) =>
          /^device\.(assistant|screenTime|screening|installer|dialer|phoneApp|messageApp|carrier|nfcTag|wifiSetup|wifiNetwork|ble|magnifier|devicePolicy)\./u.test(
            id
          )
        )
      ).toBe(false);
    // One record for each completed read, holding its scope and count and none of the content.
    // A write is not a read and leaves none.
    expect(accesses).toEqual([
      {
        runId: reading.id,
        domain: 'android-calendar',
        action: 'calendar.read',
        scope: {
          ...calendarInput,
          domain: 'calendar',
          selectedCount: 'all',
          scopeVersion: expect.any(String)
        },
        count: 1,
        truncated: true,
        sensitivity: 'L2',
        callId: 'call-1'
      },
      {
        runId: statusRun.id,
        domain: 'android-device-actions',
        action: 'status.read',
        scope: { resultPolicy: 1 },
        count: 1,
        sensitivity: 'L1',
        callId: 'call-3'
      },
      {
        runId: smsRun.id,
        domain: 'android-sms',
        action: 'sms.read',
        scope: { days: 30, serviceOnly: true, resultPolicy: 1 },
        count: 1,
        sensitivity: 'L2',
        callId: 'call-sms'
      }
    ]);
    const beforeSession = started();
    expect(await perform('downloads.list', {})).toEqual({
      status: 'failed',
      code: 'job_session_expired'
    });
    const folderExpired = { status: 'failed', code: 'folder_session_expired' };
    expect(await perform('folders.read', {})).toEqual(folderExpired);
    expect(started()).toBe(beforeSession);
    const expiry = new Date(now + 600000).toISOString();
    host.bindOwnerSession(owner.ownerId, expiry);
    await host.restorePersonalSessions();
    host.bindOwnerSession(owner.ownerId, expiry);
    const folderSessions = () =>
      calls.filter((c) => c.operation === 'folders.session').map((c) => c.input);
    expect(folderSessions()).toEqual([]);
    replies.set('file.pick', {
      status: 'completed',
      name: 'picked.png',
      mediaType: 'image/png',
      sizeBytes: media.length
    });
    const picked = await call('device.start', { action: 'file.pick', input: {}, importCopy: true });
    expect(await call('device.poll', { id: picked.id })).toMatchObject({
      status: 'completed',
      attachmentId: expect.any(String)
    });
    expect(await call('device.poll', { id: picked.id })).toMatchObject({ status: 'completed' });
    await call('device.cancel', { id: picked.id });
    replies.delete('file.pick');
    const beforeShare = operations.length;
    const share = await runOf('device.share.text');
    const list = await runOf('device.folder.list');
    expect(
      await host.tools
        .find((item) => item.id === 'device.share.text')!
        .run({ text: 'private message' }, share, undefined, { callId: 'share-1' })
    ).toMatchObject({ status: 'opened' });
    expect(
      await host.tools
        .find((item) => item.id === 'device.folder.list')!
        .run({ ref: 'private-handle', path: 'private-folder', limit: 3 }, list, undefined, {
          callId: 'list-1'
        })
    ).toMatchObject({ status: 'completed' });
    expect(folderSessions()).toEqual([
      { accountScope: owner.ownerId, expiresAt: Date.parse(expiry) }
    ]);
    expect(started()).toMatchObject({ action: 'folder.list', accountScope: owner.ownerId });
    expect(started().input).not.toHaveProperty('preview');
    expect(await perform('share.receive', {})).toMatchObject({ status: 'failed' });
    expect(operations.slice(beforeShare)).toMatchObject([
      {
        runId: share.id,
        action: 'share.text',
        receipt: {
          status: 'opened',
          component: share.binding!.tools[0]!.component,
          source: { kind: 'run', callId: 'share-1' }
        }
      },
      {
        runId: list.id,
        action: 'folder.list',
        receipt: {
          status: 'completed',
          component: list.binding!.tools[0]!.component,
          source: { kind: 'run', callId: 'list-1' }
        }
      }
    ]);
    expect(accesses.slice(3)).toMatchObject([
      {
        action: 'folder.list',
        count: 1,
        scope: { resource: 'granted-folder', limit: 3 },
        callId: 'list-1'
      }
    ]);
    const history = await perform('accesses.read', {
      actions: ['file.pick', 'file.export', 'share.receive', 'share.text', 'folder.list']
    });
    const records = mobileAccessRecord.array().parse(history.records);
    expect(records).toHaveLength(5);
    expect(records.find((record) => record.action === 'file.export')?.receipt).toMatchObject({
      status: 'cancelled',
      source: { kind: 'manual' },
      requestId: exported.id
    });
    expect(records.find((record) => record.action === 'file.pick')?.receipt).toMatchObject({
      status: 'completed',
      source: { kind: 'manual' },
      deviceId: account.deviceId,
      platform: 'android',
      component: { packageKey: '@keeco/plugins/android-files' },
      requestId: picked.id
    });
    expect(records.find((record) => record.action === 'share.receive')?.receipt?.status).toBe(
      'failed'
    );
    expect(records.find((record) => record.action === 'share.receive')?.receipt?.failureCode).toBe(
      'share_unavailable'
    );
    expect(records.find((record) => record.action === 'share.text')?.receipt).toMatchObject({
      status: 'opened',
      component: { packageKey: '@keeco/plugins/android-share' },
      source: { runId: share.id }
    });
    expect(JSON.stringify([operations, records, accesses.slice(3)])).not.toMatch(
      /private|photo\.png/
    );
    // Cleanup before the first poll preserves native side effects but never imports a file.
    exportStatus = 'completed';
    const reads = calls.filter((call) => call.operation === 'read').length;
    for (const [action, input, status] of [
      ['clock.alarm', alarmInput, 'opened'],
      ['timer.start', { seconds: 25, label: 'Tea' }, 'opened'],
      ['file.export', { attachmentId: result.attachmentId }, 'completed'],
      ['share.text', { text: 'private text' }, 'opened'],
      ['file.pick', {}, 'cancelled']
    ] as const) {
      const unpolled = await call('device.start', { action, input });
      expect(await call('device.cancel', unpolled)).toEqual({ status });
      const history = await perform('accesses.read', { actions: [action] });
      const entries = mobileAccessRecord.array().parse(history.records);
      expect(entries.find((item) => item.receipt?.requestId === unpolled.id)?.receipt?.status).toBe(
        status
      );
    }
    expect(calls.filter((call) => call.operation === 'read')).toHaveLength(reads);
    const stop = new AbortController();
    authorize.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      stop.abort(new Error('task cancelled'));
      return false;
    });
    await expect(
      host.tools
        .find((item) => item.id === 'device.share.text')!
        .run({ text: 'private message' }, share, stop.signal, { callId: 'aborted-share' })
    ).rejects.toThrow('task cancelled');
    expect(operations.at(-1)).toMatchObject({
      action: 'share.text',
      receipt: { status: 'opened', source: { callId: 'aborted-share' } }
    });
    replies.set('camera.capture', {
      status: 'completed',
      sizeBytes: media.length,
      mediaType: 'image/jpeg',
      name: 'private-camera.jpg'
    });
    expect(
      await camera.run({ kind: 'photo' }, cameraRun, undefined, { callId: 'camera-1' })
    ).toMatchObject({
      status: 'completed',
      sensitivity: 'L2',
      trust: 'external',
      modelContentParts: [
        { type: 'image', source: { kind: 'attachment', mediaType: 'image/jpeg' } }
      ]
    });
    expect(await perform('camera.capture', { kind: 'video' })).toMatchObject({ status: 'failed' });
    replies.set('notifications.read', {
      status: 'completed',
      data: { notifications: [{ ref: 'private-id', title: '验证码 123456' }], truncated: false }
    });
    const notices = host.tools.find((item) => item.id === 'device.notifications.read')!;
    expect(await notices.run({}, await runOf(notices.id))).toMatchObject({
      status: 'completed',
      sensitivity: 'L2',
      trust: 'external',
      data: { notifications: [{ title: '••••' }] }
    });
    expect(started()).toMatchObject({ accountScope: owner.ownerId, input: {} });
    expect(accesses.at(-1)).toMatchObject({ action: 'notifications.read', count: 1, scope: {} });
    replies.set('notifications.read', {
      status: 'completed',
      data: { notifications: [], truncated: false, body: 'private' }
    });
    expect(await perform('notifications.read', {})).toMatchObject({ status: 'failed' });
    expect(calls.filter((c) => c.operation === 'provider.session')).toEqual([
      {
        operation: 'provider.session',
        input: { accountScope: owner.ownerId, expiresAt: Date.parse(expiry) }
      }
    ]);
    expect(calls.filter((c) => c.operation === 'share.session')).toEqual([
      {
        operation: 'share.session',
        input: { accountScope: owner.ownerId, expiresAt: Date.parse(expiry) }
      }
    ]);
    const source = { url: 'https://files.example.org/handout.pdf', name: 'private.pdf' };
    const pendingDownload = await call('device.start', {
      action: 'downloads.start',
      input: source
    });
    const ref = pendingDownload.id;
    expect(started()).toMatchObject({ jobRef: ref, accountScope: owner.ownerId, input: source });
    expect(calls.filter((c) => c.operation === 'jobs.session').at(-1)?.input).toEqual({
      accountScope: owner.ownerId,
      expiresAt: Date.parse(expiry)
    });
    const queued = { status: 'completed', data: { ref, state: 'queued' } };
    replies.set('downloads.start', queued);
    expect(await call('device.poll', { id: ref })).toEqual(queued);
    await call('device.cancel', { id: ref });
    expect(await perform('downloads.start', source)).toMatchObject({ status: 'failed' });
    const report = {
      ref,
      name: source.name,
      createdAt: new Date(now).toISOString(),
      state: 'running',
      receivedBytes: 20,
      totalBytes: 30
    };
    replies.set('downloads.list', {
      status: 'completed',
      data: { jobs: [report], truncated: false }
    });
    expect(await perform('downloads.list', { ref })).toMatchObject({ data: { jobs: [report] } });
    expect(await perform('downloads.list', { ref: newEntityId() })).toMatchObject({
      status: 'failed'
    });
    replies.set('downloads.list', { status: 'opened' });
    expect(await perform('downloads.list', { ref })).toMatchObject({ status: 'failed' });
    for (const job of [
      { ...report, receivedBytes: 32 },
      { ...report, url: source.url },
      { ...report, state: 'completed' }
    ]) {
      replies.set('downloads.list', {
        status: 'completed',
        data: { jobs: [job], truncated: false }
      });
      expect(await perform('downloads.list', { ref })).toMatchObject({ status: 'failed' });
    }
    replies.set('downloads.cancel', {
      status: 'completed',
      data: { ref, state: 'cancel_requested' }
    });
    expect(await perform('downloads.cancel', { ref })).toMatchObject({
      status: 'completed',
      data: { ref, state: 'cancel_requested' }
    });
    const downloadHistory = await perform('accesses.read', {
      actions: ['downloads.start', 'downloads.cancel', 'downloads.list']
    });
    const receipts = mobileAccessRecord.array().parse(downloadHistory.records);
    expect(receipts).toContainEqual(
      expect.objectContaining({
        action: 'downloads.list',
        receipt: expect.objectContaining({ status: 'failed', failureCode: 'job_session_expired' })
      })
    );
    expect(receipts).toContainEqual(
      expect.objectContaining({
        action: 'downloads.start',
        receipt: expect.objectContaining({
          jobRef: ref,
          requestId: ref,
          jobState: 'queued',
          status: 'completed'
        })
      })
    );
    expect(receipts).toContainEqual(
      expect.objectContaining({
        action: 'downloads.cancel',
        receipt: expect.objectContaining({ jobRef: ref, jobState: 'cancel_requested' })
      })
    );
    expect(receipts).toContainEqual(
      expect.objectContaining({
        action: 'downloads.list',
        count: 1,
        receipt: expect.objectContaining({ jobRef: ref, jobState: 'running' })
      })
    );
    expect(JSON.stringify(receipts)).not.toMatch(/private|example.org|handout/);
    const downloads = (await plugins.service.listInstallations(pluginActor)).find(
      (row) => row.revision.packageKey === '@keeco/plugins/android-downloads'
    )!.installation;
    await plugins.service.disable(pluginActor, downloads.id, downloads.controlVersion);
    host.bindOwnerSession(owner.ownerId, expiry);
    expect(calls.filter((c) => c.operation === 'jobs.session').at(-1)?.input).toEqual({});
    const pdf = await artifacts.attachments.publish(actor, {
      id: newEntityId(),
      name: 'private.pdf',
      mediaType: 'application/pdf',
      content: Buffer.from('%PDF-1.7\n')
    });
    const submit = await call('device.start', {
      action: 'print.pdf',
      input: { attachmentId: pdf.artifactId }
    });
    const jobRef = submit.id;
    expect(started()).toMatchObject({ jobRef, accountScope: owner.ownerId });
    replies.set('print.pdf', { status: 'completed', data: { ref: jobRef, state: 'queued' } });
    expect(await call('device.poll', { id: jobRef })).toMatchObject({
      status: 'completed',
      data: { ref: jobRef, state: 'queued' }
    });
    await call('device.cancel', { id: jobRef });
    const printJob = {
      ref: jobRef,
      name: 'private.pdf',
      createdAt: new Date(now).toISOString(),
      state: 'blocked'
    };
    replies.set('print.jobs', {
      status: 'completed',
      data: { jobs: [printJob], truncated: false }
    });
    expect(await perform('print.jobs', { ref: jobRef })).toMatchObject({
      data: { jobs: [printJob] }
    });
    replies.set('print.jobs', {
      status: 'completed',
      data: { jobs: [printJob, printJob], truncated: false }
    });
    expect(await perform('print.jobs', {})).toMatchObject({ status: 'failed' });
    replies.set('print.cancel', { status: 'opened' });
    expect(await perform('print.cancel', { ref: jobRef })).toMatchObject({ status: 'failed' });
    replies.set('print.cancel', {
      status: 'completed',
      data: { ref: jobRef, state: 'cancel_requested' }
    });
    expect(await perform('print.cancel', { ref: newEntityId() })).toMatchObject({
      status: 'failed'
    });
    expect(await perform('print.cancel', { ref: jobRef })).toMatchObject({
      status: 'completed',
      data: { ref: jobRef, state: 'cancel_requested' }
    });
    const iosPrint = await iosCall('device.start', {
      action: 'print.pdf',
      input: { attachmentId: pdf.artifactId }
    });
    expect(started()).not.toHaveProperty('jobRef');
    replies.set('print.pdf', { status: 'completed' });
    expect(await iosCall('device.poll', { id: iosPrint.id })).toEqual({ status: 'completed' });
    const otherPdf = await artifacts.attachments.publish(actor, {
      id: newEntityId(),
      name: 'other.pdf',
      mediaType: 'application/pdf',
      content: Buffer.from('%PDF-1.4\n')
    });
    for (const action of ['mail.compose', 'print.pdf']) {
      const tool = iosHost.tools.find((item) => item.id === 'device.' + action)!;
      const run = await runOf(tool.id, iosRegistry);
      const input = {
        ...(action === 'mail.compose' && {
          to: 'test@example.org',
          subject: 'title',
          body: 'private draft'
        }),
        attachmentId: pdf.artifactId,
        additionalAttachmentIds: [otherPdf.artifactId]
      };
      expect(await call('device.start', { action, input })).toMatchObject({ ok: false });
      // Both files fit individually. A 16 MiB second file must be rejected
      // against the accumulated size before any of its bytes enter the sheet.
      const open = artifacts.attachments.openReader.bind(artifacts.attachments);
      const size = vi
        .spyOn(artifacts.attachments, 'openReader')
        .mockImplementation(async (owner, id) => {
          const source = await open(owner, id);
          if (id !== otherPdf.artifactId) return source;
          return { ...source, metadata: { ...source.metadata, sizeBytes: 16 * 1024 * 1024 } };
        });
      const initial = calls.length;
      try {
        const oversized = await iosCall('device.start', { action, input });
        expect(await iosCall('device.poll', oversized)).toEqual({
          status: 'failed',
          code: 'file_unavailable_or_too_large'
        });
        await iosCall('device.cancel', oversized);
        expect(calls.slice(initial).filter((c) => c.operation === 'append')).toHaveLength(1);
        expect(calls.slice(initial).some((c) => c.operation === 'present')).toBe(false);
      } finally {
        size.mockRestore();
      }
      const before = calls.length;
      authorize
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('permission withdrawn'));
      await expect(tool.run(input, run, undefined, { callId: 'rejected-batch' })).rejects.toThrow(
        'permission withdrawn'
      );
      expect(calls.slice(before).some((entry) => entry.operation === 'present')).toBe(false);
      expect(calls.slice(before).filter((entry) => entry.operation === 'release')).toHaveLength(1);
      const mark = calls.length;
      const callId = 'approved-' + action;
      expect(await tool.run(input, run, undefined, { callId })).toMatchObject({
        status: 'completed',
        ...(action === 'mail.compose' && { code: 'draft_saved' })
      });
      expect(authorize).toHaveBeenLastCalledWith(run, tool.id, input, callId);
      const batch = calls.slice(mark);
      expect(batch.filter((c) => c.operation === 'present')).toMatchObject([
        {
          input: { files: [{ name: 'private.pdf' }, { name: 'other.pdf' }] }
        }
      ]);
      const chunks = batch.filter((c) => c.operation === 'append');
      expect(chunks.map((c) => c.input.offset)).toEqual([0, 9]);
      expect(
        Buffer.concat(chunks.map((c) => Buffer.from(String(c.input.data), 'base64'))).toString()
      ).toBe('%PDF-1.7\n%PDF-1.4\n');
    }
    await iosCall('device.cancel', { id: iosPrint.id });
    const publication = await call('device.start', {
      action: 'provider.publish',
      input: { attachmentId: result.attachmentId }
    });
    const { publicationRef } = started();
    expect(publicationRef).toEqual(expect.any(String));
    expect(started()).toMatchObject({ action: 'provider.publish', accountScope: owner.ownerId });
    replies.set('provider.publish', { status: 'completed', ref: publicationRef });
    expect(await call('device.poll', publication)).toEqual({
      status: 'completed',
      ref: publicationRef
    });
    await call('device.cancel', publication);
    expect(await perform('provider.publish', { attachmentId: result.attachmentId })).toMatchObject({
      status: 'failed'
    });
    replies.set('provider.list', {
      status: 'completed',
      data: {
        files: [{ name: 'private.pdf', sizeBytes: 1, ref: publicationRef }],
        truncated: false
      }
    });
    expect(await perform('provider.list', {})).toMatchObject({
      status: 'completed',
      data: { files: [{ ref: publicationRef }] }
    });
    const provider = (await plugins.service.listInstallations(pluginActor)).find(
      (row) => row.revision.packageKey === '@keeco/plugins/android-provider'
    )!.installation;
    await plugins.service.disable(pluginActor, provider.id, provider.controlVersion);
    expect(revoke).toHaveBeenCalledOnce();
    expect(calls.filter((c) => c.operation === 'provider.session').at(-1)?.input).toEqual({});
    expect(calls.filter((c) => c.operation === 'share.session')).toHaveLength(1);
    const sharedFiles = [
      { mediaType: 'image/jpeg', name: 'one.jpg', sizeBytes: 7 },
      { mediaType: 'video/mp4', name: 'two.mp4', sizeBytes: media.length - 7 }
    ];
    replies.set('share.receive', {
      status: 'completed',
      files: sharedFiles,
      data: { text: 'private caption' }
    });
    const intake = await call('device.start', { action: 'share.receive', input: {} });
    expect(started()).toMatchObject({ accountScope: owner.ownerId, input: {} });
    const received = await call('device.poll', intake);
    expect(received).toEqual({
      status: 'completed',
      attachmentIds: [expect.any(String), expect.any(String)],
      data: { text: 'private caption' }
    });
    expect(await call('device.poll', intake)).toEqual(received);
    await call('device.cancel', intake);
    const incoming = mobileAccessRecord
      .array()
      .parse((await perform('accesses.read', { actions: ['share.receive'] })).records);
    expect(incoming.filter((item) => item.receipt?.requestId === intake.id)).toMatchObject([
      { count: 2, scope: { resource: 'incoming-share' }, receipt: { status: 'completed' } }
    ]);
    expect(JSON.stringify(incoming)).not.toMatch(/one.jpg|two.mp4|private/);
    const [primary, secondary] = received.attachmentIds as string[];
    const shareInput = { attachmentId: primary, additionalAttachmentIds: [secondary] };
    for (const data of [
      { total: 3, exported: 3 },
      { total: 2, exported: 1 },
      { total: 2, exported: 2, path: 'private' }
    ]) {
      replies.set('files.export', { status: 'completed', data });
      expect(await perform('files.export', shareInput)).toEqual({
        status: 'failed',
        code: 'file_export_incomplete'
      });
    }
    const partial = {
      status: 'failed',
      code: 'file_export_incomplete',
      data: { total: 2, exported: 1 }
    };
    replies.set('files.export', partial);
    expect(await perform('files.export', shareInput)).toEqual(partial);
    exportStatus = 'file_export_incomplete';
    const pendingBatch = await call('device.start', { action: 'files.export', input: shareInput });
    expect(started()).toMatchObject({ action: 'files.export', expiresAt: Date.parse(expiry) });
    expect(started().input).not.toHaveProperty('expiresAt');
    expect(await call('device.cancel', { id: pendingBatch.id })).toEqual({ status: 'failed' });
    const batches = mobileAccessRecord
      .array()
      .parse((await perform('accesses.read', { actions: ['files.export'] })).records);
    expect(batches).toHaveLength(5);
    expect(batches.find((item) => item.receipt?.requestId === pendingBatch.id)).toMatchObject({
      count: 0,
      scope: { resource: 'attachment', total: 2 },
      receipt: { status: 'failed', failureCode: 'file_export_incomplete' }
    });
    expect(batches.map((batch) => batch.count).sort()).toEqual([0, 0, 0, 0, 1]);
    expect(JSON.stringify(batches)).not.toMatch(/one.jpg|two.mp4|private/);
    const interruptedExport = await call('device.start', {
      action: 'files.export',
      input: shareInput
    });
    const releasesBefore = calls.filter((c) => c.operation === 'release').length;
    host.revokeFolders();
    expect(calls.filter((c) => c.operation === 'release')).toHaveLength(releasesBefore + 1);
    expect(await call('device.poll', { id: interruptedExport.id })).toMatchObject({ ok: false });
    const shortened = await call('device.start', { action: 'files.export', input: shareInput });
    const nativeId = calls.filter((c) => c.operation === 'present').at(-1)!.input.id;
    host.bindOwnerSession(owner.ownerId, new Date(now + 30000).toISOString());
    expect(calls.filter((c) => c.operation === 'release').at(-1)?.input.id).toBe(nativeId);
    expect(await call('device.poll', { id: shortened.id })).toMatchObject({ ok: false });
    host.bindOwnerSession(owner.ownerId, expiry);
    const beforeMultiShare = calls.length;
    expect(await perform('file.share', shareInput)).toEqual({ status: 'opened' });
    const transferred = calls.slice(beforeMultiShare);
    expect(transferred.find((c) => c.operation === 'present')?.input).toMatchObject({
      files: sharedFiles
    });
    const blocks = transferred.filter((c) => c.operation === 'append');
    expect(blocks.map((c) => c.input.offset)).toEqual([0, 7, 65543]);
    expect(Buffer.concat(blocks.map((c) => Buffer.from(String(c.input.data), 'base64')))).toEqual(
      media
    );
    const presented = calls.filter((c) => c.operation === 'present').length;
    expect(
      await call('device.start', {
        action: 'file.share',
        input: { ...shareInput, additionalAttachmentIds: [newEntityId()] }
      })
    ).toMatchObject({ ok: false });
    expect(calls.filter((c) => c.operation === 'present')).toHaveLength(presented);
    const outgoing = mobileAccessRecord
      .array()
      .parse((await perform('accesses.read', { actions: ['file.share'] })).records);
    expect(outgoing.find((r) => r.receipt?.status === 'opened')?.count).toBe(2);
    expect(JSON.stringify(outgoing)).not.toMatch(/one.jpg|two.mp4|private/);
    for (const [action, input] of [
      ['file.share', shareInput],
      ['share.text', { text: 'private share' }]
    ] as const) {
      const data = { outcome: 'selected' };
      replies.set(action, { status: 'completed', data });
      expect(await perform(action, input)).toEqual({ status: 'opened', data });
      const history = mobileAccessRecord
        .array()
        .parse((await perform('accesses.read', { actions: [action] })).records);
      expect(history[0]).toMatchObject({
        scope: { feedback: data },
        receipt: { status: 'opened', component: { packageKey: '@keeco/plugins/android-share' } }
      });
      for (const response of [
        { status: 'completed', data: { ...data, packageName: 'private.target' } },
        { status: 'opened', data },
        { status: 'completed', data: { outcome: 'sent' } }
      ]) {
        replies.set(action, response);
        expect(await perform(action, input)).toEqual({ status: 'opened' });
      }
      replies.delete(action);
      const records = (await perform('accesses.read', { actions: [action] })).records;
      expect(JSON.stringify(records)).not.toMatch(/private\.target|private share|one\.jpg/);
      expect(
        mobileAccessRecord
          .array()
          .parse(records)
          .filter((row) => row.scope.feedback)
      ).toHaveLength(1);
    }
    replies.set('media.pick', { status: 'completed', files: sharedFiles });
    const choose = host.tools.find((item) => item.id === 'device.media.pick')!;
    expect(await choose.run({}, await runOf(choose.id))).toMatchObject({
      status: 'completed',
      sensitivity: 'L2',
      trust: 'external',
      modelContentParts: [
        { type: 'image', name: 'one.jpg', source: { kind: 'attachment', byteSize: 7 } },
        {
          type: 'video',
          name: 'two.mp4',
          source: { kind: 'attachment', byteSize: media.length - 7 }
        }
      ]
    });
    expect(accesses.at(-1)).toMatchObject({
      action: 'media.pick',
      count: 2,
      scope: { resource: 'selected-file' }
    });
    replies.delete('media.pick');
    replies.delete('share.receive');
    host.bindOwnerSession(newEntityId(), expiry);
    expect(calls.filter((c) => c.operation === 'share.session').at(-1)?.input).toEqual({});
    host.bindOwnerSession(owner.ownerId, expiry);
    await host.restorePersonalSessions();
    expect(calls.filter((c) => c.operation === 'share.session').at(-1)?.input).toMatchObject({
      accountScope: owner.ownerId
    });
    host.bindOwnerSession();
    expect(calls.filter((c) => c.operation === 'share.session').at(-1)?.input).toEqual({});
    const mobileHistory = await perform('accesses.read', {
      actions: ['provider.publish', 'provider.list', 'camera.capture', 'notifications.read']
    });
    expect(mobileAccessRecord.array().parse(mobileHistory.records)).toHaveLength(7);
    replies.set('speech.recognize', { status: 'failed', code: 'private-diagnostic' });
    await perform('speech.recognize', {});
    const diagnostics = await perform('accesses.read', { actions: ['speech.recognize'] });
    expect(diagnostics.records).toMatchObject([
      { receipt: { status: 'failed', failureCode: 'device_operation_failed' } }
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('private');
    expect(JSON.stringify([mobileHistory, operations, accesses])).not.toMatch(
      /private|验证码|123456/
    );
    const page = async (run: typeof reading, input: Record<string, unknown>) => {
      const result = await readCalendar.run(input, run, undefined, { callId: newEntityId() });
      expect(result).toMatchObject({ status: 'completed', cursor: '1' });
      return started();
    };
    const paging = await runOf(calendarTool.capability);
    const next = { ...calendarInput, cursor: '1', limit: 3 };
    const directRun = {
      ...paging,
      input: { ...paging.input, prompt: '帮我查看明天的日程' },
      binding: { ...paging.binding, model: named.binding.model }
    } as typeof reading;
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() + 1);
    const startAt = day.toISOString();
    day.setDate(day.getDate() + 1);
    const tomorrow = { startAt, endAt: day.toISOString() };
    approved = false;
    const automatic = await page(directRun, tomorrow);
    expect(automatic).toMatchObject({ action: 'calendar.read', agentRead: true });
    expect(automatic).not.toHaveProperty('approved');
    expect(operations.at(-1)).toMatchObject({
      receipt: {
        source: { kind: 'run', runId: paging.id, agentRead: true, approvedInKeeCo: false }
      }
    });
    const continuedRead = await page(directRun, { ...tomorrow, cursor: '1' });
    expect(continuedRead).toMatchObject({ continuation: true });
    expect(continuedRead).not.toHaveProperty('agentRead');
    expect(
      await page({ ...directRun, input: { ...directRun.input, prompt: '查看照片' } }, tomorrow)
    ).not.toHaveProperty('agentRead');
    expect(await page(paging, tomorrow)).not.toHaveProperty('agentRead');
    await perform('calendar.read', tomorrow);
    expect(started()).not.toHaveProperty('agentRead');
    for (const fields of [
      { agentRead: true, input: tomorrow },
      { input: { ...tomorrow, agentRead: true } }
    ])
      expect(await call('device.start', { action: 'calendar.read', ...fields })).toMatchObject({
        ok: false
      });
    approved = true;
    expect(await page(directRun, tomorrow)).not.toHaveProperty('agentRead');
    expect(started()).toMatchObject({ approved: true });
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
    const calendarScope = (accesses.at(-1) as { scope: unknown }).scope;
    expect(calendarScope).toMatchObject({
      domain: 'calendar',
      selectedCount: 1,
      scopeVersion: expect.any(String)
    });
    const appleCalendar = iosHost.tools.find((item) => item.id === readCalendar.id)!;
    const appleRun = await runOf(appleCalendar.id, iosRegistry);
    await appleCalendar.run(calendarInput, appleRun);
    expect(accesses.at(-1)).toMatchObject({ action: 'calendar.read', domain: 'ios-calendar' });
    const appleScope = (accesses.at(-1) as { scope: unknown }).scope;
    const calendarLog = await perform('accesses.read', { actions: ['calendar.read'] });
    expect(JSON.stringify([calendarLog, calendarScope, appleScope, operations])).not.toContain(
      '"Work"'
    );
    const readBackCalendar = () =>
      host.assertReadback(paging, readCalendar.id, async () => calendarScope);
    const readBackApple = () =>
      iosHost.assertReadback(appleRun, appleCalendar.id, async () => appleScope);
    await expect(readBackCalendar()).resolves.toBeUndefined();
    await expect(readBackApple()).resolves.toBeUndefined();
    await expect(
      host.assertReadback(paging, readCalendar.id, async () => ({ calendars: ['Work'] }))
    ).rejects.toThrow('device_scope_changed');
    await otherScopes.write(owner.ownerId, 'calendar', { calendars: [] }, new Date(now));
    await expect(readBackCalendar()).rejects.toThrow('device_scope_changed');
    await expect(readBackApple()).rejects.toThrow('device_scope_changed');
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
    const files = (await (await admit('file.pick'))()).binding;
    const shareBinding = (await (await admit('file.share'))()).binding;
    expect(files.packageKey).toBe('@keeco/plugins/android-files');
    expect(shareBinding.packageKey).toBe('@keeco/plugins/android-share');
    await expect(admit('folder.fetch', shareBinding)).rejects.toThrow('device_plugin_changed');
    const folder = { ref: 'private-handle', name: 'private-root' };
    const file = { ref: folder.ref, path: 'private-folder/private.txt' };
    replies.set('folder.grant', { status: 'completed', data: folder });
    replies.set('folders.read', { status: 'completed', records: [folder] });
    replies.set('folder.revoke', { status: 'completed' });
    for (const [client, invoke] of [
      [iosHost, iosCall],
      [host, call]
    ] as const) {
      const previous = folderSessions().length;
      const until = new Date(now + 10000).toISOString();
      const bind = (end = until) => client.bindOwnerSession(owner.ownerId, end);
      bind();
      expect(folderSessions()).toHaveLength(previous);
      const grant = await invoke('device.start', { action: 'folder.grant', input: {} });
      expect(started()).toEqual({ action: 'folder.grant', accountScope: owner.ownerId, input: {} });
      expect(await invoke('device.poll', grant)).toMatchObject({ data: folder });
      await invoke('device.cancel', grant);
      const pendingRead = await invoke('device.start', { action: 'folders.read', input: {} });
      expect(started()).toMatchObject({ action: 'folders.read', accountScope: owner.ownerId });
      expect(folderSessions().slice(previous)).toEqual([
        { accountScope: owner.ownerId, expiresAt: Date.parse(until) }
      ]);
      const renewed = new Date(now + 20000).toISOString();
      bind(renewed);
      bind(renewed);
      expect(folderSessions().slice(previous + 1)).toEqual([
        { accountScope: owner.ownerId, expiresAt: Date.parse(renewed) }
      ]);
      now = Date.parse(until);
      expect(await invoke('device.poll', pendingRead)).toMatchObject({ records: [folder] });
      client.bindOwnerSession();
      expect(folderSessions().at(-1)).toEqual({});
      bind(renewed);
      expect(await invoke('device.poll', pendingRead)).toEqual(folderExpired);
      for (const reason of ['switch', 'disable', 'expire']) {
        const pendingFile = await invoke('device.start', { action: 'folder.fetch', input: file });
        expect(pendingFile.id).toBeTypeOf('string');
        expect(started()).toEqual({
          action: 'folder.fetch',
          accountScope: owner.ownerId,
          input: file
        });
        if (reason === 'switch') client.bindOwnerSession(newEntityId(), renewed);
        if (reason === 'disable') client.revokeFolders();
        if (reason === 'expire') now = Date.parse(renewed);
        if (reason !== 'disable') {
          const refused = await invoke('device.start', { action: 'folders.read', input: {} });
          expect(await invoke('device.poll', refused)).toEqual(folderExpired);
          await invoke('device.cancel', refused);
        }
        bind(new Date(now + 10000).toISOString());
        expect(folderSessions().at(-1)).toEqual({});
        const reactivated = await invoke('device.start', { action: 'folders.read', input: {} });
        expect(await invoke('device.poll', reactivated)).toMatchObject({ records: [folder] });
        await invoke('device.cancel', reactivated);
        const before = calls.length;
        expect(await invoke('device.poll', pendingFile)).toEqual(folderExpired);
        expect(
          calls.slice(before).some((c) => c.operation === 'poll' || c.operation === 'read')
        ).toBe(false);
      }
      const fetched = await invoke('device.start', { action: 'folder.fetch', input: file });
      const imported = await invoke('device.poll', fetched);
      expect(imported.status).toBe('completed');
      expect(
        (await artifacts.attachments.read(actor, String(imported.attachmentId))).content
      ).toEqual(new Uint8Array(media));
      await invoke('device.cancel', fetched);
      const revoke = await invoke('device.start', {
        action: 'folder.revoke',
        input: { ref: folder.ref }
      });
      expect(started()).toMatchObject({ action: 'folder.revoke', accountScope: owner.ownerId });
      expect(await invoke('device.poll', revoke)).toMatchObject({ status: 'completed' });
      await invoke('device.cancel', revoke);
      if (client === iosHost) client.bindOwnerSession();
    }
    expect(await perform('folder.grant', {})).toMatchObject({ data: folder });
    const publish = artifacts.attachments.publish.bind(artifacts.attachments);
    let interruptedId: string | undefined;
    const duringImport = vi
      .spyOn(artifacts.attachments, 'publish')
      .mockImplementationOnce(async (...args) => {
        const stored = await publish(...args);
        interruptedId = stored.artifactId;
        host.revokeFolders();
        return stored;
      });
    const interruptedFile = await call('device.start', { action: 'folder.fetch', input: file });
    expect(await call('device.poll', interruptedFile)).toEqual(folderExpired);
    expect(duringImport).toHaveBeenCalledOnce();
    duringImport.mockRestore();
    expect(interruptedId).toBeTypeOf('string');
    expect(await artifacts.attachments.find(actor, interruptedId!)).toBeNull();
    await call('device.cancel', interruptedFile);
    const folderHistory = mobileAccessRecord
      .array()
      .parse((await perform('accesses.read', { actions: folderActions })).records);
    expect(
      folderHistory.find((entry) => entry.receipt?.requestId === interruptedFile.id)?.receipt
    ).toMatchObject({ status: 'failed', failureCode: folderExpired.code });
    expect(JSON.stringify(folderHistory)).not.toMatch(/private|accountScope/);
    const interrupted = await call('device.start', { action: 'file.pick', input: {} });
    const stoppedFolder = await call('device.start', { action: 'folders.read', input: {} });
    const beforeStop = folderSessions().length;
    const filesStopped = await plugins.service.disable(
      pluginActor,
      files.installationId,
      files.controlVersion
    );
    expect(folderSessions().slice(beforeStop)).toEqual([{}]);
    expect(await call('device.poll', stoppedFolder)).toMatchObject({ ok: false });
    expect(await call('device.poll', interrupted)).toMatchObject({ ok: false });
    const interruptedHistory = await perform('accesses.read', { actions: ['file.pick'] });
    const interruptedReceipts = mobileAccessRecord.array().parse(interruptedHistory.records);
    expect(interruptedReceipts).toHaveLength(3);
    expect(
      interruptedReceipts.find((item) => item.receipt?.requestId === interrupted.id)?.receipt
    ).toMatchObject({ status: 'failed', component: files });
    await expect(admit('file.export')).rejects.toThrow();
    await expect(admit('folder.list')).rejects.toThrow();
    await expect(admit('share.text', shareBinding)).resolves.toBeTypeOf('function');
    const sharingOnly = await call('device.describe');
    expect(sharingOnly.shared).toBe(true);
    expect(sharingOnly.actions).toContain('share.receive');
    expect(sharingOnly.actions).not.toContain('file.pick');
    expect(sharingOnly.actions).not.toContain('folders.read');
    await plugins.service.enable(pluginActor, files.installationId, filesStopped.controlVersion);
    expect(folderSessions()).toHaveLength(beforeStop + 1);
    expect(await perform('folders.read', {})).toMatchObject({ records: [folder] });
    expect(folderSessions().at(-1)).toMatchObject({ accountScope: owner.ownerId });
    await plugins.service.disable(
      pluginActor,
      shareBinding.installationId,
      shareBinding.controlVersion
    );
    const stoppedSharing = await call('device.describe');
    expect(stoppedSharing.shared).toBe(false);
    expect(stoppedSharing.actions).not.toContain('share.receive');
    expect(stoppedSharing.actions).not.toContain('file.share');
    replies.set('file.pick', {
      status: 'completed',
      linkOriginals: true,
      sizeBytes: media.length,
      name: 'selected.pdf',
      mediaType: 'application/pdf'
    });
    const beforeOriginal = native.blobs.size;
    const originalJob = await call('device.start', { action: 'file.pick', input: {} });
    expect(started()).toMatchObject({ linkOriginals: true, accountScope: owner.ownerId });
    const referenced = await call('device.poll', originalJob);
    expect(referenced).toEqual({ status: 'completed', attachmentId: expect.any(String) });
    expect(await call('device.poll', originalJob)).toEqual(referenced);
    await call('device.cancel', originalJob);
    expect(native.blobs.size).toBe(beforeOriginal);
    expect(calls.filter(({ operation }) => operation === 'original.retain')).toHaveLength(1);
    const reference = String(referenced.attachmentId);
    expect((await artifacts.attachments.read(actor, reference)).content).toEqual(
      new Uint8Array(media)
    );
    const previous = await artifacts.attachments.metadata(actor, reference);
    media[0] = 43;
    expect((await artifacts.attachments.read(actor, reference)).content[0]).toBe(43);
    const originalBytes = media;
    const shorter = media.subarray(0, 72000);
    media = shorter;
    const attachment = async (action: string, input: unknown) =>
      (await artifacts.entries.get(action)!(input)) as Record<string, unknown>;
    expect(await attachment('attachment.metadata', { id: reference })).toMatchObject({
      sizeBytes: shorter.length,
      originalFile: true,
      digest: 'sha256:' + sha256BytesHex(shorter)
    });
    expect(
      await artifacts.readMedia(actor, {
        kind: 'attachment',
        attachmentId: reference,
        mediaType: previous.mediaType,
        byteSize: previous.sizeBytes,
        digest: previous.digest
      })
    ).toMatchObject({ data: shorter.toString('base64') });
    const opened = await attachment('attachment.read.open', { id: reference });
    expect(opened.sizeBytes).toBe(shorter.length);
    const countOpens = () => calls.filter(({ operation }) => operation === 'original.open').length;
    const openedCount = countOpens();
    const bytes = Buffer.from(shorter);
    media = originalBytes;
    media[0] = 42;
    replies.set('original.open', { status: 'completed', sizeBytes: 16 * 1024 * 1024 + 1 });
    for (const offset of [0, 65536]) {
      const chunk = await attachment('attachment.read', { readId: opened.readId, offset });
      expect(chunk.data).toBe(bytes.subarray(offset, offset + 65536).toString('base64'));
      expect(chunk.done).toBe(offset > 0);
    }
    await attachment('attachment.read.close', { readId: opened.readId });
    expect(countOpens()).toBe(openedCount);
    await expect(artifacts.attachments.read(actor, reference)).rejects.toMatchObject({
      code: 'document_not_found'
    });
    replies.delete('original.open');
    expect((await artifacts.attachments.metadata(actor, reference)).sizeBytes).toBe(media.length);
    current = null;
    await expect(artifacts.attachments.read(actor, reference)).rejects.toMatchObject({
      code: 'document_not_found'
    });
    current = account;
    await artifacts.artifacts.remove(actor.tenantId, reference);
    expect(calls.filter(({ operation }) => operation === 'original.release')).toHaveLength(1);
    expect(native.blobs.size).toBe(beforeOriginal);
    replies.set('file.pick', {
      status: 'completed',
      linkOriginals: true,
      files: [
        { name: 'first.txt', mediaType: 'text/plain', sizeBytes: 50000 },
        { name: 'second.txt', mediaType: 'text/plain', sizeBytes: 40000 }
      ]
    });
    const noOriginal = { status: 'failed', code: 'file_original_unavailable' };
    const publishCopy = vi.spyOn(artifacts.attachments, 'publish');
    expect(await perform('file.pick', {})).toEqual(noOriginal);
    expect(calls.filter(({ operation }) => operation === 'original.release')).toHaveLength(2);
    expect(native.blobs.size).toBe(beforeOriginal);
    replies.delete('file.pick');
    expect(await perform('file.pick', {})).toEqual(noOriginal);
    replies.set('file.pick', noOriginal);
    expect(await perform('file.pick', {})).toEqual(noOriginal);
    expect(publishCopy).not.toHaveBeenCalled();
    const copy = {
      status: 'completed',
      sizeBytes: media.length,
      name: 'copy.txt',
      mediaType: 'text/plain'
    };
    replies.set('file.pick', { ...copy, linkOriginals: false });
    expect(await perform('file.pick', {})).toEqual(noOriginal);
    expect(publishCopy).not.toHaveBeenCalled();
    replies.set('file.pick', copy);
    media[0] = 55;
    const copyJob = await call('device.start', {
      action: 'file.pick',
      input: {},
      importCopy: true
    });
    expect(started()).not.toHaveProperty('linkOriginals');
    const copied = await call('device.poll', copyJob);
    await call('device.cancel', copyJob);
    media[0] = 42;
    expect(copied.attachmentId).toEqual(expect.any(String));
    expect(publishCopy).toHaveBeenCalledOnce();
    expect(native.blobs.size).toBe(beforeOriginal + 1);
    expect((await artifacts.attachments.read(actor, String(copied.attachmentId))).content[0]).toBe(
      55
    );
    await artifacts.artifacts.remove(actor.tenantId, String(copied.attachmentId));
    publishCopy.mockRestore();
    replies.delete('file.pick');
    const starts = calls.filter((call) => call.operation === 'start').length;
    expect(await call('device.start', { action: 'share.receive', input: {} })).toMatchObject({
      ok: false
    });
    expect(calls.filter((call) => call.operation === 'start')).toHaveLength(starts);
    const sessionExpiry = new Date(now + 60000).toISOString();
    for (const [client, invoke] of [
      [iosHost, iosCall],
      [host, call]
    ] as const) {
      client.bindOwnerSession(owner.ownerId, sessionExpiry);
      const listing = await invoke('device.start', {
        action: 'folder.list',
        input: { ref: folder.ref }
      });
      expect(started()).toMatchObject({
        action: 'folder.list',
        accountScope: owner.ownerId,
        input: { preview: true }
      });
      await invoke('device.cancel', listing);
      const request =
        client === iosHost
          ? { action: 'photo.fetch', input: { ref: 'private-photo' } }
          : { action: 'folder.fetch', input: { ref: folder.ref, path: 'private/image.jpg' } };
      const preview = () => invoke('device.start', { ...request, preview: true });
      const publish = vi.spyOn(artifacts.attachments, 'publish');
      const agreed = {
        status: 'completed',
        sizeBytes: media.length,
        mediaType: 'image/jpeg',
        name: 'image.jpg'
      };
      const { id } = await preview();
      expect(started()).toMatchObject({ ...request, input: { ...request.input, preview: true } });
      expect(started()).not.toHaveProperty('approved');
      expect(started()).not.toHaveProperty('agentRead');
      replies.set(request.action, { status: 'pending' });
      expect(await invoke('device.poll', { id, offset: 0 })).toEqual({ status: 'pending' });
      replies.set(request.action, agreed);
      const chunk = async (offset: number) =>
        mobileDeviceImagePreview.parse((await invoke('device.poll', { id, offset })).preview);
      const head = await chunk(0);
      expect(head).toMatchObject({ offset: 0, nextOffset: 65536, done: false });
      const tail = await chunk(head.nextOffset);
      expect(tail).toMatchObject({ offset: 65536, nextOffset: media.length, done: true });
      expect(Buffer.concat([head, tail].map(({ data }) => Buffer.from(data, 'base64')))).toEqual(
        media
      );
      expect(calls.at(-1)?.operation).toBe('release');
      expect(await invoke('device.poll', { id, offset: 0 })).toMatchObject({ ok: false });
      const history = await perform('accesses.read', { actions: [request.action] });
      const logged = mobileAccessRecord
        .array()
        .parse(history.records)
        .filter((entry) => entry.receipt?.requestId === id);
      expect(logged).toMatchObject([
        { count: 1, receipt: { status: 'completed', source: { kind: 'manual' } } }
      ]);
      expect(JSON.stringify(logged)).not.toMatch(/private|image.jpg|preview/);
      const cancelled = await preview();
      await invoke('device.poll', cancelled);
      await invoke('device.cancel', cancelled);
      expect(calls.at(-1)?.operation).toBe('release');
      const stale = await preview();
      await invoke('device.poll', { ...stale, offset: 0 });
      if (client === iosHost) {
        client.bindOwnerSession();
        client.bindOwnerSession(owner.ownerId, sessionExpiry);
      } else client.revokeFolders();
      const before = calls.length;
      expect(await invoke('device.poll', { ...stale, offset: 65536 })).not.toHaveProperty(
        'preview'
      );
      expect(await invoke('device.poll', { ...(await preview()), offset: 1 })).toMatchObject({
        status: 'failed'
      });
      const signedOut = await preview();
      current = null;
      expect(await invoke('device.poll', signedOut)).toMatchObject({ ok: false });
      expect(calls.at(-1)?.operation).toBe('release');
      current = account;
      for (const invalid of [{ mediaType: 'video/mp4' }, { sizeBytes: 16 * 1024 * 1024 + 1 }]) {
        replies.set(request.action, { ...agreed, ...invalid });
        expect(await invoke('device.poll', { ...(await preview()), offset: 0 })).toMatchObject({
          status: 'failed'
        });
      }
      expect(calls.slice(before).some((call) => call.operation === 'read')).toBe(false);
      const original = (file: Record<string, unknown>) =>
        invoke('device.start', {
          action: 'folder.fetch',
          input: { ref: folder.ref, path: 'notes.txt' },
          file
        });
      const digest = 'a'.repeat(64);
      const metadata = {
        status: 'completed',
        name: 'notes.txt',
        mediaType: 'text/plain',
        sizeBytes: media.length,
        digest,
        writable: client === iosHost,
        canOpen: client === host
      };
      replies.set('folder.fetch', metadata);
      const handle = await original({ mode: 'read' });
      const first = mobileDeviceFileChunk.parse((await invoke('device.poll', handle)).file);
      expect(first).toMatchObject({ digest, offset: 0, nextOffset: 65536, done: false });
      replies.set('folder.fetch', { ...metadata, digest: 'b'.repeat(64) });
      expect(await invoke('device.poll', { ...handle, offset: first.nextOffset })).toMatchObject({
        status: 'failed'
      });
      replies.set('folder.fetch', { ...metadata, sizeBytes: 0 });
      expect(await invoke('device.poll', await original({ mode: 'read' }))).toMatchObject({
        status: 'completed',
        file: { digest, done: true, data: '', sizeBytes: 0 }
      });
      const replace = { mode: 'replace', expectedDigest: digest, text: '私人内容' };
      if (client === iosHost) {
        const save = await original(replace);
        expect(started()).toMatchObject({
          input: {
            file: {
              mode: 'replace',
              expectedDigest: digest,
              data: Buffer.from(replace.text).toString('base64')
            }
          }
        });
        const saved = { status: 'completed', digest: 'c'.repeat(64) };
        replies.set('folder.fetch', saved);
        expect(await invoke('device.poll', save)).toEqual(saved);
        const records = await perform('accesses.read', { actions: ['folder.fetch'] });
        expect(JSON.stringify(records)).not.toMatch(/私人内容|notes\.txt|private|a{64}/);
        expect(await original({ mode: 'open' })).toMatchObject({ ok: false });
      } else {
        expect(await original(replace)).toMatchObject({ ok: false });
        replies.set('folder.fetch', { status: 'opened' });
        expect(await invoke('device.poll', await original({ mode: 'open' }))).toEqual({
          status: 'opened'
        });
      }
      replies.delete('folder.fetch');
      expect(publish).not.toHaveBeenCalled();
      publish.mockRestore();
      replies.delete(request.action);
    }
    const latestBinding = (name: string) =>
      calls.filter((c) => c.operation === name + '.session').at(-1)?.input;
    const nativeInput = () => calls.filter((c) => c.operation === 'start').length;
    const deviceCall = async (
      invoke: typeof call,
      action: string,
      input: Record<string, unknown>,
      target?: Record<string, string>
    ) => {
      const launch = await invoke('device.start', { action, input, ...(target ? { target } : {}) });
      if (!launch.id) return launch;
      const output = await invoke('device.poll', { id: launch.id });
      await invoke('device.cancel', { id: launch.id });
      return output;
    };
    host.bindOwnerSession(owner.ownerId, sessionExpiry);
    iosHost.bindOwnerSession(owner.ownerId, sessionExpiry);
    await host.restorePersonalSessions();
    await iosHost.restorePersonalSessions();
    expect(latestBinding('assistant')).toEqual({});
    expect(latestBinding('screenTime')).toEqual({});
    const androidAssistant = (await (await admit('assistant.status'))()).binding;
    const iosTime = (await (await iosAdmit('screenTime.status'))()).binding;
    const assistantPin = {
      ownerId: owner.ownerId,
      installationId: androidAssistant.installationId
    };
    const timePin = { ownerId: owner.ownerId, installationId: iosTime.installationId };
    await expect(
      host.assertReadback(smsRun, 'device.assistant.status', async () => ({}))
    ).rejects.toThrow('device_tool_authorization_unavailable');
    await expect(
      iosHost.assertReadback(smsRun, 'device.screenTime.status', async () => ({}))
    ).rejects.toThrow('device_tool_authorization_unavailable');
    const personalPin = async (
      register: typeof admit,
      action:
        | 'health.steps'
        | 'launcher.status'
        | 'usb.pick'
        | 'systemSearch.status'
        | 'installer.status'
        | 'screening.status'
        | 'dialer.status'
        | 'nfcTag.status'
        | 'wifiSetup.status'
        | 'wifiNetwork.status'
        | 'ble.status'
        | 'magnifier.status'
        | 'devicePolicy.status'
        | 'phoneApp.status'
        | 'messageApp.status'
        | 'carrier.status'
    ) => ({
      ownerId: owner.ownerId,
      installationId: (await (await register(action))()).binding.installationId
    });
    const systemSearchPin = await personalPin(iosAdmit, 'systemSearch.status');
    const launcherPin = await personalPin(admit, 'launcher.status');
    const usb = await personalPin(admit, 'usb.pick');
    expect(host.tools.some((tool) => tool.id === 'device.usb.pick')).toBe(false);
    await expect(host.assertReadback(smsRun, 'device.usb.pick', async () => ({}))).rejects.toThrow(
      'device_tool_authorization_unavailable'
    );
    const usbStarts = nativeInput();
    for (const pin of [undefined, launcherPin, { ...usb, ownerId: newEntityId() }])
      expect(await deviceCall(call, 'usb.pick', {}, pin)).toMatchObject({ ok: false });
    expect(await deviceCall(call, 'usb.pick', { vendorId: 1 }, usb)).toMatchObject({ ok: false });
    expect(nativeInput()).toBe(usbStarts);
    const usbDevice = {
      vendorId: 1234,
      productId: 4321,
      deviceClass: 0,
      interfaces: [{ interfaceClass: 3, subclass: 1, protocol: 2 }]
    };
    const usbResult = { status: 'completed', data: { device: usbDevice } };
    replies.set('usb.pick', usbResult);
    expect(await deviceCall(call, 'usb.pick', {}, usb)).toEqual(usbResult);
    expect(started()).toEqual({
      action: 'usb.pick',
      accountScope: owner.ownerId,
      personal: true,
      input: {}
    });
    for (const device of [
      { ...usbDevice, serialNumber: 'private serial' },
      { ...usbDevice, interfacesTruncated: true },
      { ...usbDevice, interfaces: Array(33).fill(usbDevice.interfaces[0]) },
      { ...usbDevice, interfaces: [{ ...usbDevice.interfaces[0], protocol: 256 }] }
    ]) {
      replies.set('usb.pick', { status: 'completed', data: { device } });
      expect(await deviceCall(call, 'usb.pick', {}, usb)).toMatchObject({ status: 'failed' });
    }
    replies.set('usb.read', {
      status: 'completed',
      data: { devices: [usbDevice], truncated: false }
    });
    expect(await perform('usb.read', {})).toMatchObject({ status: 'failed' });
    const usbRecords = (await perform('accesses.read', { actions: ['usb.pick'] })).records;
    expect(JSON.stringify(usbRecords)).not.toMatch(/vendorId|productId|serial|protocol|interfaces/);
    for (const [action, input, good, bad] of [
      [
        'systemSearch.status',
        {},
        { enabled: true, legacy: true },
        { enabled: false, legacy: true }
      ],
      ['systemSearch.set', { enabled: true }, { enabled: true }, { enabled: false }],
      [
        'launcher.status',
        {},
        { pinned: ['photo', 'file'], widgets: 2 },
        { pinned: ['file', 'file'], widgets: 2 }
      ]
    ] as const) {
      const android = action === 'launcher.status';
      const invoke = android ? call : iosCall;
      const runtime = android ? host : iosHost;
      const pin = android ? launcherPin : systemSearchPin;
      expect(runtime.tools.some((tool) => tool.id === 'device.' + action)).toBe(false);
      await expect(
        runtime.assertReadback(smsRun, 'device.' + action, async () => ({}))
      ).rejects.toThrow('device_tool_authorization_unavailable');
      const before = nativeInput();
      for (const invalid of [undefined, assistantPin, { ...pin, ownerId: 'someone-else' }])
        expect(await deviceCall(invoke, action, input, invalid)).toMatchObject({ ok: false });
      expect(await deviceCall(invoke, action, { ...input, approved: true }, pin)).toMatchObject({
        ok: false
      });
      expect(nativeInput()).toBe(before);
      replies.set(action, { status: 'completed', data: good });
      expect(await deviceCall(invoke, action, input, pin)).toMatchObject({
        status: 'completed',
        data: good
      });
      expect(started()).toEqual({ action, accountScope: owner.ownerId, personal: true, input });
      replies.set(action, { status: 'completed', data: bad });
      expect(await deviceCall(invoke, action, input, pin)).toMatchObject({ status: 'failed' });
    }
    expect(
      (await perform('accesses.read', { actions: ['systemSearch.set'] })).records
    ).toContainEqual(
      expect.objectContaining({
        scope: { enabled: true },
        receipt: expect.objectContaining({ status: 'completed' })
      })
    );
    for (const [action, status] of [
      ['shortcut.pin', 'opened'],
      ['widget.pin', 'opened'],
      ['tile.add', 'completed']
    ] as const) {
      const input = action === 'widget.pin' ? {} : { destination: 'photos' };
      const before = nativeInput();
      for (const invalid of [
        { destination: 'home' },
        { destination: 'https://example.org' },
        { destination: 'photo', text: 'draft' },
        { destination: 'draftFile' }
      ])
        expect(await deviceCall(call, action, invalid, launcherPin)).toMatchObject({ ok: false });
      expect(await deviceCall(call, action, input, systemSearchPin)).toMatchObject({ ok: false });
      expect(nativeInput()).toBe(before);
      replies.set(action, { status: 'completed' });
      expect(await deviceCall(call, action, input, launcherPin)).toMatchObject({ status });
      expect(started()).toEqual({ action, input });
      const tool = host.tools.find((item) => item.id === 'device.' + action)!;
      expect(await tool.run(input, await runOf(tool.id))).toMatchObject({ status });
      expect(started()).toEqual({ action, input });
      const log = await perform('accesses.read', { actions: [action] });
      expect(log.records).toMatchObject([
        expect.objectContaining({ scope: input, receipt: expect.objectContaining({ status }) }),
        expect.objectContaining({ scope: input, receipt: expect.objectContaining({ status }) })
      ]);
      replies.set(action, { status: 'cancelled' });
      expect(await deviceCall(call, action, {}, launcherPin)).toMatchObject({
        status: 'cancelled'
      });
    }
    for (const outcome of ['added', 'exists']) {
      const data = { outcome };
      replies.set('tile.add', { status: 'completed', data });
      expect(await deviceCall(call, 'tile.add', { destination: 'file' }, launcherPin)).toEqual({
        status: 'completed',
        data
      });
      const history = await perform('accesses.read', { actions: ['tile.add'] });
      expect(mobileAccessRecord.array().parse(history.records)[0]).toMatchObject({
        scope: { destination: 'file', feedback: data },
        receipt: { status: 'completed' }
      });
    }
    replies.set('tile.add', { status: 'opened', data: { outcome: 'added' } });
    expect(await deviceCall(call, 'tile.add', {}, launcherPin)).toEqual({ status: 'failed' });
    const focus = 'focus.do-not-disturb';
    const dnd = {
      key: focus,
      previous: true,
      current: true,
      ownRule: 'inactive',
      filter: 'priority'
    };
    const focusRequest = { key: focus, value: false };
    replies.set('settings.set', { status: 'completed', data: dnd });
    expect(await perform('settings.set', focusRequest)).toEqual({ status: 'completed', data: dnd });
    const panel = { key: 'network.wifi', previous: false, current: true };
    replies.set('settings.open', { status: 'completed', data: panel });
    expect(await perform('settings.open', { key: panel.key })).toEqual({
      status: 'opened',
      data: panel
    });
    for (const data of [
      { ...panel, key: 'network.bluetooth' },
      { ...panel, ownRule: 'active' },
      { ...panel, current: 42 }
    ]) {
      replies.set('settings.open', { status: 'completed', data });
      expect(await perform('settings.open', { key: panel.key })).toEqual({ status: 'opened' });
    }
    const settingsHistory = mobileAccessRecord
      .array()
      .parse(
        (await perform('accesses.read', { actions: ['settings.set', 'settings.open'] })).records
      );
    expect(settingsHistory.filter((row) => row.scope.feedback)).toMatchObject([
      {
        action: 'settings.open',
        scope: { settingKey: panel.key, feedback: panel },
        receipt: { status: 'opened' }
      },
      {
        action: 'settings.set',
        scope: { settingKey: focus, feedback: dnd },
        receipt: { status: 'completed' }
      }
    ]);
    for (const data of [panel, { ...dnd, filter: 'other' }, { ...dnd, ownRule: 'granted' }]) {
      replies.set('settings.set', { status: 'completed', data });
      expect(await perform('settings.set', focusRequest)).toMatchObject({ status: 'failed' });
    }
    replies.set('settings.read', {
      status: 'completed',
      data: { settings: [{ key: focus, value: true, ownRule: 'inactive', filter: 'alarms' }] }
    });
    expect(await perform('settings.read', { keys: [focus] })).toEqual(replies.get('settings.read'));
    const week = { startAt: '2026-12-01T00:00:00Z', endAt: '2026-12-08T00:00:00Z' };
    const bySource = { ...week, includeSources: true };
    for (const apple of [false, true]) {
      const invoke = apple ? iosCall : call;
      const pin = await personalPin(apple ? iosAdmit : admit, 'health.steps');
      const before = nativeInput();
      for (const invalid of [
        { ...week, includeSources: false },
        { ...week, approved: true },
        { ...week, onDeviceOnly: true },
        { ...week, startAt: week.endAt },
        { ...week, endAt: '2026-12-08T00:00:00.001Z' }
      ])
        expect(await deviceCall(invoke, 'health.steps', invalid, pin)).toMatchObject({ ok: false });
      for (const wrong of [undefined, assistantPin, { ...pin, ownerId: 'somebody-else' }])
        expect(await deviceCall(invoke, 'health.steps', week, wrong)).toMatchObject({ ok: false });
      expect(nativeInput()).toBe(before);
      const steps = {
        unit: 'steps',
        value: 0,
        sources: ['Synthetic Watch'],
        sourcesTruncated: true
      };
      replies.set('health.steps', { status: 'completed', data: steps });
      expect(await deviceCall(invoke, 'health.steps', week, pin)).toMatchObject({
        status: 'failed'
      });
      expect(await deviceCall(invoke, 'health.steps', bySource, pin)).toMatchObject({
        status: 'completed',
        data: steps
      });
      expect(started().input).toEqual({
        startMs: Date.parse(week.startAt),
        endMs: Date.parse(week.endAt),
        includeSources: true,
        onDeviceOnly: true
      });
      if (!apple) {
        const history = await perform('accesses.read', { actions: ['health.steps'] });
        expect(history.records).toContainEqual(
          expect.objectContaining({
            scope: expect.objectContaining({
              ...bySource,
              hasReading: true,
              sourceCount: 1,
              sourcesTruncated: true
            }),
            count: 1
          })
        );
        expect(JSON.stringify(history.records)).not.toMatch(/Synthetic Watch|"value"/u);
      }
      replies.set('health.steps', { status: 'completed', data: { unit: 'steps' } });
      expect((await deviceCall(invoke, 'health.steps', week, pin)).data).toEqual({ unit: 'steps' });
      if (!apple)
        expect(
          (await perform('accesses.read', { actions: ['health.steps'] })).records
        ).toContainEqual(
          expect.objectContaining({
            scope: expect.objectContaining({ ...week, hasReading: false }),
            count: 0
          })
        );
      for (const invalid of [
        { ...steps, sources: ['App', 'App'] },
        { ...steps, sources: ['a\u202eb'] },
        { ...steps, sources: ['a\nb'] },
        { ...steps, value: -1 },
        { ...steps, value: 0.2 },
        { unit: 'steps', sourcesTruncated: true },
        { unit: 'steps', sources: ['Watch'] }
      ]) {
        replies.set('health.steps', { status: 'completed', data: invalid });
        expect(await deviceCall(invoke, 'health.steps', bySource, pin)).toMatchObject({
          status: 'failed'
        });
      }
      for (const [kind, unit] of [
        ['heartRate', 'bpm'],
        ['weight', 'kg'],
        ['sleep', 'minutes'],
        ['workout', 'minutes']
      ] as const) {
        const input = { ...bySource, kind };
        const data = { unit, count: 8, value: 68.764, sources: ['Synthetic Watch'] };
        replies.set('health.summary', { status: 'completed', data });
        expect((await deviceCall(invoke, 'health.summary', input, pin)).data).toEqual(data);
        for (const bad of [
          { ...data, unit: unit === 'kg' ? 'minutes' : 'kg' },
          { ...data, count: 0 },
          { unit, count: 2 }
        ]) {
          replies.set('health.summary', { status: 'completed', data: bad });
          expect(await deviceCall(invoke, 'health.summary', input, pin)).toMatchObject({
            status: 'failed'
          });
        }
      }
      if (!apple) {
        const history = await perform('accesses.read', { actions: ['health.summary'] });
        expect(history.records).toContainEqual(
          expect.objectContaining({
            scope: expect.objectContaining({
              ...bySource,
              kind: 'weight',
              hasReading: true,
              sourceCount: 1
            }),
            count: 1
          })
        );
        expect(JSON.stringify(history.records)).not.toMatch(/Synthetic Watch|68\.764/u);
      }
      replies.set('health.steps', { status: 'completed', data: steps });
      const runtime = apple ? iosHost : host;
      const measure = runtime.tools.find((tool) => tool.id === 'device.health.steps')!;
      expect(
        await measure.run(bySource, await runOf(measure.id, apple ? iosRegistry : plugins))
      ).toMatchObject({ status: 'completed', data: steps });
      expect(started().input).not.toHaveProperty('onDeviceOnly');
      expect(accesses.at(-1)).toMatchObject({
        action: 'health.steps',
        domain: apple ? 'ios-health' : 'android-health',
        count: 1,
        scope: { ...bySource, hasReading: true, sourceCount: 1 }
      });
      expect(JSON.stringify(accesses.at(-1))).not.toMatch(/Synthetic Watch|"value"/u);
    }
    for (const [kind, status, action, valid, invalid] of [
      [
        'nfcTag',
        { enabled: true },
        'nfcTag.write',
        { kind: 'text', bytes: 28, replaced: true, verified: true },
        { kind: 'text', bytes: 28, replaced: true, verified: false }
      ],
      [
        'wifiSetup',
        { connected: true, validated: false },
        'wifiSetup.save',
        { outcome: 'exists', target: 'different' },
        { outcome: 'saved', target: 'matched', ssid: 'private' }
      ],
      [
        'wifiNetwork',
        { connected: null, canJoin: true },
        'wifiNetwork.join',
        { connected: true, canJoin: true, result: 'submitted' },
        { connected: false, canJoin: true, result: 'verified' }
      ],
      [
        'ble',
        { enabled: null, connectGranted: false, scanGranted: false },
        'ble.battery',
        { name: 'test peripheral', level: 0 },
        { name: 'test peripheral', level: 101 }
      ]
    ] as const) {
      const apple = kind === 'wifiNetwork';
      const invoke = apple ? iosCall : call;
      const runtime = apple ? iosHost : host;
      const key = `${kind}.status` as const;
      const pin = await personalPin(apple ? iosAdmit : admit, key);
      const before = nativeInput();
      for (const args of [
        { text: 'do not write' },
        { kind: 'url', url: 'https://example.org' },
        { overwrite: true },
        { ssid: 'hidden network' },
        { password: 'secret' },
        { approved: true },
        { address: 'test peripheral' }
      ]) {
        expect(await deviceCall(invoke, action, args, pin)).toMatchObject({ ok: false });
      }
      expect(await deviceCall(invoke, action, {})).toMatchObject({ ok: false });
      expect(await deviceCall(invoke, key, {}, assistantPin)).toMatchObject({ ok: false });
      expect(nativeInput()).toBe(before);
      replies.set(key, { status: 'completed', data: status });
      expect(await deviceCall(invoke, key, {}, pin)).toMatchObject({
        status: 'completed',
        data: status
      });
      replies.set(action, { status: 'completed', data: valid });
      expect(await deviceCall(invoke, action, {}, pin)).toEqual({
        status: 'completed',
        data: valid
      });
      expect(started()).toEqual({ action, personal: true, accountScope: owner.ownerId, input: {} });
      const log = await perform('accesses.read', { actions: [key, action] });
      expect(log.records).toHaveLength(1);
      if (kind === 'nfcTag') expect(log.records).toMatchObject([{ scope: { tagWrite: valid } }]);
      if (kind === 'wifiSetup')
        expect(log.records).toMatchObject([
          { scope: { wifiSave: 'exists', wifiTarget: 'different' } }
        ]);
      if (apple) expect(log.records).toMatchObject([{ scope: { wifiJoin: 'submitted' } }]);
      expect(JSON.stringify(log.records)).not.toMatch(
        /test peripheral|secret|ssid|level|canJoin|connectGranted/u
      );
      if (kind === 'ble') {
        for (const levels of [[0, 100], [45, 45], Array(8).fill(10)]) {
          const data = { name: 'test peripheral', levels };
          replies.set(action, { status: 'completed', data });
          expect(await deviceCall(invoke, action, {}, pin)).toEqual({ status: 'completed', data });
        }
        for (const extra of [
          { levels: [9] },
          { levels: Array(9).fill(11) },
          { levels: [0, 101] },
          { levels: [20, 30], level: 50 },
          { levels: [20, 30], address: 'private' }
        ]) {
          replies.set(action, { status: 'completed', data: { name: 'test peripheral', ...extra } });
          expect(await deviceCall(invoke, action, {}, pin)).toMatchObject({ status: 'failed' });
        }
        const batteryHistory = await perform('accesses.read', { actions: [action] });
        expect(JSON.stringify(batteryHistory.records)).not.toMatch(
          /test peripheral|level|address|private/
        );
      }
      replies.set(action, { status: 'completed', data: invalid });
      expect(await deviceCall(invoke, action, {}, pin)).toMatchObject({ status: 'failed' });
      replies.set(action, { status: 'completed', data: valid });
      const pending = await invoke('device.start', { action, input: {}, target: pin });
      runtime.setPersonalSession(kind, false);
      runtime.setPersonalSession(kind, true);
      expect(await invoke('device.poll', { id: pending.id })).toMatchObject({
        status: 'failed',
        code:
          kind === 'nfcTag'
            ? 'nfc_session_expired'
            : kind === 'ble'
              ? 'ble_session_expired'
              : 'wifi_session_expired'
      });
      await invoke('device.cancel', { id: pending.id });
      if (kind === 'nfcTag') {
        tagRelease = 'failed';
        const interrupted = await invoke('device.start', { action, input: {}, target: pin });
        runtime.setPersonalSession(kind, false);
        runtime.setPersonalSession(kind, true);
        expect(await invoke('device.poll', interrupted)).toEqual({
          status: 'failed',
          code: 'nfc_unverified'
        });
        tagRelease = 'completed';
        const unpolled = await invoke('device.start', { action, input: {}, target: pin });
        expect(await invoke('device.cancel', unpolled)).toEqual({ status: 'failed' });
        const written = await perform('accesses.read', { actions: [action] });
        for (const [requestId, failureCode] of [
          [pending.id, 'nfc_session_expired'],
          [interrupted.id, 'nfc_unverified']
        ]) {
          expect(written.records).toContainEqual(
            expect.objectContaining({
              receipt: expect.objectContaining({ requestId, status: 'failed', failureCode })
            })
          );
        }
        expect(written.records).toContainEqual(
          expect.objectContaining({
            receipt: expect.objectContaining({
              requestId: unpolled.id,
              status: 'failed',
              failureCode: 'nfc_unverified'
            })
          })
        );
      }
      if (kind === 'wifiSetup') {
        replies.set('wifiSetup.settings', { status: 'completed', data: valid });
        expect(await deviceCall(invoke, 'wifiSetup.settings', {}, pin)).toEqual({
          status: 'opened'
        });
      }
    }
    const trackSwitched = { outcome: 'confirmed', state: 'playing', trackChanged: true };
    const paused = { outcome: 'confirmed', state: 'paused' };
    const submitted = { outcome: 'submitted', state: 'unknown' };
    replies.set('music.status', { status: 'completed', data: { state: 'stopped' } });
    expect(await deviceCall(iosCall, 'music.status', {})).toMatchObject({
      status: 'completed',
      data: { state: 'stopped' }
    });
    expect(await deviceCall(call, 'music.status', {})).toMatchObject({ ok: false });
    expect(await deviceCall(iosCall, 'music.status', { ref: '999' })).toMatchObject({ ok: false });
    for (const action of ['music.control', 'media.control']) {
      const apple = action === 'music.control';
      const client = apple ? iosCall : call;
      const target = apple ? {} : { packageName: 'com.example.player' };
      const play = apple ? { command: 'play', ref: '123456789' } : { command: 'play' };
      for (const [control, reading, valid] of [
        [{ command: 'pause' }, paused, true],
        [play, { outcome: 'confirmed', state: 'playing' }, true],
        [{ command: 'next' }, trackSwitched, true],
        [{ command: 'previous' }, submitted, true],
        [{ command: 'next' }, paused, false],
        [{ command: 'pause' }, trackSwitched, false],
        [play, paused, false],
        [{ command: 'previous' }, { ...submitted, trackChanged: true }, false],
        [{ command: 'pause' }, { ...paused, title: 'private' }, false]
      ] as const) {
        replies.set(action, { status: 'completed', data: reading });
        const result = await deviceCall(client, action, { ...target, ...control });
        expect(result).toMatchObject(
          valid ? { status: 'completed', data: reading } : { status: 'failed' }
        );
      }
      const unpolled = await client('device.start', {
        action,
        input: { ...target, command: 'pause' }
      });
      expect(await client('device.cancel', unpolled)).toEqual({ status: 'opened' });
      const history = await perform('accesses.read', { actions: [action] });
      expect(history.records).toContainEqual(
        expect.objectContaining({
          receipt: expect.objectContaining({ requestId: unpolled.id, status: 'opened' })
        })
      );
      expect(history.records).toContainEqual(
        expect.objectContaining({ scope: { command: 'next', playback: trackSwitched } })
      );
      expect(history.records).toContainEqual(
        expect.objectContaining({ scope: { command: 'previous', playback: submitted } })
      );
      expect(JSON.stringify(history.records)).not.toMatch(/private|example\.player|123456789/u);
    }
    for (const reading of [paused, submitted]) {
      replies.set('music.control', { status: 'completed', data: reading });
      expect(
        await deviceCall(iosCall, 'music.control', { command: 'queue', ref: '429' })
      ).toMatchObject({ status: reading === paused ? 'failed' : 'completed' });
    }
    const magnifierPin = await personalPin(admit, 'magnifier.status');
    const policyPin = await personalPin(admit, 'devicePolicy.status');
    const initialZoom = { connected: true, scale: 1, active: false, controlled: false };
    const zoomed = { ...initialZoom, scale: 2, active: true, controlled: true };
    const request = { scope: 'work', blocked: false };
    const otherPolicy = { scope: 'work', captureBlocked: false, captureEnforced: true };
    const launches = nativeInput();
    for (const [action, input, target] of [
      ['magnifier.set', { scale: 2 }, undefined],
      ['magnifier.set', { scale: 1.5 }, magnifierPin],
      ['magnifier.settings', { approved: true }, magnifierPin],
      ['magnifier.reset', {}, policyPin],
      ['devicePolicy.capture', { blocked: false }, policyPin],
      ['devicePolicy.capture', request, magnifierPin],
      ['devicePolicy.capture', { ...request, scope: 'personal' }, policyPin],
      ['devicePolicy.capture', { ...request, personal: true }, policyPin]
    ] as const)
      expect(await deviceCall(call, action, input, target)).toMatchObject({ ok: false });
    expect(nativeInput()).toBe(launches);
    replies.set('magnifier.settings', { status: 'completed' });
    expect(await deviceCall(call, 'magnifier.settings', {}, magnifierPin)).toEqual({
      status: 'opened'
    });
    replies.set('magnifier.set', { status: 'completed', data: zoomed });
    expect(await deviceCall(call, 'magnifier.set', { scale: 2 }, magnifierPin)).toMatchObject({
      status: 'completed',
      data: zoomed
    });
    expect(started()).toMatchObject({
      personal: true,
      accountScope: owner.ownerId,
      input: { scale: 2 }
    });
    expect(started()).not.toHaveProperty('approved');
    for (const data of [
      initialZoom,
      { ...zoomed, controlled: false },
      { ...zoomed, body: 'untrusted' }
    ]) {
      replies.set('magnifier.set', { status: 'completed', data });
      expect(await deviceCall(call, 'magnifier.set', { scale: 2 }, magnifierPin)).toMatchObject({
        status: 'failed'
      });
    }
    replies.set('magnifier.reset', { status: 'completed', data: initialZoom });
    expect(await deviceCall(call, 'magnifier.reset', {}, magnifierPin)).toEqual({
      status: 'completed',
      data: initialZoom
    });
    for (const data of [
      { ...otherPolicy, scope: 'device' },
      { ...otherPolicy, captureBlocked: true }
    ]) {
      replies.set('devicePolicy.capture', { status: 'completed', data });
      expect(await deviceCall(call, 'devicePolicy.capture', request, policyPin)).toMatchObject({
        status: 'failed',
        code: 'policy_unverified'
      });
    }
    replies.set('devicePolicy.capture', { status: 'completed', data: otherPolicy });
    expect(await deviceCall(call, 'devicePolicy.capture', request, policyPin)).toMatchObject({
      status: 'completed',
      data: otherPolicy
    });
    const policyHistory = await perform('accesses.read', {
      actions: ['devicePolicy.capture', 'devicePolicy.status']
    });
    expect(policyHistory.records).toContainEqual(
      expect.objectContaining({
        scope: { management: 'work', blocked: false, captureEnforced: true }
      })
    );
    const pendingPolicy = await call('device.start', {
      action: 'devicePolicy.capture',
      input: request,
      target: policyPin
    });
    host.setPersonalSession('devicePolicy', false);
    host.setPersonalSession('devicePolicy', true);
    expect(await call('device.poll', { id: pendingPolicy.id })).toMatchObject({
      status: 'failed',
      code: 'policy_session_expired'
    });
    await call('device.cancel', { id: pendingPolicy.id });
    const screeningPin = await personalPin(admit, 'screening.status');
    const installerPin = await personalPin(admit, 'installer.status');
    const dialerPin = await personalPin(iosAdmit, 'dialer.status');
    for (const [kind, state] of [
      [
        'phoneApp',
        {
          held: true,
          additionalGrants: ['camera', 'contacts.read'],
          notificationsEnabled: true,
          fullScreenAllowed: false,
          canCall: true
        }
      ],
      [
        'messageApp',
        {
          held: true,
          additionalGrants: ['camera', 'contacts.read'],
          notificationsEnabled: false,
          canRead: true,
          canSend: false
        }
      ],
      [
        'carrier',
        { configured: true, notification: 'authorized', sms: true, mms: true, rcs: false }
      ]
    ] as const) {
      const apple = kind === 'carrier';
      const invoke = apple ? iosCall : call;
      const pin = await personalPin(apple ? iosAdmit : admit, `${kind}.status`);
      const before = nativeInput();
      for (const action of ['status', 'settings', 'open', ...(!apple ? ['request'] : [])]) {
        for (const [args, which] of [
          [{}, undefined],
          [{}, assistantPin],
          [{ number: '2025550142', message: 'private' }, pin]
        ] as const)
          expect(await deviceCall(invoke, kind + '.' + action, args, which)).toMatchObject({
            ok: false
          });
      }
      expect(nativeInput()).toBe(before);
      replies.set(kind + '.status', { status: 'completed', data: state });
      expect(await deviceCall(invoke, kind + '.status', {}, pin)).toMatchObject({
        status: 'completed',
        data: state
      });
      replies.set(kind + '.status', { status: 'completed', data: { ...state, body: 'private' } });
      expect(await deviceCall(invoke, kind + '.status', {}, pin)).toMatchObject({
        status: 'failed'
      });
      if (!apple) {
        for (const additionalGrants of [['private'], ['camera', 'camera']]) {
          replies.set(kind + '.status', {
            status: 'completed',
            data: { ...state, additionalGrants }
          });
          expect(await deviceCall(invoke, kind + '.status', {}, pin)).toMatchObject({
            status: 'failed'
          });
        }
        replies.set(kind + '.request', { status: 'completed', data: { ...state, held: false } });
        expect(await deviceCall(invoke, kind + '.request', {}, pin)).toMatchObject({
          status: 'failed'
        });
        replies.set(kind + '.request', { status: 'completed', data: state });
        expect(await deviceCall(invoke, kind + '.request', {}, pin)).toMatchObject({
          status: 'completed',
          data: state
        });
      }
      for (const action of ['open', 'settings']) {
        replies.set(kind + '.' + action, { status: 'completed', data: { body: 'private' } });
        expect(await deviceCall(invoke, kind + '.' + action, {}, pin)).toEqual({
          status: 'opened'
        });
      }
      expect(latestBinding(kind)).toMatchObject({ accountScope: owner.ownerId });
      const log = await perform('accesses.read', {
        actions: ['open', 'settings', 'status'].map((action) => kind + '.' + action)
      });
      expect(log.records).toHaveLength(2);
      expect(JSON.stringify(log.records)).not.toMatch(
        /private|2025550142|notificationsEnabled|additionalGrants/
      );
    }
    const rule = { number: '+12025550123', label: 'private label', decision: 'silence' };
    const currentRule = { ...rule, ref: 'screening:sample' };
    const screening = { held: true, rules: [currentRule], recent: [] };
    const fromNative = nativeInput();
    for (const [invoke, action, input, target] of [
      [call, 'screening.save', rule, undefined],
      [call, 'screening.status', {}, installerPin],
      [call, 'screening.save', { ...rule, number: '*123#' }, screeningPin],
      [call, 'installer.install', { url: 'https://example.org/file.apk' }, installerPin],
      [call, 'installer.install', {}, { ...installerPin, ownerId: newEntityId() }],
      [iosCall, 'dialer.call', { number: '911' }, dialerPin],
      [iosCall, 'dialer.history', {}, timePin],
      [iosCall, 'installer.jobs', {}, installerPin],
      [call, 'dialer.call', { number: rule.number }, dialerPin]
    ] as const)
      expect(await deviceCall(invoke, action, input, target)).toMatchObject({ ok: false });
    expect(nativeInput()).toBe(fromNative);
    replies.set('screening.save', { status: 'completed', data: screening });
    expect(await deviceCall(call, 'screening.save', rule, screeningPin)).toMatchObject({
      status: 'completed',
      data: screening
    });
    expect(latestBinding('screening')).toMatchObject({ accountScope: owner.ownerId });
    for (const [action, input, data] of [
      ['screening.save', { ...rule, decision: 'reject' }, screening],
      ['screening.save', currentRule, screening],
      ['screening.remove', { ref: currentRule.ref }, screening],
      ['screening.status', {}, { ...screening, rules: [currentRule, currentRule] }],
      [
        'screening.status',
        {},
        {
          ...screening,
          recent: [{ ref: currentRule.ref, at: new Date(now).toISOString(), decision: 'reject' }]
        }
      ],
      ['screening.request', {}, { ...screening, held: false }]
    ] as const) {
      replies.set(action, { status: 'completed', data });
      expect(await deviceCall(call, action, input, screeningPin)).toMatchObject({
        status: 'failed'
      });
    }
    replies.set('screening.remove', {
      status: 'completed',
      data: { held: false, rules: [], recent: [] }
    });
    expect(
      await deviceCall(call, 'screening.remove', { ref: currentRule.ref }, screeningPin)
    ).toMatchObject({ status: 'completed' });
    const submitInstall = async (ref?: string, state = 'completed') => {
      const open = await call('device.start', {
        action: 'installer.install',
        input: {},
        target: installerPin
      });
      expect(started()).toMatchObject({ accountScope: owner.ownerId, jobRef: open.id });
      replies.set('installer.install', {
        status: 'completed',
        data: { ref: ref ?? open.id, state }
      });
      const result = await call('device.poll', { id: open.id });
      await call('device.cancel', { id: open.id });
      return result;
    };
    expect(await submitInstall(newEntityId())).toMatchObject({ status: 'failed' });
    expect(await submitInstall(undefined, 'queued')).toMatchObject({ status: 'failed' });
    const installed = await submitInstall();
    expect(installed).toMatchObject({ status: 'completed' });
    const installation = {
      ref: (installed.data as { ref: string }).ref,
      state: 'completed',
      packageName: 'org.example.private',
      versionCode: '12',
      createdAt: new Date(now).toISOString()
    };
    replies.set('installer.jobs', {
      status: 'completed',
      data: { jobs: [installation], truncated: false }
    });
    expect(
      await deviceCall(call, 'installer.jobs', { ref: installation.ref }, installerPin)
    ).toMatchObject({ status: 'completed' });
    expect(
      await deviceCall(call, 'installer.jobs', { ref: newEntityId() }, installerPin)
    ).toMatchObject({ status: 'failed' });
    replies.set('dialer.call', { status: 'completed' });
    expect(
      await deviceCall(
        iosCall,
        'dialer.call',
        { number: rule.number, line: newEntityId() },
        dialerPin
      )
    ).toEqual({ status: 'opened' });
    const historyItem = {
      ref: newEntityId(),
      at: new Date(now).toISOString(),
      number: rule.number,
      direction: 'incoming',
      status: 'missed',
      durationSeconds: 0
    };
    replies.set('dialer.history', {
      status: 'completed',
      data: { calls: [historyItem], truncated: false }
    });
    expect(await deviceCall(iosCall, 'dialer.history', {}, dialerPin)).toMatchObject({
      status: 'completed',
      data: { calls: [historyItem] }
    });
    for (const revokedBy of ['stop', 'logout']) {
      const { id } = await iosCall('device.start', {
        action: 'dialer.history',
        input: {},
        target: dialerPin
      });
      expect(await iosCall('device.poll', { id })).toMatchObject({
        data: { calls: [historyItem] }
      });
      if (revokedBy === 'stop') iosHost.setPersonalSession('dialer', false);
      else {
        iosHost.bindOwnerSession();
        iosHost.bindOwnerSession(owner.ownerId, sessionExpiry);
      }
      iosHost.setPersonalSession('dialer', true);
      expect(await iosCall('device.poll', { id })).toEqual({
        status: 'failed',
        code: 'dialer_session_expired'
      });
    }
    replies.set('dialer.history', {
      status: 'completed',
      data: { calls: [{ ...historyItem, contact: 'private label' }], truncated: false }
    });
    expect(await deviceCall(iosCall, 'dialer.history', {}, dialerPin)).toMatchObject({
      status: 'failed'
    });
    for (const key of ['installer', 'dialer'])
      expect(latestBinding(key)).toMatchObject({ accountScope: owner.ownerId });
    const communicationLog = await perform('accesses.read', {
      actions: [
        'installer.install',
        'installer.jobs',
        'dialer.history',
        'dialer.call',
        'screening.save',
        'screening.remove'
      ]
    });
    expect(JSON.stringify(communicationLog)).not.toMatch(/12025550123|private|screening:sample/);
    expect(communicationLog.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'dialer.call',
          receipt: expect.objectContaining({ status: 'opened' })
        }),
        expect.objectContaining({
          action: 'installer.install',
          receipt: expect.objectContaining({
            jobRef: installation.ref,
            requestId: installation.ref,
            jobState: 'completed'
          })
        })
      ])
    );
    const before = nativeInput();
    for (const target of [undefined, timePin, { ...assistantPin, ownerId: newEntityId() }])
      expect(await deviceCall(call, 'assistant.request', {}, target)).toMatchObject({ ok: false });
    expect(
      await deviceCall(iosCall, 'screenTime.configure', { minutes: 0 }, timePin)
    ).toMatchObject({ ok: false });
    expect(
      await deviceCall(iosCall, 'screenTime.configure', { minutes: 1440 }, timePin)
    ).toMatchObject({ ok: false });
    expect(await deviceCall(iosCall, 'screenTime.stop', {}, assistantPin)).toMatchObject({
      ok: false
    });
    expect(nativeInput()).toBe(before);
    replies.set('assistant.status', { status: 'completed', data: { held: false } });
    expect(await deviceCall(call, 'assistant.status', {}, assistantPin)).toEqual({
      status: 'completed',
      data: { held: false }
    });
    replies.set('assistant.request', { status: 'completed', data: { held: false } });
    expect(await deviceCall(call, 'assistant.request', {}, assistantPin)).toMatchObject({
      status: 'failed'
    });
    // A role can be removed before the next collector tick. Reset the cursors
    // as soon as the settings result confirms the grant, only for this owner.
    const inbox = new DeviceSignalStore(sqliteEngine(db));
    const otherOwner = newEntityId();
    await inbox.advance(otherOwner, 'sms', now);
    for (const source of ['sms', 'calls'] as const) await inbox.advance(owner.ownerId, source, now);
    replies.set('assistant.request', { status: 'completed', data: { held: true } });
    expect(await deviceCall(call, 'assistant.request', {}, assistantPin)).toMatchObject({
      status: 'completed',
      data: { held: true }
    });
    for (const source of ['sms', 'calls'] as const)
      expect(await inbox.seen(owner.ownerId, source)).toBeUndefined();
    expect(await inbox.seen(otherOwner, 'sms')).toBe(now);
    expect(started()).toMatchObject({ accountScope: owner.ownerId, input: {} });
    replies.set('assistant.settings', { status: 'completed' });
    expect(await deviceCall(call, 'assistant.settings', {}, assistantPin)).toEqual({
      status: 'opened'
    });
    const selected = { pending: true, text: 'private selection from another app' };
    replies.set('assistant.take', { status: 'completed', data: selected });
    const claim = await call('device.start', { action: 'assistant.take', input: {} });
    expect(await call('device.poll', { id: claim.id })).toEqual({
      status: 'completed',
      data: selected
    });
    expect(await call('device.poll', { id: claim.id })).toEqual({
      status: 'completed',
      data: { pending: false }
    });
    await call('device.cancel', { id: claim.id });
    const racing = await call('device.start', { action: 'assistant.take', input: {} });
    const racingPolls = await Promise.all(
      Array.from({ length: 3 }, () => call('device.poll', { id: racing.id }))
    );
    expect(
      racingPolls.filter((result) => JSON.stringify(result).includes(selected.text))
    ).toHaveLength(1);
    await call('device.cancel', { id: racing.id });
    claimExpired = true;
    expect(await deviceCall(call, 'assistant.take', {})).toEqual({
      status: 'failed',
      code: 'assistant_session_expired'
    });
    claimExpired = false;
    for (const data of [
      { ...selected, app: 'private' },
      { ...selected, pending: false },
      { pending: true, text: ' '.repeat(40) },
      { pending: true, text: 'x'.repeat(2001) }
    ]) {
      replies.set('assistant.take', { status: 'completed', data });
      expect(await deviceCall(call, 'assistant.take', {})).toMatchObject({ status: 'failed' });
    }
    const monitoring = {
      authorization: 'approved',
      notification: 'denied',
      monitoring: true,
      minutes: 30,
      selection: { apps: 2, categories: 0, domains: 0 },
      thresholdReached: true
    };
    replies.set('screenTime.configure', { status: 'completed', data: monitoring });
    expect(await deviceCall(iosCall, 'screenTime.configure', { minutes: 30 }, timePin)).toEqual({
      status: 'completed',
      data: monitoring
    });
    expect(
      await deviceCall(iosCall, 'screenTime.configure', { minutes: 60 }, timePin)
    ).toMatchObject({ status: 'failed' });
    for (const data of [
      { ...monitoring, authorization: 'denied' },
      { ...monitoring, token: 'private' },
      { ...monitoring, selection: { apps: 0, categories: 0, domains: 0 } },
      { ...monitoring, monitoring: false }
    ]) {
      replies.set('screenTime.status', { status: 'completed', data });
      expect(await deviceCall(iosCall, 'screenTime.status', {}, timePin)).toMatchObject({
        status: 'failed'
      });
    }
    const off = { monitoring: false, authorization: 'notDetermined', notification: 'authorized' };
    replies.set('screenTime.status', { status: 'completed', data: { ...off, canStop: true } });
    expect(await deviceCall(iosCall, 'screenTime.status', {}, timePin)).toMatchObject({
      status: 'completed',
      data: { canStop: true }
    });
    replies.set('screenTime.stop', { status: 'completed', data: monitoring });
    expect(await deviceCall(iosCall, 'screenTime.stop', {}, timePin)).toMatchObject({
      status: 'failed'
    });
    replies.set('screenTime.stop', { status: 'completed', data: off });
    expect(await deviceCall(iosCall, 'screenTime.stop', {}, timePin)).toMatchObject({
      status: 'completed',
      data: off
    });
    for (const kind of ['assistant', 'screenTime'])
      expect(latestBinding(kind)).toEqual({
        accountScope: owner.ownerId,
        expiresAt: Date.parse(sessionExpiry)
      });
    const privateHistory = await perform('accesses.read', {
      actions: [
        'assistant.request',
        'assistant.take',
        'assistant.status',
        'screenTime.configure',
        'screenTime.status'
      ]
    });
    expect(JSON.stringify(privateHistory.records)).not.toMatch(
      /private|thresholdReached|monitoring|categories|screenTime.status|assistant.status/
    );
    expect(privateHistory.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'assistant.request',
          receipt: expect.objectContaining({ source: { kind: 'manual' }, status: 'completed' })
        }),
        expect.objectContaining({
          action: 'screenTime.configure',
          receipt: expect.objectContaining({ status: 'completed' })
        })
      ])
    );
    host.bindOwnerSession(newEntityId(), sessionExpiry);
    expect(latestBinding('share')).toEqual({});
    expect(latestBinding('assistant')).toEqual({});
    for (const key of ['installer', 'screening']) expect(latestBinding(key)).toEqual({});
    expect(await deviceCall(call, 'assistant.take', {})).toMatchObject({
      status: 'failed',
      code: 'assistant_session_expired'
    });
    host.bindOwnerSession(owner.ownerId, sessionExpiry);
    await host.restorePersonalSessions();
    expect(latestBinding('share')).toEqual({});
    expect(latestBinding('assistant')).toMatchObject({ accountScope: owner.ownerId });
    await plugins.service.disable(
      pluginActor,
      androidAssistant.installationId,
      androidAssistant.controlVersion
    );
    await iosRegistry.service.disable(pluginActor, iosTime.installationId, iosTime.controlVersion);
    expect(latestBinding('assistant')).toEqual({});
    expect(latestBinding('screenTime')).toEqual({});
    await host.restorePersonalSessions();
    await iosHost.restorePersonalSessions();
    expect(await call('device.describe')).toMatchObject({ assistantPending: false });
    expect(await deviceCall(call, 'assistant.take', {})).toMatchObject({ ok: false });
    expect(await deviceCall(iosCall, 'screenTime.status', {}, timePin)).toMatchObject({
      ok: false
    });
    expect(latestBinding('assistant')).toEqual({});
    expect(latestBinding('screenTime')).toEqual({});
    // If the person withdraws consent after a system change, keep its outcome but not the values.
    for (const [action, params, status, data] of [
      ['settings.open', { key: panel.key }, 'opened', panel],
      ['settings.set', focusRequest, 'completed', dnd]
    ] as const) {
      await perform('scope.write', { domain: 'recipients', scope: {} });
      const tool = host.tools.find((entry) => entry.id === 'device.' + action)!;
      const run = await runOf(tool.id);
      replies.set(action, { status: 'completed', data });
      expect(await tool.run(params, run)).toMatchObject({ status, data, sensitivity: 'L2' });
      authorize.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
        await perform('scope.write', { domain: 'recipients', scope: { models: [] } });
        return false;
      });
      expect(await tool.run(params, run)).toEqual({ status });
    }
    await perform('scope.write', { domain: 'recipients', scope: {} });
    await perform('scope.write', { domain: 'sms', scope: { serviceOnly: true } });
    const message = {
      ref: 'mms:1',
      at: new Date(now).toISOString(),
      number: '10086',
      subject: '验证码 321654',
      body: '有效期五分钟',
      attachments: 0,
      direction: 'received'
    };
    replies.set('mms.read', {
      status: 'completed',
      records: [message, { ...message, ref: 'mms:2', number: '+12025550100' }]
    });
    const mms = host.tools.find((item) => item.id === 'device.mms.read')!;
    const mmsRun = await runOf(mms.id);
    const resultMms = await mms.run({}, mmsRun);
    expect(resultMms).toMatchObject({
      status: 'completed',
      trust: 'external',
      sensitivity: 'L2',
      records: [{ subject: '••••', body: '••••', redacted: true }]
    });
    expect(JSON.stringify(resultMms)).not.toMatch(/321654|12025550100/);
    const oldScope = (accesses.at(-1) as { scope: unknown }).scope;
    await expect(
      host.assertReadback(mmsRun, mms.id, async () => {
        await perform('scope.write', { domain: 'recipients', scope: { models: [] } });
        await perform('scope.write', { domain: 'recipients', scope: {} });
        return oldScope;
      })
    ).rejects.toThrow('model_not_allowed');

    current = null;
    expect(
      await call('device.start', { action: 'share.text', input: { text: 'hello' } })
    ).toMatchObject({ ok: false });
  } finally {
    iosHost.close();
    await iosComposition.dispose();
    host.close();
    await composition.dispose();
    await artifacts.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
