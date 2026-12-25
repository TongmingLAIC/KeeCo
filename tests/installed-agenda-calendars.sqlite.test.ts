import type { AgendaEventWriteReceipt } from '../packages/plugins/src/modules/meeting-agenda/mutations.js';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { Context } from '@keeco/cordis';
import { EgressService } from '@keeco/connections';
import { createFeishuCalendarWriter } from '../packages/plugins/src/modules/feishu/provider/calendar-writes.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { executionValueDigest } from '@keeco/agent-runtime';
import type {
  AgendaReminderBatch,
  ApplicationInvocation,
  SystemCalendarEvent
} from '@keeco/contracts';
import {
  createAgendaService,
  startAgendaReminderPump,
  createAgendaMeetingPort,
  type AgendaMeetingPort,
  type AgendaServiceOptions
} from '@keeco/plugins/agenda';
import { createMeetingAgendaPlugin } from '@keeco/plugins/agenda';
import { SqliteRunStore, buildExecutionBinding } from '@keeco/agent-runtime';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import { ExternalAppData } from '../apps/api/src/external-app-data.js';
import { openSqliteExternalAppDataStorage } from '../apps/api/src/external-app-data-storage.js';
import {
  createInstalledAgendaCalendars,
  type InstalledAgendaSource,
  type InstalledAgendaCalendarsOptions
} from '../apps/api/src/installed-agenda-calendars.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mountMeetingAgenda } from '../apps/api/src/meeting-agenda.js';
import { AgendaNotifications } from '../apps/desktop/src/agenda-notifications.js';
import { openSqliteAgendaStore, openSqliteCredentialStore } from './helpers/local-stores.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const now = '2026-11-02T02:00:00.000Z';
const range = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-05T00:00:00.000Z' };
const event: SystemCalendarEvent = {
  externalId: 'original-remote-event',
  title: 'Private remote calendar title',
  text: 'private remote notes',
  startsAt: '2026-11-03T02:00:00.000Z',
  endsAt: '2026-11-03T03:00:00.000Z',
  revisionAt: '2026-11-01T01:00:00.000Z',
  status: 'scheduled',
  allDay: false
};
function meetingFor(
  openExternal: NonNullable<AgendaMeetingPort['openExternal']>
): AgendaMeetingPort {
  const unavailable = async () => {
    throw new Error('must not access a meeting session');
  };
  return {
    ensureProject: unavailable,
    assertProject: unavailable,
    ensureSession: unavailable,
    assertSession: unavailable,
    openExternal
  };
}
async function world() {
  let clock = now;
  const root = await mkdtemp(join(tmpdir(), 'keeco-installed-agenda-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'store.sqlite');
  let db = await SqliteDatabase.open(path);
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const masterKey = generateMasterKey();
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'local-owner',
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      scope: { tenantId: owner.tenantId, userId: owner.userId },
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: now }
    }
  };
  await db.query(
    'CREATE TABLE isolated_agenda_sources (id TEXT PRIMARY KEY, owner TEXT, installation TEXT, revision TEXT, active INTEGER, body TEXT)'
  );
  await db.query(
    'CREATE TABLE isolated_agenda_readers (kind TEXT, id TEXT, active INTEGER, PRIMARY KEY(kind,id))'
  );
  type Reader = { kind: 'local-owner' | 'account'; id: string; invocation: ApplicationInvocation };
  const self: Reader = { kind: 'local-owner', id: owner.ownerId, invocation };
  await db.query('INSERT INTO isolated_agenda_readers VALUES(?,?,1)', [self.kind, self.id]);
  const pins: InstalledAgendaSource[] = [];
  let reads = 0;
  let write: InstalledAgendaCalendarsOptions['write'];
  let respond = async (_source: InstalledAgendaSource): Promise<unknown> => ({
    label: 'Private remote label',
    events: [event],
    cancelledIds: []
  });
  let beforeSave: (() => Promise<void>) | undefined;
  let afterLocalRead: (() => Promise<void>) | undefined;
  const statements = (id: string, revision?: string, reader: Reader = self) => [
    {
      sql: `SELECT id FROM isolated_agenda_sources WHERE installation=? AND owner=? AND active=1${revision ? ' AND revision=?' : ''}`,
      params: [id, owner.ownerId, ...(revision ? [revision] : [])],
      expectRows: 1
    },
    {
      sql: 'SELECT id FROM isolated_agenda_readers WHERE kind=? AND id=? AND active=1',
      params: [reader.kind, reader.id],
      expectRows: 1
    }
  ];
  const container = async (reader: Reader = self) => {
    const storage = await openSqliteExternalAppDataStorage(db);
    const data = new ExternalAppData(
      await openSqliteCredentialStore(db, new SecretsBox({ masterKey })),
      storage,
      async (binding, _action, scope, tx) => {
        if (
          scope.partition &&
          (scope.partition !== reader.id ||
            !scope.resourceKey?.startsWith(`calendar-state:${reader.kind}:`))
        )
          throw new Error('private_partition_denied');
        if (
          !(
            await (tx ?? db).query(
              statements(binding.installationId)[0]!.sql,
              statements(binding.installationId)[0]!.params
            )
          ).rows.length
        )
          throw new Error('source_revoked');
      },
      async (binding, _action, _scope, _reader, task) =>
        db.withCommitGuard(statements(binding.installationId, undefined, reader), task)
    );
    // An independent change lands before the transaction that saves, not inside it.
    const write = data.write.bind(data);
    data.write = async (...args) => {
      await beforeSave?.();
      return write(...args);
    };
    return data;
  };
  async function add(enterprise = false) {
    const source: InstalledAgendaSource = {
      sourceId: newEntityId(),
      revisionDigest: 'sha256:' + 'a'.repeat(64),
      provider: 'feishu',
      calendarId: 'same-calendar-id',
      createdAt: now,
      data: {
        installationId: newEntityId(),
        tenantId: owner.tenantId,
        owner: enterprise
          ? { kind: 'enterprise', id: newEntityId() }
          : { kind: 'local-owner', id: owner.ownerId },
        providerAppId: newEntityId(),
        externalAccountId: newEntityId()
      }
    };
    pins.push(source);
    await db.query('INSERT INTO isolated_agenda_sources VALUES(?,?,?,?,1,?)', [
      source.sourceId,
      owner.ownerId,
      source.data.installationId,
      source.revisionDigest,
      JSON.stringify(source)
    ]);
    await (await container()).provision(source.data);
    return source;
  }
  const open = (reader: Reader = self) =>
    createInstalledAgendaCalendars({
      now: () => new Date(clock),
      ...(write ? { write } : {}),
      async sources(original, id) {
        expect(original).toBe(reader.invocation);
        if (id !== reader.id) throw new Error('wrong_owner');
        return (
          await db.query('SELECT body FROM isolated_agenda_sources WHERE owner=? ORDER BY id', [
            owner.ownerId
          ])
        ).rows
          .map((row) => JSON.parse(String(row.body)) as InstalledAgendaSource)
          .filter(
            (source) =>
              source.data.owner.kind === 'enterprise' ||
              (source.data.owner.kind === reader.kind && source.data.owner.id === reader.id)
          );
      },
      async withSource(original, id, source, task) {
        expect(original).toBe(reader.invocation);
        expect(id).toBe(reader.id);
        return db.withReadConsumerGuard(() =>
          db.withCommitGuard(
            statements(source.data.installationId, source.revisionDigest, reader),
            async () => {
              await db.query('SELECT 1');
              return task(await container(reader));
            }
          )
        );
      },
      async read(original, source) {
        expect(original).toBe(reader.invocation);
        reads++;
        return respond(source);
      },
      coordinate: (key, task) => db.coordinate(key, task)
    });
  const source = await add();
  return {
    owner,
    invocation,
    at(value: string) {
      clock = value;
    },
    async cacheFixture(value?: unknown) {
      const data = await container(),
        key = `calendar:${source.sourceId}`;
      if (value !== undefined) {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        try {
          await data.write(source.data, '', key, bytes);
        } finally {
          bytes.fill(0);
        }
        return undefined;
      }
      const bytes = await data.read(source.data, '', key);
      if (!bytes) return null;
      try {
        return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      } finally {
        bytes.fill(0);
      }
    },
    source,
    add,
    open,
    async privateFixture(source: InstalledAgendaSource, value?: unknown) {
      const data = await container();
      const key = `calendar-state:local-owner:${source.sourceId}`;
      if (value !== undefined) {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        try {
          await data.write(source.data, owner.ownerId, key, bytes);
        } finally {
          bytes.fill(0);
        }
        return undefined;
      }
      const bytes = await data.read(source.data, owner.ownerId, key);
      if (!bytes) return null;
      try {
        return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      } finally {
        bytes.fill(0);
      }
    },
    async reader(kind: Reader['kind'], id = newEntityId()): Promise<Reader> {
      const principal: ApplicationInvocation['principal'] =
        kind === 'account'
          ? {
              kind,
              accountId: id,
              scope: { tenantId: owner.tenantId, userId: id },
              proof: { kind: 'session', sessionId: newEntityId() }
            }
          : {
              kind,
              ownerId: id,
              deviceId: newEntityId(),
              scope: { tenantId: owner.tenantId, userId: id },
              proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: now }
            };
      const reader: Reader = { kind, id, invocation: { kind: 'human', principal } };
      await db.query('INSERT INTO isolated_agenda_readers VALUES(?,?,1)', [kind, id]);
      return reader;
    },
    path,
    db: () => db,
    reads: () => reads,
    writer: (value: InstalledAgendaCalendarsOptions['write']) => {
      write = value;
    },
    respond: (callback: typeof respond) => {
      respond = callback;
    },
    beforeSave: (callback: typeof beforeSave) => {
      beforeSave = callback;
    },
    afterLocalRead: (callback: typeof afterLocalRead) => {
      afterLocalRead = callback;
    },
    revoke: (pin = source) =>
      db.query('UPDATE isolated_agenda_sources SET active=0 WHERE id=?', [pin.sourceId]),
    async restart() {
      await db.close();
      db = await SqliteDatabase.open(path);
    },
    async service(meeting?: AgendaMeetingPort, admission?: AgendaServiceOptions['admission']) {
      const store = await openSqliteAgendaStore(db);
      const sources = store.sources.bind(store);
      store.sources = async (id) => {
        const rows = await sources(id);
        await afterLocalRead?.();
        return rows;
      };
      return createAgendaService({
        store,
        now: () => new Date(now),
        ...(meeting ? { meeting } : {}),
        ...(admission ? { admission } : {}),
        validateAccount: async (id) => {
          if (id !== owner.ownerId) throw new Error('wrong_owner');
        },
        ...{ externalCalendars: open() }
      });
    }
  };
}

it('merges installed encrypted events through the original invocation facade without copying them to local agenda tables', async () => {
  const w = await world();
  const service = await w.service();
  await service.forInvocation(w.invocation).syncCalendar(w.owner.ownerId, w.source.sourceId);
  await service
    .forInvocation(w.invocation)
    .createPersonalEvent(w.owner.ownerId, 'local-create', { title: 'Local event' });
  const snapshot = await service.forInvocation(w.invocation).snapshot(w.owner.ownerId);
  expect(snapshot.events.map((row) => row.title).sort()).toEqual(
    ['Local event', event.title].sort()
  );
  expect((await w.db().query('SELECT body FROM meeting_agenda_events')).rows).toHaveLength(1);
  await expect(async () => service.snapshot(w.owner.ownerId)).rejects.toThrow(
    '日程调用缺少受信主体'
  );
  await w.revoke();
  await expect(service.forInvocation(w.invocation).snapshot(w.owner.ownerId)).rejects.toThrow();
});

