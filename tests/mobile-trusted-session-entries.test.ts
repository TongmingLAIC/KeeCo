import type { TrustedFacilities } from '../apps/mobile/src/trusted-abi.js';
import { mobileTestSecrets } from './helpers/mobile-secrets.js';
import { nativeBytes } from './helpers/mobile-artifact-native.js';
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  mobileAccessRecord,
  mobileDeviceActions,
  mobileDeviceHosted,
  personalDeviceKinds
} from '@keeco/contracts/mobile-device';
import { readDeviceOperations } from '../apps/mobile/host/device-operations.js';
import { receiveMobileTransferredResult } from '@keeco/contracts/mobile-transfer';
import { builtinModelServiceRegistrations } from '@keeco/contracts/omniroute/model-service-setup.generated';
import { isEntityId, newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteSessionStore } from '@keeco/session';
import {
  TRUSTED_HOST_ABI,
  adoptTrustedBundle,
  type TrustedBundleGlobal,
  type TrustedEngineHost,
  type TrustedHostTimer
} from '../apps/mobile/host/trusted-engine-host.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';
import { openTrustedTodoReminders } from '../packages/plugins/src/modules/personal-todos/mobile-reminders.js';
import notifications from '../packages/plugins/src/modules/notifications/contributions/mobile.host.js';
import { readHostBundle } from '../packages/plugins/src/composition/host-bundle.js';

/**
 * Phase 5b durable conversation-slice verification (2026-10-23): the trusted
 * bundle's session/model entries run the SAME SQLite owners the desktop
 * composition uses, on the ONE driver the identity authority claimed. These
 * assertions pin the durable, authorized, honest behavior:
 *
 *  - `session.create` mints a UUID v7 id INSIDE the trusted owner and adds
 *    the owner membership itself; `session.list` returns it; a fresh engine
 *    over the SAME file (the app's real restart path) still lists the SAME
 *    session — durable persistence, not an in-memory mirror;
 *  - a second bootstrap on the restarted engine resolves the SAME account
 *    (one authoritative default) and the session stays reachable;
 *  - `session.history` answers the persisted items (honestly empty until the
 *    execution stage appends) and REFUSES a foreign/unknown session id with
 *    a typed failure, never an empty fake success;
 *  - `model.provider.save` / `model.model.save` / `model.settings.save` run
 *    the REAL catalog service: provider with a WRITE-ONLY api key (sealed by
 *    the host secrets facility), registered model, account-keyed preference
 *    — all durable across a real engine restart, with the plaintext key
 *    NEVER appearing in any settlement;
 *  - an `apiKey` in the preference payload is REFUSED typed — keys belong to
 *    `model.provider.save` only;
 *  - `session.list` paginates at 50 with a REAL cursor when more durable
 *    sessions exist — inside a bare realm that has no TextEncoder, no
 *    TextDecoder and no Buffer;
 *  - `agent.catalog` reports the ONE native built-in agent with a COMPUTED
 *    availability verdict (fresh realm: no model configured, no fetch →
 *    executionAvailable false with both gaps named in `missing`);
 *  - malformed payloads fail `trusted_payload_invalid`, and no settlement
 *    ever carries SQL text or the session token.
 *
 * WRITTEN, NOT RUN during development (repository freeze rule); the
 * supervisor's unified verification executes it against the freshly built
 * `dist-trusted/trusted-identity.js`.
 */

const BUNDLE_FILE = join(process.cwd(), 'apps/mobile/dist-trusted/trusted-identity.js');
const SETTINGS = { sessionTtlMs: 60_000, rememberMeTtlMs: 600_000 };

const cryptoFacility = {
  getRandomValues(bytes: Uint8Array): Uint8Array {
    return webcrypto.getRandomValues(bytes);
  },
  sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  },
  randomUrlSafeToken(): string {
    return randomBytes(32).toString('base64url');
  }
};

const nodeTimer: TrustedHostTimer = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

interface Settlement {
  ok: boolean;
  result?: unknown;
  failure?: { code: string; detail?: string };
}

/** Unwraps one engine settlement, asserting success and returning the result. */
async function ok(
  host: TrustedEngineHost,
  entry: string,
  payload: unknown
): Promise<Record<string, unknown>> {
  const settlement = (await host.invoke(entry, payload)) as Settlement;
  expect(settlement.ok, JSON.stringify(settlement.failure)).toBe(true);
  return settlement.result as Record<string, unknown>;
}

async function readCatalog(host: TrustedEngineHost, entry: string) {
  return receiveMobileTransferredResult(await ok(host, entry, null), {
    expectedEntry: entry,
    read: (payload) => ok(host, 'result.read', payload),
    release: (payload) => ok(host, 'result.release', payload)
  });
}

/** One settlement kept whole, for the no-secrets scan. */
async function raw(host: TrustedEngineHost, entry: string, payload: unknown): Promise<unknown> {
  return host.invoke(entry, payload);
}

/** A fresh engine over the given file — the restart path the app really takes. */
async function freshHost(
  path: string,
  clockMs: number,
  reminders?: TrustedFacilities['reminders'],
  files?: TrustedFacilities['files'],
  platform?: TrustedFacilities['platform'],
  device?: TrustedFacilities['device']
): Promise<{ host: TrustedEngineHost; close: () => Promise<void> }> {
  const source = await readFile(BUNDLE_FILE, 'utf8');
  // The native realm installs the standard structured clone facility. Keep
  // this Node harness faithful while still withholding Node byte/text APIs.
  const context = createContext({
    structuredClone,
    AbortController,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  // BARE-VM proof: the realm starts without TextEncoder, TextDecoder AND
  // Buffer — the bundle must be closed under exactly this poverty (its own
  // UTF-8 encoder, the pure byte decoder port, base64 by hand). Anything
  // Node-only in the closure would crash here, not in production.
  const missing = runInContext(
    '({ te: typeof TextEncoder, td: typeof TextDecoder, buf: typeof Buffer })',
    context
  ) as { te: string; td: string; buf: string };
  expect(missing).toEqual({ te: 'undefined', td: 'undefined', buf: 'undefined' });
  runInContext('try { delete globalThis.TextEncoder } catch {};', context);
  runInContext('try { delete globalThis.TextDecoder } catch {};', context);
  runInContext(source, context);
  const bundle = runInContext('keecoTrusted', context) as TrustedBundleGlobal;
  const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
  // A REAL secrets facility (AES-256-GCM, key derived from the fixture path
  // so a restart over the same file reopens what it sealed). This is the
  // host port the native Keystore adapter occupies in production.
  const secretsFacility = mobileTestSecrets(path);
  const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, nodeTimer);
  let closed = false;
  await host.engine.initialize({
    facilities: {
      crypto: cryptoFacility,
      sqlite: binding,
      clock: { now: () => clockMs },
      secrets: secretsFacility,
      ...(files ? { files } : {}),
      ...(platform ? { platform } : {}),
      ...(device ? { device } : {}),
      ...(reminders ? { reminders } : {})
    },
    settings: SETTINGS
  });
  return {
    host,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await host.engine.close();
      } finally {
        binding.close();
      }
    }
  };
}

