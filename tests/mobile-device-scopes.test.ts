import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { applyDeviceDataSchema } from '@keeco/local-schema';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import { mobileAccessRecord, type MobileDeviceSignalSource } from '@keeco/contracts/mobile-device';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  DeviceAccessLog,
  deviceAccessLogTable,
  type DeviceOperation
} from '../apps/mobile/host/device-access-log.js';
import {
  DeviceSignalStore,
  deviceSignalCursorsTable,
  deviceSignalsTable
} from '../apps/mobile/host/device-signals.js';
import {
  DeviceScopeStore,
  deviceScopesTable,
  scopeSummary
} from '../apps/mobile/host/device-scopes.js';

const owner = newEntityId();
const other = newEntityId();
const now = new Date('2026-01-02T12:00:00.000Z');
let file: string;
let db: SqliteDatabase;
let signals: DeviceSignalStore;
let scopes: DeviceScopeStore;
let log: DeviceAccessLog;

async function open() {
  db = await SqliteDatabase.open(file);
  await applyDeviceDataSchema(db, {
    scopes: deviceScopesTable,
    signals: deviceSignalsTable,
    cursors: deviceSignalCursorsTable,
    accesses: deviceAccessLogTable
  });
  const engine = sqliteEngine(db);
  signals = new DeviceSignalStore(engine);
  scopes = new DeviceScopeStore(engine);
  log = new DeviceAccessLog(engine);
}

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-device-scopes-'));
  file = join(dir, 'owner.sqlite');
  await open();
  return async () => {
    vi.restoreAllMocks();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  };
});

function operation(): DeviceOperation {
  return {
    action: 'scope.write',
    count: 1,
    scope: {},
    receipt: {
      requestId: newEntityId(),
      platform: 'android',
      deviceId: newEntityId(),
      component: {
        packageKey: '@keeco/plugins/android-device-actions',
        packageId: newEntityId(),
        installationId: newEntityId(),
        packageDigest: 'sha256:' + 'a'.repeat(64),
        controlVersion: 1,
        componentId: 'host',
        resourceId: newEntityId()
      },
      source: { kind: 'manual' },
      status: 'completed'
    }
  };
}

function take(
  ownerId: string,
  sources: readonly MobileDeviceSignalSource[],
  limit: number,
  isCurrent?: () => boolean
) {
  return signals.take(ownerId, sources, limit, isCurrent, now.getTime());
}

function notice(app: string, at = now.toISOString()) {
  return {
    app,
    appName: 'Bank',
    at,
    ref: 'notification-ref',
    text: 'private content',
    title: 'Notice'
  };
}

async function queue(source: MobileDeviceSignalSource, ownerId = owner) {
  await signals.advance(ownerId, source, now.getTime());
  await signals.add(
    ownerId,
    source,
    'example',
    now.toISOString(),
    source === 'notifications' ? notice('private.a') : { number: '10086', text: 'private content' }
  );
}

it('records previous and new scope without saving the selected calendar, model or app in history', async () => {
  const change = { operation: operation() };
  await scopes.write(owner, 'recipients', { models: ['private-model'] }, now, change);
  expect(change.operation.scope).toEqual({
    domain: 'recipients',
    selectedCount: 1,
    previous: { domain: 'recipients', selectedCount: 0 }
  });
  await scopes.write(owner, 'calendar', { calendars: ['private-calendar'] }, now);
  const calendar = operation();
  await scopes.write(owner, 'calendar', { calendars: [] }, now, { operation: calendar });
  expect(calendar.scope).toEqual({
    domain: 'calendar',
    selectedCount: 0,
    previous: { domain: 'calendar', selectedCount: 1 }
  });
  const notifications = operation();
  await scopes.write(owner, 'notifications', { apps: ['private.app'], subscribed: true }, now, {
    operation: notifications
  });
  expect(notifications.scope).toEqual({
    domain: 'notifications',
    selectedCount: 1,
    subscribed: true,
    previous: { domain: 'notifications', selectedCount: 0, subscribed: false }
  });
  const history = mobileAccessRecord.array().parse(await log.recent(owner, ['scope.write'], 10));
  expect(history).toHaveLength(3);
  for (const entry of [change.operation, calendar, notifications])
    expect(history).toContainEqual(expect.objectContaining(entry));
  expect(JSON.stringify(history)).not.toContain('private');
  expect(await log.recent(other, ['scope.write'], 10)).toEqual([]);
  expect(scopeSummary('location', { approximate: true })).toEqual({
    domain: 'location',
    approximate: true
  });
  expect(scopeSummary('calls', {})).toEqual({ domain: 'calls', subscribed: false });
});

