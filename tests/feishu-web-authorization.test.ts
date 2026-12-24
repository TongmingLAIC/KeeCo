import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { ConnectionsService, setConnectionModuleAccess } from '@keeco/connections';
import {
  createFeishuApi,
  createFeishuAuth,
  createFeishuCalendarConnector
} from '@keeco/plugins/feishu';
import { mountFeishuConnection } from '../packages/plugins/src/modules/feishu/host/connection-routes.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of clean.splice(0).reverse()) await dispose();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-web-'));
  clean.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  clean.push(() => db.close());
  const store = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const actor = await ensureTestLocalOwner(db);
  let active = actor.ownerId;
  let now = Date.now();
  let registration: object = { error: 'authorization_pending' };
  let token: object = { error: 'authorization_pending' };
  const baseScopes = 'calendar:calendar:read calendar:calendar.event:read offline_access';
  let expectedScopes = baseScopes;
  let subject = 'external-user';
  let consentUrl = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=consent-code';
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(init?.redirect).toBe('error');
    if (url.origin === 'https://accounts.feishu.cn') {
      const form = new URLSearchParams(String(init?.body));
      if (url.pathname === '/oauth/v1/app/registration') {
        if (form.get('action') === 'begin')
          return Response.json({
            device_code: 'private-registration-device',
            user_code: 'application-code',
            expire_in: 600,
            interval: 5
          });
        expect(form.get('device_code')).toBe('private-registration-device');
        return Response.json(registration);
      }
      if (url.pathname === '/oauth/v1/device_authorization') {
        expect(form.get('scope')).toBe(expectedScopes);
        expect((init?.headers as Record<string, string>).authorization).toBe(
          'Basic ' + Buffer.from('cli_webtest:private-app-secret').toString('base64')
        );
        return Response.json({
          device_code: 'private-consent-device',
          user_code: 'consent-code',
          verification_uri_complete: consentUrl,
          expires_in: 600,
          interval: 5
        });
      }
      expect(url.pathname).toBe('/oauth/v3/token');
      expect(form.get('client_secret')).toBe('private-app-secret');
      return Response.json(token);
    }
    expect(url.origin).toBe('https://open.feishu.cn');
    if (url.pathname.endsWith('/user_info'))
      return Response.json({
        code: 0,
        data: {
          open_id: subject,
          tenant_key: 'external-tenant',
          name: '我的飞书'
        }
      });
    return Response.json({
      code: 0,
      data: {
        calendar_list: [
          { calendar_id: 'calendar-one', summary: '日历', type: 'primary', role: 'owner' }
        ],
        has_more: false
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
    localOrigin: 'http://127.0.0.1:24319'
  };
  let auth = createFeishuAuth(options);
  const account = actor.ownerId;
  const approveApp = () => {
    registration = {
      client_id: 'cli_webtest',
      client_secret: 'private-app-secret',
      user_info: { tenant_brand: 'feishu' }
    };
  };
  const approveUser = (
    scope = 'calendar:calendar:read calendar:calendar.event:read offline_access'
  ) => {
    token = {
      access_token: 'private-access-token',
      refresh_token: 'private-refresh-token',
      expires_in: 3600,
      refresh_token_expires_in: 86400,
      token_type: 'Bearer',
      scope
    };
  };
  return {
    db,
    root,
    account,
    store,
    tenantId: actor.tenantId,
    api,
    fetcher,
    connections,
    get auth() {
      return auth;
    },
    tick: (ms = 5000) => {
      now += ms;
    },
    approveApp,
    baseScopes,
    expectScopes: (value: string) => {
      expectedScopes = value;
    },
    approveUser,
    registration: (value: object) => {
      registration = value;
    },
    token: (value: object) => {
      token = value;
    },
    subject: (value: string) => {
      subject = value;
    },
    active: (value: string) => {
      active = value;
    },
    consentUrl: (value: string) => {
      consentUrl = value;
    },
    restart: () => {
      auth.dispose();
      auth = createFeishuAuth(options);
    },
    async configure() {
      await auth.beginWeb(account);
      approveApp();
      now += 5000;
      return auth.status(account);
    },
    async connect() {
      await this.configure();
      await auth.beginWeb(account);
      approveUser();
      now += 5000;
      return auth.status(account);
    }
  };
}

it('connects from no application through official webpages, persists encrypted grants and resumes after restart', async () => {
  const w = await world();
  expect(await w.auth.status(w.account)).toMatchObject({ configured: false, phase: 'idle' });
  expect(await w.auth.beginWeb(w.account)).toEqual({
    authorizeUrl: 'https://open.feishu.cn/page/cli?user_code=application-code'
  });
  const status = await w.auth.status(w.account);
  expect(status).toMatchObject({
    phase: 'pending',
    authorizationStage: 'application',
    userCode: 'application-code'
  });
  expect(JSON.stringify(status)).not.toContain('private-');
  expect(w.fetcher).toHaveBeenCalledTimes(1);
  w.approveApp();
  w.tick();
  w.restart();
  expect(await w.auth.status(w.account)).toMatchObject({
    configured: true,
    phase: 'configured',
    connections: []
  });
  await w.auth.beginWeb(w.account);
  w.approveUser();
  w.tick();
  w.restart();
  const result = await w.auth.status(w.account);
  expect(result.phase).toBe('complete');
  expect(result.connections).toHaveLength(1);
  expect(result.completedConnectionId).toBe(result.connections[0]!.id);
  expect(result.connections[0]!.id).toMatch(/^[a-f0-9-]{14}7/);
  expect(JSON.stringify(result)).not.toContain('private-');
  expect(await w.auth.calendars(w.account, result.connections[0]!.id)).toEqual({
    calendars: [{ id: 'calendar-one', title: '日历' }]
  });
  w.restart();
  expect((await w.auth.status(w.account)).connections).toEqual(result.connections);
  // The database/WAL never contain plaintext protocol secrets.
  for (const suffix of ['', '-wal']) {
    const bytes = await readFile(join(w.root, 'isolated.sqlite' + suffix)).catch(() =>
      Buffer.alloc(0)
    );
    expect(bytes.includes(Buffer.from('private-app-secret'))).toBe(false);
    expect(bytes.includes(Buffer.from('private-access-token'))).toBe(false);
  }
});

it('blocks legacy Feishu calendar calls in KeeCo while keeping the account connected', async () => {
  const w = await world();
  const connection = (await w.connect()).connections[0]!.id;
  w.fetcher.mockClear();
  await setConnectionModuleAccess(w.store, w.tenantId, connection, 'calendar', false);
  w.restart();
  await expect(w.auth.calendars(w.account, connection)).rejects.toMatchObject({
    code: 'connector_scope_insufficient'
  });
  expect(w.fetcher).not.toHaveBeenCalled();
  expect((await w.auth.status(w.account)).connections[0]).toMatchObject({
    id: connection,
    status: 'active'
  });
  await setConnectionModuleAccess(w.store, w.tenantId, connection, 'calendar', true);
  expect(await w.auth.calendars(w.account, connection)).toMatchObject({
    calendars: [{ id: 'calendar-one' }]
  });
});

it('honors polling intervals and slow_down, rejects expired and cancelled grants', async () => {
  const w = await world();
  await w.auth.beginWeb(w.account);
  w.registration({ error: 'slow_down', code: 20001 });
  w.tick();
  await Promise.all([w.auth.status(w.account), w.auth.status(w.account)]);
  expect(w.fetcher).toHaveBeenCalledTimes(2);
  w.tick();
  await w.auth.status(w.account);
  expect(w.fetcher).toHaveBeenCalledTimes(2);
  w.tick();
  await w.auth.status(w.account);
  expect(w.fetcher).toHaveBeenCalledTimes(3);
  w.approveApp();
  await w.auth.cancel(w.account);
  w.tick(600_000);
  expect(await w.auth.status(w.account)).toMatchObject({
    phase: 'idle',
    configured: false,
    connections: []
  });
  await w.auth.beginWeb(w.account);
  w.tick(600_001);
  expect(await w.auth.status(w.account)).toMatchObject({ phase: 'failed', connections: [] });
  expect(w.fetcher).toHaveBeenCalledTimes(4);
});

it('does not expose secrets on denied, invalid scope or foreign-brand responses and retains a configured app for retry', async () => {
  const w = await world();
  await w.auth.beginWeb(w.account);
  w.registration({ error: 'access_denied', error_description: 'private-provider-detail' });
  w.tick();
  let result = await w.auth.status(w.account);
  expect(result.phase).toBe('failed');
  expect(JSON.stringify(result)).not.toContain('private-');
  await w.configure();
  await w.auth.beginWeb(w.account);
  w.approveUser('calendar:calendar:read');
  w.tick();
  result = await w.auth.status(w.account);
  expect(result).toMatchObject({ configured: true, phase: 'failed', connections: [] });
  await w.auth.beginWeb(w.account);
  w.approveUser();
  w.tick();
  expect((await w.auth.status(w.account)).connections).toHaveLength(1);
});

it('keeps renewal bound to the same external account and uses v3 for token rotation', async () => {
  const w = await world();
  const connection = (await w.connect()).connections[0]!.id;
  w.tick(3600_000);
  await w.auth.calendars(w.account, connection);
  expect(
    w.fetcher.mock.calls.some(
      ([url, init]) =>
        String(url).endsWith('/oauth/v3/token') &&
        new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token'
    )
  ).toBe(true);
  await w.auth.beginWeb(w.account, connection);
  w.subject('different-user');
  w.tick();
  expect((await w.auth.status(w.account)).phase).toBe('failed');
  w.subject('external-user');
  await w.auth.beginWeb(w.account, connection);
  w.tick();
  expect((await w.auth.status(w.account)).connections.map((item) => item.id)).toEqual([connection]);
});

it('retries connector persistence without exchanging the device token twice', async () => {
  const w = await world();
  await w.configure();
  await w.auth.beginWeb(w.account);
  w.approveUser();
  w.tick();
  vi.spyOn(w.connections, 'connect').mockRejectedValueOnce(new Error('isolated storage failure'));
  expect((await w.auth.status(w.account)).phase).toBe('failed');
  w.restart();
  expect((await w.auth.status(w.account)).phase).toBe('complete');
  expect(
    w.fetcher.mock.calls.filter(([url]) => String(url).endsWith('/oauth/v3/token'))
  ).toHaveLength(1);
});

it('cancels in-flight consent before publishing a connection and denies another local account', async () => {
  const w = await world();
  await w.configure();
  await w.auth.beginWeb(w.account);
  w.approveUser();
  w.tick();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = w.api.accountsRequest;
  vi.spyOn(w.api, 'accountsRequest').mockImplementation(async (...args) => {
    await gate;
    return original(...args);
  });
  const polling = w.auth.status(w.account);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cancel = w.auth.cancel(w.account);
  release();
  await cancel;
  await polling;
  expect(await w.auth.status(w.account)).toMatchObject({ phase: 'idle', connections: [] });
  w.active(newEntityId());
  await expect(w.auth.beginWeb(w.account)).rejects.toThrow();
  await expect(w.auth.status(w.account)).rejects.toThrow();
});

it('exposes only safe default webpage authorization through authenticated same-origin API', async () => {
  const w = await world();
  const app = Fastify();
  clean.push(() => app.close());
  mountFeishuConnection(
    app,
    () => w.auth,
    () => w.account
  );
  const post = (origin: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/connectors/feishu',
      headers: { origin, host: 'localhost' },
      payload: { action: 'authorize' }
    });
  expect((await post('https://untrusted.test')).statusCode).toBe(403);
  const response = await post('http://localhost:80');
  expect(response.statusCode).toBe(200);
  expect(response.json().authorizeUrl).toMatch(/^https:\/\/open.feishu.cn\/page\/cli\?/);
  expect(response.body).not.toContain('private-');
  await w.auth.cancel(w.account);
  await w.configure();
  w.consentUrl('https://accounts.feishu.cn.evil.test/oauth/v1/device/verify');
  expect((await post('http://localhost:80')).statusCode).toBe(409);
});