async function withFile(work: (path: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-trusted-session-'));
  const path = join(directory, 'keeco.sqlite3');
  try {
    await work(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const readSessions = (value: unknown): { sessionId: string; title: string }[] => {
  const record = value as Record<string, unknown>;
  expect(Array.isArray(record['sessions'])).toBe(true);
  return (record['sessions'] as Record<string, unknown>[]).map((session) => ({
    sessionId: String(session['sessionId']),
    title: String(session['title'])
  }));
};

function checkHealthCatalog(
  platform: 'ios' | 'android',
  actions: unknown,
  packages: {
    packageKey: string;
    declaredCapabilities: { id: string }[];
    summary?: unknown;
    i18n?: unknown;
  }[],
  available: boolean
) {
  const expected = available ? ['health.steps', 'health.summary'] : [];
  const key = '@keeco/plugins/' + platform + '-health';
  const health = packages.filter((pkg) => pkg.packageKey.endsWith('-health'));
  expect(health.map((pkg) => pkg.packageKey)).toEqual(available ? [key] : []);
  expect((actions as string[]).filter((id) => id.startsWith('health.')).sort()).toEqual(expected);
  expect(
    packages
      .flatMap((pkg) =>
        pkg.declaredCapabilities
          .filter(({ id }) => id.startsWith('health.'))
          .map(({ id }) => pkg.packageKey + '/' + id)
      )
      .sort()
  ).toEqual(expected.map((id) => key + '/' + id));
  const common = packages.find(
    (pkg) => pkg.packageKey === '@keeco/plugins/' + platform + '-device-actions'
  )!;
  expect(JSON.stringify([common.summary, common.i18n])).not.toMatch(/健康|health/iu);
  if (available) {
    const summary = JSON.stringify(health[0]!.summary);
    expect(summary).toContain(platform === 'ios' ? 'HealthKit' : 'Health Connect');
    expect(summary).not.toMatch(platform === 'ios' ? /Health Connect|Android/u : /HealthKit|iOS/u);
  }
}

describe('trusted session/model entries are durable and authorized (phase 5b)', () => {
  it.each(['ios', 'android'] as const)(
    'binds the read-only file listing, version and search to the active owner on %s',
    async (platform) => {
      await withFile(async (path) => {
        const engine = await freshHost(
          path,
          Date.now(),
          undefined,
          nativeBytes().facility,
          platform
        );
        const call = (operation: string, payload: unknown) => ok(engine.host, operation, payload);
        try {
          expect(await call('files.version', {})).toMatchObject({ ok: false, status: 401 });
          await call('owner.bootstrap', null);
          expect(await call('files.version', { userId: 'other' })).toMatchObject({
            ok: false,
            status: 400
          });
          const initial = await call('files.version', {});
          expect(initial.version).toMatch(/^[a-f0-9]{64}$/);
          const { uploadId } = await call('attachment.begin', {
            name: '目录同步.txt',
            mediaType: 'text/plain',
            sizeBytes: 3
          });
          await call('attachment.append', { uploadId, offset: 0, data: 'YWJj' });
          const { id } = await call('attachment.commit', { uploadId });
          expect(isEntityId(id)).toBe(true);
          const after = await call('files.version', {});
          expect(after.version).not.toBe(initial.version);
          expect(await call('files.list', { view: 'library', query: '目录' })).toMatchObject({
            syncVersion: after.version,
            access: { manage: false },
            data: [{ id, kind: 'attachment', name: '目录同步.txt' }]
          });
          expect(await call('files.get', { kind: 'attachment', id })).toMatchObject({
            id,
            name: '目录同步.txt'
          });
          expect(
            await call('session.search', { category: 'files', query: '', offset: 0, limit: 1 })
          ).toMatchObject({ items: [{ id }], unavailable: [] });
          expect(
            await call('session.search', { category: 'files', query: '目录', offset: 0, limit: 5 })
          ).toMatchObject({
            items: [{ href: expect.stringContaining(String(id)) }]
          });
        } finally {
          await engine.close();
        }
      });
    }
  );

  it.each(['ios', 'android'] as const)(
    'revokes native handoffs with the %s installation and restores only approved scopes',
    async (platform) => {
      await withFile(async (path) => {
        const sessions = new Map<string, Record<string, unknown>>();
        const reopen = () =>
          freshHost(path, Date.now(), undefined, nativeBytes().facility, platform, {
            call(operation, raw) {
              if (operation === 'describe')
                return JSON.stringify({
                  value: {
                    actions:
                      platform === 'ios'
                        ? ['share.receive', 'systemSearch.set']
                        : ['share.receive'],
                    shareSession: true,
                    systemSearchSession: platform === 'ios',
                    handoffStops: true
                  }
                });
              if (operation.endsWith('.session')) sessions.set(operation, JSON.parse(raw));
              return JSON.stringify({ value: null });
            }
          });
        let engine = await reopen();
        const control = (input: unknown) => ok(engine.host, 'plugin.installations.control', input);
        try {
          const { ownerId } = await ok(engine.host, 'owner.bootstrap', null);
          const active = { accountScope: ownerId, expiresAt: expect.any(Number) };
          expect(sessions.get('share.session')).toEqual(active);
          if (platform === 'ios')
            expect(sessions.get('systemSearch.session')).toEqual({ stopped: true });
          const { packages } = (await readCatalog(engine.host, 'plugin.packages.list')) as {
            packages: { builtin?: string; digest: string }[];
          };
          const install = (builtin: string) =>
            control({
              action: 'install',
              builtin,
              digest: packages.find((pkg) => pkg.builtin === builtin)!.digest
            });
          const sharing = await install(platform + '-share');
          const search = platform === 'ios' ? await install('ios-launcher') : null;
          if (search) expect(sessions.get('systemSearch.session')).toEqual(active);
          const paused = await control({
            action: 'disable',
            id: sharing.id,
            expectedControlVersion: sharing.controlVersion
          });
          expect(sessions.get('share.session')).toEqual({ stopped: true });
          await ok(engine.host, 'owner.current', null);
          expect(sessions.get('share.session')).toEqual({ stopped: true });
          await engine.close();
          sessions.clear();
          engine = await reopen();
          await ok(engine.host, 'owner.bootstrap', null);
          expect(sessions.get('share.session')).toEqual({ stopped: true });
          if (search) {
            expect(sessions.get('systemSearch.session')).toEqual(active);
            await control({
              action: 'disable',
              id: search.id,
              expectedControlVersion: search.controlVersion
            });
            expect(sessions.get('systemSearch.session')).toEqual({ stopped: true });
          }
          const restored = await control({
            action: 'enable',
            id: sharing.id,
            expectedControlVersion: paused.controlVersion
          });
          expect(sessions.get('share.session')).toEqual(active);
          await control({
            action: 'revoke',
            id: sharing.id,
            expectedControlVersion: restored.controlVersion
          });
          expect(sessions.get('share.session')).toEqual({ stopped: true });
          if (platform === 'android') {
            await engine.close();
            sessions.clear();
            engine = await reopen();
            await ok(engine.host, 'owner.bootstrap', null);
            expect(sessions.get('share.session')).toEqual({ stopped: true });
          }
          const builtin = platform + '-share';
          const catalog = (await readCatalog(engine.host, 'plugin.packages.list')) as {
            packages: { builtin?: string; digest: string; reinstallAfter?: string }[];
          };
          const offer = catalog.packages.find((pkg) => pkg.builtin === builtin)!;
          expect(offer.reinstallAfter).toBe(sharing.id);
          expect(await install(builtin)).not.toHaveProperty('id');
          const replace = {
            action: 'install',
            builtin,
            digest: offer.digest,
            reinstallAfter: offer.reinstallAfter
          };
          const replacement = await control(replace);
          expect(replacement.observedState).toBe('installed_disabled');
          expect(replacement.id).not.toBe(sharing.id);
          expect(await control(replace)).not.toHaveProperty('id');
          expect(sessions.get('share.session')).toEqual({ stopped: true });
          await control({
            action: 'enable',
            id: replacement.id,
            expectedControlVersion: replacement.controlVersion
          });
          expect(sessions.get('share.session')).toEqual(active);
        } finally {
          await engine.close();
        }
      });
    }
  );

  it.each(['ios', 'android'] as const)(
    'lists only the native file and sharing plugins for %s and keeps Office and meeting skills inactive until confirmed',
    async (platform) => {
      await withFile(async (path) => {
        const engine = await freshHost(
          path,
          Date.now(),
          undefined,
          nativeBytes().facility,
          platform,
          {
            call(operation) {
              if (operation === 'close') return '{}';
              if (operation !== 'describe') throw new Error('unexpected device action');
              return JSON.stringify({
                value: {
                  shared: true,
                  foldersSession: true,
                  actions: [
                    'media.pick',
                    'file.pick',
                    'file.export',
                    'folders.read',
                    'file.share',
                    'share.receive',
                    'contact.pick',
                    'calendar.list',
                    'sms.compose',
                    'phone.dial'
                  ]
                }
              });
            }
          }
        );
        try {
          await ok(engine.host, 'owner.bootstrap', null);
          await ok(engine.host, 'runtime.ui.snapshot', null);
          type Release = { packageKey: string; packageId: string; digest: string };
          const { packages } = (await readCatalog(engine.host, 'plugin.packages.list')) as {
            packages: (Release & {
              builtin?: string;
              declaredCapabilities: { id: string }[];
              contents?: { skills: { key: string }[] };
            })[];
          };
          const installed = async () =>
            (await readCatalog(engine.host, 'plugin.installations.list')) as {
              revision: Release;
              installation: { observedState: string };
            }[];
          const operations = (key: string) =>
            packages
              .find((pkg) => pkg.packageKey === '@keeco/plugins/' + key)
              ?.declaredCapabilities.map((c) => c.id);
          expect(operations('photos')).toBeUndefined();
          expect(operations(platform + '-photos')).toEqual(['media.pick']);
          expect(operations('calendar')).toBeUndefined();
          expect(operations(platform + '-calendar')).toEqual(['calendar.list']);
          expect(packages.find((pkg) => pkg.builtin === platform + '-calendar')).toMatchObject({
            summary: {
              'zh-CN': '按授权范围查找日程。',
              en: 'Find events within your allowed scope.'
            }
          });
          expect(packages.find((pkg) => pkg.builtin === platform + '-photos')).toMatchObject({
            summary: { 'zh-CN': '只导入你选中的照片或视频，无需开放整个相册。' }
          });
          expect(operations(platform + '-files')).toEqual([
            'file.pick',
            'file.export',
            'folders.read'
          ]);
          expect(operations(platform + '-share')).toEqual(['file.share', 'share.receive']);
          const other = platform === 'ios' ? 'android' : 'ios';
          expect(operations(other + '-files')).toBeUndefined();
          expect(operations(other + '-share')).toBeUndefined();
          expect(operations(platform + '-launcher')).toBeUndefined();
          expect(operations(other + '-launcher')).toBeUndefined();
          expect(operations('folders')).toBeUndefined();
          expect(operations('device-actions')).toBeUndefined();
          expect(operations(platform + '-dial')).toEqual(['phone.dial']);
          expect(operations(platform + '-device-actions')).toEqual([
            'scope.read',
            'scope.write',
            'accesses.read'
          ]);
          const describe = () => ok(engine.host, 'device.describe', {});
          const described = await describe();
          checkHealthCatalog(platform, described.actions, packages, false);
          expect(described).toMatchObject({
            shared: true,
            actions: expect.arrayContaining(['file.pick', 'file.export', 'share.receive'])
          });
          expect(described.actions).not.toContain('files.export');
          expect(
            await ok(engine.host, 'device.start', {
              action: 'files.export',
              input: { attachmentId: newEntityId(), additionalAttachmentIds: [newEntityId()] }
            })
          ).toMatchObject({ ok: false, code: 'device_unavailable' });
          const sharing = packages.find((pkg) => pkg.builtin === platform + '-share')!;
          const shareInstallation = await ok(engine.host, 'plugin.installations.control', {
            action: 'install',
            builtin: sharing.builtin,
            digest: sharing.digest
          });
          const paused = await ok(engine.host, 'plugin.installations.control', {
            action: 'disable',
            id: shareInstallation.id,
            expectedControlVersion: shareInstallation.controlVersion
          });
          const disabled = await describe();
          expect(disabled.shared).toBe(false);
          expect(disabled.actions).toContain('file.pick');
          expect(disabled.actions).not.toContain('share.receive');
          await ok(engine.host, 'plugin.installations.control', {
            action: 'enable',
            id: shareInstallation.id,
            expectedControlVersion: paused.controlVersion
          });
          expect(await describe()).toMatchObject({
            shared: true,
            actions: expect.arrayContaining(['share.receive'])
          });
          for (const [key, skill, title] of [
            ['documents', 'builtin.office.excel-table', 'Excel 数据表'],
            ['meeting', 'builtin.meeting.meeting-review', '会议纪要核对']
          ]) {
            const packageKey = '@keeco/plugins/' + key;
            const offer = packages.find((pkg) => pkg.packageKey === packageKey);
            expect(offer).toMatchObject({ builtin: key, packageId: '' });
            const entry = offer?.contents?.skills.find((item) => item.key === skill);
            expect(entry).toMatchObject({
              name: { 'zh-CN': title },
              summary: { en: expect.any(String) }
            });
            expect(entry).not.toHaveProperty('instruction');
            const installation = async () =>
              (await installed()).find(({ revision }) => revision.packageKey === packageKey);
            expect(await installation()).toBeUndefined();
            const request = { action: 'install', builtin: key, digest: offer!.digest };
            await ok(engine.host, 'plugin.installations.control', request);
            const row = await installation();
            expect(row?.installation.observedState).toBe('active');
            expect(row?.revision.digest).toBe(offer!.digest);
            const current = (await readCatalog(engine.host, 'plugin.packages.list')) as {
              packages: typeof packages;
            };
            const registered = current.packages.find(
              (pkg) =>
                pkg.packageId === row?.revision.packageId && pkg.digest === row.revision.digest
            );
            expect(registered?.contents?.skills.find((item) => item.key === skill)).toEqual(entry);
            expect(registered).not.toHaveProperty('builtin');
          }
        } finally {
          await engine.close();
        }
      });
    }
  );

  it.each(['ios', 'android'] as const)(
    'binds the %s calendar and message receipts to their own installations without writing private content',
    async (platform) => {
      await withFile(async (path) => {
        const starts: Record<string, unknown>[] = [];
        let result: unknown;
        let releasing: string | null = null;
        const engine = await freshHost(
          path,
          Date.now(),
          undefined,
          nativeBytes().facility,
          platform,
          {
            call(operation, payload) {
              if (operation === 'describe')
                return JSON.stringify({
                  value: {
                    actions: [
                      'event.create',
                      'calendar.create',
                      'sms.compose',
                      'contact.create',
                      'contact.update',
                      'contact.delete',
                      'access.request',
                      'access.select',
                      'access.minimum',
                      'access.expand',
                      'contact.pick'
                    ],
                    calendarChooser: true
                  }
                });
              if (operation === 'start') starts.push(JSON.parse(payload));
              return JSON.stringify({
                value:
                  operation === 'start'
                    ? starts.length
                    : operation === 'poll'
                      ? result
                      : operation === 'release'
                        ? releasing
                        : null
              });
            }
          }
        );
        try {
          const call = (op: string, input: unknown) => ok(engine.host, op, input);
          await call('owner.bootstrap', null);
          const issue = async (action: string, input: unknown, response: unknown) => {
            const job = await call('device.start', { action, input });
            expect(job.id).toBeTruthy();
            result = response;
            const reply = await call('device.poll', job);
            await call('device.cancel', job);
            return reply;
          };
          const unsupported = platform === 'ios' ? 'sms' : 'reminders';
          expect(
            await call('device.start', {
              action: 'access.request',
              input: { permission: unsupported }
            })
          ).toMatchObject({ ok: false });
          for (const action of ['scope.read', 'scope.write']) {
            const job = await call('device.start', {
              action,
              input: { domain: 'sms', ...(action === 'scope.write' ? { scope: { days: 7 } } : {}) }
            });
            if (platform === 'ios') expect(job).toMatchObject({ ok: false });
            else {
              expect(job.id).toBeTruthy();
              await call('device.cancel', job);
            }
          }
          expect(starts).toHaveLength(0);
          const limited = { domain: 'calendar', scope: { calendars: ['private-team-calendar'] } };
          expect(await issue('scope.write', limited, null)).toMatchObject({
            status: 'completed',
            data: { scope: limited.scope }
          });
          expect(await issue('scope.read', { domain: 'calendar' }, null)).toMatchObject({
            status: 'completed',
            data: { scope: limited.scope }
          });
          const entry = await issue('accesses.read', { actions: ['scope.write'], limit: 1 }, null);
          expect(entry.records).toMatchObject([
            {
              action: 'scope.write',
              count: 0,
              scope: {
                domain: 'calendar',
                selectedCount: 1,
                previous: { domain: 'calendar', selectedCount: 'all' }
              },
              receipt: {
                status: 'completed',
                component: { packageKey: '@keeco/plugins/' + platform + '-device-actions' }
              }
            }
          ]);
          expect(JSON.stringify(entry)).not.toContain('private-team-calendar');
          expect(starts).toHaveLength(0);
          const event = {
            title: 'private-event',
            startAt: '2026-12-16T00:00:00+14:00',
            endAt: '2026-12-17T00:00:00+14:00'
          };
          const selected = { ...event, chooseOnDevice: true, allDay: true };
          expect(
            await issue('event.create', selected, { status: 'completed', ref: 'hidden-id' })
          ).toEqual({ status: 'completed', ref: 'hidden-id' });
          expect(starts[0]).toMatchObject({
            action: 'event.create',
            input: { ...selected, startMs: Date.parse(event.startAt) }
          });
          expect(starts[0]).not.toHaveProperty('approved');
          expect(await issue('event.create', selected, { status: 'completed' })).toEqual({
            status: 'failed',
            code: 'write_unverified'
          });
          expect(
            await issue('event.create', selected, {
              status: 'failed',
              code: 'calendar_unavailable'
            })
          ).toEqual({ status: 'failed', code: 'calendar_unavailable' });
          expect(await issue('calendar.create', event, { status: 'completed' })).toMatchObject({
            status: platform === 'ios' ? 'completed' : 'opened'
          });
          const sms = { recipients: ['13800000001'], body: 'private-message' };
          expect(await issue('sms.compose', sms, { status: 'completed' })).toEqual({
            status: 'opened'
          });
          expect(await issue('sms.compose', sms, { status: 'cancelled' })).toEqual({
            status: 'cancelled'
          });
          const waiting = await call('device.start', { action: 'event.create', input: selected });
          releasing = 'write_unverified';
          await call('device.cancel', waiting);
          const recent = await call('device.start', {
            action: 'accesses.read',
            input: { actions: ['calendar.create', 'event.create', 'sms.compose'] }
          });
          const records = mobileAccessRecord
            .array()
            .parse((await call('device.poll', recent)).records);
          expect(records).toHaveLength(7);
          expect(records.find((r) => r.receipt?.requestId === waiting.id)?.receipt).toMatchObject({
            status: 'failed',
            failureCode: 'write_unverified'
          });
          for (const record of records)
            expect(record.receipt).toMatchObject({
              platform,
              component: {
                packageKey:
                  '@keeco/plugins/' +
                  platform +
                  (record.action === 'sms.compose' ? '-sms' : '-calendar')
              }
            });
          expect(new Set(records.map((r) => r.receipt?.component.installationId)).size).toBe(2);
          expect(JSON.stringify(records)).not.toMatch(
            /private-event|hidden-id|private-message|13800000001/
          );
          releasing = null;
          const valid = { permission: 'camera', state: 'granted' };
          expect(
            await issue(
              'access.request',
              { permission: 'camera' },
              { status: 'completed', data: valid }
            )
          ).toMatchObject({ status: 'completed', data: valid });
          for (const state of ['denied', 'not-determined', 'unavailable']) {
            expect(
              await issue(
                'access.request',
                { permission: 'camera' },
                { status: 'completed', data: { permission: 'camera', state } }
              )
            ).toEqual({
              status: 'failed',
              code: state === 'unavailable' ? 'device_unavailable' : 'permission_denied'
            });
          }
          const minimums =
            platform === 'ios'
              ? { calendar: 'add', photos: 'add' }
              : { calendar: 'read', contacts: 'read', location: 'approximate' };
          for (const [permission, limitedTo] of Object.entries(minimums)) {
            const data = { permission, state: 'limited', limitedTo };
            expect(
              await issue('access.minimum', { permission }, { status: 'completed', data })
            ).toEqual({ status: 'completed', data });
            expect(starts.at(-1)).toEqual({
              action: 'access.minimum',
              input: { permission },
              accountScope: expect.any(String),
              personal: true
            });
          }
          const grants = await issue('accesses.read', { actions: ['access.minimum'] }, null);
          expect(grants.records).toHaveLength(Object.keys(minimums).length);
          for (const grant of mobileAccessRecord.array().parse(grants.records)) {
            const expected = Object.entries(minimums).find(
              ([name]) => name === grant.scope.permission
            )?.[1];
            expect(expected).toBeTruthy();
            expect(grant.scope).toMatchObject({
              requestedLevel: expected,
              state: 'limited',
              limitedTo: expected
            });
            expect(grant.receipt).toMatchObject({
              status: 'completed',
              platform,
              source: { kind: 'manual' },
              component: { packageKey: '@keeco/plugins/' + platform + '-device-actions' }
            });
          }
          expect(
            await call('device.start', {
              action: 'access.minimum',
              input: { permission: platform === 'ios' ? 'contacts' : 'photos' }
            })
          ).toMatchObject({ ok: false });
          const discarded = await call('device.start', {
            action: 'access.request',
            input: { permission: 'camera' }
          });
          result = { status: 'completed', data: { permission: 'camera', state: 'denied' } };
          releasing = 'completed';
          expect(await call('device.cancel', discarded)).toMatchObject({ status: 'failed' });
          const historyGrants = await issue('accesses.read', { actions: ['access.request'] }, null);
          expect(mobileAccessRecord.array().parse(historyGrants.records)[0]).toMatchObject({
            scope: { permission: 'camera', state: 'denied' },
            receipt: { status: 'failed', failureCode: 'permission_denied' }
          });
          releasing = null;
          const upgrade = { permission: 'calendar', from: 'read' };
          if (platform === 'ios') {
            expect(
              await call('device.start', { action: 'access.expand', input: upgrade })
            ).toMatchObject({ ok: false });
          } else {
            const action = 'access.expand';
            for (const [permission, from, requestedLevel] of [
              ['calendar', 'read', 'write'],
              ['contacts', 'write', 'read'],
              ['location', 'approximate', 'precise']
            ]) {
              const input = { permission, from };
              const data = { permission, state: 'granted' };
              expect(await issue(action, input, { status: 'completed', data })).toEqual({
                status: 'completed',
                data
              });
              expect(starts.at(-1)).toEqual({
                action,
                input,
                personal: true,
                accountScope: expect.any(String)
              });
              const expanded = await issue('accesses.read', { actions: [action] }, null);
              expect(mobileAccessRecord.array().parse(expanded.records)[0]).toMatchObject({
                scope: { permission, from, requestedLevel, state: 'granted' },
                receipt: { status: 'completed', source: { kind: 'manual' } }
              });
            }
            expect(
              await issue(action, upgrade, {
                status: 'completed',
                data: {
                  permission: 'calendar',
                  state: 'limited',
                  limitedTo: 'read',
                  canExpand: true
                }
              })
            ).toEqual({ status: 'failed', code: 'permission_denied' });
            expect(await issue(action, upgrade, { status: 'opened' })).toMatchObject({
              status: 'failed'
            });
          }
          const scopes = platform === 'ios' ? ['photos', 'contacts'] : ['photos'];
          for (const permission of scopes) {
            expect(await issue('access.select', { permission }, { status: 'opened' })).toEqual({
              status: 'opened'
            });
            expect(starts.at(-1)).toEqual({
              action: 'access.select',
              input: { permission },
              accountScope: expect.any(String),
              personal: true
            });
          }
          expect(
            await call('device.start', {
              action: 'access.select',
              input: { permission: platform === 'ios' ? 'calendar' : 'contacts' }
            })
          ).toMatchObject({ ok: false });
          const picked = await issue('accesses.read', { actions: ['access.select'] }, null);
          expect(picked.records).toHaveLength(scopes.length);
          for (const record of mobileAccessRecord.array().parse(picked.records)) {
            expect(scopes).toContain(record.scope.permission);
            expect(record.receipt).toMatchObject({
              status: 'opened',
              component: { packageKey: '@keeco/plugins/' + platform + '-device-actions' }
            });
          }
          const writes = [
            ['contact.create', { name: 'Private Person' }],
            ['contact.update', { ref: 'private-ref', organization: 'Private Org' }],
            ['contact.delete', { ref: 'private-ref' }]
          ] as const;
          for (const [action, input] of writes) {
            if (action !== 'contact.delete')
              expect(await issue(action, input, { status: 'completed' })).toMatchObject({
                status: 'failed',
                code: 'write_unverified'
              });
            const pending = await call('device.start', { action, input });
            expect(pending.id).toBeTruthy();
            releasing = 'write_unverified';
            await call('device.cancel', pending);
            releasing = null;
          }
          const changes = await call('device.start', {
            action: 'accesses.read',
            input: { actions: writes.map(([a]) => a) }
          });
          const changed = mobileAccessRecord
            .array()
            .parse((await call('device.poll', changes)).records);
          expect(changed).toHaveLength(5);
          for (const item of changed)
            expect(item.receipt).toMatchObject({
              status: 'failed',
              failureCode: 'write_unverified',
              component: { packageKey: '@keeco/plugins/' + platform + '-contacts' }
            });
          expect(JSON.stringify(changed)).not.toMatch(/Private Person|Private Org|private-ref/);
        } finally {
          await engine.close();
        }
      });
    }
  );

  it.each(['ios', 'android'] as const)(
    'exports one batch of authorized %s attachments per request and records only confirmed copies',
    async (platform) => {
      await withFile(async (path) => {
        const calls: { operation: string; input: Record<string, unknown> }[] = [];
        let reply: unknown;
        let handle = 0;
        const engine = await freshHost(
          path,
          Date.now(),
          undefined,
          nativeBytes().facility,
          platform,
          {
            call(operation, payload) {
              if (operation === 'describe')
                return JSON.stringify({
                  value: { actions: ['file.export', 'files.export', 'file.share'] }
                });
              calls.push({ operation, input: JSON.parse(payload) });
              const value = operation === 'start' ? ++handle : operation === 'poll' ? reply : null;
              return JSON.stringify({ value });
            }
          }
        );
        try {
          const call = (op: string, input: unknown) => ok(engine.host, op, input);
          await call('owner.bootstrap', null);
          const upload = async (name: string, data: string) => {
            const { uploadId } = await call('attachment.begin', {
              name,
              mediaType: 'text/plain',
              sizeBytes: 3
            });
            await call('attachment.append', { uploadId, offset: 0, data });
            return (await call('attachment.commit', { uploadId })).id;
          };
          const first = await upload('private-a.txt', 'YWJj');
          const second = await upload('private-b.txt', 'ZGVm');
          const action = 'files.export';
          const batch = { attachmentId: first, additionalAttachmentIds: [second] };
          const issue = async (action: string, input: unknown, response: unknown) => {
            reply = response;
            const pending = await call('device.start', { action, input });
            expect(pending.id).toBeTruthy();
            const result = await call('device.poll', pending);
            expect(await call('device.poll', pending)).toEqual(result);
            await call('device.cancel', pending);
            return result;
          };
          const incomplete = {
            status: 'failed',
            code: 'file_export_incomplete',
            data: { exported: 1, total: 2 }
          };
          expect(await issue(action, batch, incomplete)).toEqual(incomplete);
          expect(calls.filter(({ operation }) => operation === 'start')).toHaveLength(1);
          expect(calls.filter(({ operation }) => operation === 'poll')).toHaveLength(1);
          expect(
            calls.filter(({ operation }) => operation === 'append').map(({ input }) => input.data)
          ).toEqual(['YWJj', 'ZGVm']);
          const presentations = () => calls.filter(({ operation }) => operation === 'present');
          expect(presentations()).toMatchObject([
            {
              input: {
                files: [
                  { name: 'private-a.txt', sizeBytes: 3 },
                  { name: 'private-b.txt', sizeBytes: 3 }
                ]
              }
            }
          ]);
          expect(
            await call('device.start', {
              action,
              input: { attachmentId: first, additionalAttachmentIds: [newEntityId()] }
            })
          ).toMatchObject({ ok: false });
          expect(presentations()).toHaveLength(1);
          const success = { status: 'completed', data: { exported: 2, total: 2 } };
          expect(await issue(action, batch, success)).toEqual(success);
          expect(await issue(action, batch, { status: 'cancelled' })).toEqual({
            status: 'cancelled'
          });
          expect(
            await issue(action, batch, { status: 'completed', data: { exported: 3, total: 3 } })
          ).toEqual({
            status: 'failed',
            code: 'file_export_incomplete'
          });
          expect(
            await issue('file.export', { attachmentId: first }, { status: 'completed' })
          ).toEqual({ status: 'completed' });
          expect(presentations().at(-1)?.input).toMatchObject({ name: 'private-a.txt' });
          expect(presentations().at(-1)?.input).not.toHaveProperty('files');
          const history = await issue('accesses.read', { actions: [action], limit: 20 }, null);
          const records = mobileAccessRecord.array().parse(history.records);
          const confirmed = records.filter((record) => record.count > 0);
          expect(confirmed).toHaveLength(2);
          expect(confirmed.find((record) => record.count === 1)).toMatchObject({
            action,
            scope: { resource: 'attachment', total: 2 },
            receipt: {
              source: { kind: 'manual' },
              platform,
              status: 'failed',
              failureCode: 'file_export_incomplete',
              component: { packageKey: '@keeco/plugins/' + platform + '-files' }
            }
          });
          expect(confirmed.find((record) => record.count === 2)?.receipt?.status).toBe('completed');
          expect(records.some((record) => record.receipt?.status === 'cancelled')).toBe(true);
          for (const secret of ['private-a', 'private-b', 'YWJj', 'ZGVm', first, second])
            expect(JSON.stringify(records)).not.toContain(String(secret));
        } finally {
          await engine.close();
        }
      });
    }
  );

  it('offers only authorized iOS attachments to the mail and print sheets and retains no file names or draft content', async () => {
    await withFile(async (path) => {
      const calls: { operation: string; input: Record<string, unknown> }[] = [];
      let reply: unknown;
      let handle = 0;
      const actions = ['mail.compose', 'print.pdf'];
      const engine = await freshHost(path, Date.now(), undefined, nativeBytes().facility, 'ios', {
        call(operation, raw) {
          if (operation === 'describe')
            return JSON.stringify({ value: { actions, multiMail: true, multiPrint: true } });
          calls.push({ operation, input: JSON.parse(raw) });
          const value = operation === 'start' ? ++handle : operation === 'poll' ? reply : null;
          return JSON.stringify({ value });
        }
      });
      try {
        const call = (entry: string, input: unknown) => ok(engine.host, entry, input);
        await call('owner.bootstrap', null);
        const upload = async (name: string, content: string, mediaType = 'application/pdf') => {
          const data = Buffer.from(content);
          const { uploadId } = await call('attachment.begin', {
            name,
            mediaType,
            sizeBytes: data.length
          });
          await call('attachment.append', { uploadId, offset: 0, data: data.toString('base64') });
          return (await call('attachment.commit', { uploadId })).id;
        };
        const first = await upload('private-a.pdf', '%PDF-1.6\n');
        const second = await upload('private-b.pdf', '%PDF-1.7\n');
        const note = await upload('private-note.txt', 'abc', 'text/plain');
        const issue = async (action: string, input: unknown, response?: unknown) => {
          reply = response;
          const job = await call('device.start', { action, input });
          expect(job.id).toBeTruthy();
          const result = await call('device.poll', job);
          expect(await call('device.poll', job)).toEqual(result);
          await call('device.cancel', job);
          return result;
        };
        const sheets = () => calls.filter(({ operation }) => operation === 'present');
        const mixed = { attachmentId: first, additionalAttachmentIds: [note] };
        expect(await issue('print.pdf', mixed)).toEqual({ status: 'failed', code: 'invalid_pdf' });
        expect(sheets()).toHaveLength(0);
        const mail = {
          to: 'recipient@example.org',
          subject: 'private-subject',
          body: 'private-text'
        };
        for (const action of actions) {
          const draft = action === 'mail.compose';
          const input = draft
            ? { ...mail, ...mixed }
            : { ...mixed, additionalAttachmentIds: [second] };
          const before = sheets().length;
          expect(
            await call('device.start', {
              action,
              input: { ...input, additionalAttachmentIds: [newEntityId()] }
            })
          ).toMatchObject({ ok: false });
          expect(sheets()).toHaveLength(before);
          const success = draft
            ? { status: 'completed', code: 'draft_saved' }
            : { status: 'completed' };
          const failure = {
            status: 'failed',
            code: draft ? 'mail_attachment_unavailable' : 'print_failed'
          };
          for (const response of [success, failure, { status: 'cancelled' }])
            expect(await issue(action, input, response)).toEqual(response);
          expect(sheets()).toHaveLength(before + 3);
          expect(sheets().at(-1)?.input).toMatchObject({
            files: [
              { name: 'private-a.pdf', sizeBytes: 9 },
              draft
                ? { name: 'private-note.txt', sizeBytes: 3 }
                : { name: 'private-b.pdf', sizeBytes: 9 }
            ]
          });
        }
        const records = mobileAccessRecord
          .array()
          .parse((await issue('accesses.read', { actions })).records);
        for (const [action, name] of [
          ['mail.compose', 'ios-mail'],
          ['print.pdf', 'ios-print']
        ]) {
          const history = records.filter((row) => row.action === action);
          for (const status of ['completed', 'cancelled', 'failed']) {
            expect(history.find((row) => row.receipt?.status === status)).toMatchObject({
              scope: { total: 2 },
              receipt: {
                source: { kind: 'manual' },
                component: { packageKey: '@keeco/plugins/' + name }
              }
            });
          }
        }
        for (const secret of ['private-', 'recipient@example.org', first, second, note])
          expect(JSON.stringify(records)).not.toContain(String(secret));
      } finally {
        await engine.close();
      }
    });
  });

  it.each([
    [
      'android',
      'android-usb',
      'usb.pick',
      {
        device: { vendorId: 2, productId: 3, deviceClass: 1, interfaces: [] }
      }
    ],
    ['ios', 'ios-music', 'music.status', { state: 'stopped' }],
    ['android', 'android-media', 'mediaSessions.read', { sessions: [], truncated: false }],
    ['ios', 'ios-launcher', 'systemSearch.status', { enabled: true, legacy: true }],
    ['ios', 'ios-launcher', 'systemSearch.set', { enabled: true }],
    ['android', 'android-launcher', 'launcher.status', { pinned: ['home', 'file'], widgets: 2 }]
  ] as const)(
    'honors disabling %s %s for direct requests and pending %s results',
    async (platform, builtin, action, data) => {
      await withFile(async (path) => {
        let starts = 0;
        let polls = 0;
        const engine = await freshHost(
          path,
          Date.now(),
          undefined,
          nativeBytes().facility,
          platform,
          {
            call(operation) {
              if (operation === 'describe') return JSON.stringify({ value: { actions: [action] } });
              if (operation === 'start') return JSON.stringify({ value: ++starts });
              if (operation === 'poll') {
                polls++;
                return JSON.stringify({ value: { status: 'completed', data } });
              }
              return JSON.stringify({ value: null });
            }
          }
        );
        try {
          const call = (op: string, input: unknown) => ok(engine.host, op, input);
          const { ownerId } = await call('owner.bootstrap', null);
          const { packages } = (await readCatalog(engine.host, 'plugin.packages.list')) as {
            packages: { builtin?: string; digest: string }[];
          };
          const digest = packages.find((pkg) => pkg.builtin === builtin)!.digest;
          const manage = (params: unknown) => call('plugin.installations.control', params);
          const installed = await manage({ action: 'install', builtin, digest });
          const input = action === 'systemSearch.set' ? { enabled: true } : {};
          const target =
            builtin.endsWith('-launcher') || action === 'usb.pick'
              ? { ownerId, installationId: installed.id }
              : undefined;
          if (target) {
            for (const stale of [{ ownerId: newEntityId() }, { installationId: newEntityId() }])
              expect(
                await call('device.start', { action, input, target: { ...target, ...stale } })
              ).toMatchObject({
                ok: false,
                code: 'device_unavailable'
              });
            expect(starts).toBe(0);
          }
          const start = () =>
            call('device.start', { action, input, ...(target ? { target } : {}) });
          const pending = await start();
          expect(pending.id).toBeTruthy();
          const disabled = await manage({
            action: 'disable',
            id: installed.id,
            expectedControlVersion: installed.controlVersion
          });
          expect((await call('device.describe', {})).actions).not.toContain(action);
          expect(await start()).toMatchObject({ ok: false, code: 'device_unavailable' });
          expect(starts).toBe(1);
          await manage({
            action: 'enable',
            id: installed.id,
            expectedControlVersion: disabled.controlVersion
          });
          expect(await call('device.poll', pending)).toMatchObject({
            ok: false,
            code: 'device_unavailable'
          });
          expect(polls).toBe(0);
          const fresh = await start();
          expect(await call('device.poll', fresh)).toMatchObject({ status: 'completed', data });
          expect(starts).toBe(2);
          expect(polls).toBe(1);
          await call('device.cancel', fresh);
        } finally {
          await engine.close();
        }
      });
    }
  );

  it('keeps only home requests on an older Android launcher bridge', async () => {
    await withFile(async (path) => {
      const actions = ['shortcut.pin', 'widget.pin', 'tile.add'];
      const starts: unknown[] = [];
      const engine = await freshHost(
        path,
        Date.now(),
        undefined,
        nativeBytes().facility,
        'android',
        {
          call(operation, raw) {
            if (operation === 'describe') return JSON.stringify({ value: { actions } });
            if (operation === 'start') {
              const { action, input } = JSON.parse(raw);
              starts.push({ action, input });
              return JSON.stringify({ value: starts.length });
            }
            return JSON.stringify({ value: null });
          }
        }
      );
      try {
        const call = (op: string, input: unknown) => ok(engine.host, op, input);
        const { ownerId } = await call('owner.bootstrap', null);
        const { packages } = (await readCatalog(engine.host, 'plugin.packages.list')) as {
          packages: {
            builtin?: string;
            digest: string;
            summary: unknown;
            declaredCapabilities: { id: string }[];
          }[];
        };
        const offer = packages.find((item) => item.builtin === 'android-launcher')!;
        expect(offer.declaredCapabilities.map(({ id }) => id).sort()).toEqual([...actions].sort());
        expect(JSON.stringify(offer.summary)).not.toMatch(/新草稿|已固定|draft|pinned/iu);
        expect((await call('device.describe', {})).actions).not.toContain('launcher.status');
        const { id } = await call('plugin.installations.control', {
          action: 'install',
          builtin: offer.builtin,
          digest: offer.digest
        });
        const target = { ownerId, installationId: id };
        for (const action of actions) {
          const start = (input: unknown) => call('device.start', { action, input, target });
          expect(await start({ destination: 'file' })).toMatchObject({
            ok: false,
            code: 'device_unavailable'
          });
          const pending = await start({});
          expect(pending.id).toBeTruthy();
          await call('device.cancel', pending);
        }
        expect(starts).toEqual(actions.map((action) => ({ action, input: {} })));
      } finally {
        await engine.close();
      }
    });
  });

  it.each(['ios', 'android'] as const)(
    'exposes only the %s device operations even if the native bridge reports both platforms',
    async (platform) => {
      await withFile(async (path) => {
        const declared = readDeviceOperations(platform);
        const actions = Object.keys(mobileDeviceActions)
          .filter((action) => !(mobileDeviceHosted as readonly string[]).includes(action))
          .concat('signals.pull');
        const capabilities = {
          actions,
          shared: true,
          foldersSession: true,
          shareSession: true,
          jobsSession: true,
          multiShare: true,
          photoBreakdown: true,
          ...Object.fromEntries(personalDeviceKinds.map((kind) => [kind + 'Session', true]))
        };
        const engine = await freshHost(
          path,
          Date.now(),
          undefined,
          nativeBytes().facility,
          platform,
          {
            call(operation) {
              return JSON.stringify({ value: operation === 'describe' ? capabilities : null });
            }
          }
        );
        try {
          await ok(engine.host, 'owner.bootstrap', null);
          const available = await ok(engine.host, 'device.describe', {});
          expect((available.actions as string[]).slice().sort()).toEqual(
            [...declared.keys()].sort()
          );
          const { packages } = (await readCatalog(engine.host, 'plugin.packages.list')) as {
            packages: {
              packageKey: string;
              name: unknown;
              summary: { 'zh-CN': string; en: string };
              i18n?: { translations: Record<string, { summary: string }> };
              localizedTags: unknown;
              publicActions: { id: string }[];
              declaredCapabilities: { id: string }[];
            }[];
          };
          const devicePackage = (domain: string) =>
            packages.find((pkg) => pkg.packageKey === '@keeco/plugins/' + domain)!;
          checkHealthCatalog(platform, available.actions, packages, true);
          const launcher = devicePackage(platform + '-launcher');
          expect(
            devicePackage(platform === 'ios' ? 'android-launcher' : 'ios-launcher')
          ).toBeUndefined();
          expect(launcher.declaredCapabilities.map(({ id }) => id).sort()).toEqual(
            platform === 'ios'
              ? ['systemSearch.set', 'systemSearch.status']
              : ['launcher.status', 'shortcut.pin', 'tile.add', 'widget.pin']
          );
          if (platform === 'ios') {
            expect(launcher.summary).toContain('Spotlight');
            expect(launcher.summary).toContain('不索引个人内容');
          } else expect(launcher.summary['zh-CN']).toContain('新草稿');
          const alarms = devicePackage(
            platform === 'ios' ? 'ios-scheduled-notifications' : 'android-alarms'
          );
          const music = devicePackage(platform + '-music');
          expect(devicePackage('calendar')).toBeUndefined();
          expect(devicePackage('sms')).toBeUndefined();
          const other = platform === 'ios' ? 'android' : 'ios';
          expect(devicePackage(other + '-sms')).toBeUndefined();
          expect(devicePackage(other + '-calendar')).toBeUndefined();
          const calendar = devicePackage(platform + '-calendar');
          expect(JSON.stringify(calendar.summary)).not.toContain('macOS');
          expect(music.summary.en).toContain('music library');
          expect(alarms.name).toMatchObject({
            'zh-CN': platform === 'ios' ? 'iOS 定时通知' : 'Android 定时通知与系统计时器'
          });
          if (platform === 'ios') {
            expect(JSON.stringify([alarms.localizedTags, alarms.summary, alarms.i18n])).not.toMatch(
              /Android|计时器|倒计时|闹钟|[Tt]imer/u
            );
            expect(music.summary['zh-CN']).toContain('播放状态');
            expect(devicePackage(platform + '-sms').summary['zh-CN']).not.toContain('查看');
          } else {
            expect(alarms.summary.en).toContain('timer');
            expect(JSON.stringify([music.summary, music.i18n])).not.toMatch(/iOS|播放|playback/u);
            expect(devicePackage(platform + '-sms').summary['zh-CN']).toContain('彩信');
          }
          const actual = packages.flatMap((pkg) =>
            pkg.declaredCapabilities
              .filter((op) => Object.hasOwn(mobileDeviceActions, op.id))
              .map(({ id }) => pkg.packageKey + '/' + id)
          );
          expect(actual.sort()).toEqual(
            [...declared]
              .map(([action, { domain }]) => '@keeco/plugins/' + domain + '/' + action)
              .sort()
          );
        } finally {
          await engine.close();
        }
      });
    }
  );

  it('resumes a bundle activation interrupted by an app restart', async () => {
    await withFile(async (path) => {
      const snapshot = path + '.interrupted';
      const first = await freshHost(path, Date.now());
      const execute = NodeSqliteBinding.prototype.executeScript;
      const observer = new DatabaseSync(path);
      let captured = false;
      const commits = vi
        .spyOn(NodeSqliteBinding.prototype, 'executeScript')
        .mockImplementation(function (this: NodeSqliteBinding, sql) {
          execute.call(this, sql);
          if (this.path !== path || captured || sql !== 'COMMIT') return;
          if (
            !observer
              .prepare("SELECT 1 FROM plugin_standard_controls WHERE phase = 'activating'")
              .get()
          )
            return;
          observer.prepare('VACUUM INTO ?').run(snapshot);
          captured = true;
        });
      try {
        await ok(first.host, 'owner.bootstrap', null);
        expect(captured).toBe(true);
      } finally {
        commits.mockRestore();
        observer.close();
        await first.close();
      }
      await rename(snapshot, path);
      const next = await freshHost(path, Date.now());
      try {
        await ok(next.host, 'owner.bootstrap', null);
        const rows = await readCatalog(next.host, 'plugin.installations.list');
        expect(rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              revision: expect.objectContaining({ packageKey: '@keeco/plugins/starmap' }),
              installation: expect.objectContaining({ observedState: 'active' }),
              control: expect.objectContaining({ phase: 'idle' })
            })
          ])
        );
      } finally {
        await next.close();
      }
    });
  });

  it('seeds registered views and preserves independent stops across restarts', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      try {
        const denied = (await raw(engine.host, 'runtime.ui.snapshot', null)) as Settlement;
        expect(denied.result).toMatchObject({
          ok: false,
          status: 401,
          code: 'authentication_required'
        });
        await ok(engine.host, 'owner.bootstrap', null);
        const read = async () => {
          const result = await ok(engine.host, 'runtime.ui.snapshot', null);
          return (
            result.bindings as {
              pluginKey: string;
              active: boolean;
              version: string;
              generation: string | null;
            }[]
          ).sort((a, b) => a.pluginKey.localeCompare(b.pluginKey));
        };
        const first = await read();
        expect(first.map((row) => row.pluginKey)).toEqual([
          'keeco.meeting',
          'keeco.memory',
          'keeco.permission-control',
          'keeco.starmap'
        ]);
        expect(first.every((row) => row.active && row.generation !== null)).toBe(true);
        expect(first[0]).toMatchObject({ active: true, version: '0.1.0' });
        expect(first[0]!.generation).toEqual(expect.any(String));
        expect(await read()).toEqual(first);
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        const next = await read();
        expect(next[0]).toMatchObject({ active: true, version: '0.1.0' });
        expect(
          next.every((row, index) => row.active && row.generation !== first[index]!.generation)
        ).toBe(true);
        const catalog = await readCatalog(engine.host, 'plugin.installations.list');
        const installations = catalog as unknown as {
          installation: { id: string; controlVersion: number };
          revision: { packageKey: string };
        }[];
        for (const key of ['permission-control', 'starmap']) {
          const { installation } = installations.find(
            (row) => row.revision.packageKey === '@keeco/plugins/' + key
          )!;
          await ok(engine.host, 'plugin.installations.control', {
            id: installation.id,
            action: 'disable',
            expectedControlVersion: installation.controlVersion
          });
          expect((await read()).find((row) => row.pluginKey === 'keeco.' + key)).toMatchObject({
            active: false,
            generation: null
          });
        }
        expect(await ok(engine.host, 'starmap.groups', { action: 'list' })).toMatchObject({
          ok: false,
          status: 503,
          code: 'plugin_unavailable'
        });
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        const restored = await read();
        for (const key of ['keeco.starmap', 'keeco.permission-control'])
          expect(restored.find((row) => row.pluginKey === key)).toMatchObject({
            active: false,
            generation: null
          });
      } finally {
        await engine.close();
      }
    });
  });

  it('persists this device’s agent groups and accepts only members from the trusted catalog', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      const command = (payload: unknown) => ok(engine.host, 'starmap.groups', payload);
      try {
        expect(await command({ action: 'list' })).toMatchObject({ ok: false, status: 403 });
        await ok(engine.host, 'owner.bootstrap', null);
        const member = { id: 'agent:keeco-agent', name: 'KeeCo Agent' };
        expect(await command({ action: 'list' })).toEqual({
          canManage: true,
          candidates: [member],
          groups: []
        });
        expect(
          await command({ action: 'create', input: { name: 'Research', memberIds: ['foreign'] } })
        ).toMatchObject({ ok: false, status: 422 });
        const { group } = await command({
          action: 'create',
          input: { name: 'Research', memberIds: [member.id] }
        });
        expect(group).toMatchObject({ name: 'Research', members: [member], version: 1 });
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        expect(await command({ action: 'list' })).toMatchObject({ groups: [group] });
        const id = (group as { id: string }).id;
        expect(
          await command({
            action: 'update',
            id,
            input: { name: 'Review', memberIds: [], previousMemberIds: [member.id], version: 1 }
          })
        ).toMatchObject({ group: { id, name: 'Review', members: [], version: 2 } });
        expect(await command({ action: 'remove', id, input: { version: 1 } })).toMatchObject({
          status: 409
        });
        expect(await command({ action: 'remove', id, input: { version: 2 } })).toMatchObject({
          ok: true,
          status: 204
        });
        expect(await command({ action: 'list' })).toMatchObject({ groups: [] });
      } finally {
        await engine.close();
      }
    });
  });

  it('creates a project meeting once and refuses changed retries or foreign projects', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const created = await ok(engine.host, 'project.create', {
          name: '会议项目',
          commandKey: 'meeting-project-create'
        });
        const project = created['project'] as { id: string };
        const input = {
          title: '会议记录',
          commandKey: 'meeting-session-retry',
          projectId: project.id
        };
        const session = await ok(engine.host, 'session.create', input);
        const sessionId = session['sessionId'];
        expect(isEntityId(String(sessionId))).toBe(true);
        expect((await ok(engine.host, 'session.create', input))['sessionId']).toBe(sessionId);
        expect(
          await ok(engine.host, 'session.create', { ...input, title: '改变的标题' })
        ).toMatchObject({ ok: false, status: 409 });
        expect(
          await ok(engine.host, 'session.create', {
            ...input,
            commandKey: 'other-meeting-request',
            projectId: '0192abba-0000-7000-8000-000000000099'
          })
        ).toMatchObject({ ok: false, status: 403 });
        const rows = await ok(engine.host, 'project.sessions', { projectId: project.id });
        expect(rows['sessions']).toEqual([expect.objectContaining({ id: sessionId })]);
        expect(readSessions(await ok(engine.host, 'session.list', null))).toHaveLength(1);
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        expect((await ok(engine.host, 'session.create', input))['sessionId']).toBe(sessionId);
        expect(readSessions(await ok(engine.host, 'session.list', null))).toHaveLength(1);
      } finally {
        await engine.close();
      }
    });
  });
  it('checks owner and revision on session edits and hides tombstones from history', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const created = await ok(engine.host, 'session.create', { title: '草稿' });
        const sessionId = created['sessionId'];
        const expectedRevision = created['revision'];
        const edit = (input: Record<string, unknown>) =>
          ok(engine.host, 'session.edit', { sessionId, expectedRevision, ...input });
        const renamed = await edit({ action: 'rename', title: '周报' });
        expect(renamed['title']).toBe('周报');
        expect(await edit({ action: 'delete' })).toMatchObject({
          status: 409,
          code: 'revision_conflict'
        });
        expect(await edit({ action: 'delete', sessionId: 'unknown' })).toMatchObject({
          status: 404
        });
        const archived = await edit({
          action: 'archive',
          archive: true,
          expectedRevision: renamed['revision']
        });
        expect(archived['lifecycle']).toBe('archived');
        expect(
          await edit({ action: 'delete', expectedRevision: archived['revision'] })
        ).toMatchObject({ lifecycle: 'tombstoned' });
        expect(await edit({ action: 'rename', title: '已删除' })).toMatchObject({ status: 404 });
        expect(await raw(engine.host, 'session.history', { sessionId })).toMatchObject({
          ok: false,
          failure: { code: 'trusted_entry_failed' }
        });
        expect(await ok(engine.host, 'session.detail', { sessionId })).toMatchObject({
          ok: false,
          status: 404,
          code: 'session_not_found'
        });
        expect(readSessions(await ok(engine.host, 'session.list', { historyOnly: true }))).toEqual(
          []
        );
      } finally {
        await engine.close();
      }
    });
  });

  it('session.create mints UUID v7 inside the owner and survives a real engine restart', async () => {
    await withFile(async (path) => {
      const first = await freshHost(path, Date.now());
      let created: Record<string, unknown> | undefined;
      let accountId: string | undefined;
      try {
        const bootstrapped = await ok(first.host, 'owner.bootstrap', {
          userAgent: 'phase5b-test'
        });
        accountId = String(bootstrapped['ownerId']);
        created = (await ok(first.host, 'session.create', {
          title: 'durable conversation'
        })) as Record<string, unknown>;
        expect(isEntityId(String(created['sessionId']))).toBe(true);
        expect(created['title']).toBe('durable conversation');
        expect(created['lifecycle']).toBe('open');
        // The SAME engine lists it immediately.
        const live = readSessions(await ok(first.host, 'session.list', null));
        expect(live).toEqual([
          { sessionId: String(created['sessionId']), title: 'durable conversation' }
        ]);
      } finally {
        await first.close();
      }

      // Restart: fresh engine, same file — the REAL durability path.
      const second = await freshHost(path, Date.now() + 1000);
      try {
        const again = await ok(second.host, 'owner.bootstrap', {
          userAgent: 'phase5b-restart'
        });
        // One authoritative default account, not a second one.
        expect(String(again['ownerId'])).toBe(accountId);
        const persisted = readSessions(await ok(second.host, 'session.list', null));
        expect(persisted).toEqual([
          { sessionId: String(created?.['sessionId']), title: 'durable conversation' }
        ]);
      } finally {
        await second.close();
      }
    });
  });

  it('an empty native event cursor preserves the first event across an engine restart', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const created = await ok(engine.host, 'session.create', { title: '空事件流' });
        const sessionId = String(created['sessionId']);
        const first = await ok(engine.host, 'session.events.poll', { sessionId, from: 'head' });
        expect(first['events']).toEqual([]);
        const cursor = String(first['cursor']);
        expect(JSON.parse(Buffer.from(cursor, 'base64url').toString()).q).toBe(-1);
        await engine.close();
        // Persist a storage event through the shared owner; no model or run.
        const db = await SqliteDatabase.open(path);
        try {
          const row = (
            await db.query('SELECT tenant_id,owner_id FROM sessions WHERE id=?', [sessionId])
          ).rows[0]!;
          const store = await openSqliteSessionStore(db);
          await store.appendEvents({ tenantId: String(row['tenant_id']) }, sessionId, [
            {
              eventId: 'first-native-title',
              type: 'session.renamed',
              actor: { type: 'human', id: String(row['owner_id']) },
              source: { kind: 'session', id: sessionId, eventId: 'first-native-title' },
              payload: { title: '事件零', revision: 1 },
              occurredAt: new Date()
            }
          ]);
        } finally {
          await db.close();
        }
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        const next = await ok(engine.host, 'session.events.poll', { sessionId, cursor });
        expect(next['events']).toMatchObject([
          { seq: '0', type: 'session.renamed', payload: { title: '事件零' } }
        ]);
      } finally {
        await engine.close();
      }
    });
  });

  it('session.history answers honest empty items for a persisted session and refuses foreign ids', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const created = await ok(engine.host, 'session.create', { title: 'history' });
        const history = await ok(engine.host, 'session.history', {
          sessionId: created['sessionId']
        });
        // Honest emptiness: no execution stage has appended items yet.
        expect(history['items']).toEqual([]);
        expect(history['sessionId']).toBe(created['sessionId']);

        // A session id that was never persisted (or belongs to someone else)
        // is a typed refusal, never an empty fake success.
        const foreign = (await raw(engine.host, 'session.history', {
          sessionId: '0199f0b6-0000-7000-8000-000000000000'
        })) as Settlement;
        expect(foreign.ok).toBe(false);
        expect(foreign.failure?.code).toBe('trusted_entry_failed');
      } finally {
        await engine.close();
      }
    });
  });

  it('real provider+model config: durable preference, sealed key, nothing leaks', async () => {
    await withFile(async (path) => {
      const first = await freshHost(path, Date.now());
      let accountId: string | undefined;
      try {
        const bootstrapped = await ok(first.host, 'owner.bootstrap', null);
        accountId = String(bootstrapped['ownerId']);
        // The REAL flow the settings UI drives: create a provider (with a
        // WRITE-ONLY api key the secrets facility seals), register a model,
        // then save the default-model preference — all through the REAL
        // catalog service inside the bundle.
        const provider = await ok(first.host, 'model.provider.save', {
          providerKey: 'openai-test',
          name: 'Test Provider',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test-1234567890abcdef'
        });
        expect(provider).toMatchObject({
          status: 201,
          body: { data: { providerKey: 'openai-test', hasCredential: true, apiKeyPreview: null } }
        });
        // The plaintext key NEVER crosses the ABI in either direction.
        expect(JSON.stringify(provider)).not.toContain('sk-test-1234567890abcdef');

        const model = await ok(first.host, 'model.model.save', {
          providerId: (provider['body'] as { data: Record<string, unknown> }).data['id'],
          modelId: 'gpt-test-1',
          displayName: 'GPT Test'
        });
        expect(model).toMatchObject({
          status: 201,
          body: { data: { modelId: 'gpt-test-1', name: 'GPT Test' } }
        });
        const id = (model['body'] as { data: { id: string } }).data.id;
        const directory = await ok(first.host, 'model.settings.get', { view: 'services' });
        expect(directory['data']).toEqual({
          builtinRefs: builtinModelServiceRegistrations.map(({ service: { id, digest } }) => ({
            id,
            digest
          })),
          installed: [],
          disabled: []
        });
        expect(JSON.stringify(directory)).not.toContain('sk-test-1234567890abcdef');
        for (const status of ['disabled', 'enabled']) {
          const change = await ok(first.host, 'model.model.save', { id, status });
          expect(change).toMatchObject({
            data: { id, name: 'GPT Test', modelId: 'gpt-test-1', status }
          });
        }

        // no-dead-defaults is REAL: a model that does not resolve is refused.
        const dead = (await raw(first.host, 'model.settings.save', {
          defaultModelId: 'model-that-was-never-created'
        })) as Settlement;
        expect(dead.ok).toBe(true);
        expect(dead.result).toMatchObject({ ok: false, status: 404, code: 'modelhub_not_found' });

        const saved = await ok(first.host, 'model.settings.save', {
          defaultModelId: 'gpt-test-1',
          defaultModelName: 'Untrusted label'
        });
        expect(saved['defaultModelId']).toBe('gpt-test-1');
        // The display name is DERIVED by the service from the resolved model.
        expect(saved['defaultModelName']).toEqual('GPT Test');

        // api keys never enter the preference: typed refusal, nothing changed.
        const refused = (await raw(first.host, 'model.settings.save', {
          defaultModelId: 'gpt-test-1',
          apiKey: 'sk-should-never-persist'
        })) as Settlement;
        expect(refused.ok).toBe(false);
        expect(refused.failure?.code).toBe('trusted_payload_invalid');
        const after = await ok(first.host, 'model.settings.get', null);
        expect(await ok(first.host, 'model.default.get', null)).toMatchObject({
          defaultModelId: 'gpt-test-1'
        });
        // The saved provider reads back with an OPENED (masked) credential
        // status 'ok' — open is wired — and still no key material.
        const providers = (after['providers'] as { data: Record<string, unknown>[] }).data;
        expect(providers).toHaveLength(1);
        expect(providers[0]).toMatchObject({ providerKey: 'openai-test', credentialStatus: 'ok' });
        expect(JSON.stringify(after)).not.toContain('sk-test-1234567890abcdef');
      } finally {
        await first.close();
      }

      // Restart: SAME account, SAME provider/model/preference rows — and the
      // sealed credential still opens (deterministic fixture key).
      const second = await freshHost(path, Date.now() + 1000);
      try {
        const again = await ok(second.host, 'owner.bootstrap', null);
        expect(String(again['ownerId'])).toBe(accountId);
        const settings = await ok(second.host, 'model.settings.get', null);
        expect(await ok(second.host, 'model.default.get', null)).toMatchObject({
          defaultModelId: 'gpt-test-1',
          displayName: 'GPT Test'
        });
        const providers = (settings['providers'] as { data: Record<string, unknown>[] }).data;
        expect(providers).toHaveLength(1);
        expect(providers[0]).toMatchObject({ credentialStatus: 'ok' });
        const models = (settings['models'] as { data: Record<string, unknown>[] }).data;
        expect(models).toHaveLength(1);
        expect(models[0]).toMatchObject({ modelId: 'gpt-test-1' });
        const speech = await ok(second.host, 'model.model.save', {
          providerId: providers[0]!['id'],
          modelId: 'paraformer-isolated',
          protocol: 'dashscope.asr.realtime'
        });
        expect(speech).toMatchObject({ body: { data: { modelTypes: ['audio'] } } });

        expect(JSON.stringify(settings)).not.toContain('sk-test-1234567890abcdef');
      } finally {
        await second.close();
      }
    });
  });

  it('session.list paginates 50 rows with a cursor for the rest (>50 durable sessions)', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        for (let index = 0; index < 55; index += 1) {
          await ok(engine.host, 'session.create', { title: `session-${index}` });
        }
        const page = await ok(engine.host, 'session.list', null);
        const sessions = page['sessions'] as Record<string, unknown>[];
        // The page bound is 50, and the remainder is addressed by a REAL
        // cursor produced in the bare realm (no TextDecoder, no Buffer).
        expect(sessions).toHaveLength(50);
        expect(typeof page['nextCursor']).toBe('string');
        expect(String(page['nextCursor']).length).toBeGreaterThan(0);
        // Cursor grammar is the shared cursor vocabulary.
        expect(String(page['nextCursor'])).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
        // No duplicates on the page.
        expect(new Set(sessions.map((session) => session['sessionId'])).size).toBe(50);
      } finally {
        await engine.close();
      }
    });
  });

  it('projects persist with owner-issued IDs and reject unowned reads and forged principals', async () => {
    await withFile(async (path) => {
      const bytes = nativeBytes();
      const workspaces: Record<string, string>[] = [];
      const files: NonNullable<TrustedFacilities['files']> = {
        call(operation, input) {
          if (operation === 'workspace.supported') return JSON.stringify({ value: true });
          if (operation === 'workspace.prepare') {
            workspaces.push(JSON.parse(input));
            return JSON.stringify({ value: { device: '41', inode: '150' } });
          }
          return bytes.facility.call(operation, input);
        }
      };
      let engine = await freshHost(path, Date.now(), undefined, files, 'ios');
      try {
        expect(await ok(engine.host, 'project.list', null)).toMatchObject({
          status: 401,
          code: 'authentication_required'
        });
        await ok(engine.host, 'owner.bootstrap', null);
        const input = { name: '手机项目', commandKey: 'navigation-project' };
        const created = await ok(engine.host, 'project.create', input);
        const project = created['project'] as Record<string, unknown>;
        expect(isEntityId(project['id'])).toBe(true);
        expect(await ok(engine.host, 'project.create', input)).toEqual(created);
        expect(workspaces).toHaveLength(1);
        expect(workspaces[0]!.owner).toMatch(/^[0-9a-f]{64}$/u);
        expect(workspaces[0]!.leaf).toMatch(/^手机项目-/u);
        expect(project).toMatchObject({
          localFolder: { path: `Projects/${workspaces[0]!.owner}/${workspaces[0]!.leaf}` },
          workspaceSource: 'data-root-fallback'
        });
        expect(await ok(engine.host, 'project.sessions', { projectId: project['id'] })).toEqual({
          sessions: []
        });
        expect(
          await ok(engine.host, 'project.get', {
            projectId: '0192abba-0000-7000-8000-000000000099'
          })
        ).toMatchObject({ ok: false, status: 403, code: 'project_denied' });
        expect(
          await ok(engine.host, 'project.create', { ...input, accountId: 'someone-else' })
        ).toMatchObject({ ok: false, status: 400, code: 'project_invalid' });
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        const listed = await ok(engine.host, 'project.list', null);
        expect(listed).toMatchObject({ localFoldersAvailable: false, projects: [project] });
        expect(await ok(engine.host, 'project.get', { projectId: project['id'] })).toEqual(created);
        const prior = { name: '旧项目', commandKey: 'navigation-prior-project' };
        const legacy = (await ok(engine.host, 'project.create', prior)).project as { id: string };
        expect(legacy).not.toHaveProperty('localFolder');
        await engine.close();
        engine = await freshHost(path, Date.now(), undefined, files, 'android');
        await ok(engine.host, 'owner.bootstrap', null);
        expect(workspaces).toHaveLength(2);
        expect(await ok(engine.host, 'project.create', prior)).toMatchObject({
          project: {
            id: legacy.id,
            workspaceSource: 'data-root-fallback',
            localFolder: { path: `Projects/${workspaces[1]!.owner}/${workspaces[1]!.leaf}` }
          }
        });
        expect(await ok(engine.host, 'project.get', { projectId: project['id'] })).toEqual(created);
        expect(workspaces).toHaveLength(2);
      } finally {
        await engine.close();
      }
    });
  });

  it('project batch pages retain native ownership, pagination and restart state', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const project = (
          await ok(engine.host, 'project.create', {
            name: '分页项目',
            commandKey: 'native-project-pages'
          })
        )['project'] as { id: string };
        for (let index = 0; index < 55; index++)
          await ok(engine.host, 'session.create', {
            title: `项目会话 ${index}`,
            commandKey: `native-project-page-${index}`,
            projectId: project.id
          });
        const query = { projectIds: [project.id] };
        const first = (await ok(engine.host, 'project.sessionPages', { queries: [query] }))[
          'pages'
        ] as {
          ok: boolean;
          sessions: { id: string; projectId: string }[];
          nextCursor?: { id: string; updatedAt: string };
        }[];
        expect(first[0]!.ok).toBe(true);
        expect(first[0]!.sessions).toHaveLength(50);
        expect(first[0]!.sessions.every((row) => row.projectId === project.id)).toBe(true);
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        const second = (
          await ok(engine.host, 'project.sessionPages', {
            queries: [{ ...query, before: first[0]!.nextCursor }]
          })
        )['pages'] as typeof first;
        expect(second[0]!.sessions).toHaveLength(5);
        expect(
          new Set([...first[0]!.sessions, ...second[0]!.sessions].map((row) => row.id)).size
        ).toBe(55);
        const denied = (
          await ok(engine.host, 'project.sessionPages', {
            queries: [{ projectIds: [project.id, '0192abba-0000-7000-8000-000000000099'] }]
          })
        )['pages'];
        expect(denied).toEqual([
          { ok: false, error: { code: 'project_denied', message: '项目不存在或不可访问。' } }
        ]);
        expect(
          await ok(engine.host, 'project.sessionPages', { queries: [query], accountId: 'forged' })
        ).toMatchObject({ ok: false, status: 400, code: 'project_invalid' });
      } finally {
        await engine.close();
      }
    });
  });

  it('title search paginates authorized conversations and rejects malformed requests', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now());
      try {
        expect(await ok(engine.host, 'session.search', { query: '' })).toMatchObject({
          status: 401
        });
        await ok(engine.host, 'owner.bootstrap', null);
        for (const title of ['导航 A', '导航 B', '无关'])
          await ok(engine.host, 'session.create', { title });
        const first = await ok(engine.host, 'session.search', { query: '导航', limit: 1 });
        const second = await ok(engine.host, 'session.search', {
          query: '导航',
          offset: 1,
          limit: 1
        });
        expect(first['hasMore']).toBe(true);
        expect(second['hasMore']).toBe(false);
        const items = [
          ...(first['items'] as Record<string, unknown>[]),
          ...(second['items'] as Record<string, unknown>[])
        ];
        expect(new Set(items.map((item) => item['id'])).size).toBe(2);
        expect(items.map((item) => item['title']).sort()).toEqual(['导航 A', '导航 B']);
        expect(
          items.every((item) => item['matchedField'] === 'title' && item['category'] === 'sessions')
        ).toBe(true);
        const malformed = (await raw(engine.host, 'session.search', {
          query: '导航',
          offset: -1
        })) as Settlement;
        expect(malformed.failure?.code).toBe('trusted_payload_invalid');
      } finally {
        await engine.close();
      }
    });
  });

  it('agent.catalog reports the one native built-in agent honestly (computed, never asserted)', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const catalog = await ok(engine.host, 'agent.catalog', null);
        const agents = catalog['agents'] as Record<string, unknown>[];
        expect(agents).toHaveLength(1);
        expect(agents[0]).toMatchObject({
          id: 'keeco-agent',
          builtIn: true,
          // HONEST: the execution lane is composed, but this fresh realm has
          // NO configured model (no default preference, no credentialed
          // provider) and NO fetch facility — so execution stays unavailable
          // with BOTH concrete gaps named, never a blanket false.
          executionAvailable: false,
          missing: ['model_configuration', 'model_transport']
        });
      } finally {
        await engine.close();
      }
    });
  });

  it('malformed payloads fail trusted_payload_invalid and no settlement leaks SQL or tokens', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        for (const [entry, payload] of [
          ['session.create', { title: 42 }],
          ['session.create', { extra: 'x' }],
          [
            'session.edit',
            { sessionId: 's', action: 'delete', expectedRevision: 1, ownerId: 'other' }
          ],
          ['session.edit', { sessionId: 's', action: 'delete' }],
          ['session.history', { limit: 10 }],
          ['model.settings.save', { defaultModelName: 'no-id' }],
          ['agent.catalog', { any: 'thing' }]
        ] as const) {
          const settlement = (await raw(engine.host, entry, payload)) as Settlement;
          expect(settlement.ok).toBe(false);
          expect(settlement.failure?.code).toBe('trusted_payload_invalid');
        }
        // The whole settlement corpus carries no SQL text and no token
        // material across the ABI.
        const settlementText = JSON.stringify(await raw(engine.host, 'session.list', null));
        expect(settlementText).not.toMatch(/SELECT|INSERT|CREATE TABLE/);
        expect(settlementText).not.toContain('acs_');
      } finally {
        await engine.close();
      }
    });
  });

  it('entries refuse calls before any account session exists (authorization by construction)', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path, Date.now());
      try {
        const result = await ok(engine.host, 'session.list', null);
        expect(result).toMatchObject({ ok: false, status: 401, code: 'AUTHENTICATION_REQUIRED' });
        expect(result).not.toHaveProperty('sessions');
      } finally {
        await engine.close();
      }
    });
  });
});