it('pins selections per account and domain across restarts, including defaults and legacy rows', async () => {
  const legacy = { calendars: ['private-calendar'] };
  await db.query('INSERT INTO device_scopes(owner_id,domain,scope,updated_at) VALUES (?,?,?,?)', [
    owner,
    'calendar',
    JSON.stringify(legacy),
    now.toISOString()
  ]);
  const first = await scopes.readSelection(owner, 'calendar');
  expect(first.limits).toEqual(legacy);
  expect((await scopes.readSelection(other, 'calendar')).version).not.toBe(first.version);
  const notifications = await scopes.readSelection(owner, 'notifications');
  expect(notifications.limits).toEqual({ apps: [] });
  expect(notifications.version).not.toBe(first.version);
  await db.close();
  await open();
  expect(await scopes.readSelection(owner, 'calendar')).toEqual(first);
  expect(await scopes.readSelection(owner, 'notifications')).toEqual(notifications);
  vi.spyOn(DeviceAccessLog.prototype, 'add').mockRejectedValueOnce(new Error('log_failed'));
  await expect(
    scopes.write(owner, 'calendar', { calendars: [] }, now, { operation: operation() })
  ).rejects.toThrow('log_failed');
  expect(await scopes.readSelection(owner, 'calendar')).toEqual(first);
  await scopes.write(owner, 'calendar', { calendars: [] }, now);
  await scopes.write(owner, 'calendar', legacy, now);
  expect((await scopes.readSelection(owner, 'calendar')).version).not.toBe(first.version);
  expect(await scopes.readSelection(owner, 'notifications')).toEqual(notifications);
});

it('summarizes legacy selections on display without fabricating a readback version', async () => {
  const receipt = operation().receipt;
  await db.query(
    'INSERT INTO device_access_log(owner_id,id,action,scope,count,truncated,at) VALUES (?,?,?,?,?,?,?)',
    [
      owner,
      newEntityId(),
      'systemNotifications.read',
      JSON.stringify({ receipt, app: 'private.app', apps: ['private.app'], limit: 8 }),
      0,
      0,
      now.toISOString()
    ]
  );
  const [old] = await log.recent(owner, ['systemNotifications.read'], 1);
  expect(old?.scope).toEqual({ selectedCount: 1, limit: 8 });
  expect(old?.receipt).toEqual(receipt);
  await log.add(
    owner,
    { action: 'calendar.read', scope: { calendars: ['private', 'private'] }, count: 0 },
    now
  );
  const saved = await db.query('SELECT scope FROM device_access_log WHERE action=?', [
    'calendar.read'
  ]);
  expect(JSON.parse(String(saved.rows[0]?.scope))).toEqual({ selectedCount: 1 });
});

it('rolls the scope, old cursor, inbox and history back together on a logging failure', async () => {
  const previous = { days: 30, serviceOnly: false, subscribed: true };
  await scopes.write(owner, 'sms', previous, now);
  await queue('sms');
  const add = DeviceAccessLog.prototype.add;
  vi.spyOn(DeviceAccessLog.prototype, 'add').mockImplementationOnce(async function (
    this: DeviceAccessLog,
    ...args
  ) {
    await add.apply(this, args);
    throw new Error('cannot_commit_log');
  });
  const change = { operation: operation() };
  await expect(scopes.write(owner, 'sms', { serviceOnly: true }, now, change)).rejects.toThrow(
    'cannot_commit_log'
  );
  expect(change.operation.scope).toEqual({});
  expect(await scopes.read(owner, 'sms')).toEqual(previous);
  expect(await signals.seen(owner, 'sms')).toBe(now.getTime());
  expect((await take(owner, ['sms'], 1)).signals).toHaveLength(1);
  expect(await log.recent(owner, ['scope.write'], 10)).toEqual([]);
});