it.each([false, true])(
  'queries the agent requested range in bounded provider windows and stops after revocation (%s)',
  async (revoke) => {
    const w = await world();
    const requestedRange = { from: '2026-11-01T00:00:00.000Z', until: '2027-01-03T00:00:00.000Z' };
    if (w.invocation.principal.kind !== 'local-owner') throw new Error('owner fixture required');
    const invocation: ApplicationInvocation = {
      kind: 'agent',
      principal: {
        kind: 'agent-run',
        runId: newEntityId(),
        delegationId: newEntityId(),
        initiator: w.invocation.principal,
        scope: w.invocation.principal.scope
      },
      context: {
        capabilityId: 'agenda.events.read',
        argumentsDigest: executionValueDigest(requestedRange)
      },
      withCommitGuard: async (action) => action()
    };
    const externalCalendars = w.open({ kind: 'local-owner', id: w.owner.ownerId, invocation });
    const original = externalCalendars.sync.bind(externalCalendars);
    const sync = vi.spyOn(externalCalendars, 'sync').mockImplementation(async (...args) => {
      const detail = await original(...args);
      if (revoke) await w.revoke();
      return detail;
    });
    const service = createAgendaService({
      store: await openSqliteAgendaStore(w.db()),
      manualLocalOnly: true,
      now: () => new Date(now),
      externalCalendars,
      admission: async (actual, operation, _args, action) => {
        expect(actual).toBe(invocation);
        expect(operation).toBe('snapshot');
        return invocation.withCommitGuard(action);
      },
      validateAccount: async (id) => {
        if (id !== w.owner.ownerId) throw new Error('wrong_owner');
      }
    });
    cleanup.push(async () => service.dispose());
    await expect(
      service
        .forInvocation(invocation)
        .snapshot(w.owner.ownerId, { ...requestedRange, until: '2027-01-04T00:00:00.000Z' })
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(w.reads()).toBe(0);
    const pending = service.forInvocation(invocation).snapshot(w.owner.ownerId, requestedRange);
    if (revoke) {
      await expect(pending).rejects.toThrow();
      expect(w.reads()).toBe(1);
    } else {
      expect((await pending).events).toHaveLength(1);
      expect(sync.mock.calls.map((args) => args[3])).toEqual([
        { from: '2026-11-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' },
        { from: '2026-12-02T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' },
        { from: '2027-01-02T00:00:00.000Z', to: '2027-01-03T00:00:00.000Z' }
      ]);
      expect(sync.mock.calls.every((args) => args[0] === invocation)).toBe(true);
    }
  }
);

it.each(['human', 'agent', 'background'] as const)(
  'reads and synchronizes only local and explicitly installed sources in restricted mode (%s)',
  async (kind) => {
    const w = await world();
    if (w.invocation.principal.kind !== 'local-owner') throw new Error('owner fixture required');
    const invocation: ApplicationInvocation =
      kind === 'agent'
        ? {
            kind,
            principal: {
              kind: 'agent-run',
              runId: newEntityId(),
              delegationId: newEntityId(),
              initiator: w.invocation.principal,
              scope: w.invocation.principal.scope
            },
            context: {},
            withCommitGuard: async (action) => action()
          }
        : { kind, principal: w.invocation.principal };
    const store = await openSqliteAgendaStore(w.db());
    const localId = newEntityId(),
      legacyId = newEntityId();
    for (const [id, provider] of [
      [localId, 'keeco'],
      [legacyId, 'feishu']
    ] as const)
      await store.saveSource(w.owner.ownerId, {
        id,
        provider,
        label: provider,
        enabled: true,
        connection: 'manual',
        createdAt: now
      });
    const before = await store.sources(w.owner.ownerId);
    const admissions: string[] = [];
    let denySync = false;
    const service = createAgendaService({
      store,
      manualLocalOnly: true,
      now: () => new Date(now),
      admission: async (original, operation, _args, action) => {
        expect(original).toBe(invocation);
        admissions.push(operation);
        if (operation === 'syncCalendar' && denySync) throw new Error('sync_revoked');
        return action();
      },
      validateAccount: async (id) => {
        if (id !== w.owner.ownerId) throw new Error('wrong_owner');
      },
      externalCalendars: w.open({ kind: 'local-owner', id: w.owner.ownerId, invocation })
    });
    cleanup.push(async () => service.dispose());
    const current = service.forInvocation(invocation);
    await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const snapshot = await current.snapshot(w.owner.ownerId);
    expect(snapshot.sources.map((source) => source.id).sort()).toEqual(
      [localId, w.source.sourceId].sort()
    );
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]!.title).toBe(event.title);
    const originalId = snapshot.events[0]!.id;
    const reads = w.reads();
    admissions.length = 0;
    await current.syncCalendars(w.owner.ownerId);
    expect(admissions).toEqual(['syncCalendars', 'syncCalendar']);
    expect(w.reads()).toBe(reads + 1);
    denySync = true;
    await expect(current.syncCalendars(w.owner.ownerId)).rejects.toThrow('sync_revoked');
    expect(w.reads()).toBe(reads + 1);
    denySync = false;
    expect((await current.snapshot(w.owner.ownerId)).events[0]!.id).toBe(originalId);
    await expect(current.syncCalendar(w.owner.ownerId, legacyId)).rejects.toMatchObject({
      statusCode: 503
    });
    expect(w.reads()).toBe(reads + 1);
    expect(await store.sources(w.owner.ownerId)).toEqual(before);
    expect(await store.events(w.owner.ownerId)).toEqual([]);
    await w.revoke();
    await expect(current.snapshot(w.owner.ownerId)).rejects.toThrow();
    await expect(current.syncCalendar(w.owner.ownerId, w.source.sourceId)).rejects.toThrow();
    expect(w.reads()).toBe(reads + 1);
    await w
      .db()
      .query('UPDATE isolated_agenda_sources SET active=1 WHERE id=?', [w.source.sourceId]);
    expect((await current.snapshot(w.owner.ownerId)).events[0]!.id).toBe(originalId);
  }
);

it('runs installed-only Cordis synchronization with revocation recovery, one flight and stop fences', async () => {
  const w = await world();
  if (w.invocation.principal.kind !== 'local-owner') throw new Error('owner fixture required');
  const invocation: ApplicationInvocation = {
    kind: 'background',
    principal: w.invocation.principal
  };
  const originalInterval = globalThis.setInterval;
  let tick: (() => void) | undefined;
  vi.spyOn(globalThis, 'setInterval').mockImplementation((handler, timeout, ...args) => {
    if (timeout === 60_000 && typeof handler === 'function') tick = () => handler(...args);
    return originalInterval(handler, timeout, ...args);
  });
  let completed = 0;
  const calendarAccount = vi.fn(async () => w.owner.ownerId);
  const ctx = new Context();
  const fiber = ctx.plugin(
    createMeetingAgendaPlugin({
      store: await openSqliteAgendaStore(w.db()),
      manualLocalOnly: true,
      now: () => new Date(now),
      calendarAccount,
      backgroundInvocation: async () => invocation,
      validateAccount: async (id) => {
        if (id !== w.owner.ownerId) throw new Error('wrong_owner');
      },
      admission: async (original, operation, _args, action) => {
        expect(original).toBe(invocation);
        try {
          return await action();
        } finally {
          if (operation === 'syncCalendars') completed++;
        }
      },
      externalCalendars: w.open({ kind: 'local-owner', id: w.owner.ownerId, invocation })
    })
  );
  await fiber;
  cleanup.push(() => fiber.dispose());
  const service = ctx.meetingAgenda;
  expect(tick).toBeTypeOf('function');
  expect(calendarAccount).not.toHaveBeenCalled();
  expect(w.reads()).toBe(0);
  tick!();
  await expect.poll(() => completed, { timeout: 1500 }).toBe(1);
  expect(w.reads()).toBe(1);
  const original = (await service.forInvocation(invocation).snapshot(w.owner.ownerId)).events[0]!;
  await w.revoke();
  tick!();
  await expect.poll(() => completed).toBe(2);
  expect(w.reads()).toBe(1);
  await w.db().query('UPDATE isolated_agenda_sources SET active=1 WHERE id=?', [w.source.sourceId]);
  tick!();
  await expect.poll(() => completed).toBe(3);
  expect(w.reads()).toBe(2);
  expect((await service.forInvocation(invocation).snapshot(w.owner.ownerId)).events[0]!.id).toBe(
    original.id
  );
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  cleanup.push(async () => release());
  w.respond(async () => {
    await pending;
    return {
      label: 'Private remote label',
      events: [{ ...event, title: 'Late stopped change', revisionAt: now }],
      cancelledIds: []
    };
  });
  tick!();
  tick!();
  await expect.poll(() => w.reads()).toBe(3);
  const stopping = fiber.dispose();
  release();
  await stopping;
  tick!();
  expect(w.reads()).toBe(3);
  const next = await w.service();
  cleanup.push(async () => next.dispose());
  expect(
    (await next.forInvocation(w.invocation).snapshot(w.owner.ownerId)).events[0]
  ).toMatchObject({ id: original.id, title: event.title });
});

it('uses the existing HTTP snapshot and synchronization actions with the trusted source invocation', async () => {
  const w = await world(),
    service = await w.service(),
    app = Fastify();
  cleanup.push(() => app.close());
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: 'isolated_installed_calendar=owner'
  };
  mountMeetingAgenda(
    app,
    () => service,
    (request) => (request.headers.cookie === headers.cookie ? w.owner.ownerId : undefined),
    (request) => (request.headers.cookie === headers.cookie ? w.invocation : null)
  );
  expect((await app.inject({ url: '/api/v1/meeting-agenda' })).statusCode).toBe(401);
  const synced = await app.inject({
    method: 'POST',
    url: '/api/v1/meeting-agenda',
    headers,
    payload: { action: 'sync-calendar', sourceId: w.source.sourceId }
  });
  expect(synced.statusCode, synced.body).toBe(200);
  const view = await app.inject({ url: '/api/v1/meeting-agenda', headers });
  expect(view.statusCode, view.body).toBe(200);
  expect(view.json().events).toEqual([expect.objectContaining({ title: event.title })]);
  await w.revoke();
  const denied = await app.inject({ url: '/api/v1/meeting-agenda', headers });
  expect(denied.statusCode).toBeGreaterThanOrEqual(400);
  expect(denied.body).not.toContain(event.title);
});

it('opens an installed event through the original HTTP actions without copying its content or creating a session', async () => {
  const w = await world();
  const opens: { url: string; code?: string }[] = [];
  const service = await w.service({
    ensureProject: async () => {
      throw new Error('must not create project');
    },
    assertProject: async () => {
      throw new Error('must not read project');
    },
    ensureSession: async () => {
      throw new Error('must not create session');
    },
    assertSession: async () => {
      throw new Error('must not read session');
    },
    openExternal: async (url, code) => {
      opens.push({ url, ...(code ? { code } : {}) });
      return { requested: true, target: 'client' };
    }
  });
  w.respond(async () => ({
    label: 'Calendar',
    events: [{ ...event, text: 'https://vc.feishu.cn/j/owned', meetingCode: '123456789' }],
    cancelledIds: []
  }));
  await service.forInvocation(w.invocation).syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await service.forInvocation(w.invocation).snapshot(w.owner.ownerId)).events[0]!;
  const app = Fastify();
  cleanup.push(() => app.close());
  mountMeetingAgenda(
    app,
    () => service,
    () => w.owner.ownerId,
    () => w.invocation
  );
  const post = (action: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/meeting-agenda',
      headers: { origin: 'http://localhost' },
      payload: { action, eventId: selected.id }
    });
  const joined = await post('join');
  expect(joined.statusCode, joined.body).toBe(200);
  expect(joined.json().event).toEqual(selected);
  expect(opens).toEqual([]);
  const opened = await post('open-meeting');
  expect(opened.statusCode, opened.body).toBe(200);
  expect(opened.json()).toEqual({ event: selected, launch: { requested: true, target: 'client' } });
  expect(opens).toEqual([{ url: selected.joinUrl, code: '123456789' }]);
  expect((await w.db().query('SELECT body FROM meeting_agenda_events')).rows).toEqual([]);
  await w.revoke();
  const denied = await post('open-meeting');
  expect(denied.statusCode).toBeGreaterThanOrEqual(400);
  expect(denied.body).not.toContain(event.title);
  expect(opens).toHaveLength(1);
});