describe('trusted todo entries', () => {
  it('controls sessions, projects and meetings through the same durable Bundle owner', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const session = await ok(engine.host, 'session.create', { title: '保留的会议' });
        await ok(engine.host, 'project.create', {
          name: '保留的项目',
          commandKey: 'plugin-project'
        });
        await ok(engine.host, 'meeting.list', {});
        const rows = (await readCatalog(engine.host, 'plugin.installations.list')) as {
          installation: { id: string; controlVersion: number };
          revision: { packageKey: string };
        }[];
        for (const [domain, entry, payload] of [
          ['sessions', 'session.list', null],
          ['projects', 'project.list', null],
          ['meeting', 'meeting.list', {}]
        ] as const) {
          const installation = rows.find(
            (row) => row.revision.packageKey === '@keeco/plugins/' + domain
          )!.installation;
          const stopped = await ok(engine.host, 'plugin.installations.control', {
            id: installation.id,
            action: 'disable',
            expectedControlVersion: installation.controlVersion
          });
          expect(((await raw(engine.host, entry, payload)) as Settlement).ok).toBe(false);
          if (domain === 'meeting') {
            const state = await ok(engine.host, 'runtime.ui.snapshot', null);
            expect(
              (state.bindings as { pluginKey: string; active: boolean }[]).find(
                (row) => row.pluginKey === 'keeco.meeting'
              )?.active
            ).toBe(false);
          }
          await engine.close();
          engine = await freshHost(path, Date.now());
          await ok(engine.host, 'owner.bootstrap', null);
          expect(((await raw(engine.host, entry, payload)) as Settlement).ok).toBe(false);
          await ok(engine.host, 'plugin.installations.control', {
            id: installation.id,
            action: 'enable',
            expectedControlVersion: stopped.controlVersion
          });
          await ok(engine.host, entry, payload);
        }
        expect(readSessions(await ok(engine.host, 'session.list', null))).toEqual([
          { sessionId: session.sessionId, title: '保留的会议' }
        ]);
        expect((await ok(engine.host, 'project.list', null)).projects).toHaveLength(1);
      } finally {
        await engine.close();
      }
    });
  });
  it('restores the original Bundle receipts and fences an explicit stop after restart', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      let db: DatabaseSync | undefined;
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        expect(await ok(engine.host, 'todo.list', {})).toMatchObject({ todos: [] });
        expect(await ok(engine.host, 'contact.list', {})).toMatchObject({ contacts: [] });
        expect(await ok(engine.host, 'agenda.snapshot', {})).toHaveProperty('events');
        expect(await ok(engine.host, 'notification.list', {})).toMatchObject({ data: [] });
        await engine.close();
        db = new DatabaseSync(path);
        expect(
          db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'store_%'").all()
        ).toHaveLength(0);
        const original = db
          .prepare(
            "SELECT i.id FROM plugin_installations i JOIN plugin_packages p ON p.id = i.package_id WHERE p.package_key = '@keeco/plugins/todos'"
          )
          .get() as { id: string };
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        expect(await ok(engine.host, 'todo.list', {})).toMatchObject({ todos: [] });
        expect(await ok(engine.host, 'contact.list', {})).toMatchObject({ contacts: [] });
        expect(await ok(engine.host, 'agenda.snapshot', {})).toHaveProperty('events');
        expect(await ok(engine.host, 'notification.list', {})).toMatchObject({ data: [] });
        const { emptyTodoDetails } = await import('@keeco/contracts');
        const command = {
          title: '独立安装',
          commandKey: 'installed-write',
          details: emptyTodoDetails()
        };
        expect(await ok(engine.host, 'todo.create', command)).toHaveProperty('todo.id');
        const installation = (
          await ok(engine.host, 'plugin.installations.inspect', { id: original.id })
        ).installation as { id: string; controlVersion: number };
        expect(installation.id).toBe(original.id);
        await ok(engine.host, 'plugin.installations.control', {
          id: installation.id,
          action: 'disable',
          expectedControlVersion: installation.controlVersion
        });
        expect(
          await ok(engine.host, 'todo.create', { ...command, commandKey: 'revoked-write' })
        ).toMatchObject({ ok: false });
        expect(db.prepare('SELECT count(*) n FROM personal_todos').get()?.n).toBe(1);
      } finally {
        db?.close();
        await engine.close();
      }
    });
  });

  it('uses real portable persistence, owner IDs, retries, recurrence and restart', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const { emptyTodoDetails } = await import('@keeco/contracts');
        const command = {
          title: '手机待办',
          commandKey: 'mobile-todo-one',
          details: {
            ...emptyTodoDetails(),
            description: '原生宿主保存',
            subtasks: [{ title: '验证重启', completed: false }]
          }
        };
        const first = await ok(engine.host, 'todo.create', command);
        expect(first, JSON.stringify(first)).not.toHaveProperty('ok', false);
        const todo = first.todo as {
          id: string;
          revision: number;
          details: { description: string; subtasks: { id: string }[] };
        };
        expect(isEntityId(todo.id)).toBe(true);
        expect(isEntityId(todo.details.subtasks[0]!.id)).toBe(true);
        expect((await ok(engine.host, 'todo.create', command)).todo).toMatchObject({ id: todo.id });
        expect(await ok(engine.host, 'todo.create', { ...command, title: '变更' })).toMatchObject({
          ok: false,
          status: 409
        });
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        expect((await ok(engine.host, 'todo.get', { id: todo.id })).todo).toMatchObject({
          id: todo.id,
          details: { description: '原生宿主保存' }
        });
        const updated = await ok(engine.host, 'todo.update', {
          id: todo.id,
          title: command.title,
          completed: true,
          expectedRevision: 1
        });
        expect(updated.todo).toMatchObject({ completed: true, revision: 2 });
        expect(
          await ok(engine.host, 'todo.delete', { id: todo.id, expectedRevision: 2 })
        ).toMatchObject({ deleted: true });
        expect(await ok(engine.host, 'todo.list', {})).toMatchObject({ todos: [] });
      } finally {
        await engine.close();
      }
    });
  });
});

