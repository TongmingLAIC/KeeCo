import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { credentialKey, createCredentialsPlugin } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { ConnectionsService, createConnectionsPlugin } from '@keeco/connections';
import { createAgendaService, type AgendaMeetingPort } from '@keeco/plugins/agenda';
import { createMeetingAgendaPlugin } from '@keeco/plugins/agenda';
import {
  createFeishuConnectionPlugin,
  createFeishuApi,
  createFeishuAuth,
  createFeishuCalendarConnector,
  FEISHU_CALLBACK_PATH
} from '@keeco/plugins/feishu';
import { mountFeishuConnection } from '../packages/plugins/src/modules/feishu/host/connection-routes.js';
import { openSqliteAgendaStore, openSqliteCredentialStore } from './helpers/local-stores.js';

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of clean.splice(0).reverse()) await dispose();
});
const appInput = { clientId: 'cli_isolatedtest', clientSecret: 'only-isolated-test-secret' };
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function world(meeting?: AgendaMeetingPort) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-feishu-'));
  clean.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
  clean.push(() => db.close());
  const store = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const actor = await ensureTestLocalOwner(db);
  let active = actor.ownerId;
  let now = Date.parse('2026-10-22T04:00:00Z');
  let subject = 'external-user';
  let items: object[] = [
    {
      event_id: 'series_0',
      summary: '评审会',
      status: 'confirmed',
      start_time: { timestamp: String(now / 1000 + 120) },
      end_time: { timestamp: String(now / 1000 + 3600) },
      vchat: { meeting_url: 'https://vc.feishu.cn/j/abc' }
    }
  ];
  let tokenGate: ReturnType<typeof gate> | undefined;
  let failEvents = false;
  let paginationLoop = false;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (
      url.origin === 'https://accounts.feishu.cn' &&
      url.pathname === '/oauth/v1/device_authorization'
    ) {
      expect(new URLSearchParams(String(init?.body)).get('scope')).toBe(
        'calendar:calendar:read calendar:calendar.event:read offline_access'
      );
      return Response.json({
        device_code: 'isolated-device',
        user_code: 'test-code',
        expires_in: 600,
        verification_uri_complete:
          'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=test-code'
      });
    }
    expect(url.origin).toBe('https://open.feishu.cn');
    if (url.pathname.endsWith('/oauth/token')) {
      await tokenGate?.promise;
      return Response.json({
        code: 0,
        access_token: 'isolated-access',
        refresh_token: 'isolated-refresh',
        expires_in: 3600,
        refresh_token_expires_in: 86400,
        scope: 'calendar:calendar:read calendar:calendar.event:read offline_access'
      });
    }
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer isolated-access');
    if (url.pathname.endsWith('/user_info'))
      return Response.json({
        code: 0,
        data: { open_id: subject, tenant_key: 'external-tenant', name: '测试日历账号' }
      });
    if (url.pathname.endsWith('/instance_view')) {
      if (failEvents) return Response.json({ code: 999, msg: 'private upstream detail' });
      return Response.json({ code: 0, data: { items } });
    }
    return Response.json({
      code: 0,
      data: {
        calendar_list: [
          { calendar_id: 'external-calendar', summary: '工作日历', type: 'primary', role: 'owner' },
          {
            calendar_id: 'private-busy',
            summary: '仅忙闲',
            type: 'primary',
            role: 'free_busy_reader'
          }
        ],
        has_more: paginationLoop,
        ...(paginationLoop ? { page_token: 'same-cursor' } : {})
      }
    });
  });
  const api = createFeishuApi(fetcher, () => now);
  const connections = new ConnectionsService({
    store,
    adapters: [createFeishuCalendarConnector(api)],
    resolveOwnerId: async () => active
  });
  clean.push(async () => connections.close());
  const options = {
    store,
    connections,
    api,
    actor: async () => ({ ...actor, ownerId: active }),
    localOrigin: 'http://127.0.0.1:4310'
  };
  let auth = createFeishuAuth(options);
  const agendaStore = await openSqliteAgendaStore(db);
  const agenda = createAgendaService({
    store: agendaStore,
    feishu: auth,
    ...(meeting ? { meeting } : {}),
    now: () => new Date(now),
    validateAccount: async (id) => {
      if (id !== active) throw new Error('wrong account');
    }
  });
  async function begin(connectionId?: string) {
    if (!(await auth.status(actor.ownerId)).configured)
      await auth.configure(actor.ownerId, appInput);
    return new URL((await auth.begin(actor.ownerId, connectionId)).authorizeUrl);
  }
  async function grant() {
    const url = await begin();
    await auth.complete({ state: url.searchParams.get('state'), code: 'isolated-code' });
    return (await auth.status(actor.ownerId)).connections[0]!.id;
  }
  return {
    db,
    store,
    actor,
    connections,
    api,
    agenda,
    agendaStore,
    fetcher,
    begin,
    grant,
    auth: () => auth,
    restart: () => {
      auth.dispose();
      auth = createFeishuAuth(options);
      return auth;
    },
    setItems: (value: object[]) => {
      items = value;
    },
    setSubject: (value: string) => {
      subject = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
    switchAccount: () => {
      active = newEntityId();
    },
    blockToken: () => {
      tokenGate = gate();
      return tokenGate;
    },
    failEvents: () => {
      failEvents = true;
    },
    loop: () => {
      paginationLoop = true;
    }
  };
}