it.each(['cancelled', 'ended', 'missing', 'no-link', 'unsafe-link'] as const)(
  'refuses %s installed events before opening the host',
  async (kind) => {
    const w = await world();
    let calls = 0;
    const service = (
      await w.service(
        meetingFor(async () => {
          calls++;
        })
      )
    ).forInvocation(w.invocation);
    const selected: SystemCalendarEvent = {
      ...event,
      text: 'https://vc.feishu.cn/j/owned',
      ...(kind === 'cancelled' ? { status: 'cancelled' as const } : {}),
      ...(kind === 'ended'
        ? { startsAt: '2026-11-01T02:00:00.000Z', endsAt: '2026-11-01T03:00:00.000Z' }
        : {}),
      ...(kind === 'no-link' ? { text: '' } : {}),
      ...(kind === 'unsafe-link' ? { text: 'https://vc.feishu.cn.evil.example/j/owned' } : {})
    };
    w.respond(async () => ({ label: 'Calendar', events: [selected], cancelledIds: [] }));
    await service.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const id = (await service.snapshot(w.owner.ownerId)).events[0]!.id;
    if (kind === 'missing') {
      w.respond(async () => ({ label: 'Calendar', events: [], cancelledIds: [] }));
      await service.syncCalendar(w.owner.ownerId, w.source.sourceId);
    }
    await expect(service.openMeeting(w.owner.ownerId, id)).rejects.toMatchObject({
      statusCode: 409
    });
    expect(calls).toBe(0);
  }
);

it.each(['revoked', 'cancelled', 'revision'] as const)(
  'refuses a %s source change during local reading before dispatching the host',
  async (kind) => {
    const w = await world();
    let calls = 0;
    const current = (
      await w.service(
        meetingFor(async () => {
          calls++;
        })
      )
    ).forInvocation(w.invocation);
    w.respond(async () => ({
      label: 'Calendar',
      events: [{ ...event, text: 'https://vc.feishu.cn/j/owned' }],
      cancelledIds: []
    }));
    await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const id = (await current.snapshot(w.owner.ownerId)).events[0]!.id;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const changed = wait.then(async () => {
      if (kind === 'revoked') {
        await w.revoke();
        return;
      }
      if (kind === 'revision') {
        await w
          .db()
          .query('UPDATE isolated_agenda_sources SET revision=? WHERE id=?', [
            'sha256:' + 'b'.repeat(64),
            w.source.sourceId
          ]);
        return;
      }
      w.respond(async () => ({
        label: 'Calendar',
        events: [{ ...event, status: 'cancelled', text: 'https://vc.feishu.cn/j/owned' }],
        cancelledIds: []
      }));
      await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
    });
    w.afterLocalRead(async () => {
      w.afterLocalRead(undefined);
      release();
      await changed;
    });
    await expect(current.openMeeting(w.owner.ownerId, id)).rejects.toThrow();
    expect(calls).toBe(0);
  }
);