describe('mobile personal applications', () => {
  it('persists contacts and linked personal calendar events across host restarts', async () => {
    await withFile(async (path) => {
      let engine = await freshHost(path, Date.now());
      try {
        await ok(engine.host, 'owner.bootstrap', null);
        const contact = (
          await ok(engine.host, 'contact.create', {
            name: '验收联系人',
            email: 'person@example.test',
            phone: '',
            notes: '本机私人记录',
            commandKey: 'contact-one'
          })
        ).contact as { id: string; revision: number };
        expect(isEntityId(contact.id)).toBe(true);
        const command = {
          commandKey: 'event-one',
          event: { title: '跟进', startsAt: '2026-12-01T08:00:00Z', endsAt: '2026-12-01T09:00:00Z' }
        };
        const event = (await ok(engine.host, 'agenda.create', command)).event as {
          id: string;
          sourceId: string;
          revisionAt: string;
        };
        expect(isEntityId(event.id)).toBe(true);
        expect((await ok(engine.host, 'agenda.create', command)).event).toMatchObject({
          id: event.id
        });
        expect(
          await ok(engine.host, 'agenda.create', {
            ...command,
            event: { ...command.event, title: '不同内容' }
          })
        ).toMatchObject({ ok: false, status: 409 });
        const { emptyTodoDetails } = await import('@keeco/contracts');
        const todo = (
          await ok(engine.host, 'todo.create', {
            title: '跟进待办',
            commandKey: 'contact-event-todo',
            details: {
              ...emptyTodoDetails(),
              people: [{ contactId: contact.id, name: '验收联系人' }],
              links: [{ kind: 'calendar', target: event.id, label: '跟进' }]
            }
          })
        ).todo as { id: string };
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        expect(await ok(engine.host, 'contact.list', {})).toMatchObject({
          contacts: [{ id: contact.id, name: '验收联系人' }]
        });
        expect(await ok(engine.host, 'agenda.snapshot', {})).toMatchObject({
          events: [{ id: event.id }]
        });
        expect((await ok(engine.host, 'todo.get', { id: todo.id })).todo).toMatchObject({
          details: { links: [{ target: event.id }] }
        });
        const mutation = {
          kind: 'update',
          commandKey: 'event-update',
          expectedRevisionAt: event.revisionAt,
          changes: { title: '已改期' }
        };
        expect(
          await ok(engine.host, 'agenda.mutate', {
            sourceId: event.sourceId,
            eventId: event.id,
            mutation
          })
        ).toMatchObject({ event: { title: '已改期' }, synchronization: 'complete' });
        expect(
          await ok(engine.host, 'agenda.mutate', {
            sourceId: event.sourceId,
            eventId: event.id,
            mutation
          })
        ).toMatchObject({ event: { title: '已改期' } });
        expect(
          await ok(engine.host, 'agenda.mutate', {
            sourceId: event.sourceId,
            eventId: event.id,
            mutation: { ...mutation, commandKey: 'stale', changes: { title: '旧版本覆盖' } }
          })
        ).toMatchObject({ ok: false, status: 409 });
        expect(
          await ok(engine.host, 'todo.links', { kind: 'calendar', target: event.id })
        ).toMatchObject({ todos: [{ id: todo.id }] });
        expect(await ok(engine.host, 'todo.capabilities', {})).toMatchObject({
          reminders: 'in-app',
          assignment: false
        });
        await ok(engine.host, 'todo.create', {
          title: '手机到期提醒',
          commandKey: 'mobile-due',
          details: {
            ...emptyTodoDetails(),
            due: { kind: 'instant', value: new Date(Date.now() - 60000).toISOString() },
            reminders: [0]
          }
        });
        const notices = await ok(engine.host, 'notification.list', {});
        expect(notices).toMatchObject({ data: [{ body: '手机到期提醒' }], unreadCount: 1 });
        await ok(engine.host, 'todo.list', {});
        expect(await ok(engine.host, 'notification.list', {})).toMatchObject({ unreadCount: 1 });
        const [notice] = notices.data as Array<{ id: string }>;
        const receipt = await ok(engine.host, 'notification.read', { id: notice!.id });
        expect(Object.keys(receipt).sort()).toEqual(['id', 'readAt', 'updatedAt']);
        expect(await ok(engine.host, 'notification.list', {})).toMatchObject({ unreadCount: 0 });
      } finally {
        await engine.close();
      }
    });
  });
});

