import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';
import { createTencentMeetingConnectionPlugin } from '../packages/plugins/src/modules/tencent-meeting/index.js';
import { SqliteDatabase } from '@keeco/storage/local';
import { createCredentialsPlugin } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { ConnectionsService, createConnectionsPlugin } from '@keeco/connections';
import { createTencentCliAuth } from '@keeco/plugins/tencent-meeting';
import {
  parseTencentMeetings,
  tencentAuthorizationUrl,
  TENCENT_CLI_CALENDAR,
  type TencentCliDriver
} from '@keeco/plugins/tencent-meeting';
import { createMeetingAgendaPlugin } from '@keeco/plugins/agenda';
import { createAgendaService } from '@keeco/plugins/agenda';
import { mountTencentMeetingConnection } from '../packages/plugins/src/modules/tencent-meeting/host/routes.js';
import { createCaldavAuth } from '../packages/plugins/src/modules/tencent-meeting/caldav-auth.js';
import { mountMeetingAgenda } from '../apps/api/src/meeting-agenda.js';
import { meetingJoinUrl } from '@keeco/contracts';
import { openSqliteAgendaStore, openSqliteCredentialStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});
const raw = (extra = {}) =>
  JSON.stringify({
    data: {
      has_more: false,
      next_page_token: '',
      meeting_info_list: [
        {
          meeting_id: 'external-1',
          subject: 'Existing meeting',
          start_time: '2026-10-29T10:00:00+08:00',
          end_time: '2026-10-29T11:00:00+08:00',
          status: '待开始',
          join_url: 'https://meeting.tencent.com/s/test',
          meeting_code: '12345678901',
          records: [{ secret: 'discard' }],
          minutes: ['discard'],
          ...extra
        }
      ]
    }
  });
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-cli-test-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'agenda.sqlite'));
  cleanup.push(() => db.close());
  const actor = await ensureTestLocalOwner(db);
  let active = true,
    openId = 'provider_user';
  const store = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const connections = new ConnectionsService({
    store,
    resolveOwnerId: async () => actor.ownerId
  });
  cleanup.push(async () => connections.close());
  let finish: () => void = () => {};
  const driver: TencentCliDriver = {
    available: true,
    login: vi.fn(async (_account, _profile, signal, onUrl) => {
      onUrl('https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=test_only');
      await new Promise<void>((resolve, reject) => {
        finish = resolve;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }),
    identity: vi.fn(async () => ({ openId, label: 'Verified account' })),
    read: vi.fn(async () => ({
      events: parseTencentMeetings(raw(), new Date().toISOString()).events,
      cancelledIds: []
    })),
    remove: vi.fn(async () => {})
  };
  const auth = createTencentCliAuth({
    store,
    connections,
    driver,
    actor: async () => (active ? actor : null)
  });
  cleanup.push(() => auth.dispose());
  connections.registerAdapter(auth.adapter);
  const agendaStore = await openSqliteAgendaStore(db);
  const agenda = createAgendaService({
    store: agendaStore,
    tencentCli: auth,
    validateAccount: async (id) => {
      if (!active || id !== actor.ownerId) throw new Error('denied');
    }
  });
  cleanup.push(async () => agenda.dispose());
  async function login() {
    await auth.begin(actor.ownerId);
    await vi.waitFor(() => expect(driver.login).toHaveBeenCalledOnce());
    finish();
    await vi.waitFor(async () =>
      expect((await auth.status(actor.ownerId)).phase).toBe('connected')
    );
    return (await auth.status(actor.ownerId)).connections[0]!.id;
  }
  return {
    actor,
    store,
    agendaStore,
    calendar: createCaldavAuth(
      { store, connections, actor: async () => (active ? actor : null) },
      'tencent-meeting'
    ),
    auth,
    driver,
    login,
    agenda,
    db,
    finish: () => finish(),
    revoke: () => {
      active = false;
    },
    switchIdentity: () => {
      openId = 'other_user';
    }
  };
}
it('normalizes recurring instances, discards enrichments and rejects incomplete lists and unsafe authorization URLs', () => {
  expect(meetingJoinUrl('https://meeting.tencent.com/dm/AbCd12345678')).toBe(
    'https://meeting.tencent.com/dm/AbCd12345678'
  );
  expect(meetingJoinUrl('https://meeting.tencent.com/dm/../../redirect')).toBeNull();
  const parsed = parseTencentMeetings(
    raw({
      sub_meetings: [
        {
          sub_meeting_id: 'occurrence-1',
          start_time: '2026-10-29T10:00:00+08:00',
          end_time: '2026-10-29T11:00:00+08:00',
          status: 0
        },
        {
          sub_meeting_id: 'occurrence-2',
          start_time: '2026-11-05T10:00:00+08:00',
          end_time: '2026-11-05T11:00:00+08:00',
          status: 0
        }
      ]
    }),
    new Date().toISOString()
  );
  expect(parsed.events).toHaveLength(2);
  expect(parsed.events[0]!.externalId).not.toBe(parsed.events[1]!.externalId);
  expect(JSON.stringify(parsed)).not.toContain('discard');
  expect(() =>
    parseTencentMeetings(raw({ has_more_sub_meeting: 1 }), new Date().toISOString())
  ).toThrow();
  expect(() => tencentAuthorizationUrl('https://evil.example/?code=secret')).toThrow();
  expect(() =>
    tencentAuthorizationUrl(
      'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=validcode&redirect=https://evil.example'
    )
  ).toThrow();
});
it('serializes authorization, reuses persisted standard cards and disconnects without deleting history', async () => {
  const w = await world();
  await Promise.all([w.auth.begin(w.actor.ownerId), w.auth.begin(w.actor.ownerId)]);
  await vi.waitFor(() => expect(w.driver.login).toHaveBeenCalledOnce());
  w.finish();
  await vi.waitFor(async () =>
    expect((await w.auth.status(w.actor.ownerId)).connections).toHaveLength(1)
  );
  const id = (await w.auth.status(w.actor.ownerId)).connections[0]!.id;
  expect((await w.agenda.discoverCalendars(w.actor.ownerId)).calendars[0]?.reference).toEqual({
    provider: 'tencent-meeting',
    connectionId: id,
    calendarId: TENCENT_CLI_CALENDAR
  });
  const source = await w.agenda.connectProviderCalendar(
    w.actor.ownerId,
    'tencent-meeting',
    id,
    TENCENT_CLI_CALENDAR
  );
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  const first = (await w.agenda.snapshot(w.actor.ownerId)).events[0]!;
  await w.agenda.syncCalendar(w.actor.ownerId, source.id);
  expect((await w.agenda.snapshot(w.actor.ownerId)).events[0]!.id).toBe(first.id);
  expect(first.id).toMatch(/^[a-f0-9-]{14}7/);
  expect(first.title).toBe('Existing meeting');
  expect(first.meetingCode).toBe('12345678901');
  await w.auth.disconnect(w.actor.ownerId, id);
  expect((await w.auth.status(w.actor.ownerId)).phase).toBe('idle');
  expect((await w.agenda.snapshot(w.actor.ownerId)).sources[0]!.connection).toBe('disconnected');
  await expect(w.agenda.syncCalendar(w.actor.ownerId, source.id)).rejects.toThrow();
});
it('cancels a pending login and never publishes credentials or a connection', async () => {
  const w = await world();
  await w.auth.begin(w.actor.ownerId);
  await vi.waitFor(() => expect(w.driver.login).toHaveBeenCalledOnce());
  const result = await w.auth.cancel(w.actor.ownerId);
  expect(result).toMatchObject({ phase: 'idle', connections: [] });
  expect(result).not.toHaveProperty('error');
  expect(result).not.toHaveProperty('authorizeUrl');
  expect((await w.auth.status(w.actor.ownerId)).phase).toBe('idle');
  expect(w.driver.remove).toHaveBeenCalled();
});
it('revalidates provider identity and KeeCo ownership before publishing fetched meetings', async () => {
  const w = await world(),
    id = await w.login();
  const source = await w.agenda.connectProviderCalendar(
    w.actor.ownerId,
    'tencent-meeting',
    id,
    TENCENT_CLI_CALENDAR
  );
  w.switchIdentity();
  await expect(w.agenda.syncCalendar(w.actor.ownerId, source.id)).rejects.toThrow('账号已变化');
  expect(w.driver.read).not.toHaveBeenCalled();
  w.revoke();
  await expect(w.auth.status(w.actor.ownerId)).rejects.toThrow();
});
it('keeps CLI authorization behind the same account and origin checks as agenda writes', async () => {
  const w = await world(),
    app = Fastify();
  cleanup.push(() => app.close());
  mountMeetingAgenda(
    app,
    () => w.agenda,
    () => w.actor.ownerId
  );
  mountTencentMeetingConnection(
    app,
    () => ({ cli: w.auth, calendar: w.calendar }),
    () => w.actor.ownerId
  );
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/connectors/tencent-meeting',
        payload: { action: 'authorize' }
      })
    ).statusCode
  ).toBe(403);
  expect(w.driver.login).not.toHaveBeenCalled();
  expect((await app.inject('/api/v1/connectors/tencent-meeting')).json().phase).toBe('idle');
  expect((await app.inject('/api/v1/meeting-agenda/tencent-cli')).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/meeting-agenda',
        headers: { origin: 'http://localhost:80' },
        payload: { action: 'authorize-tencent-cli' }
      })
    ).statusCode
  ).toBe(400);
});