it.each(['revoked', 'stopped', 'host-error'] as const)(
  'withholds installed content and reports an unconfirmed handoff after %s during host opening',
  async (kind) => {
    const w = await world();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    // This external revoker must not inherit the read consumer's SQL guard.
    const revoked = wait.then(() => (kind === 'revoked' ? w.revoke() : undefined));
    let calls = 0;
    const service = await w.service(
      meetingFor(async () => {
        calls++;
        release();
        await revoked;
        if (kind === 'stopped') service.dispose();
        if (kind === 'host-error') throw new Error('private host diagnostics');
      })
    );
    w.respond(async () => ({
      label: 'Calendar',
      events: [{ ...event, text: 'https://vc.feishu.cn/j/owned' }],
      cancelledIds: []
    }));
    const current = service.forInvocation(w.invocation);
    await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const id = (await current.snapshot(w.owner.ownerId)).events[0]!.id;
    const app = Fastify();
    cleanup.push(() => app.close());
    mountMeetingAgenda(
      app,
      () => service,
      () => w.owner.ownerId,
      () => w.invocation
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/meeting-agenda',
      headers: { origin: 'http://localhost' },
      payload: { action: 'open-meeting', eventId: id }
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('agenda_meeting_launch_unconfirmed');
    expect(response.body).not.toContain(event.title);
    expect(response.body).not.toContain('private host diagnostics');
    expect(calls).toBe(1);
    expect((await w.db().query('SELECT body FROM meeting_agenda_events')).rows).toEqual([]);
  }
);

it('preserves an unconfirmed host handoff when the outer application admission rejects its final result', async () => {
  const w = await world();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revoked = wait.then(() => w.revoke());
  let calls = 0;
  const current = (
    await w.service(
      meetingFor(async () => {
        calls++;
      }),
      async (_invocation, operation, _args, action) => {
        if (operation !== 'openMeeting') return action();
        return w.db().withReadConsumerGuard(() =>
          w.db().withCommitGuard(
            [
              {
                sql: 'SELECT id FROM isolated_agenda_sources WHERE id=? AND active=1',
                params: [w.source.sourceId],
                expectRows: 1
              }
            ],
            async () => {
              const result = await action();
              release();
              await revoked;
              return result;
            }
          )
        );
      }
    )
  ).forInvocation(w.invocation);
  w.respond(async () => ({
    label: 'Calendar',
    events: [{ ...event, text: 'https://vc.feishu.cn/j/owned' }],
    cancelledIds: []
  }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const id = (await current.snapshot(w.owner.ownerId)).events[0]!.id;
  await expect(current.openMeeting(w.owner.ownerId, id)).rejects.toMatchObject({
    code: 'agenda_meeting_launch_unconfirmed',
    statusCode: 503
  });
  expect(calls).toBe(1);
});

it('selects the original installation even when another installation reports the same external event ID', async () => {
  const w = await world(),
    second = await w.add();
  const opened: string[] = [];
  const service = (
    await w.service(
      meetingFor(async (url) => {
        opened.push(url);
      })
    )
  ).forInvocation(w.invocation);
  w.respond(async (source) => ({
    label: 'Calendar',
    events: [
      {
        ...event,
        text: `https://vc.feishu.cn/j/${source.sourceId === second.sourceId ? 'second' : 'first'}`
      }
    ],
    cancelledIds: []
  }));
  for (const source of [w.source, second])
    await service.syncCalendar(w.owner.ownerId, source.sourceId);
  const snapshot = await service.snapshot(w.owner.ownerId);
  for (const source of [second, w.source]) {
    const selected = snapshot.events.find((row) => row.sourceId === source.sourceId)!;
    await service.openMeeting(w.owner.ownerId, selected.id);
  }
  expect(opened).toEqual(['https://vc.feishu.cn/j/second', 'https://vc.feishu.cn/j/first']);
});

it('delivers installed reminders through the original native acknowledgement path and does not replay them after restart', async () => {
  const w = await world();
  const current = (await w.service()).forInvocation(w.invocation);
  const notices: EventEmitter[] = [];
  let closed = 0;
  const native = () => {
    const instance = new AgendaNotifications({
      supported: () => true,
      open: () => {},
      now: () => 1_000,
      create: () => {
        const notice = Object.assign(new EventEmitter(), {
          show() {},
          close() {
            closed++;
          }
        });
        notices.push(notice);
        return notice;
      }
    });
    cleanup.push(async () => instance.dispose());
    return instance;
  };
  w.respond(async () => ({
    label: 'Calendar',
    events: [
      { ...event, startsAt: '2026-11-02T02:02:00.000Z', endsAt: '2026-11-02T03:00:00.000Z' }
    ],
    cancelledIds: []
  }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const firstHost = native();
  await current.syncReminders(w.owner.ownerId, async (batch) => firstHost.sync(batch));
  expect(notices).toHaveLength(1);
  expect((await current.snapshot(w.owner.ownerId)).events[0]!.nativeReminderKey).toBeUndefined();
  notices[0]!.emit('show');
  await current.syncReminders(w.owner.ownerId, async (batch) => firstHost.sync(batch));
  const acknowledged = (await current.snapshot(w.owner.ownerId)).events[0]!;
  expect(acknowledged.nativeReminderKey).toMatch(/^[a-f0-9]{64}$/);
  expect((await w.db().query('SELECT * FROM meeting_agenda_projects')).rows).toEqual([]);
  firstHost.dispose();
  await w.restart();
  const restored = (await w.service()).forInvocation(w.invocation),
    secondHost = native();
  await restored.syncReminders(w.owner.ownerId, async (batch) => secondHost.sync(batch));
  expect(notices).toHaveLength(1);
  expect((await restored.snapshot(w.owner.ownerId)).events[0]!.nativeReminderKey).toBe(
    acknowledged.nativeReminderKey
  );
  await restored.dismiss(w.owner.ownerId, acknowledged.id, '2026-11-02T02:30:00.000Z');
  await restored.syncReminders(w.owner.ownerId, async (batch) => secondHost.sync(batch));
  expect(notices).toHaveLength(1);
  expect(closed).toBe(1);
  expect((await w.db().query('SELECT body FROM meeting_agenda_events')).rows).toEqual([]);
});

it.each(['revoked', 'cancelled', 'snoozed', 'stopped'] as const)(
  'clears pending reminders without acknowledging them after %s during the host wait',
  async (kind) => {
    const w = await world(),
      service = await w.service(),
      current = service.forInvocation(w.invocation);
    const due = {
      ...event,
      startsAt: '2026-11-02T02:02:00.000Z',
      endsAt: '2026-11-02T03:00:00.000Z'
    };
    w.respond(async () => ({ label: 'Calendar', events: [due], cancelledIds: [] }));
    await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const id = (await current.snapshot(w.owner.ownerId)).events[0]!.id;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const changed = wait.then(async () => {
      if (kind === 'revoked') {
        await w.revoke();
        return;
      }
      if (kind === 'stopped') {
        service.dispose();
        return;
      }
      if (kind === 'snoozed') {
        await w
          .open()
          .updateState(
            w.invocation,
            w.owner.ownerId,
            w.source.sourceId,
            id,
            { dismissedUntil: null },
            { dismissedUntil: '2026-11-02T02:30:00.000Z' }
          );
        return;
      }
      w.respond(async () => ({
        label: 'Calendar',
        events: [{ ...due, status: 'cancelled' }],
        cancelledIds: []
      }));
      await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
    });
    const batches: AgendaReminderBatch[] = [];
    await expect(
      current.syncReminders(w.owner.ownerId, async (batch) => {
        batches.push(batch);
        if (batch.reminders.length) {
          release();
          await changed;
        }
        return {
          supported: true,
          shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
          failed: []
        };
      })
    ).rejects.toThrow();
    expect(batches[0]?.reminders).toHaveLength(1);
    expect(batches.at(-1)).toEqual({ accountId: null, reminders: [] });
    expect(service.capabilities().nativeReminders).toBe('failed');
    if (kind !== 'revoked') {
      const saved = await w
        .open()
        .withSnapshot(w.invocation, w.owner.ownerId, async (snapshot) => snapshot.events[0]!);
      expect(saved.nativeReminderKey).toBeUndefined();
    }
  }
);

it('clears native reminders when the outer application admission rejects after the domain returned', async () => {
  const w = await world();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revoked = wait.then(() => w.revoke());
  const service = await w.service(undefined, async (_invocation, operation, _args, action) => {
    if (operation !== 'syncReminders') return action();
    return w.db().withReadConsumerGuard(() =>
      w.db().withCommitGuard(
        [
          {
            sql: 'SELECT id FROM isolated_agenda_sources WHERE id=? AND active=1',
            params: [w.source.sourceId],
            expectRows: 1
          }
        ],
        async () => {
          const result = await action();
          release();
          await revoked;
          return result;
        }
      )
    );
  });
  const current = service.forInvocation(w.invocation);
  w.respond(async () => ({
    label: 'Calendar',
    events: [
      { ...event, startsAt: '2026-11-02T02:02:00.000Z', endsAt: '2026-11-02T03:00:00.000Z' }
    ],
    cancelledIds: []
  }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const batches: AgendaReminderBatch[] = [];
  await expect(
    current.syncReminders(w.owner.ownerId, async (batch) => {
      batches.push(batch);
      return {
        supported: true,
        shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
        failed: []
      };
    })
  ).rejects.toThrow();
  expect(batches.at(-1)).toEqual({ accountId: null, reminders: [] });
  expect(service.capabilities().nativeReminders).toBe('failed');
});

it('does not save a reminder receipt if the source is revoked at its encrypted write', async () => {
  const w = await world(),
    current = (await w.service()).forInvocation(w.invocation);
  w.respond(async () => ({
    label: 'Calendar',
    events: [
      { ...event, startsAt: '2026-11-02T02:02:00.000Z', endsAt: '2026-11-02T03:00:00.000Z' }
    ],
    cancelledIds: []
  }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revoked = wait.then(() => w.revoke());
  w.beforeSave(async () => {
    release();
    await revoked;
  });
  const batches: AgendaReminderBatch[] = [];
  await expect(
    current.syncReminders(w.owner.ownerId, async (batch) => {
      batches.push(batch);
      return {
        supported: true,
        shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
        failed: []
      };
    })
  ).rejects.toThrow();
  expect(batches.at(-1)).toEqual({ accountId: null, reminders: [] });
  expect(
    (
      await w
        .db()
        .query('SELECT partition_id FROM plugin_resource_data_records WHERE partition_id<>?', [''])
    ).rows
  ).toEqual([]);
});

it('resets an installed snooze when the original provider reschedules that event, matching local agenda behavior', async () => {
  const w = await world(),
    current = (await w.service()).forInvocation(w.invocation);
  const due = {
    ...event,
    startsAt: '2026-11-02T02:02:00.000Z',
    endsAt: '2026-11-02T03:00:00.000Z'
  };
  w.respond(async () => ({ label: 'Calendar', events: [due], cancelledIds: [] }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await current.snapshot(w.owner.ownerId)).events[0]!;
  await current.dismiss(w.owner.ownerId, selected.id, '2026-11-02T02:30:00.000Z');
  w.respond(async () => ({
    label: 'Calendar',
    events: [
      { ...due, startsAt: '2026-11-02T02:04:00.000Z', revisionAt: '2026-11-02T01:30:00.000Z' }
    ],
    cancelledIds: []
  }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const rescheduled = (await current.snapshot(w.owner.ownerId)).events[0]!;
  expect(rescheduled).toMatchObject({
    id: selected.id,
    dismissedUntil: null,
    startsAt: '2026-11-02T02:04:00.000Z'
  });
  const batches: AgendaReminderBatch[] = [];
  await current.syncReminders(w.owner.ownerId, async (batch) => {
    batches.push(batch);
    return {
      supported: true,
      shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
      failed: []
    };
  });
  expect(batches[0]?.reminders).toEqual([
    expect.objectContaining({ eventId: selected.id, announce: true })
  ]);
});

it('reads v1 personal records without rewriting them and preserves their identities on an explicit v2 update', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const selected = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0]!);
  const state = {
    dismissedUntil: '2026-11-02T02:30:00.000Z',
    meetingBinding: { sessionId: newEntityId(), state: 'reserved' as const },
    nativeReminderKey: 'a'.repeat(64)
  };
  await w.privateFixture(w.source, {
    version: 1,
    sourceId: w.source.sourceId,
    owner: { kind: 'local-owner', id: w.owner.ownerId },
    rows: [{ eventId: selected.id, externalId: selected.externalId, state }]
  });
  const before = await w
    .db()
    .query('SELECT sealed_data FROM plugin_resource_data_records WHERE partition_id=?', [
      w.owner.ownerId
    ]);
  expect(
    await w.open().withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0])
  ).toMatchObject({ id: selected.id, ...state });
  expect(
    await w
      .db()
      .query('SELECT sealed_data FROM plugin_resource_data_records WHERE partition_id=?', [
        w.owner.ownerId
      ])
  ).toEqual(before);
  await w.open().updateState(w.invocation, w.owner.ownerId, w.source.sourceId, selected.id, state, {
    dismissedUntil: '2026-11-02T02:45:00.000Z'
  });
  expect(await w.privateFixture(w.source)).toMatchObject({
    version: 2,
    rows: [
      {
        eventId: selected.id,
        externalId: selected.externalId,
        observedStartsAt: event.startsAt,
        state: { ...state, dismissedUntil: '2026-11-02T02:45:00.000Z' }
      }
    ]
  });
});

it('deduplicates a local and installed observation while preserving both original event IDs and their receipt storage', async () => {
  const w = await world(),
    current = (await w.service()).forInvocation(w.invocation);
  const due = {
    ...event,
    text: 'https://vc.feishu.cn/j/shared',
    startsAt: '2026-11-02T02:02:00.000Z',
    endsAt: '2026-11-02T03:00:00.000Z'
  };
  w.respond(async () => ({ label: 'Calendar', events: [due], cancelledIds: [] }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const localSource = await current.createSource(w.owner.ownerId, {
    provider: 'feishu',
    label: 'Explicit local observation'
  });
  await current.ingest(
    w.owner.ownerId,
    localSource.id,
    {
      externalId: 'explicit-local-reminder',
      title: due.title,
      text: due.text,
      startsAt: due.startsAt,
      endsAt: due.endsAt,
      revisionAt: now
    },
    'manual'
  );
  const before = (await current.snapshot(w.owner.ownerId)).events;
  expect(before).toHaveLength(2);
  const batches: AgendaReminderBatch[] = [];
  const send = async (batch: AgendaReminderBatch) => {
    batches.push(batch);
    return {
      supported: true,
      shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
      failed: []
    };
  };
  await current.syncReminders(w.owner.ownerId, send);
  expect(batches[0]?.reminders).toHaveLength(1);
  const after = (await current.snapshot(w.owner.ownerId)).events;
  expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
  expect(new Set(after.map((row) => row.nativeReminderKey)).size).toBe(1);
  expect(after[0]!.nativeReminderKey).toMatch(/^[a-f0-9]{64}$/);
  await current.syncReminders(w.owner.ownerId, send);
  expect(batches[1]?.reminders[0]?.announce).toBe(false);
  expect((await w.db().query('SELECT body FROM meeting_agenda_events')).rows).toHaveLength(1);
});

it('persists a personal snooze for an installed event across reopening without copying the external content', async () => {
  const w = await world();
  const current = (await w.service()).forInvocation(w.invocation);
  w.respond(async () => ({
    label: 'Calendar',
    events: [
      { ...event, startsAt: '2026-11-02T02:02:00.000Z', endsAt: '2026-11-02T03:00:00.000Z' }
    ],
    cancelledIds: []
  }));
  await current.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await current.snapshot(w.owner.ownerId)).events[0]!;
  const until = '2026-11-02T02:30:00.000Z';
  expect(await current.due(w.owner.ownerId)).toEqual([selected]);
  const dismissed = await current.dismiss(w.owner.ownerId, selected.id, until);
  expect(dismissed).toEqual({ ...selected, dismissedUntil: until });
  expect(await current.due(w.owner.ownerId)).toEqual([]);
  await w.restart();
  const restored = (await w.service()).forInvocation(w.invocation);
  expect((await restored.snapshot(w.owner.ownerId)).events).toEqual([dismissed]);
  expect((await w.db().query('SELECT body FROM meeting_agenda_events')).rows).toEqual([]);
  const rows = (
    await w
      .db()
      .query('SELECT partition_id FROM plugin_resource_data_records ORDER BY partition_id')
  ).rows;
  expect(rows.map((row) => row.partition_id)).toEqual(['', w.owner.ownerId]);
});

it('isolates personal metadata on a shared installation by the original reader and owner kind', async () => {
  const w = await world(),
    source = await w.add(true);
  const peer = await w.reader('account');
  const sameId = await w.reader('account', w.owner.ownerId);
  await w.open().sync(w.invocation, w.owner.ownerId, source.sourceId, range);
  const own = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) =>
      value.events.find((row) => row.sourceId === source.sourceId)!
    );
  const until = '2026-11-02T02:30:00.000Z';
  await w
    .open()
    .updateState(
      w.invocation,
      w.owner.ownerId,
      source.sourceId,
      own.id,
      { dismissedUntil: null },
      { dismissedUntil: until }
    );
  for (const reader of [peer, sameId]) {
    const view = await w
      .open(reader)
      .withSnapshot(reader.invocation, reader.id, async (value) => value.events);
    expect(view).toHaveLength(1);
    expect(view[0]).toMatchObject({ id: own.id, dismissedUntil: null });
    await w
      .open(reader)
      .updateState(
        reader.invocation,
        reader.id,
        source.sourceId,
        own.id,
        { dismissedUntil: null },
        { dismissedUntil: '2026-11-02T02:45:00.000Z' }
      );
  }
  const restored = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) =>
      value.events.find((row) => row.id === own.id)
    );
  expect(restored?.dismissedUntil).toBe(until);
  expect(
    (
      await w
        .db()
        .query('SELECT resource_hash FROM plugin_resource_data_records WHERE partition_id=?', [
          w.owner.ownerId
        ])
    ).rows
  ).toHaveLength(2);
});

it.each(['device', 'agent'] as const)(
  'uses the original personal owner for a trusted %s invocation',
  async (kind) => {
    const w = await world(),
      source = await w.add(true),
      reader = await w.reader('account');
    await w.open().sync(w.invocation, w.owner.ownerId, source.sourceId, range);
    const selected = await w
      .open(reader)
      .withSnapshot(reader.invocation, reader.id, async (value) => value.events[0]!);
    if (reader.invocation.principal.kind !== 'account') throw new Error('account fixture required');
    const delegated: ApplicationInvocation =
      kind === 'device'
        ? {
            kind: 'human',
            principal: {
              kind: 'device',
              deviceId: newEntityId(),
              onBehalfOf: { kind: 'account', accountId: reader.id },
              proof: { kind: 'device', keyId: newEntityId(), verifiedBy: 'device-trust' }
            }
          }
        : {
            kind: 'agent',
            principal: {
              kind: 'agent-run',
              runId: newEntityId(),
              delegationId: newEntityId(),
              initiator: reader.invocation.principal,
              scope: reader.invocation.principal.scope
            },
            context: {},
            withCommitGuard: async (action) => action()
          };
    const acting = { ...reader, invocation: delegated };
    await w
      .open(acting)
      .updateState(
        delegated,
        reader.id,
        source.sourceId,
        selected.id,
        { dismissedUntil: null },
        { dismissedUntil: '2026-11-02T02:30:00.000Z' }
      );
    expect(
      (
        await w
          .open(reader)
          .withSnapshot(reader.invocation, reader.id, async (value) => value.events[0]!)
      ).dismissedUntil
    ).toBe('2026-11-02T02:30:00.000Z');
    const changes = {
      dismissedUntil: '2026-11-02T02:45:00.000Z',
      title: 'must not write provider content'
    };
    await expect(
      w
        .open(acting)
        .updateState(
          delegated,
          reader.id,
          source.sourceId,
          selected.id,
          { dismissedUntil: '2026-11-02T02:30:00.000Z' },
          changes
        )
    ).rejects.toThrow();
  }
);

it('does not invent a personal owner for service principals', async () => {
  const w = await world(),
    source = await w.add(true),
    reader = await w.reader('account');
  await w.open().sync(w.invocation, w.owner.ownerId, source.sourceId, range);
  const acting = {
    ...reader,
    invocation: {
      kind: 'human',
      principal: {
        kind: 'service',
        serviceAccountId: reader.id,
        scope: { tenantId: w.owner.tenantId, userId: reader.id },
        proof: { kind: 'service', credentialId: newEntityId() }
      }
    } satisfies ApplicationInvocation
  };
  const selected = await w
    .open(acting)
    .withSnapshot(acting.invocation, reader.id, async (value) => value.events[0]!);
  await expect(
    w
      .open(acting)
      .updateState(
        acting.invocation,
        reader.id,
        source.sourceId,
        selected.id,
        { dismissedUntil: null },
        { dismissedUntil: '2026-11-02T02:30:00.000Z' }
      )
  ).rejects.toThrow('agenda_personal_owner_required');
  expect(
    (
      await w
        .db()
        .query('SELECT partition_id FROM plugin_resource_data_records WHERE partition_id<>?', [''])
    ).rows
  ).toEqual([]);
});

it('rejects stale personal-state updates instead of overwriting a concurrent snooze', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const selected = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0]!);
  const results = await Promise.allSettled(
    ['2026-11-02T02:30:00.000Z', '2026-11-02T02:45:00.000Z'].map((dismissedUntil) =>
      w
        .open()
        .updateState(
          w.invocation,
          w.owner.ownerId,
          w.source.sourceId,
          selected.id,
          { dismissedUntil: null },
          { dismissedUntil }
        )
    )
  );
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((result) => result.status === 'rejected')).toMatchObject({
    reason: { code: 'agenda_personal_state_changed' }
  });
  await w.restart();
  const restored = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0]!);
  expect(restored.dismissedUntil).toBe(
    results[0]!.status === 'fulfilled' ? '2026-11-02T02:30:00.000Z' : '2026-11-02T02:45:00.000Z'
  );
});