it('keeps deferred mobile bundle bytes identical, stable, and private to each host', async () => {
  const original = await readHostBundle('todos');
  const mobile = await readHostBundle('todos', { deferFileDecoding: true });
  expect(structuredClone(mobile)).toEqual(original);
  const file = mobile.supply.files.find((item) => item.path === 'keeco.yaml')!;
  const bytes = file.content;
  expect(file.content).toBe(bytes);
  bytes.fill(0);
  const fresh = await readHostBundle('todos', { deferFileDecoding: true });
  expect(structuredClone(fresh)).toEqual(original);
});

it('skips idle reminder scans, rechecks live admission and reconciles on resume', async () => {
  vi.useFakeTimers();
  const due = new Date(Date.now() + 80_000).toISOString();
  const list = vi.fn().mockResolvedValue({ todos: [] });
  const transaction = vi
    .fn()
    .mockResolvedValue([{}, { rows: [{ created_at: due, updated_at: due }] }]);
  const access = vi.fn().mockResolvedValue({
    owner: 'owner',
    repo: { list },
    live: { scope: { tenantId: newEntityId(), userId: newEntityId() } },
    driver: { transaction }
  });
  const call = vi.fn().mockReturnValue('{"status":"scheduled"}');
  const reminders = openTrustedTodoReminders(
    { entries: new Map(), access },
    { call },
    notifications.value.notify
  );
  try {
    await reminders.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).toHaveBeenCalledOnce();
    list.mockResolvedValue({
      todos: [
        {
          id: newEntityId(),
          title: 'test',
          details: { due: { kind: 'instant', value: due }, reminders: [0] }
        }
      ]
    });
    await reminders.tick();
    access.mockClear();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(access).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(2);
    const key = JSON.parse(call.mock.calls[1]![1]).reminders[0].key;
    call.mockImplementation((operation) =>
      JSON.stringify(operation === 'pending' ? { keys: [key] } : { status: 'scheduled' })
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(transaction).toHaveBeenCalledOnce();
    expect(call).toHaveBeenLastCalledWith(
      'replace',
      JSON.stringify({ ownerId: 'owner', reminders: [], retain: [key] })
    );
    access.mockRejectedValueOnce(new Error('revoked'));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(call).toHaveBeenLastCalledWith(
      'replace',
      JSON.stringify({ ownerId: 'owner', reminders: [] })
    );
    access.mockClear();
    reminders.suspend();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(access).not.toHaveBeenCalled();
    list.mockResolvedValue({ todos: [] });
    await reminders.start();
    expect(list).toHaveBeenCalledTimes(4);
    expect(call).toHaveBeenLastCalledWith(
      'replace',
      JSON.stringify({ ownerId: 'owner', reminders: [] })
    );
  } finally {
    await reminders.close();
    vi.useRealTimers();
  }
});