it('exchanges account-bound PKCE once, encrypts secrets, and uses a fixed non-logging callback', async () => {
  const w = await world();
  const url = await w.begin();
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.toString()).not.toContain(appInput.clientSecret);
  const raw = (await w.store.readRecord(
    w.actor.tenantId,
    credentialKey('meeting-agenda-feishu', w.actor.ownerId)
  )) as { attempt: { verifier: string } };
  expect(url.searchParams.get('code_challenge')).toBe(
    createHash('sha256').update(raw.attempt.verifier).digest('base64url')
  );
  const logs: string[] = [];
  const app = Fastify({
    logger: {
      level: 'info',
      stream: {
        write: (chunk: string) => {
          logs.push(chunk);
        }
      }
    }
  });
  clean.push(() => app.close());
  mountFeishuConnection(
    app,
    () => w.auth(),
    () => w.actor.ownerId
  );
  const callback = `${FEISHU_CALLBACK_PATH}?state=${url.searchParams.get('state')}&code=isolated-code`;
  const result = await app.inject(callback);
  expect(result.statusCode).toBe(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.headers['content-security-policy']).toContain("default-src 'none'");
  expect(result.body).toContain('授权完成');
  expect(result.body).not.toContain('isolated-code');
  expect(logs.join('')).not.toContain('isolated-code');
  expect(logs.join('')).not.toContain(url.searchParams.get('state'));
  expect((await app.inject(callback)).statusCode).toBe(400);
  expect(
    w.fetcher.mock.calls.filter(([input]) => String(input).endsWith('/oauth/token'))
  ).toHaveLength(1);
  const status = await w.auth().status(w.actor.ownerId);
  expect(status).toMatchObject({
    phase: 'complete',
    connections: [{ label: '测试日历账号', status: 'active' }]
  });
  expect(JSON.stringify(status)).not.toMatch(
    /isolated-access|isolated-refresh|only-isolated-test-secret/
  );
  const sealed = JSON.stringify(
    (await w.db.query('SELECT sealed_payload FROM credential_records', [])).rows
  );
  expect(sealed).not.toMatch(/isolated-access|isolated-refresh|only-isolated-test-secret/);
  expect((await w.restart().status(w.actor.ownerId)).connections).toEqual(status.connections);
});