it('rejects a personal write when the original reader is revoked at the actual encrypted commit', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const selected = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0]!);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revoked = wait.then(() =>
    w
      .db()
      .query('UPDATE isolated_agenda_readers SET active=0 WHERE kind=? AND id=?', [
        'local-owner',
        w.owner.ownerId
      ])
  );
  w.beforeSave(async () => {
    release();
    await revoked;
  });
  await expect(
    w
      .open()
      .updateState(
        w.invocation,
        w.owner.ownerId,
        w.source.sourceId,
        selected.id,
        { dismissedUntil: null },
        { dismissedUntil: '2026-11-02T02:30:00.000Z' }
      )
  ).rejects.toThrow();
  expect(
    (
      await w
        .db()
        .query('SELECT partition_id FROM plugin_resource_data_records WHERE partition_id<>?', [''])
    ).rows
  ).toEqual([]);
});

it('retains event IDs, separates identical external IDs across installations and persists only ciphertext after reopening', async () => {
  const w = await world(),
    second = await w.add();
  const source = w.open();
  for (const pin of [w.source, second])
    await source.sync(w.invocation, w.owner.ownerId, pin.sourceId, range);
  const before = await source.withSnapshot(
    w.invocation,
    w.owner.ownerId,
    async (snapshot) => snapshot
  );
  expect(before.events).toHaveLength(2);
  expect(new Set(before.events.map((row) => row.id)).size).toBe(2);
  await w.restart();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  expect(
    await w.open().withSnapshot(w.invocation, w.owner.ownerId, async (snapshot) => snapshot)
  ).toEqual(before);
  await w.restart();
  const bytes = await readFile(w.path);
  expect(bytes.includes(Buffer.from(event.title))).toBe(false);
  expect(bytes.includes(Buffer.from(event.text))).toBe(false);
  expect(bytes.includes(Buffer.from('Private remote label'))).toBe(false);
});

it('expires the source validator when its original read consumer has returned', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const validate = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (_snapshot, revalidate) => {
      await revalidate();
      return revalidate;
    });
  await expect(validate()).rejects.toThrow('agenda_snapshot_closed');
});

it('keeps all original source fences until the merged result has been consumed', async () => {
  const w = await world();
  const second = await w.add();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  await w.open().sync(w.invocation, w.owner.ownerId, second.sourceId, range);
  let revoke!: () => void;
  const wait = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  const revoked = wait.then(() => w.revoke());
  await expect(
    w.open().withSnapshot(w.invocation, w.owner.ownerId, async (snapshot) => {
      expect(snapshot.events).toHaveLength(2);
      revoke();
      await revoked;
      return snapshot;
    })
  ).rejects.toThrow();
  await expect(
    w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range)
  ).rejects.toThrow();
  expect(w.reads()).toBe(2);
});

it.each([false, true])(
  'persists a sanitized sync failure without inventing a successful refresh (existing=%s)',
  async (existing) => {
    const w = await world();
    const sync = () => w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
    const snapshot = () =>
      w.open().withSnapshot(w.invocation, w.owner.ownerId, async (value) => value);
    if (existing) await sync();
    const before = await snapshot();
    const failedAt = '2026-11-02T02:10:00.000Z';
    w.at(failedAt);
    w.respond(async () => {
      throw Object.assign(new Error('fetch failed token=private-provider-token'), {
        agendaPublicMessage: 'private-provider-token'
      });
    });
    await expect(sync()).rejects.toThrow('fetch failed');
    const failed = await snapshot();
    expect(failed.sources[0]).toMatchObject({ connection: 'error', syncErrorKind: 'network' });
    expect(failed.sources[0]!.syncError).not.toContain('private-provider-token');
    expect(failed.sources[0]!.lastSyncedAt).toBe(before.sources[0]!.lastSyncedAt);
    expect(failed.events).toEqual(before.events);
    expect(await w.cacheFixture()).toMatchObject({
      observedAt: existing ? now : null,
      syncFailure: { kind: 'network', at: failedAt }
    });
    expect(JSON.stringify(await w.cacheFixture())).not.toContain('private-provider-token');
    await w.restart();
    expect(await snapshot()).toEqual(failed);
    const recoveredAt = '2026-11-02T02:20:00.000Z';
    w.at(recoveredAt);
    w.respond(async () => ({ label: 'Recovered calendar', events: [event], cancelledIds: [] }));
    await sync();
    const recovered = await snapshot();
    expect(recovered.sources[0]).toMatchObject({
      connection: 'connected',
      lastSyncedAt: recoveredAt
    });
    expect(recovered.sources[0]!.syncError).toBeUndefined();
    expect(recovered.sources[0]!.syncErrorKind).toBeUndefined();
    expect(recovered.events).toHaveLength(1);
    if (existing) expect(recovered.events[0]!.id).toBe(before.events[0]!.id);
  }
);

it('reads legacy calendar caches without rewriting and upgrades only on an authorized sync attempt', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const value = await w.cacheFixture();
  if (!value) throw new Error('cache fixture required');
  const { syncFailure: _failure, ...legacy } = value;
  await w.cacheFixture({ ...legacy, version: 1 });
  const records = () =>
    w.db().query("SELECT sealed_data FROM plugin_resource_data_records WHERE partition_id=''");
  const before = (await records()).rows;
  const original = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (snapshot) => snapshot);
  expect((await records()).rows).toEqual(before);
  w.respond(async () => {
    throw new Error('network unavailable');
  });
  await expect(
    w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range)
  ).rejects.toThrow();
  expect(await w.cacheFixture()).toMatchObject({ version: 2 });
  const failed = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (snapshot) => snapshot);
  expect(failed.events).toEqual(original.events);
  expect(failed.sources[0]!.lastSyncedAt).toBe(original.sources[0]!.lastSyncedAt);
});

it('does not replace a newer successful calendar with a late failed refresh', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  let release!: () => void, arrive!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  cleanup.push(async () => release());
  w.respond(async () => {
    arrive();
    await pending;
    throw new Error('network late failure');
  });
  const old = w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const rejected = expect(old).rejects.toThrow('network late failure');
  await ready;
  w.respond(async () => ({
    label: 'New calendar',
    events: [{ ...event, title: 'New title', revisionAt: now }],
    cancelledIds: []
  }));
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  release();
  await rejected;
  const snapshot = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value);
  expect(snapshot.sources[0]).toMatchObject({ connection: 'connected', label: 'New calendar' });
  expect(snapshot.sources[0]!.syncError).toBeUndefined();
  expect(snapshot.events[0]!.title).toBe('New title');
});

it('refuses a final revoked cache write and never publishes partial or duplicate provider results', async () => {
  const w = await world();
  w.respond(async () => ({ label: 'Calendar', events: [event, event], cancelledIds: [] }));
  await expect(
    w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range)
  ).rejects.toThrow('agenda_duplicate_remote_event');
  const failed = await w.open().withSnapshot(w.invocation, w.owner.ownerId, async (value) => value);
  expect(failed.events).toEqual([]);
  expect(failed.sources[0]).toMatchObject({ connection: 'error', syncErrorKind: 'provider' });
  const sealed = (await w.db().query('SELECT * FROM plugin_resource_data_records')).rows;
  w.respond(async () => ({ label: 'Calendar', events: [event], cancelledIds: [] }));
  let revoke!: () => void;
  const wait = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  const revoked = wait.then(() => w.revoke());
  w.beforeSave(async () => {
    revoke();
    await revoked;
  });
  await expect(
    w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range)
  ).rejects.toThrow();
  expect((await w.db().query('SELECT * FROM plugin_resource_data_records')).rows).toEqual(sealed);
});

it('refuses an old synchronization result after another synchronization committed', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  let release!: () => void, arrive!: () => void;
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  w.respond(async () => {
    arrive();
    await resume;
    return { label: 'Old label', events: [], cancelledIds: [] };
  });
  const pending = w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const refused = expect(pending).rejects.toThrow('agenda_sync_snapshot_changed');
  await ready;
  w.respond(async () => ({
    label: 'New label',
    events: [{ ...event, title: 'New title', revisionAt: '2026-11-01T02:00:00.000Z' }],
    cancelledIds: []
  }));
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  release();
  await refused;
  const snapshot = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value);
  expect(snapshot.events[0]).toMatchObject({ title: 'New title', calendarMissing: false });
  expect(snapshot.sources[0]?.label).toBe('New label');
});

it('does not publish an external cache after its original agenda service stops during provider reading', async () => {
  const w = await world(),
    service = await w.service();
  w.respond(async () => {
    service.dispose();
    return { label: 'Late result', events: [event], cancelledIds: [] };
  });
  await expect(
    service.forInvocation(w.invocation).syncCalendar(w.owner.ownerId, w.source.sourceId)
  ).rejects.toThrow();
  expect((await w.db().query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
});

it('keeps the captured installation revision through network waits and accepts a later authorized retry', async () => {
  const w = await world();
  const next = { ...w.source, revisionDigest: 'sha256:' + 'b'.repeat(64) };
  w.respond(async (pin) => {
    expect(pin.revisionDigest).toBe(w.source.revisionDigest);
    expect(Object.isFrozen(pin)).toBe(true);
    await w
      .db()
      .query('UPDATE isolated_agenda_sources SET revision=?, body=? WHERE id=?', [
        next.revisionDigest,
        JSON.stringify(next),
        next.sourceId
      ]);
    return { label: 'Original source', events: [event], cancelledIds: [] };
  });
  await expect(
    w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range)
  ).rejects.toThrow();
  expect((await w.db().query('SELECT * FROM plugin_resource_data_records')).rows).toEqual([]);
  w.respond(async (pin) => {
    expect(pin.revisionDigest).toBe(next.revisionDigest);
    return { label: 'Current source', events: [event], cancelledIds: [] };
  });
  await w.open().sync(w.invocation, w.owner.ownerId, next.sourceId, range);
  expect(
    (await w.open().withSnapshot(w.invocation, w.owner.ownerId, async (value) => value)).events
  ).toHaveLength(1);
});

it('distinguishes an absent event from explicit cancellation without inventing a provider revision', async () => {
  const w = await world();
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const before = await w
    .open()
    .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0]!);
  w.respond(async () => ({ label: 'Calendar', events: [], cancelledIds: [] }));
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  expect(
    await w.open().withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0])
  ).toMatchObject({
    id: before.id,
    status: 'scheduled',
    calendarMissing: true,
    revisionAt: event.revisionAt
  });
  w.respond(async () => ({ label: 'Calendar', events: [], cancelledIds: [event.externalId] }));
  await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  expect(
    await w.open().withSnapshot(w.invocation, w.owner.ownerId, async (value) => value.events[0])
  ).toMatchObject({
    id: before.id,
    status: 'cancelled',
    calendarMissing: false,
    revisionAt: event.revisionAt
  });
});

it.each(['future', 'regressed', 'invalid'] as const)(
  'preserves the last complete cache after %s input',
  async (kind) => {
    const w = await world();
    await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
    const before = await w
      .open()
      .withSnapshot(w.invocation, w.owner.ownerId, async (value) => value);
    w.respond(async () => ({
      label: 'Rejected',
      events: [
        {
          ...event,
          ...(kind === 'invalid'
            ? { endsAt: event.startsAt }
            : {
                revisionAt:
                  kind === 'future' ? '2030-01-01T00:00:00.000Z' : '2026-10-01T00:00:00.000Z'
              })
        }
      ],
      cancelledIds: []
    }));
    await expect(
      w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range)
    ).rejects.toThrow();
    expect(
      await w.open().withSnapshot(w.invocation, w.owner.ownerId, async (value) => value)
    ).toEqual({
      ...before,
      sources: before.sources.map((source) => ({
        ...source,
        connection: 'error',
        syncErrorKind: 'provider',
        syncError: '日历服务未返回有效日程，请稍后重试。'
      }))
    });
  }
);