it.each(['calendar:calendar.event:update', 'docx:document:readonly'])(
  'adds %s on the original legacy account only after Feishu grants it',
  async (extra) => {
    const w = await world();
    const connection = (await w.connect()).connections[0]!.id;
    const scopes = w.baseScopes + ' ' + extra;
    w.expectScopes(scopes);
    const app = Fastify();
    mountFeishuConnection(
      app,
      () => w.auth,
      () => w.account
    );
    const authorize = (scope: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/connectors/feishu',
        headers: { origin: 'http://localhost', host: 'localhost' },
        payload: { action: 'authorize', connectionId: connection, requestedScopes: [scope] }
      });
    expect((await authorize('approval:approval:readonly')).statusCode).toBe(400);
    expect((await authorize('docx:document:write_only')).statusCode).toBe(400);
    expect((await authorize(extra)).statusCode).toBe(200);
    await app.close();
    w.approveUser();
    w.tick();
    expect(await w.auth.status(w.account)).toMatchObject({
      phase: 'failed',
      connections: [{ id: connection }]
    });
    await w.auth.beginWeb(w.account, connection, [extra]);
    w.approveUser(scopes);
    w.tick();
    expect(await w.auth.status(w.account)).toMatchObject({
      phase: 'complete',
      completedConnectionId: connection,
      connections: [{ id: connection }]
    });
    await w.auth.beginWeb(w.account, connection);
  }
);