it('rejects mismatched/expired state and late exchange after cancellation without creating a grant', async () => {
  const w = await world();
  const first = await w.begin();
  await expect(w.auth().complete({ state: 'a'.repeat(43), code: 'code' })).rejects.toThrow(
    '授权未完成'
  );
  w.advance(600_001);
  await expect(
    w.auth().complete({ state: first.searchParams.get('state'), code: 'code' })
  ).rejects.toThrow();
  const next = await w.begin();
  const barrier = w.blockToken();
  const flight = w.auth().complete({ state: next.searchParams.get('state'), code: 'code' });
  const rejected = expect(flight).rejects.toThrow('授权未完成');
  await vi.waitFor(() => expect(w.fetcher).toHaveBeenCalled());
  await w.auth().cancel(w.actor.ownerId);
  barrier.resolve();
  await rejected;
  expect(await w.connections.list(w.actor.tenantId, w.actor.userId)).toEqual([]);
});

it('rejects an account change and plugin unload while exchanging', async () => {
  const w = await world();
  const url = await w.begin();
  const barrier = w.blockToken();
  const flight = w.auth().complete({ state: url.searchParams.get('state'), code: 'code' });
  const rejected = expect(flight).rejects.toThrow();
  await vi.waitFor(() => expect(w.fetcher).toHaveBeenCalled());
  w.switchAccount();
  w.auth().dispose();
  barrier.resolve();
  await rejected;
  expect(
    (await w.db.query("SELECT * FROM credential_records WHERE scope='connection'", [])).rows
  ).toEqual([]);
});

it('recovers a committed connection after receipt-write failure without replaying the authorization code', async () => {
  const w = await world();
  const url = await w.begin();
  const modify = w.store.modifyRecord.bind(w.store);
  let fail = true;
  vi.spyOn(w.store, 'modifyRecord').mockImplementation((tenant, key, mutate) =>
    modify(tenant, key, async (raw) => {
      const result = await mutate(raw);
      if (
        key.startsWith('meeting-agenda-feishu/') &&
        fail &&
        (result as { attempt?: { phase: string } })?.attempt?.phase === 'complete'
      ) {
        fail = false;
        throw new Error('isolated storage interruption');
      }
      return result;
    })
  );
  await expect(
    w.auth().complete({ state: url.searchParams.get('state'), code: 'code' })
  ).rejects.toThrow();
  const before = await w.connections.list(w.actor.tenantId, w.actor.userId);
  expect(before).toHaveLength(1);
  const status = await w.restart().status(w.actor.ownerId);
  expect(status.phase).toBe('complete');
  expect(status.connections.map((item) => item.id)).toEqual(
    before.map((item) => item.connectionId)
  );
  expect(
    w.fetcher.mock.calls.filter(([input]) => String(input).endsWith('/oauth/token'))
  ).toHaveLength(1);
});

it('keeps instance IDs stable, distinguishes all-day/cancelled events, and stops reminders after revocation', async () => {
  const w = await world();
  const connection = await w.grant();
  expect((await w.auth().calendars(w.actor.ownerId, connection)).calendars).toEqual([
    { id: 'external-calendar', title: '工作日历' }
  ]);
  const source = await w.agenda.connectFeishuCalendar(
    w.actor.ownerId,
    connection,
    'external-calendar'
  );
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  const first = (await w.agenda.snapshot(w.actor.ownerId)).events[0]!;
  expect(first).toMatchObject({
    title: '评审会',
    joinUrl: 'https://vc.feishu.cn/j/abc',
    evidence: 'calendar'
  });
  expect((await w.agenda.due(w.actor.ownerId)).map((item) => item.id)).toEqual([first.id]);
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  expect((await w.agenda.snapshot(w.actor.ownerId)).events[0]!.id).toBe(first.id);
  w.setItems([
    {
      event_id: 'series_1',
      summary: '全天',
      status: 'confirmed',
      start_time: { date: '2026-10-22' },
      end_time: { date: '2026-10-23' }
    },
    {
      event_id: 'series_0',
      summary: '评审会',
      status: 'cancelled',
      start_time: { timestamp: '1792641720' },
      end_time: { timestamp: '1792645200' }
    }
  ]);
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  const events = (await w.agenda.snapshot(w.actor.ownerId)).events;
  expect(events.find((item) => item.externalId === 'series_1')).toMatchObject({
    allDay: true,
    // Date-only boundaries keep the event on its calendar day in any timezone.
    calendarDates: { start: '2026-10-22', end: '2026-10-23' }
  });
  expect(events.find((item) => item.id === first.id)?.status).toBe('cancelled');
  expect(await w.agenda.due(w.actor.ownerId)).toEqual([]);
  await w.auth().disconnect(w.actor.ownerId, connection);
  const calls = w.fetcher.mock.calls.length;
  await expect(w.agenda.syncCalendar(w.actor.ownerId, source.id)).rejects.toThrow();
  expect(w.fetcher).toHaveBeenCalledTimes(calls);
});

