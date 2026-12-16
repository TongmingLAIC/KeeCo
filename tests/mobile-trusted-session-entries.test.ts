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
import { openTrustedTodoReminders } from '../apps/mobile/host/trusted-todo-reminders.js';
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
    'lists Office and meeting skills on %s without activating either package until confirmed',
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
                  actions: [
                    'media.pick',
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
          expect(operations('photos')).toEqual(['media.pick']);
          expect(operations('calendar')).toEqual(['calendar.list']);
          expect(operations('device-actions')).toEqual([
            'phone.dial',
            'scope.read',
            'scope.write',
            'accesses.read'
          ]);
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

  it('enables Starmap by default and preserves the user’s choice across restarts', async () => {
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
        const starmap = (
          catalog as unknown as {
            installation: { id: string; controlVersion: number };
            revision: { packageKey: string };
          }[]
        ).find((row) => row.revision.packageKey === '@keeco/plugins/starmap')!.installation;
        await ok(engine.host, 'plugin.installations.control', {
          id: starmap.id,
          action: 'disable',
          expectedControlVersion: starmap.controlVersion
        });
        expect(await ok(engine.host, 'starmap.groups', { action: 'list' })).toMatchObject({
          ok: false,
          status: 503,
          code: 'plugin_unavailable'
        });
        expect((await read()).find((row) => row.pluginKey === 'keeco.starmap')).toMatchObject({
          active: false,
          generation: null
        });
        await engine.close();
        engine = await freshHost(path, Date.now());
        await ok(engine.host, 'owner.bootstrap', null);
        expect((await read()).find((row) => row.pluginKey === 'keeco.starmap')).toMatchObject({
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
      let engine = await freshHost(path, Date.now());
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
  const reminders = openTrustedTodoReminders({ entries: new Map(), access }, { call });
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