it('projects native reminder replacement/cancellation and verifies notification navigation against the local owner', async () => {
  await withFile(async (path) => {
    let projection: {
      ownerId: string;
      reminders: { key: string; route: string; title: string; at: number }[];
    } = { ownerId: '', reminders: [] };
    let opened: string | null = null;
    const facility: NonNullable<TrustedFacilities['reminders']> = {
      call(operation, raw) {
        const input = JSON.parse(raw);
        if (operation === 'replace') {
          projection = input;
          return JSON.stringify({ status: 'scheduled' });
        }
        if (operation === 'take') {
          const route = input.ownerId === projection.ownerId ? opened : null;
          opened = null;
          return JSON.stringify({ route });
        }
        return JSON.stringify({ status: 'granted' });
      }
    };
    const engine = await freshHost(path, Date.now(), facility);
    try {
      await ok(engine.host, 'owner.bootstrap', null);
      const { emptyTodoDetails } = await import('@keeco/contracts');
      const result = await ok(engine.host, 'todo.create', {
        title: '稍后提醒',
        commandKey: 'native-projection',
        details: {
          ...emptyTodoDetails(),
          due: { kind: 'instant', value: new Date(Date.now() + 3600000).toISOString() },
          reminders: [0, 15]
        }
      });
      const todo = result.todo as { id: string; revision: number; title: string };
      expect(projection.reminders).toHaveLength(2);
      expect(projection.reminders[0]?.key).toMatch(/^[a-f0-9]{64}$/);
      opened = projection.reminders[0]!.route;
      expect(await ok(engine.host, 'todo.reminders.open', {})).toEqual({
        route: '/?homeView=todos&todoId=' + todo.id
      });
      expect(await ok(engine.host, 'todo.reminders.open', {})).toEqual({ route: null });
      opened = '/?homeView=todos&todoId=00000000-0000-7000-8000-000000000001';
      expect(await ok(engine.host, 'todo.reminders.open', {})).toEqual({ route: null });
      await ok(engine.host, 'todo.update', {
        id: todo.id,
        title: todo.title,
        completed: true,
        expectedRevision: todo.revision
      });
      expect(projection.reminders).toEqual([]);
    } finally {
      await engine.close();
    }
  });
});