it('does not overwrite the last complete snapshot on provider errors or unbounded pagination', async () => {
  const w = await world();
  const connection = await w.grant();
  const source = await w.agenda.connectFeishuCalendar(
    w.actor.ownerId,
    connection,
    'external-calendar'
  );
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  const previous = (await w.agenda.snapshot(w.actor.ownerId)).events;
  w.failEvents();
  await expect(w.agenda.syncCalendar(w.actor.ownerId, source.id)).rejects.toThrow();
  expect((await w.agenda.snapshot(w.actor.ownerId)).events).toEqual(previous);
  expect(await w.agenda.due(w.actor.ownerId)).toEqual([]);
  w.loop();
  await expect(w.auth().calendars(w.actor.ownerId, connection)).rejects.toThrow();
});

it.each([true, false])(
  'withholds cached provider content after revocation when enabled is %s without rebinding retained records',
  async (enabled) => {
    const w = await world();
    const connection = await w.grant();
    const source = await w.agenda.connectFeishuCalendar(
      w.actor.ownerId,
      connection,
      'external-calendar'
    );
    await w.agenda.syncCalendar(w.actor.ownerId, source.id);
    const first = (await w.agenda.snapshot(w.actor.ownerId)).events[0]!;
    if (!enabled) await w.agenda.setEnabled(w.actor.ownerId, source.id, false);
    await w.auth().disconnect(w.actor.ownerId, connection);
    const snapshot = await w.agenda.snapshot(w.actor.ownerId);
    expect(snapshot.events).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain(first.title);
    expect(snapshot.sources[0]).toMatchObject({
      connection: 'disconnected',
      syncErrorKind: 'authorization'
    });
    expect((await w.agendaStore.events(w.actor.ownerId))[0]!.id).toBe(first.id);
    await expect(
      w.agenda.dismiss(w.actor.ownerId, first.id, '2026-10-22T05:00:00.000Z')
    ).rejects.toThrow();
    await expect(w.begin(connection)).rejects.toThrow();
    const replacement = await w.grant();
    expect(replacement).not.toBe(connection);
    expect((await w.agenda.snapshot(w.actor.ownerId)).events).toEqual([]);
    expect((await w.agendaStore.events(w.actor.ownerId))[0]).toEqual(first);
  }
);

it('rechecks the original provider after the cached event read yields', async () => {
  const w = await world();
  const connection = await w.grant();
  const source = await w.agenda.connectFeishuCalendar(
    w.actor.ownerId,
    connection,
    'external-calendar'
  );
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  const original = w.agendaStore.events.bind(w.agendaStore);
  vi.spyOn(w.agendaStore, 'events').mockImplementationOnce(async (owner) => {
    const rows = await original(owner);
    await w.auth().disconnect(w.actor.ownerId, connection);
    return rows;
  });
  expect((await w.agenda.snapshot(w.actor.ownerId)).events).toEqual([]);
});