it('keeps Tencent authorization and sync independent of the agenda consumer lifecycle', async () => {
  const w = await world(),
    ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  await ctx.plugin(createCredentialsPlugin(w.store));
  await ctx.plugin(createConnectionsPlugin({ resolveOwnerId: async () => w.actor.ownerId }));
  const connector = ctx.plugin(
    createTencentMeetingConnectionPlugin({
      root: '/unused-isolated-driver',
      actor: async () => w.actor,
      driver: w.driver
    })
  );
  await connector;
  const auth = ctx.tencentMeetingConnection.cli;
  await auth.begin(w.actor.ownerId);
  await vi.waitFor(() => expect(w.driver.login).toHaveBeenCalledOnce());
  w.finish();
  await vi.waitFor(async () =>
    expect((await auth.status(w.actor.ownerId)).phase).toBe('connected')
  );
  const id = (await auth.status(w.actor.ownerId)).connections[0]!.id;
  const consumer = ctx.plugin(
    createMeetingAgendaPlugin({
      store: w.agendaStore,
      tencentCli: auth,
      validateAccount: async () => {}
    })
  );
  await consumer;
  await consumer.dispose();
  expect(ctx.connections.catalog().map((item) => item.connectorId)).toContain(
    'tencent-meeting-cli'
  );
  expect(
    (
      await auth.read(
        w.actor.ownerId,
        id,
        TENCENT_CLI_CALENDAR,
        '2026-10-25T00:00:00Z',
        '2026-11-20T00:00:00Z'
      )
    ).events
  ).toHaveLength(1);
  await connector.dispose();
  await expect(auth.status(w.actor.ownerId)).rejects.toThrow();
});
