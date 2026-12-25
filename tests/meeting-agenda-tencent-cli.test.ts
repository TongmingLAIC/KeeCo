import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';
import { openComposition, personalLocalProfile, shippedDeclaration } from '@keeco/plugins';
import { createDesktopTencentMeetingPlugin } from '../packages/plugins/src/modules/tencent-meeting/host/device.js';
import * as cliDevice from '../packages/plugins/src/modules/tencent-meeting/host/tencent-cli-driver.js';
import { SqliteDatabase } from '@keeco/storage/local';
import { createCredentialsPlugin } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ConnectionsService,
  createConnectionsPlugin,
  createHostFactsPlugin,
  personalHostFacts,
  EgressService,
  openSqliteConnectionCoreStore
} from '@keeco/connections';
import { AuthorizationPortService } from '@keeco/identity';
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
  const detach = connections.registerAdapter(auth.adapter);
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
    root,
    actor,
    connections,
    detach,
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
      'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=firstcode&code=secondcode'
    )
  ).toThrow();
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
  expect(w.driver.remove).toHaveBeenCalledExactlyOnceWith(w.actor.ownerId, id);
  expect((await w.auth.status(w.actor.ownerId)).phase).toBe('idle');
  expect((await w.agenda.snapshot(w.actor.ownerId)).sources[0]!.connection).toBe('disconnected');
  await expect(w.agenda.syncCalendar(w.actor.ownerId, source.id)).rejects.toThrow();
});
it('revokes through the common account API before cleanup and retries a failed profile removal', async () => {
  const w = await world();
  const id = await w.login();
  vi.mocked(w.driver.remove).mockRejectedValueOnce(new Error('device busy'));
  await expect(w.connections.disconnect(w.actor.tenantId, w.actor.userId, id)).rejects.toThrow(
    'device busy'
  );
  await expect(w.auth.assertConnection(w.actor.ownerId, id)).rejects.toThrow();
  await w.auth.disconnect(w.actor.ownerId, id);
  expect(w.driver.remove).toHaveBeenCalledTimes(2);
  expect(w.driver.remove).toHaveBeenLastCalledWith(w.actor.ownerId, id);
});
it('recovers a revoked device profile on explicit login after the provider was unloaded', async () => {
  const w = await world();
  const id = await w.login();
  await expect(w.auth.begin(w.actor.ownerId)).rejects.toThrow('请先断开');
  w.detach();
  await w.connections.disconnect(w.actor.tenantId, w.actor.userId, id);
  w.connections.registerAdapter(w.auth.adapter);
  expect((await w.auth.status(w.actor.ownerId)).phase).toBe('idle');
  expect(w.driver.remove).not.toHaveBeenCalled();
  await w.auth.begin(w.actor.ownerId);
  await vi.waitFor(() => expect(w.driver.login).toHaveBeenCalledTimes(2));
  expect(w.driver.remove).toHaveBeenCalledExactlyOnceWith(w.actor.ownerId, id);
  await w.auth.cancel(w.actor.ownerId);
});
it('advertises the session operation only for a verified CLI on the active desktop host', async () => {
  const w = await world();
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const facts = personalHostFacts('desktop', { platform: 'darwin' });
  const port = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
  await ctx.plugin(createCredentialsPlugin(w.store));
  await ctx.plugin(createHostFactsPlugin(facts));
  await ctx.plugin(
    createConnectionsPlugin({
      resolveOwnerId: async () => w.actor.ownerId,
      coreStore: await openSqliteConnectionCoreStore(w.db),
      hostFacts: facts,
      authorization: port,
      egress: new EgressService(ctx)
    })
  );
  const verified = { version: '1.0.19', sha256: '0'.repeat(64) };
  const spy = vi.spyOn(cliDevice, 'createTencentCliDriver').mockImplementation((_root, report) => ({
    ...w.driver,
    async probe() {
      report?.(verified);
      return true;
    }
  }));
  cleanup.push(async () => {
    spy.mockRestore();
  });
  const plugin = ctx.plugin(
    createDesktopTencentMeetingPlugin({ root: w.root, actor: async () => w.actor })
  );
  await plugin;
  const available = () =>
    ctx.connections.invocation!.operationOf('tencent-meeting-cli', 'read-events');
  expect(available()?.id).toBe('read-events');
  const report = spy.mock.calls[0]![1]!;
  report(null);
  expect(available()).toBeNull();
  report(verified);
  expect(available()?.id).toBe('read-events');
  await plugin.dispose();
  report(verified);
  expect(facts.clis).toEqual({});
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
it('cancels an outstanding device confirmation before the grant is saved', async () => {
  const w = await world();
  const confirmation = Promise.withResolvers<void>();
  vi.mocked(w.driver.identity)
    .mockResolvedValueOnce({ openId: 'provider_user', label: 'Verified account' })
    .mockImplementationOnce(async () => {
      await confirmation.promise;
      return { openId: 'provider_user', label: 'Verified account' };
    });
  await w.auth.begin(w.actor.ownerId);
  await vi.waitFor(() => expect(w.driver.login).toHaveBeenCalledOnce());
  w.finish();
  await vi.waitFor(() => expect(w.driver.identity).toHaveBeenCalledTimes(2));
  const cancelled = w.auth.cancel(w.actor.ownerId);
  try {
    await vi.waitFor(() =>
      expect(vi.mocked(w.driver.identity).mock.calls[1]?.[2]?.aborted).toBe(true)
    );
  } finally {
    confirmation.resolve();
  }
  await expect(cancelled).resolves.toMatchObject({ phase: 'idle', connections: [] });
  expect(w.driver.remove).toHaveBeenCalled();
});
it('stops before reading meetings if the owner changes during the device identity check', async () => {
  const w = await world();
  const id = await w.login();
  vi.mocked(w.driver.identity).mockImplementationOnce(async () => {
    w.revoke();
    return { openId: 'provider_user', label: 'Verified account' };
  });
  await expect(
    w.auth.read(
      w.actor.ownerId,
      id,
      TENCENT_CLI_CALENDAR,
      '2026-10-01T00:00:00Z',
      '2026-10-02T00:00:00Z'
    )
  ).rejects.toThrow();
  expect(w.driver.read).not.toHaveBeenCalled();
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
it('refuses CLI authorization from another origin or client-supplied commands', async () => {
  const w = await world(),
    app = Fastify();
  cleanup.push(() => app.close());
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
  const injected = await app.inject({
    method: 'POST',
    url: '/api/v1/connectors/tencent-meeting',
    headers: { host: 'localhost', origin: 'http://localhost' },
    payload: { action: 'authorize', program: 'other', args: ['status'] }
  });
  expect(injected.statusCode).toBe(400);
  expect(w.driver.login).not.toHaveBeenCalled();
  expect((await app.inject('/api/v1/connectors/tencent-meeting')).json().phase).toBe('idle');
});

it('keeps Tencent authorization and sync independent of the agenda consumer lifecycle', async () => {
  const w = await world(),
    ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  await ctx.plugin(createCredentialsPlugin(w.store));
  await ctx.plugin(createConnectionsPlugin({ resolveOwnerId: async () => w.actor.ownerId }));
  const connector = openComposition(ctx, personalLocalProfile);
  cleanup.push(() => connector.dispose());
  await connector.mount({
    name: '@keeco/plugins/tencent-meeting',
    plugin: createDesktopTencentMeetingPlugin({
      root: '/unused-isolated-driver',
      actor: async () => w.actor,
      driver: w.driver
    })
  });
  connector.verifyCapabilities(
    ['keeco-connector-tencent-meeting'],
    shippedDeclaration('tencent-meeting')
  );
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