it.each(['sessionMeeting', 'launchMeeting'] as const)(
  'rechecks provider authority after the session service yields in %s',
  async (operation) => {
    const hooks: { revoke?: () => Promise<void> } = {};
    const meeting: AgendaMeetingPort = {
      ensureProject: async () => newEntityId(),
      assertProject: async () => {},
      ensureSession: async () => {},
      assertSession: async () => {
        await hooks.revoke?.();
      },
      openExternal: vi.fn(async () => {})
    };
    const w = await world(meeting);
    const connection = await w.grant();
    const source = await w.agenda.connectFeishuCalendar(
      w.actor.ownerId,
      connection,
      'external-calendar'
    );
    await w.agenda.syncCalendar(w.actor.ownerId, source.id);
    const event = (await w.agenda.snapshot(w.actor.ownerId)).events[0]!;
    const linked = await w.agenda.prepareMeeting(w.actor.ownerId, event.id);
    hooks.revoke = () => w.auth().disconnect(w.actor.ownerId, connection);
    await expect(
      operation === 'sessionMeeting'
        ? w.agenda.sessionMeeting(w.actor.ownerId, linked.sessionId)
        : w.agenda.launchMeeting(w.actor.ownerId, event.id, linked.sessionId)
    ).rejects.toThrow();
    expect(meeting.openExternal).not.toHaveBeenCalled();
    expect((await w.agendaStore.events(w.actor.ownerId))[0]!.launchRequestedAt).toBeUndefined();
  }
);

it('retains a reserved meeting binding when authorization is revoked while creating its session', async () => {
  const hooks: { revoke?: () => Promise<void> } = {};
  const w = await world({
    ensureProject: async () => newEntityId(),
    assertProject: async () => {},
    ensureSession: async () => {
      await hooks.revoke?.();
    },
    assertSession: async () => {}
  });
  const connection = await w.grant();
  const source = await w.agenda.connectFeishuCalendar(
    w.actor.ownerId,
    connection,
    'external-calendar'
  );
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  const event = (await w.agenda.snapshot(w.actor.ownerId)).events[0]!;
  hooks.revoke = () => w.auth().disconnect(w.actor.ownerId, connection);
  await expect(w.agenda.prepareMeeting(w.actor.ownerId, event.id)).rejects.toThrow();
  expect((await w.agendaStore.events(w.actor.ownerId))[0]!.meetingBinding?.state).toBe('reserved');
});

it('refreshes once under concurrency and rejects renewal by a different external identity', async () => {
  const w = await world();
  const connection = await w.grant();
  const source = await w.agenda.connectFeishuCalendar(
    w.actor.ownerId,
    connection,
    'external-calendar'
  );
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  const previous = await w.agenda.snapshot(w.actor.ownerId);
  w.advance(3600_000);
  await Promise.all([
    w.auth().calendars(w.actor.ownerId, connection),
    w.auth().calendars(w.actor.ownerId, connection)
  ]);
  expect(
    w.fetcher.mock.calls.filter(([input]) => String(input).endsWith('/oauth/token'))
  ).toHaveLength(2);
  const url = await w.begin(connection);
  w.setSubject('different-external-user');
  await expect(
    w.auth().complete({ state: url.searchParams.get('state'), code: 'code' })
  ).rejects.toThrow();
  expect((await w.auth().status(w.actor.ownerId)).phase).toBe('failed');
  w.setSubject('external-user');
  const retry = await w.begin(connection);
  await w.auth().complete({ state: retry.searchParams.get('state'), code: 'code' });
  expect((await w.auth().status(w.actor.ownerId)).connections.map((item) => item.id)).toEqual([
    connection
  ]);
  expect(await w.agenda.snapshot(w.actor.ownerId)).toEqual(previous);
});

