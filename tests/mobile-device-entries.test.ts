import { Context } from '@keeco/cordis';
import { openComposition, mobileProfile } from '@keeco/plugins/composition/portable';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { CapabilityPermissions, SqliteCapabilityPermissionStorage } from '@keeco/execution-plane';
import { openTrustedPluginRegistry } from '../apps/mobile/host/trusted-plugin-registry.js';
import { registerDeviceBundles } from '../apps/mobile/host/trusted-device-bundles.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  mobileDeviceActions,
  mobileDevicePayloads
} from '../packages/contracts/src/mobile-device.js';
import { openTrustedDevice } from '../apps/mobile/host/trusted-device-entries.js';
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
  expect(start('sms.read', {})).toBe(false);
  expect(start('clipboard.read', {})).toBe(false);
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
  let invalidCalendar = false;
  const facility: TrustedDeviceFacility = {
    call(operation, raw) {
      const input = JSON.parse(raw);
      calls.push({ operation, input });
      let value: unknown = null;
      if (operation === 'describe') value = { actions: Object.keys(mobileDeviceActions) };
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
  const plugins = await openTrustedPluginRegistry({
    platform: 'android',
    driver: db,
    runs,
    permissions,
    resolve: async () => current,
    composition
  });
  const admit = await registerDeviceBundles(plugins, facility, () => true);
  const host = openTrustedDevice(
    facility,
    artifacts.attachments,
    async () => current,
    () => now,
    undefined,
    admit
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
    expect(await call('device.start', { action: 'sms.read', input: {} })).toMatchObject({
      ok: false
    });
    expect(calls).toHaveLength(0);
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
    expect(await plugins.components.resolve(principal, tool)).not.toEqual(component);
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