async function realMeeting(
  w: Awaited<ReturnType<typeof world>>,
  openExternal?: AgendaMeetingPort['openExternal']
) {
  await SqliteRunStore.open(w.db());
  const sessions = await openSqliteSessionStore(w.db());
  const projects = await openSqliteProjects(w.db());
  const port = createAgendaMeetingPort({
    ownerKind: 'local-owner',
    projects,
    sessions,
    actor: async (id) => (id === w.owner.ownerId ? w.owner : null),
    workspaceId: 'isolated-agenda',
    ...(openExternal ? { openExternal } : {})
  });
  return { port, sessions, projects };
}

it('recovers the original reserved installed meeting Session after creation was interrupted and the database reopened', async () => {
  const w = await world();
  const first = await realMeeting(w);
  let reserved = '';
  const service = await w.service({
    ...first.port,
    async ensureSession(id, input) {
      reserved = input.id;
      await first.port.ensureSession(id, input);
      throw new Error('interrupted_after_original_session_commit');
    }
  });
  const api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  await expect(api.prepareMeeting(w.owner.ownerId, selected.id)).rejects.toThrow(
    'interrupted_after_original_session_commit'
  );
  expect((await api.snapshot(w.owner.ownerId)).events[0]!.meetingBinding).toEqual({
    sessionId: reserved,
    state: 'reserved'
  });
  expect(await first.sessions.getSession({ tenantId: w.owner.tenantId }, reserved)).toMatchObject({
    id: reserved,
    title: event.title
  });
  service.dispose();
  await w.restart();
  const second = await realMeeting(w);
  const resumed = await w.service(second.port);
  const resumedApi = resumed.forInvocation(w.invocation);
  const ready = await resumedApi.prepareMeeting(w.owner.ownerId, selected.id);
  expect(ready.sessionId).toBe(reserved);
  expect(ready.event.meetingBinding).toEqual({ sessionId: reserved, state: 'ready' });
  expect((await resumedApi.prepareMeeting(w.owner.ownerId, selected.id)).sessionId).toBe(reserved);
  expect((await resumedApi.sessionMeeting(w.owner.ownerId, reserved)).event?.id).toBe(selected.id);
  const local = await openSqliteAgendaStore(w.db());
  expect(await local.events(w.owner.ownerId)).toEqual([]);
  expect(await local.sources(w.owner.ownerId)).toEqual([]);
  resumed.dispose();
});

it('keeps one original Session across concurrent installed meeting requests and retry', async () => {
  const w = await world(),
    real = await realMeeting(w),
    service = await w.service(real.port);
  const api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  const outcomes = await Promise.allSettled(
    [1, 2, 3].map(() => api.prepareMeeting(w.owner.ownerId, selected.id))
  );
  const result = await api.prepareMeeting(w.owner.ownerId, selected.id);
  for (const outcome of outcomes)
    if (outcome.status === 'fulfilled') expect(outcome.value.sessionId).toBe(result.sessionId);
  const rows = await real.sessions.listSessions(
    { tenantId: w.owner.tenantId, workspaceId: 'isolated-agenda' },
    w.owner.userId
  );
  expect(rows.sessions.map((row) => row.id)).toEqual([result.sessionId]);
  service.dispose();
});

it('persists installed meeting launch receipts, rejects archived original projects, and retains cancelled session links', async () => {
  const w = await world();
  let launches = 0;
  w.respond(async () => ({
    label: 'Installed',
    events: [{ ...event, text: 'https://vc.feishu.cn/j/original' }],
    cancelledIds: []
  }));
  const real = await realMeeting(w, async () => {
    launches++;
  });
  const service = await w.service(real.port),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  const ready = await api.prepareMeeting(w.owner.ownerId, selected.id);
  expect((await api.launchMeeting(w.owner.ownerId, selected.id, ready.sessionId)).launch).toBe(
    'requested'
  );
  await api.launchMeeting(w.owner.ownerId, selected.id, ready.sessionId);
  expect(launches).toBe(1);
  service.dispose();
  await w.restart();
  const reopened = await realMeeting(w, async () => {
    launches++;
  });
  const next = await w.service(reopened.port),
    nextApi = next.forInvocation(w.invocation);
  await nextApi.launchMeeting(w.owner.ownerId, selected.id, ready.sessionId);
  expect(launches).toBe(1);
  w.respond(async () => ({
    label: 'Installed',
    events: [{ ...event, status: 'cancelled' }],
    cancelledIds: []
  }));
  await nextApi.syncCalendar(w.owner.ownerId, w.source.sourceId);
  expect((await nextApi.sessionMeeting(w.owner.ownerId, ready.sessionId)).event?.status).toBe(
    'cancelled'
  );
  await expect(nextApi.prepareMeeting(w.owner.ownerId, selected.id)).rejects.toMatchObject({
    statusCode: 409
  });
  const projectId = (await (await openSqliteAgendaStore(w.db())).projectId(w.owner.ownerId))!;
  const project = await reopened.projects.get(w.owner, projectId);
  await reopened.projects.update(w.owner, projectId, {
    name: project.name,
    description: project.description,
    lifecycle: 'archived',
    expectedRevision: project.revision
  });
  await expect(nextApi.sessionMeeting(w.owner.ownerId, ready.sessionId)).rejects.toThrow('归档');
  expect(launches).toBe(1);
  next.dispose();
});

for (const change of ['source-revoked', 'binding-changed', 'session-archived'] as const) {
  it(`refuses installed meeting host dispatch when ${change} during original session verification`, async () => {
    const w = await world();
    let launches = 0,
      checking = false;
    w.respond(async () => ({
      label: 'Installed',
      events: [{ ...event, text: 'https://vc.feishu.cn/j/original' }],
      cancelledIds: []
    }));
    const real = await realMeeting(w, async () => {
      launches++;
    });
    const service = await w.service({
        ...real.port,
        async assertSession(ownerId, sessionId, projectId) {
          if (checking && change === 'session-archived')
            await w.db().query("UPDATE sessions SET lifecycle='archived' WHERE id=?", [sessionId]);
          await real.port.assertSession(ownerId, sessionId, projectId);
          if (!checking) return;
          if (change === 'source-revoked') await w.revoke();
          if (change === 'binding-changed') {
            const data = (await w.privateFixture(w.source)) as {
              rows: { state: { meetingBinding: { sessionId: string } } }[];
            };
            data.rows[0]!.state.meetingBinding.sessionId = newEntityId();
            await w.privateFixture(w.source, data);
          }
        }
      }),
      api = service.forInvocation(w.invocation);
    await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
    const ready = await api.prepareMeeting(w.owner.ownerId, selected.id);
    checking = true;
    await expect(
      api.launchMeeting(w.owner.ownerId, selected.id, ready.sessionId)
    ).rejects.toThrow();
    expect(launches).toBe(0);
    service.dispose();
  });
}

it('leaves the original installed Session reserved when its source is revoked after Session creation', async () => {
  const w = await world(),
    real = await realMeeting(w);
  let sessionId = '';
  const service = await w.service({
      ...real.port,
      async ensureSession(ownerId, input) {
        await real.port.ensureSession(ownerId, input);
        sessionId = input.id;
        await w.revoke();
      }
    }),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  await expect(api.prepareMeeting(w.owner.ownerId, selected.id)).rejects.toThrow();
  expect((await real.sessions.getSession({ tenantId: w.owner.tenantId }, sessionId))?.id).toBe(
    sessionId
  );
  // Restore only the isolated fixture's authority to inspect the committed state.
  await w.db().query('UPDATE isolated_agenda_sources SET active=1');
  expect((await api.snapshot(w.owner.ownerId)).events[0]!.meetingBinding).toEqual({
    sessionId,
    state: 'reserved'
  });
  service.dispose();
});

it('reports an unconfirmed installed meeting handoff when the source is revoked after host dispatch', async () => {
  const w = await world();
  let launches = 0;
  w.respond(async () => ({
    label: 'Installed',
    events: [{ ...event, text: 'https://vc.feishu.cn/j/original' }],
    cancelledIds: []
  }));
  const real = await realMeeting(w, async () => {
    launches++;
    await w.revoke();
  });
  const service = await w.service(real.port),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  const ready = await api.prepareMeeting(w.owner.ownerId, selected.id);
  await expect(
    api.launchMeeting(w.owner.ownerId, selected.id, ready.sessionId)
  ).rejects.toMatchObject({ statusCode: 503, code: 'agenda_meeting_launch_unconfirmed' });
  expect(launches).toBe(1);
  await w.db().query('UPDATE isolated_agenda_sources SET active=1');
  expect((await api.snapshot(w.owner.ownerId)).events[0]!.launchRequestedAt).toBeUndefined();
  service.dispose();
});

it('never refreshes an installed snapshot onto a newer source pin and expires retained refresh callbacks', async () => {
  const w = await world(),
    calendars = w.open();
  await calendars.sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  let expired: Parameters<Parameters<typeof calendars.withSnapshot>[2]>[2] | undefined;
  await calendars.withSnapshot(
    w.invocation,
    w.owner.ownerId,
    async (_snapshot, _validate, refresh) => {
      expired = refresh;
    }
  );
  await expect(expired!(async () => null)).rejects.toThrow('agenda_snapshot_closed');
  await expect(
    calendars.withSnapshot(w.invocation, w.owner.ownerId, async (_snapshot, _validate, refresh) => {
      const changed = { ...w.source, revisionDigest: 'sha256:' + 'b'.repeat(64) };
      await w
        .db()
        .query('UPDATE isolated_agenda_sources SET revision=?,body=? WHERE id=?', [
          changed.revisionDigest,
          JSON.stringify(changed),
          changed.sourceId
        ]);
      return refresh(async () => null);
    })
  ).rejects.toThrow();
});

it('rejects preparation if the original project is archived while the ready binding commits', async () => {
  const w = await world(),
    real = await realMeeting(w);
  const service = await w.service(real.port),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  let writes = 0;
  w.beforeSave(async () => {
    if (++writes !== 2) return;
    const projectId = (await (await openSqliteAgendaStore(w.db())).projectId(w.owner.ownerId))!;
    const project = await real.projects.get(w.owner, projectId);
    await real.projects.update(w.owner, projectId, {
      name: project.name,
      description: project.description,
      lifecycle: 'archived',
      expectedRevision: project.revision
    });
  });
  await expect(api.prepareMeeting(w.owner.ownerId, selected.id)).rejects.toThrow('归档');
  service.dispose();
});

it('preserves the committed launch fact but reports uncertainty when outer admission rejects the installed meeting result', async () => {
  const w = await world();
  let launches = 0;
  w.respond(async () => ({
    label: 'Installed',
    events: [{ ...event, text: 'https://vc.feishu.cn/j/original' }],
    cancelledIds: []
  }));
  const real = await realMeeting(w, async () => {
    launches++;
  });
  const service = await w.service(real.port, async (_invocation, operation, _args, action) => {
      if (operation !== 'launchMeeting') return action();
      return w.db().withReadConsumerGuard(() =>
        w.db().withCommitGuard(
          [
            {
              sql: 'SELECT id FROM isolated_agenda_sources WHERE id=? AND active=1',
              params: [w.source.sourceId],
              expectRows: 1
            }
          ],
          async () => {
            const result = await action();
            await w.revoke();
            return result;
          }
        )
      );
    }),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  const ready = await api.prepareMeeting(w.owner.ownerId, selected.id);
  await expect(
    api.launchMeeting(w.owner.ownerId, selected.id, ready.sessionId)
  ).rejects.toMatchObject({ statusCode: 503, code: 'agenda_meeting_launch_unconfirmed' });
  expect(launches).toBe(1);
  await w.db().query('UPDATE isolated_agenda_sources SET active=1');
  expect((await api.snapshot(w.owner.ownerId)).events[0]!.launchRequestedAt).toBe(now);
  service.dispose();
});