it('does not reuse a connection reservation for another account, changed grants or a revoked connection', async () => {
  const w = await world();
  const id = await w.grant();
  const request = {
    tenantId: w.actor.tenantId,
    userId: w.actor.userId,
    connectorId: 'feishu-calendar',
    visibility: 'personal' as const,
    reservedConnectionId: id,
    account: {}
  };
  const count = w.fetcher.mock.calls.length;
  expect((await w.connections.connect(request)).connectionId).toBe(id);
  expect(w.fetcher).toHaveBeenCalledTimes(count);
  await expect(
    w.connections.connect({ ...request, account: { operations: ['list-calendars'] } })
  ).rejects.toMatchObject({ code: 'connector_invalid_input' });
  await w.auth().disconnect(w.actor.ownerId, id);
  await expect(w.connections.connect(request)).rejects.toMatchObject({
    code: 'connector_invalid_input'
  });
  w.switchAccount();
  await expect(w.connections.connect(request)).rejects.toMatchObject({
    code: 'connector_invalid_input'
  });
});

it('keeps the native connector registered and its grant usable when the agenda consumer unloads', async () => {
  const w = await world();
  const ctx = new Context();
  clean.push(() => ctx.fiber.dispose());
  await ctx.plugin(createCredentialsPlugin(w.store));
  await ctx.plugin(createConnectionsPlugin({ resolveOwnerId: async () => w.actor.ownerId }));
  const connector = ctx.plugin(
    createFeishuConnectionPlugin({
      api: w.api,
      actor: async () => w.actor,
      localOrigin: 'http://127.0.0.1:4310'
    })
  );
  await connector;
  const auth = ctx.feishuConnection;
  await auth.configure(w.actor.ownerId, appInput);
  const url = new URL((await auth.begin(w.actor.ownerId)).authorizeUrl);
  await auth.complete({ state: url.searchParams.get('state'), code: 'isolated-code' });
  const id = (await auth.status(w.actor.ownerId)).connections[0]!.id;
  const consumer = ctx.plugin(
    createMeetingAgendaPlugin({
      store: w.agendaStore,
      feishu: auth,
      validateAccount: async () => {}
    })
  );
  await consumer;
  await consumer.dispose();
  expect(ctx.connections.catalog().map((item) => item.connectorId)).toContain('feishu-calendar');
  expect((await auth.calendars(w.actor.ownerId, id)).calendars).toHaveLength(1);
  await connector.dispose();
  expect(ctx.connections.catalog().map((item) => item.connectorId)).not.toContain(
    'feishu-calendar'
  );
  await expect(auth.calendars(w.actor.ownerId, id)).rejects.toThrow();
  expect((await ctx.connections.list(w.actor.tenantId, w.actor.userId))[0]?.connectionId).toBe(id);
});

it('mounts native authorization without agenda routes and refuses unauthenticated or cross-origin mutations', async () => {
  const w = await world();
  const app = Fastify();
  clean.push(() => app.close());
  let account: string | undefined;
  mountFeishuConnection(
    app,
    () => w.auth(),
    () => account
  );
  expect((await app.inject('/api/v1/connectors/feishu')).statusCode).toBe(401);
  account = w.actor.ownerId;
  expect((await app.inject('/api/v1/meeting-agenda/feishu')).statusCode).toBe(404);
  const headers = { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310' };
  const post = (payload: object, origin = headers.origin) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/connectors/feishu',
      headers: { ...headers, origin },
      payload
    });
  expect(
    (await post({ action: 'configure', ...appInput }, 'https://untrusted.invalid')).statusCode
  ).toBe(403);
  expect((await w.auth().status(account)).configured).toBe(false);
  const saved = await post({ action: 'configure', ...appInput });
  expect(saved.statusCode).toBe(200);
  expect(saved.headers['cache-control']).toBe('no-store');
  expect(saved.body).not.toContain(appInput.clientSecret);
  const auth = await post({ action: 'authorize' });
  expect(auth.statusCode).toBe(200);
  expect(new URL(auth.json().authorizeUrl).pathname).toBe('/oauth/v1/device/verify');
  expect((await post({ action: 'cancel' })).statusCode).toBe(200);
  account = newEntityId();
  expect((await app.inject('/api/v1/connectors/feishu')).statusCode).toBe(409);
});
