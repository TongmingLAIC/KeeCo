import { allocateLoopbackPort } from '../apps/desktop/src/config-bootstrap.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import WebSocket from 'ws';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { AsrEventQueue, type AsrStreamClient } from '@keeco/asr';
import { SecretsBox } from '@keeco/secrets';
import {
  ProviderCredentialResolver,
  ModelCatalogService,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { accountWorld, accountCookie } from './helpers/account-world.js';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
import { ASR_STREAM_PROTOCOL } from '../apps/api/src/asr.js';
import { postgresEngine } from '@keeco/storage';
const cleanup: (() => Promise<unknown>)[] = [];
let completedReport: Record<string, unknown> | undefined;
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  if (completedReport) {
    completedReport.cleaned = true;
    await writeFile(
      resolve('.local/speech-model-enterprise/result.json'),
      JSON.stringify(completedReport, null, 2)
    );
  }
});

it('uses an enterprise ASR model from a personal host through device authorization and revokes live audio without changing personal configuration', async () => {
  const masterKey = randomBytes(32).toString('base64');
  const upstreams: { queue: AsrEventQueue; bytes: number; closed: boolean }[] = [];
  const cloud = await accountWorld(
    cleanup,
    'speech_resources',
    { secrets: { masterKey } },
    {
      speechModelDial: async (config) => {
        expect(config.model).toBe('paraformer-realtime-v2');
        const row = { queue: new AsrEventQueue(), bytes: 0, closed: false };
        upstreams.push(row);
        return {
          sendAudio: async (pcm) => {
            row.bytes += pcm.byteLength;
            row.queue.push({ kind: 'usage', audioSeconds: Math.ceil(row.bytes / 32000) });
            row.queue.push({ kind: 'final', text: '企业授权转写测试' });
          },
          finish: async () => {
            row.queue.push({ kind: 'ended' });
            row.queue.end();
          },
          events: () => row.queue.iterator(),
          close: async () => {
            row.closed = true;
            row.queue.end();
          }
        } satisfies AsrStreamClient;
      }
    }
  );
  const origin = await cloud.app.listen({ host: '127.0.0.1', port: 0 });
  const registered = await cloud.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'speech-resource@example.test', password: 'isolated-voice-password-123' }
  });
  expect(registered.statusCode, registered.body).toBe(201);
  const accountId = registered.json().accountId;
  const tenantId = newEntityId(),
    userId = newEntityId();
  await cloud.pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'语音测试企业','organization','active')",
    [tenantId]
  );
  await cloud.pool.query(
    "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'speech-member@example.test','Voice member','active','[\"member\"]','!',now(),now())",
    [userId, tenantId]
  );
  await cloud.pool.query(
    'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
    [userId, accountId, tenantId]
  );
  await cloud.pool.query(
    "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='member'",
    [userId]
  );
  const store = new SqlModelCatalogStore(postgresEngine(cloud.pool, { detached: true }), {
    preferences: { owner: 'account' }
  });
  const credentials = new ProviderCredentialResolver(new SecretsBox({ masterKey }));
  const catalog = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials }),
    new TenantScopeModelAccessPolicy(store)
  );
  const admin = { tenantId, userId, admin: true, managementScope: 'platform' as const };
  const provider = await catalog.createProvider(admin, {
    providerKey: 'speech',
    name: '企业语音',
    baseUrl: 'https://speech.example',
    apiKey: 'isolated-enterprise-secret'
  });
  const model = await catalog.createModel(admin, {
    providerId: provider.id,
    modelId: 'speech',
    name: '企业 Paraformer',
    upstreamModelId: 'paraformer-realtime-v2',
    protocol: 'dashscope.asr.realtime'
  });
  const issued = await cloud.app.inject({
    method: 'POST',
    url: '/api/v1/account/device-access',
    headers: { cookie: accountCookie(registered), host: new URL(origin).host, origin }
  });
  expect(issued.statusCode, issued.body).toBe(200);
  const root = await mkdtemp(join(tmpdir(), 'keeco-speech-resource-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const key = randomBytes(32);
  const localOrigin = `http://127.0.0.1:${await allocateLoopbackPort()}`;
  const local = await startPersonalLocal(
    configSchema.parse({
      server: { port: Number(new URL(localOrigin).port) },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: { mode: 'local-default', localOrigin, cookieName: 'speech_resource_test' },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'test',
        state: async () => 'available',
        current: async () => ({ keyId: 'test', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  cleanup.push(() => local.close());
  const login = await local.owners.bootstrap({ ip: null, userAgent: 'isolated-speech' });
  const headers = {
    cookie: `speech_resource_test=${login.token}`,
    origin: localOrigin,
    host: new URL(localOrigin).host
  };
  const post = (url: string, payload: Record<string, unknown>) =>
    local.app.inject({ method: 'POST', url, headers, payload });
  const get = (url: string) => local.app.inject({ url, headers });
  const connection = await post('/api/v1/account/connection/connect', {
    authorizationCode: issued.json().authorizationCode,
    confirmAccountId: accountId
  });
  expect(connection.statusCode, connection.body).toBe(200);
  await post('/api/self/v1/asr-preference/update', {
    mode: 'stream',
    provider: 'aliyun_dashscope',
    providerConfig: { apiKey: 'isolated-personal-preserved' }
  });
  const personal = (await get('/api/self/v1/asr-preference')).json();
  const absent = await get('/api/self/v1/asr-models');
  expect(absent.statusCode, absent.body).toBe(200);
  expect(absent.json().models).toEqual([]);
  const grant = await catalog.createGrant(admin, {
    modelCatalogId: model.id,
    scope: 'user',
    subjectId: userId
  });
  const available = (await get('/api/self/v1/asr-models')).json();
  expect(available.models).toHaveLength(1);
  const modelId = available.models[0].modelId;
  expect(JSON.stringify(available)).not.toContain('isolated-enterprise-secret');
  expect((await get('/api/v1/models/available?view=execution&operation=all')).body).toContain(
    '企业 Paraformer'
  );
  expect((await get('/api/v1/models/available?view=execution')).body).not.toContain(
    '企业 Paraformer'
  );
  expect((await get('/api/self/v1/models?operation=all')).body).toContain('企业 Paraformer');
  expect((await get('/api/self/v1/models?view=execution')).body).not.toContain('企业 Paraformer');
  const connect = async () => {
    const frames: { type: string; text?: string }[] = [];
    const socket = new WebSocket(
      `${localOrigin.replace('http:', 'ws:')}/api/self/v1/asr-stream?modelId=${encodeURIComponent(modelId)}`,
      ASR_STREAM_PROTOCOL,
      { headers: { cookie: headers.cookie, origin: localOrigin } }
    );
    cleanup.push(async () => socket.terminate());
    socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
    socket.on('error', () => {});
    await new Promise<void>((done, fail) => {
      socket.once('open', done);
      socket.once('error', fail);
    });
    return { socket, frames };
  };
  const first = await connect();
  await expect
    .poll(() => first.frames.some((event) => event.type === 'ready'), { timeout: 10000 })
    .toBe(true);
  first.socket.send(Buffer.alloc(3200));
  await expect
    .poll(() => first.frames.some((event) => event.type === 'final'), { timeout: 5000 })
    .toBe(true);
  await catalog.deleteGrant(admin, grant.id);
  await expect.poll(() => first.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  expect(upstreams[0]?.closed).toBe(true);
  const refused = await connect();
  await expect.poll(() => refused.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  expect(refused.frames.some((event) => event.type === 'ready')).toBe(false);
  expect(upstreams).toHaveLength(1);
  const teamId = newEntityId();
  await cloud.pool.query("INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,'Speech team')", [
    teamId,
    tenantId
  ]);
  await cloud.pool.query('INSERT INTO team_members(team_id,user_id) VALUES($1,$2)', [
    teamId,
    userId
  ]);
  const teamGrant = await catalog.createGrant(admin, {
    modelCatalogId: model.id,
    scope: 'team',
    subjectId: teamId
  });
  const teamStream = await connect();
  await expect
    .poll(() => teamStream.frames.some((event) => event.type === 'ready'), { timeout: 5000 })
    .toBe(true);
  await cloud.pool.query('DELETE FROM team_members WHERE team_id=$1 AND user_id=$2', [
    teamId,
    userId
  ]);
  await expect.poll(() => teamStream.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  await catalog.deleteGrant(admin, teamGrant.id);
  await catalog.createGrant(admin, {
    modelCatalogId: model.id,
    scope: 'tenant',
    subjectId: tenantId
  });
  const second = await connect();
  await expect
    .poll(() => second.frames.some((event) => event.type === 'ready'), { timeout: 5000 })
    .toBe(true);
  await cloud.pool.query('INSERT INTO tenant_quotas(tenant_id,monthly_cost_limit) VALUES($1,10)', [
    tenantId
  ]);
  await expect.poll(() => second.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  const capped = await connect();
  await expect.poll(() => capped.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  expect(capped.frames.some((event) => event.type === 'ready')).toBe(false);
  await catalog.updateModel(admin, model.id, {
    pricing: {
      currency: 'CNY',
      inferencePricing: {
        'dashscope.asr.realtime': { unit: 'audio_second', pricePerUnit: '0.00033' }
      }
    }
  });
  const billed = await connect();
  await expect
    .poll(() => billed.frames.some((event) => event.type === 'ready'), { timeout: 5000 })
    .toBe(true);
  billed.socket.send(Buffer.alloc(32000));
  await expect
    .poll(() => billed.frames.some((event) => event.type === 'final'), { timeout: 5000 })
    .toBe(true);
  billed.socket.send(JSON.stringify({ type: 'stop' }));
  await expect.poll(() => billed.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  await expect
    .poll(
      async () =>
        (
          await cloud.pool.query(
            "SELECT cost_decimal::text FROM usage_events WHERE tenant_id=$1 AND model_catalog_id=$2 AND status='succeeded' AND cost_decimal IS NOT NULL",
            [tenantId, model.id]
          )
        ).rows,
      { timeout: 5000 }
    )
    .toEqual([{ cost_decimal: '0.000330000000' }]);
  expect(
    (
      await cloud.pool.query(
        "SELECT reserved_cost::text,used_cost::text FROM monthly_quotas WHERE tenant_id=$1 AND subject_type='tenant'",
        [tenantId]
      )
    ).rows
  ).toEqual([{ reserved_cost: '0.000000000000', used_cost: '0.000330000000' }]);
  await cloud.pool.query('DELETE FROM tenant_quotas WHERE tenant_id=$1', [tenantId]);
  const leaving = await connect();
  await expect
    .poll(() => leaving.frames.some((event) => event.type === 'ready'), { timeout: 5000 })
    .toBe(true);
  await cloud.pool.query(
    'DELETE FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2',
    [accountId, tenantId]
  );
  await expect.poll(() => second.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  await expect.poll(() => leaving.socket.readyState, { timeout: 5000 }).toBe(WebSocket.CLOSED);
  expect((await get('/api/self/v1/asr-preference')).json()).toEqual(personal);
  expect((await get('/api/self/v1/asr-models')).json().models).toEqual([]);
  const evidence = resolve('.local/speech-model-enterprise');
  await mkdir(evidence, { recursive: true });
  completedReport = {
    passed: true,
    protocolSimulator: true,
    checks: [
      'explicit_device_connection',
      'no_grant_refused',
      'granted_model_list',
      'not_a_chat_model',
      'live_transcription',
      'live_grant_revocation',
      'reconnect_refused',
      'membership_exit_revocation',
      'team_grant_and_exit',
      'monthly_budget_fail_closed',
      'monthly_audio_seconds_settled',
      'personal_configuration_preserved'
    ],
    upstreamStreams: upstreams.length
  };
}, 120000);