const updateMutation = {
  kind: 'update' as const,
  commandKey: 'explicit-edit',
  expectedRevisionAt: event.revisionAt,
  changes: { title: 'Changed title' }
};
async function writeProtocol(
  w: Awaited<ReturnType<typeof world>>,
  call?: { runId: string; callId: string }
) {
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const requests: Request[] = [];
  let prepare: () => Promise<void> = async () => {};
  let respond: (request: Request) => Promise<Response> = async (request) => {
    if (request.method === 'DELETE') return Response.json({ code: 0, data: {} });
    const patch = (await request.json()) as Record<string, unknown>;
    return Response.json({ code: 0, data: { event: { event_id: event.externalId, ...patch } } });
  };
  const egress = new EgressService(ctx, { auditRequired: true, auditSink: () => {} });
  // Optional references bind the isolated original ledger below; never a production root.
  const runId = call?.runId ?? newEntityId(),
    callId = call?.callId ?? newEntityId();
  const write: NonNullable<InstalledAgendaCalendarsOptions['write']> = async (
    invocation,
    source,
    command,
    boundary
  ) => {
    expect(invocation).toBe(w.invocation);
    const definition = createFeishuCalendarWriter({
      identity: 'user',
      dataClasses: ['personal-write']
    });
    const operation = definition.operations.find((row) => row.id === command.operation)!;
    const gateway = egress.bind({
      tenantId: w.owner.tenantId,
      connectionId: source.data.externalAccountId,
      call: { runId, callId },
      operation,
      obligations: [{ kind: 'egress-check', dataClasses: ['personal-write', 'external-write'] }],
      provider: {
        ...feishuProviderDefinition(),
        transport: {
          async prepare() {
            await prepare();
            return {
              async send(request) {
                requests.push(request.clone());
                return respond(request);
              }
            };
          }
        }
      },
      credential: {
        read: async () => {
          await boundary.beforeDispatch();
          return { access_token: 'isolated-test-token' };
        }
      },
      markEffectStarted: boundary.effectStarted,
      refresh: false
    });
    try {
      const result = await definition.invoke(command.operation, command.input, {
        signal: new AbortController().signal,
        authority: { runId, callId, operationVersion: '1.0.0', idempotencyKey: command.commandKey },
        markEffectStarted: boundary.effectStarted,
        fetch: gateway
      });
      await gateway.settle!();
      return { runId, callId, result };
    } finally {
      gateway.close!();
    }
  };
  w.writer(write);
  return {
    requests,
    runId,
    callId,
    write,
    prepare: (value: typeof prepare) => {
      prepare = value;
    },
    respond: (value: typeof respond) => {
      respond = value;
    }
  };
}

it('writes the selected installed event through the original HTTP domain route and D protocol without rewriting its cached body', async () => {
  const w = await world(),
    lane = await writeProtocol(w),
    service = await w.service();
  const api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  const app = Fastify();
  cleanup.push(() => app.close());
  mountMeetingAgenda(
    app,
    () => service,
    () => w.owner.ownerId,
    () => w.invocation
  );
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/meeting-agenda',
    headers: { origin: 'http://localhost' },
    payload: {
      action: 'mutate-event',
      sourceId: w.source.sourceId,
      eventId: selected.id,
      mutation: updateMutation
    }
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    sourceId: w.source.sourceId,
    eventId: selected.id,
    receipt: { runId: lane.runId, callId: lane.callId, outcome: 'updated' },
    synchronization: 'required'
  });
  expect(lane.requests).toHaveLength(1);
  expect(new URL(lane.requests[0]!.url).pathname).toContain(
    '/calendars/same-calendar-id/events/original-remote-event'
  );
  expect(await lane.requests[0]!.json()).toEqual({
    summary: 'Changed title',
    need_notification: false
  });
  expect((await api.snapshot(w.owner.ownerId)).events[0]).toEqual(selected);
  service.dispose();
});

it('does not permit effect marking while a dispatch validation is still pending or after it failed', async () => {
  const w = await world();
  let marked = 0;
  w.writer(async (_invocation, _source, _command, boundary) => {
    const pending = boundary.beforeDispatch();
    try {
      expect(() => boundary.effectStarted()).toThrow('agenda_write_boundary_invalid');
    } finally {
      await pending;
    }
    await w.revoke();
    await expect(boundary.beforeDispatch()).rejects.toThrow();
    expect(() => boundary.effectStarted()).toThrow('agenda_write_boundary_invalid');
    throw new Error('stopped-before-send');
  });
  const calendars = w.open();
  await calendars.sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
  const selected = await calendars.withSnapshot(
    w.invocation,
    w.owner.ownerId,
    async (value) => value.events[0]!
  );
  await expect(
    calendars.writeEvent(
      w.invocation,
      w.owner.ownerId,
      w.source.sourceId,
      selected.id,
      updateMutation,
      async () => {},
      () => {
        marked++;
      }
    )
  ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
  expect(marked).toBe(0);
});

it('deletes only the original installed event and waits for a new provider observation without erasing its Session binding', async () => {
  const w = await world(),
    lane = await writeProtocol(w),
    real = await realMeeting(w),
    service = await w.service(real.port),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  const ready = await api.prepareMeeting(w.owner.ownerId, selected.id);
  const result = await api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, {
    kind: 'delete',
    commandKey: 'delete-original',
    expectedRevisionAt: event.revisionAt
  });
  expect(externalMutationReceipt(result).outcome).toBe('deleted');
  expect(lane.requests).toHaveLength(1);
  expect(lane.requests[0]!.method).toBe('DELETE');
  expect(new URL(lane.requests[0]!.url).searchParams.get('need_notification')).toBe('false');
  expect((await api.snapshot(w.owner.ownerId)).events[0]!.status).toBe('scheduled');
  w.respond(async () => ({ label: 'Installed', events: [], cancelledIds: [event.externalId] }));
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  expect((await api.sessionMeeting(w.owner.ownerId, ready.sessionId)).event).toMatchObject({
    id: selected.id,
    status: 'cancelled',
    meetingBinding: { sessionId: ready.sessionId, state: 'ready' }
  });
  service.dispose();
});

it('maps timed and all-day edits without rounding instants or changing external IDs', async () => {
  const w = await world(),
    lane = await writeProtocol(w),
    service = await w.service(),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  for (const time of [
    {
      kind: 'timed',
      startsAt: '2026-11-03T10:00:00+08:00',
      endsAt: '2026-11-03T11:00:00+08:00',
      timeZone: 'Asia/Shanghai'
    },
    { kind: 'all-day', startDate: '2026-11-03', endDate: '2026-11-05' }
  ])
    await api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, {
      ...updateMutation,
      changes: { time, location: { name: 'Room', address: 'Building' } }
    });
  expect((await lane.requests[0]!.json()).start_time).toEqual({
    timestamp: String(Date.parse(event.startsAt!) / 1000),
    timezone: 'Asia/Shanghai'
  });
  expect((await lane.requests[1]!.json()).end_time).toEqual({ date: '2026-11-05' });
  await expect(
    api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, {
      ...updateMutation,
      changes: {
        time: {
          kind: 'timed',
          startsAt: '2026-11-03T02:00:00.123Z',
          endsAt: '2026-11-03T03:00:00Z',
          timeZone: 'UTC'
        }
      }
    })
  ).rejects.toMatchObject({ code: 'agenda_write_time_precision' });
  expect(lane.requests).toHaveLength(2);
  service.dispose();
});

it('refuses stale observations, forged destinations and missing write roots before dispatch', async () => {
  const w = await world(),
    unconfigured = await w.service(),
    unconfiguredApi = unconfigured.forInvocation(w.invocation);
  await unconfiguredApi.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await unconfiguredApi.snapshot(w.owner.ownerId)).events[0]!;
  await expect(
    unconfiguredApi.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, updateMutation)
  ).rejects.toMatchObject({ code: 'agenda_write_unavailable' });
  unconfigured.dispose();
  const lane = await writeProtocol(w),
    service = await w.service(),
    api = service.forInvocation(w.invocation);
  await expect(
    api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, {
      ...updateMutation,
      expectedRevisionAt: '2026-10-01T00:00:00Z'
    })
  ).rejects.toMatchObject({ code: 'agenda_write_observation_changed' });
  for (const mutation of [
    { ...updateMutation, calendarId: 'forged' },
    { ...updateMutation, changes: { summary: 'provider-specific' } },
    { ...updateMutation, changes: {} },
    { ...updateMutation, changes: { participants: ['Local note'] } },
    { ...updateMutation, changes: { description: 'Local description' } },
    { ...updateMutation, changes: { reminderMinutesBefore: 15 } },
    { ...updateMutation, changes: { location: null } },
    {
      ...updateMutation,
      changes: { time: { kind: 'all-day', startDate: '2026-11-05', endDate: '2026-11-03' } }
    }
  ])
    await expect(
      api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, mutation)
    ).rejects.toMatchObject({ statusCode: 400 });
  await expect(
    api.mutateEvent(w.owner.ownerId, newEntityId(), selected.id, updateMutation)
  ).rejects.toThrow();
  expect(lane.requests).toHaveLength(0);
  service.dispose();
});

for (const change of ['revoke', 'reschedule', 'stop'] as const)
  it(`revalidates the original selected event after transport preparation (${change})`, async () => {
    const w = await world(),
      lane = await writeProtocol(w),
      service = await w.service(),
      api = service.forInvocation(w.invocation);
    await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
    lane.prepare(async () => {
      if (change === 'revoke') await w.revoke();
      else if (change === 'stop') service.dispose();
      else {
        w.respond(async () => ({
          label: 'Changed',
          events: [{ ...event, title: 'Changed upstream' }],
          cancelledIds: []
        }));
        await w.open().sync(w.invocation, w.owner.ownerId, w.source.sourceId, range);
      }
    });
    await expect(
      api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, updateMutation)
    ).rejects.toThrow();
    expect(lane.requests).toHaveLength(0);
    service.dispose();
  });

for (const outcome of ['lost-response', 'wrong-event', 'source-revoked'] as const)
  it(`never replays an unknown installed write (${outcome})`, async () => {
    const w = await world(),
      lane = await writeProtocol(w),
      service = await w.service(),
      api = service.forInvocation(w.invocation);
    await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
    lane.respond(async () => {
      if (outcome === 'lost-response') throw new Error('private-provider-token');
      if (outcome === 'source-revoked') await w.revoke();
      return Response.json({
        code: 0,
        data: {
          event: {
            event_id: outcome === 'wrong-event' ? 'wrong' : event.externalId,
            summary: 'Changed title'
          }
        }
      });
    });
    await expect(
      api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, updateMutation)
    ).rejects.toMatchObject({ code: 'agenda_write_unconfirmed', statusCode: 503 });
    expect(lane.requests).toHaveLength(1);
    service.dispose();
  });