it.each([
  ['sms', { serviceOnly: false }, { serviceOnly: true }],
  ['sms', { serviceOnly: true }, {}],
  ['calls', { days: 30 }, { days: 3 }],
  ['calls', {}, { days: 7 }],
  ['notifications', { apps: ['private.a', 'private.b'] }, { apps: ['private.b'] }],
  ['notifications', { apps: ['private.a'] }, { apps: ['private.b'] }]
] as const)(
  'invalidates only the changed %s selection even without a receipt',
  async (source, before, after) => {
    const sibling = source === 'sms' ? 'calls' : 'sms';
    await scopes.write(owner, source, { ...before, subscribed: true }, now);
    await queue(source);
    await scopes.write(other, source, { ...before, subscribed: true }, now);
    await queue(source, other);
    await queue(sibling);
    await scopes.write(owner, source, { ...after, subscribed: true }, now);
    expect(await signals.seen(owner, source)).toBeUndefined();
    expect((await take(owner, [source], 1)).signals).toEqual([]);
    expect(await signals.seen(other, source)).toBe(now.getTime());
    expect((await take(other, [source], 1)).signals).toHaveLength(1);
    expect(await signals.seen(owner, sibling)).toBe(now.getTime());
    expect((await take(owner, [sibling], 1)).signals).toHaveLength(1);
  }
);

it('keeps a reordered app selection and a paused queue but clears a withdrawn subscription', async () => {
  await scopes.write(
    owner,
    'notifications',
    { subscribed: true, apps: ['private.a', 'private.b'] },
    now
  );
  await queue('notifications');
  await scopes.write(
    owner,
    'notifications',
    { subscribed: true, apps: ['private.b', 'private.a'] },
    now
  );
  expect((await take(owner, ['notifications'], 1)).signals).toHaveLength(1);
  await scopes.write(owner, 'sms', { subscribed: true, days: 3 }, now);
  await queue('sms');
  await scopes.write(owner, 'sms', { subscribed: true, days: 30 }, now);
  await signals.pause(owner, 'sms');
  expect(await signals.seen(owner, 'sms')).toBeUndefined();
  expect((await take(owner, ['sms'], 1)).signals).toHaveLength(1);
  await queue('sms');
  const change = { operation: operation() };
  await scopes.write(owner, 'sms', { days: 30 }, now, change);
  expect(change.operation.scope).toEqual({
    domain: 'sms',
    days: 30,
    serviceOnly: false,
    subscribed: false,
    previous: { domain: 'sms', days: 30, serviceOnly: false, subscribed: true }
  });
  expect(await signals.seen(owner, 'sms')).toBeUndefined();
  expect((await take(owner, ['sms'], 1)).signals).toEqual([]);
});

it('reuses an inbox only under the exact same grant across restarts and clears on revocation', async () => {
  await scopes.write(owner, 'sms', { subscribed: true }, now);
  await queue('sms');
  await signals.reconcileGrant(owner, 'sms', 'original');
  expect((await take(owner, ['sms'], 1)).signals).toEqual([]);
  await queue('sms');
  await queue('calls');
  await queue('sms', other);
  await db.close();
  await open();
  await signals.reconcileGrant(owner, 'sms', 'original');
  expect(await signals.seen(owner, 'sms')).toBe(now.getTime());
  await signals.reconcileGrant(owner, 'sms', 'after-restart');
  expect(await signals.seen(owner, 'sms')).toBeUndefined();
  expect((await take(owner, ['sms'], 1)).signals).toEqual([]);
  expect((await take(owner, ['calls'], 1)).signals).toHaveLength(1);
  expect((await take(other, ['sms'], 1)).signals).toHaveLength(1);
  await queue('sms');
  await signals.reconcileGrant(owner, 'sms', undefined);
  expect(await signals.seen(owner, 'sms')).toBeUndefined();
  expect((await take(owner, ['sms'], 1)).signals).toEqual([]);
  expect(await scopes.read(owner, 'sms')).toEqual({ subscribed: true });
});

it('delivers a queued item only once to concurrent readers', async () => {
  await queue('sms');
  const reads = await Promise.all([take(owner, ['sms'], 1), take(owner, ['sms', 'calls'], 1)]);
  expect(reads.flatMap((item) => item.signals)).toHaveLength(1);
});

it('rechecks old SMS senders and masks pending codes before taking a service-only page', async () => {
  await scopes.write(owner, 'sms', { subscribed: true, serviceOnly: true }, now);
  for (const [index, number] of [undefined, '', 'personal', '+12025550100', '10086'].entries()) {
    await signals.add(owner, 'sms', String(index), now.toISOString(), {
      number,
      body: '验证码 123456'
    });
  }
  await db.close();
  await open();
  const page = await take(owner, ['sms'], 1);
  expect(page).toMatchObject({
    more: false,
    signals: [{ record: { number: '10086', body: '••••', redacted: true } }]
  });
  expect(JSON.stringify(page)).not.toContain('123456');
  expect((await take(owner, ['sms'], 10)).signals).toEqual([]);
});

it('rechecks the captured generation inside the transaction before writing or consuming', async () => {
  let current = true;
  const valid = () => current;
  const add = signals.add(owner, 'sms', 'stale', now.toISOString(), { ref: 'stale' }, valid);
  const advance = signals.advance(owner, 'sms', now.getTime(), valid);
  current = false;
  expect(await add).toBe(false);
  await advance;
  expect(await signals.seen(owner, 'sms')).toBeUndefined();
  current = true;
  expect(
    await signals.add(
      owner,
      'sms',
      'current',
      now.toISOString(),
      { ref: 'new', number: '10086' },
      valid
    )
  ).toBe(true);
  await signals.advance(owner, 'sms', now.getTime() + 1, valid);
  expect(await signals.seen(owner, 'sms')).toBe(now.getTime() + 1);
  const pending = take(owner, ['sms'], 10, valid);
  current = false;
  await expect(pending).rejects.toThrow('device_scope_changed');
  current = true;
  expect((await take(owner, ['sms'], 10, valid)).signals).toMatchObject([
    { record: { ref: 'new' } }
  ]);
});

it('rechecks rolling time windows before pagination, respects offsets and permanently removes expired items', async () => {
  const instant = '2026-01-01T12:00:00.000Z';
  const expired = '2026-01-01T19:59:59.999+08:00';
  await scopes.write(owner, 'sms', { days: 1, subscribed: true }, now);
  await scopes.write(owner, 'calls', { days: 1, subscribed: true }, now);
  for (const source of ['sms', 'calls'] as const) {
    await signals.add(owner, source, 'expired', expired, { at: expired });
    await signals.add(owner, source, 'edge', instant, { at: instant });
  }
  const page = await take(owner, ['sms', 'calls'], 1);
  expect(page).toMatchObject({ signals: [{ at: instant }], more: true });
  const next = await take(owner, ['sms', 'calls'], 1);
  expect(next).toMatchObject({ signals: [{ at: instant }], more: false });
  expect(next.signals[0]?.source).not.toBe(page.signals[0]?.source);
  await scopes.write(owner, 'sms', { subscribed: true }, now);
  await scopes.write(owner, 'calls', { days: 30, subscribed: true }, now);
  expect((await take(owner, ['sms', 'calls'], 10)).signals).toEqual([]);
});

it('checks the actual notification app before taking a page and rejects missing or unlisted apps', async () => {
  await scopes.write(owner, 'notifications', { apps: ['private.a'], subscribed: true }, now);
  const old = '2026-01-01T12:00:00.000Z';
  await signals.add(owner, 'notifications', 'bad', old, notice('private.b', old));
  await signals.add(owner, 'notifications', 'missing', old, { at: old });
  await signals.add(owner, 'notifications', 'good', now.toISOString(), notice('private.a'));
  await signals.add(
    owner,
    'notifications',
    'late',
    '2026-01-02T12:00:01.000Z',
    notice('private.b')
  );
  expect(await take(owner, ['notifications'], 1)).toMatchObject({
    signals: [{ source: 'notifications', record: { app: 'private.a' } }],
    more: false
  });
  expect((await take(owner, ['notifications'], 10)).signals).toEqual([]);
});

it('rolls a take back if its authorization changes while filtering or removing the page', async () => {
  await queue('sms');
  const valid = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  await expect(take(owner, ['sms'], 1, valid)).rejects.toThrow('device_scope_changed');
  expect((await take(owner, ['sms'], 1)).signals).toHaveLength(1);
});