for (const outcome of ['succeeded', 'external-unknown'] as const)
  it(`recovers an installed write from the original SQLite dispatch ledger without resending (${outcome})`, async () => {
    const w = await world();
    await realMeeting(w);
    const store = await SqliteRunStore.open(w.db());
    const principal = {
      tenantId: w.owner.tenantId,
      workspaceId: 'isolated-agenda-write',
      subject: { kind: 'user' as const, id: w.owner.userId },
      source: 'http-session' as const,
      delegatedBy: null
    };
    const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60000 };
    const capability = 'connector.feishu-calendar-write.update-event';
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: [
        { capability, capabilityVersion: '1.0.0', plugin: null, operations: ['update-event'] }
      ],
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runId = newEntityId(),
      callId = 'tool:original-calendar-write',
      runtimeSessionId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [capability],
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'harness',
      now: new Date()
    });
    const ledger = localRunLedger(w.db());
    expect(
      (
        await ledger.claimQueuedRun({
          runId,
          runtimeSessionId,
          tenantId: principal.tenantId,
          workspaceId: principal.workspaceId,
          conversationId: newEntityId(),
          publicationId: 'isolated',
          generationId: 'isolated',
          createdAt: new Date().toISOString()
        })
      ).claimed
    ).toBe(true);
    const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
    const lane = await writeProtocol(w, { runId, callId });
    if (outcome === 'external-unknown')
      lane.respond(async () => {
        throw new Error('lost-response');
      });
    w.writer(async (invocation, source, request, boundary) => {
      const current = localRunLedger(w.db()),
        attemptId = newEntityId();
      const intent = {
        executionPin: { capability },
        schemaDigest: 'sha256:' + 'a'.repeat(64),
        arguments: { source, request },
        sideEffect: 'external-unknown' as const
      };
      const begin = await current.beginDispatch({
        ownership,
        callId,
        attemptId,
        providerOrTool: capability,
        kind: 'tool',
        intent
      });
      if (begin.state === 'completed' && begin.receipt.outcome === 'succeeded')
        return { runId, callId, result: begin.receipt.result, replayed: true };
      if (begin.state !== 'new')
        throw Object.assign(new Error('prior_effect_unknown'), {
          code: 'agenda_write_unconfirmed',
          statusCode: 503
        });
      const record = {
        runId,
        callId,
        attemptId,
        providerOrTool: capability,
        kind: 'tool' as const,
        writerFence: ownership.writerFence
      };
      let sent = false;
      try {
        const result = await lane.write(invocation, source, request, {
          beforeDispatch: boundary.beforeDispatch,
          effectStarted() {
            sent = true;
            boundary.effectStarted();
          }
        });
        await current.recordReceipt(record, { outcome: 'succeeded', result: result.result });
        return result;
      } catch (error) {
        await current.recordReceipt(record, {
          outcome: sent ? 'external-unknown' : 'failed',
          reason: 'isolated-write-failed'
        });
        throw error;
      }
    });
    const service = await w.service(),
      api = service.forInvocation(w.invocation);
    await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
    const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
    const first = api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, updateMutation);
    if (outcome === 'succeeded')
      expect(externalMutationReceipt(await first)).toEqual({ runId, callId, outcome: 'updated' });
    else await expect(first).rejects.toMatchObject({ code: 'agenda_write_unconfirmed' });
    service.dispose();
    await w.restart();
    const reopened = await w.service(),
      resumed = reopened.forInvocation(w.invocation);
    if (outcome === 'succeeded') {
      w.respond(async () => ({
        label: 'Updated',
        events: [{ ...event, title: 'Changed title', revisionAt: '2026-11-02T01:00:00.000Z' }],
        cancelledIds: []
      }));
      await resumed.syncCalendar(w.owner.ownerId, w.source.sourceId);
      expect(
        externalMutationReceipt(
          await resumed.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, updateMutation)
        )
      ).toEqual({ runId, callId, outcome: 'updated' });
    } else
      await expect(
        resumed.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, updateMutation)
      ).rejects.toMatchObject({ code: 'agenda_write_unconfirmed' });
    expect(lane.requests).toHaveLength(1);
    const correlations = await localRunLedger(w.db()).loadCorrelations(runId);
    expect(correlations).toHaveLength(1);
    expect(correlations[0]!.receipt?.outcome).toBe(outcome);
    reopened.dispose();
  });

it('never crosses installed source identities for the same remote event ID', async () => {
  const w = await world(),
    other = await w.add(),
    lane = await writeProtocol(w);
  const selectedSources: string[] = [];
  w.writer(async (...args) => {
    selectedSources.push(args[1].data.installationId);
    return lane.write(...args);
  });
  const service = await w.service(),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  await api.syncCalendar(w.owner.ownerId, other.sourceId);
  const events = (await api.snapshot(w.owner.ownerId)).events;
  const one = events.find((row) => row.sourceId === w.source.sourceId)!,
    two = events.find((row) => row.sourceId === other.sourceId)!;
  await expect(
    api.mutateEvent(w.owner.ownerId, w.source.sourceId, two.id, updateMutation)
  ).rejects.toMatchObject({ code: 'agenda_write_event_unavailable' });
  expect(selectedSources).toEqual([]);
  await api.mutateEvent(w.owner.ownerId, w.source.sourceId, one.id, updateMutation);
  await api.mutateEvent(w.owner.ownerId, other.sourceId, two.id, {
    ...updateMutation,
    commandKey: 'other-installation-edit'
  });
  expect(selectedSources).toEqual([w.source.data.installationId, other.data.installationId]);
  expect(lane.requests).toHaveLength(2);
  service.dispose();
});

it('preserves write uncertainty when outer application admission fails after a confirmed provider response', async () => {
  const w = await world(),
    lane = await writeProtocol(w);
  const service = await w.service(undefined, async (_invocation, operation, _args, action) => {
      if (operation !== 'mutateEvent') return action();
      return w.db().withReadConsumerGuard(() =>
        w.db().withCommitGuard(
          [
            {
              sql: 'SELECT id FROM isolated_agenda_sources WHERE id=? AND active=1',
              params: [w.source.sourceId],
              expectRows: 1
            }
          ],
          async () => {
            const result = await action();
            await w.revoke();
            return result;
          }
        )
      );
    }),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  await expect(
    api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, updateMutation)
  ).rejects.toMatchObject({ code: 'agenda_write_unconfirmed', statusCode: 503 });
  expect(lane.requests).toHaveLength(1);
  service.dispose();
});

it('preserves the exact observed revision text instead of normalizing its precision', async () => {
  const w = await world(),
    lane = await writeProtocol(w),
    service = await w.service(),
    api = service.forInvocation(w.invocation);
  w.respond(async () => ({
    label: 'Installed',
    events: [{ ...event, revisionAt: '2026-11-01T01:00:00Z' }],
    cancelledIds: []
  }));
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  expect(
    externalMutationReceipt(
      await api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, {
        ...updateMutation,
        expectedRevisionAt: selected.revisionAt
      })
    ).outcome
  ).toBe('updated');
  expect(lane.requests).toHaveLength(1);
  service.dispose();
});

it('rejects sub-millisecond meeting edits before conversion can silently truncate them', async () => {
  const w = await world(),
    lane = await writeProtocol(w),
    service = await w.service(),
    api = service.forInvocation(w.invocation);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const selected = (await api.snapshot(w.owner.ownerId)).events[0]!;
  await expect(
    api.mutateEvent(w.owner.ownerId, w.source.sourceId, selected.id, {
      ...updateMutation,
      changes: {
        time: {
          kind: 'timed',
          startsAt: '2026-11-03T02:00:00.000001Z',
          endsAt: '2026-11-03T03:00:00Z',
          timeZone: 'UTC'
        }
      }
    })
  ).rejects.toMatchObject({ code: 'agenda_write_time_precision' });
  expect(lane.requests).toHaveLength(0);
  service.dispose();
});

it('does not store an installed reminder receipt when its pump stops during source revalidation', async () => {
  const w = await world(),
    service = await w.service(),
    api = service.forInvocation(w.invocation);
  cleanup.push(async () => service.dispose());
  w.respond(async () => ({
    label: 'Calendar',
    events: [
      { ...event, startsAt: '2026-11-02T02:02:00.000Z', endsAt: '2026-11-02T03:00:00.000Z' }
    ],
    cancelledIds: []
  }));
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  let answered = false,
    release!: () => void,
    arrived!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  w.afterLocalRead(async () => {
    if (answered) {
      arrived();
      await wait;
    }
  });
  const batches: AgendaReminderBatch[] = [];
  const pump = startAgendaReminderPump(
    service,
    {
      account: async () => w.owner.ownerId,
      sync: async (batch) => {
        batches.push(batch);
        if (batch.reminders.length) answered = true;
        return {
          supported: true,
          shown: batch.reminders.map(({ eventId, revision }) => ({ eventId, revision })),
          failed: []
        };
      }
    },
    async () => w.invocation
  );
  cleanup.push(async () => {
    release();
    await pump.dispose();
  });
  await reached;
  const stopping = pump.dispose();
  release();
  await stopping;
  w.afterLocalRead(undefined);
  expect(batches.filter((batch) => batch.reminders.length)).toHaveLength(1);
  expect(batches.at(-1)).toEqual({ accountId: null, reminders: [] });
  expect((await api.snapshot(w.owner.ownerId)).events[0]!.nativeReminderKey).toBeUndefined();
  expect((await w.db().query('SELECT body FROM meeting_agenda_events')).rows).toEqual([]);
  service.dispose();
  await w.restart();
  const reopened = await w.service();
  cleanup.push(async () => reopened.dispose());
  expect(
    (await reopened.forInvocation(w.invocation).snapshot(w.owner.ownerId)).events[0]!
      .nativeReminderKey
  ).toBeUndefined();
});

it('prepares an external change from a fresh read, and stops it once the meeting or its surroundings changed', async () => {
  const w = await world();
  if (w.invocation.principal.kind !== 'local-owner') throw new Error('owner fixture required');
  const host = { kind: 'background' as const, principal: w.invocation.principal };
  const other = await w.add();
  let remote: SystemCalendarEvent = { ...event, timeZone: 'Asia/Shanghai' };
  let participants = ['Ada', 'Lin'];
  let elsewhere: SystemCalendarEvent[] | undefined = [];
  w.respond(async (source) => {
    if (source.sourceId !== other.sourceId)
      return { label: 'Feishu', events: [remote], cancelledIds: [], participants };
    if (!elsewhere) throw new Error('calendar unavailable');
    return { label: 'Team', events: elsewhere, cancelledIds: [] };
  });
  const service = createAgendaService({
    store: await openSqliteAgendaStore(w.db()),
    manualLocalOnly: true,
    now: () => new Date(now),
    externalCalendars: w.open({
      kind: 'local-owner',
      id: w.owner.ownerId,
      invocation: host
    }),
    validateAccount: async () => {}
  });
  cleanup.push(async () => service.dispose());
  const api = service.forInvocation(host);
  await api.syncCalendar(w.owner.ownerId, w.source.sourceId);
  const seen = (await api.snapshot(w.owner.ownerId)).events[0]!;
  const request = {
    sourceId: seen.sourceId,
    eventId: seen.id,
    expectedRevisionAt: seen.revisionAt,
    changes: { time: { kind: 'shift' as const, startMinutes: 60 } }
  };
  const prepare = (extra = {}) => api.prepareEvent(w.owner.ownerId, { ...request, ...extra }, true);

  // The provider reports a new read time although nothing in the meeting changed.
  remote = { ...remote, revisionAt: '2026-11-02T01:30:00.000Z' };
  const { change, observed } = await prepare();
  expect(change).toMatchObject({
    changes: {
      time: { startsAt: '2026-11-03T03:00:00.000Z', endsAt: '2026-11-03T04:00:00.000Z' }
    },
    prepared: { external: true, startsAt: event.startsAt, participants: ['Ada', 'Lin'] }
  });
  // Preparing the confirmed call again is how a change during the wait is found.
  expect((await api.prepareEvent(w.owner.ownerId, change, true)).change).toEqual(change);
  participants = ['Ada'];
  expect((await api.prepareEvent(w.owner.ownerId, change, true)).change).not.toEqual(change);
  participants = ['Ada', 'Lin'];

  elsewhere = [
    {
      ...event,
      externalId: 'overlap',
      title: 'Budget',
      startsAt: event.endsAt!,
      endsAt: '2026-11-03T05:00:00.000Z'
    }
  ];
  await expect(prepare()).rejects.toThrow('Budget');
  elsewhere = undefined;
  await expect(prepare()).rejects.toThrow('无法确认新时段是否空闲');
  expect((await prepare({ onConflict: 'continue' })).change.prepared!.unchecked).toHaveLength(1);
  elsewhere = [];

  remote = { ...remote, title: 'Renamed by someone else' };
  await expect(prepare()).rejects.toThrow('已被改动');
  remote = { ...remote, title: event.title, recurring: true };
  await expect(prepare()).rejects.toThrow('没有写入');

  // Only the requested time may differ afterwards.
  const written = { startsAt: '2026-11-03T03:00:00.000Z', endsAt: '2026-11-03T04:00:00.000Z' };
  const readBack = () => api.readBackEvent(w.owner.ownerId, observed, change.changes);
  remote = { ...event, ...written, timeZone: 'Asia/Shanghai', revisionAt: now };
  expect((await readBack()).readBack).toEqual({ unexpected: [] });
  remote = { ...remote, title: 'Lost title' };
  expect((await readBack()).readBack).toEqual({ unexpected: ['event.title'] });
}, 20_000);

/** External changes retain the original execution receipt; local changes report an already saved event. */
function externalMutationReceipt(result: {
  synchronization: string;
  receipt?: AgendaEventWriteReceipt;
}) {
  expect(result.synchronization).toBe('required');
  if (!result.receipt) throw new Error('External calendar write must retain its original receipt');
  return result.receipt;
}
