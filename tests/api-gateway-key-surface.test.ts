import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { GatewayKeyService, InMemoryGatewayApiKeyStore } from '@keeco/model-gateway';
import { keyAccess, keyCatalog } from '../apps/api/src/gateway-key-models.js';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { isEntityId, newEntityId } from '@keeco/ids';
import { registerGatewayRoutes } from '../apps/api/src/gateway.js';
import { registerSelfGatewayRoutes } from '../apps/api/src/self-gateway.js';

/**
 * API-key gateway surface: the OpenAI-compatible inference
 * endpoints external coding agents call with `Authorization: Bearer <key>`.
 * Assertions mirror the frontend contract (src/client/shared/api/gateway.ts):
 * the model list envelope, the chat.completion envelope, and fail-closed 401
 * admission for missing/invalid keys.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function makeKeys(overrides: {
  tenantId?: string;
  userId?: string | null;
  serviceAccountId?: string | null;
  fail?: boolean;
}) {
  return {
    verify: async (token: string) => {
      if (overrides.fail || token !== 'gk_valid') throw new Error('gateway_key_invalid');
      return {
        id: 'key_1',
        tenantId: overrides.tenantId ?? 'tenant-a',
        name: 'test key',
        tokenPreview: 'gk_test…',
        status: 'active',
        userId: overrides.userId ?? null,
        serviceAccountId: overrides.serviceAccountId ?? null,
        createdAt: new Date(),
        updatedAt: new Date()
      };
    }
  };
}

async function app(options: {
  keys: ReturnType<typeof makeKeys> | null;
  modelCall?: null | ((input: unknown) => Promise<{ content: string; usage: object }>);
}): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  server.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) =>
    done(null, JSON.parse(body as string))
  );
  registerGatewayRoutes(server, {
    keys: options.keys as never,
    modelCall: (options.modelCall ?? null) as never,
    listAuthorizedModels: async (tenantId) =>
      tenantId === 'tenant-a' ? [{ id: 'keeco/test', name: 'Test Model' }] : []
  });
  cleanup.push(() => server.close());
  return server;
}

describe('API-key gateway surface', () => {
  it('lists authorized models for the key tenant (OpenAI list shape)', async () => {
    const server = await app({ keys: makeKeys({ userId: 'user-1' }) });
    const ok = await server.inject({
      url: '/api/llm/v1/models',
      headers: { authorization: 'Bearer gk_valid' }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      object: 'list',
      data: [{ id: 'keeco/test', object: 'model', owned_by: 'keeco', created: 0 }]
    });

    const noHeader = await server.inject({ url: '/api/llm/v1/models' });
    expect(noHeader.statusCode).toBe(401);
    expect(noHeader.json().error.code).toBe('invalid_api_key');

    const bad = await server.inject({
      url: '/api/llm/v1/models',
      headers: { authorization: 'Bearer gk_wrong' }
    });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('invalid_api_key');
  });

  it('service-account keys act as their service subject for inference', async () => {
    const calls: unknown[] = [];
    const server = await app({
      keys: makeKeys({ serviceAccountId: 'svc-agent' }),
      modelCall: async (input) => {
        calls.push(input);
        return {
          content: 'gateway reply',
          usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 }
        };
      }
    });
    const ok = await server.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: { authorization: 'Bearer gk_valid' },
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(ok.statusCode).toBe(200);
    expect(isEntityId(ok.json().id)).toBe(true);
    expect(ok.json()).toMatchObject({
      object: 'chat.completion',
      model: 'keeco/test',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'gateway reply' },
          finish_reason: 'stop'
        }
      ],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }
    });
    expect(calls).toHaveLength(1);

    const repeated = await server.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: { authorization: 'Bearer gk_valid' },
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(repeated.statusCode).toBe(200);
    expect(isEntityId(repeated.json().id)).toBe(true);
    expect(repeated.json().id).not.toBe(ok.json().id);

    const noModel = await server.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: { authorization: 'Bearer gk_valid' },
      payload: { messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(noModel.statusCode).toBe(400);

    const noMessages = await server.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: { authorization: 'Bearer gk_valid' },
      payload: { model: 'keeco/test', messages: [] }
    });
    expect(noMessages.statusCode).toBe(400);

    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('honest boundaries: GET on inference routes 405s, uncomposed POST variants 503, BaseURL prefixes 404', async () => {
    const server = await app({ keys: makeKeys({ userId: 'user-1' }) });
    const authz = { authorization: 'Bearer gk_valid' };

    const getChat = await server.inject({
      url: '/api/llm/v1/chat/completions',
      headers: authz
    });
    expect(getChat.statusCode).toBe(405);

    const responses = await server.inject({ url: '/api/llm/v1/responses', headers: authz });
    expect(responses.statusCode).toBe(405);
    expect(responses.json().error.code).toBe('method_not_allowed');

    const embeddings = await server.inject({ url: '/api/llm/v1/embeddings', headers: authz });
    expect(embeddings.statusCode).toBe(405);

    const anthropicMessages = await server.inject({
      url: '/api/llm/anthropic/v1/messages',
      headers: authz
    });
    expect(anthropicMessages.statusCode).toBe(405);

    const geminiTemplate = await server.inject({
      method: 'POST',
      url: '/api/llm/v1/models/gemini-pro:generateContent',
      headers: authz,
      payload: {}
    });
    expect(geminiTemplate.statusCode).toBe(503);

    const anthropicBase = await server.inject({ url: '/api/llm/anthropic', headers: authz });
    expect(anthropicBase.statusCode).toBe(404);

    const anthropicV1 = await server.inject({ url: '/api/llm/anthropic/v1', headers: authz });
    expect(anthropicV1.statusCode).toBe(404);
  });
});

describe('session gateway completion IDs', () => {
  it('mints unprefixed UUID v7 IDs for separate responses', async () => {
    const server = Fastify({ logger: false });
    cleanup.push(() => server.close());
    registerSelfGatewayRoutes(server, {
      pool: null as never,
      keys: null,
      modelCall: async () => ({ content: 'reply' }),
      listAuthorizedModels: async () => [],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-a' })
    });
    const body = { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] };
    const first = await server.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: body
    });
    const second = await server.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: body
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(isEntityId(first.json().id)).toBe(true);
    expect(isEntityId(second.json().id)).toBe(true);
    expect(second.json().id).not.toBe(first.json().id);
  });
});

describe('self-service gateway API keys', () => {
  async function transferFixture() {
    const server = Fastify();
    cleanup.push(() => server.close());
    const tenantId = 'tenant-a';
    const userId = 'user-a';
    const ownerAccountId = 'account-a';
    let now = Date.now();
    const store = new InMemoryGatewayApiKeyStore();
    const keys = new GatewayKeyService(store, {
      secrets: new SecretsBox({ masterKey: generateMasterKey() }),
      now: () => new Date(now)
    });
    const input = {
      tenantId,
      userId,
      ownerAccountId,
      name: 'Phone',
      scopes: { models: [newEntityId()] }
    };
    const { token, key } = await keys.create(input);
    const actor = { tenantId, userId };
    const directory = new Map([
      [userId, ownerAccountId],
      ['user-b', 'account-b']
    ]);
    const audit: string[] = [];
    registerSelfGatewayRoutes(server, {
      keys,
      pool: {
        query: async (sql: string, [id]: string[]) => ({
          rows: sql.includes('AS account_id')
            ? directory.has(id!)
              ? [
                  {
                    account_id: directory.get(id!),
                    owner_user_id: id,
                    authentication_mode: 'account'
                  }
                ]
              : []
            : [{ id: userId, tenant_id: tenantId, kind: 'organization', name: 'tenant' }]
        })
      } as never,
      resolveActor: () => actor,
      auditCopy: async (_pool, principal, id) => {
        audit.push([principal.tenantId, principal.userId, id].join('/'));
      },
      keyCatalog: async () => [],
      modelCall: null,
      listAuthorizedModels: async () => []
    });
    const headers = { host: 'keeco.example', origin: 'https://keeco.example' };
    const transfer = '/api/self/v1/gateway/api-keys/transfer';
    const issue = (id = key.id, origin = headers.origin) =>
      server.inject({
        method: 'POST',
        url: transfer + '?id=' + id,
        headers: { ...headers, origin },
        payload: {}
      });
    const cancel = (ticket: string) =>
      server.inject({
        method: 'POST',
        url: '/api/self/v1/gateway/api-keys/transfer/cancel?id=' + key.id,
        headers,
        payload: { ticket }
      });
    const redeem = (ticket: string) =>
      server.inject({
        method: 'POST',
        url: '/api/llm/v1/key-transfer/redeem',
        payload: { ticket }
      });
    return {
      keys,
      store,
      input,
      actor,
      directory,
      key,
      token,
      audit,
      issue,
      cancel,
      redeem,
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      }
    };
  }

  it('delivers a personal gateway key once and audits the owner, even with concurrent scans', async () => {
    const { key, store, token, issue, cancel, redeem, now, actor, audit } = await transferFixture();
    expect((await issue(key.id, 'https://other.example')).statusCode).toBe(403);
    expect((await issue(key.id, 'http://keeco.example')).statusCode).toBe(403);
    const first = (await issue()).json().ticket;
    const response = await issue();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expiresAt: new Date(now() + 120_000).toISOString()
    });
    const { ticket } = response.json();
    expect(JSON.stringify(store.snapshot().get(key.id))).not.toContain(ticket);
    expect((await redeem(first)).statusCode).toBe(410);
    expect((await cancel(first)).json()).toEqual({ cancelled: false });
    actor.userId = 'user-b';
    expect((await issue()).statusCode).toBe(404);
    expect((await cancel(ticket)).json()).toEqual({ cancelled: false });
    const scans = await Promise.all([redeem(ticket), redeem(ticket)]);
    expect(scans.map((r) => r.statusCode).sort()).toEqual([200, 410]);
    for (const scan of scans) expect(scan.headers['cache-control']).toBe('no-store');
    expect(scans.find((r) => r.statusCode === 200)?.json()).toEqual({ token });
    expect(audit).toEqual(['tenant-a/user-a/' + key.id]);
  });

  it('rejects cancelled, expired, reassigned, rotated, revoked and service account key transfers', async () => {
    const { keys, input, directory, key, issue, cancel, redeem, now, advance, audit } =
      await transferFixture();
    const { tenantId, userId, ownerAccountId } = input;
    const service = await keys.create({ ...input, serviceAccountId: newEntityId() });
    expect((await issue(service.key.id)).statusCode).toBe(404);
    const cancelled = (await issue()).json().ticket;
    const result = await cancel(cancelled);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json()).toEqual({ cancelled: true });
    expect((await redeem(cancelled)).statusCode).toBe(410);
    const expiresAt = new Date(now() + 1000).toISOString();
    const short = await keys.create({ ...input, expiresAt });
    const shortTransfer = (await issue(short.key.id)).json();
    expect(shortTransfer.expiresAt).toBe(expiresAt);
    const expired = (await issue()).json().ticket;
    advance(120_000);
    expect((await redeem(expired)).statusCode).toBe(410);
    expect((await redeem(shortTransfer.ticket)).statusCode).toBe(410);
    const reassigned = (await issue()).json().ticket;
    directory.set(userId, 'account-b');
    expect((await redeem(reassigned)).statusCode).toBe(410);
    directory.set(userId, ownerAccountId);
    expect((await redeem(reassigned)).statusCode).toBe(410);
    const rotated = (await issue()).json().ticket;
    await keys.rotate(tenantId, key.id);
    expect((await redeem(rotated)).statusCode).toBe(410);
    const revoked = (await issue()).json().ticket;
    await keys.revoke(tenantId, key.id);
    expect((await redeem(revoked)).statusCode).toBe(410);
    expect(audit).toEqual([]);
  });

  it('resolves the full Gemini path to the granted catalog row and rechecks it before dispatch', async () => {
    const server = Fastify();
    cleanup.push(() => server.close());
    const keys = new GatewayKeyService(new InMemoryGatewayApiKeyStore(), {
      secrets: new SecretsBox({ masterKey: generateMasterKey() })
    });
    const model = {
      id: newEntityId(),
      modelId: 'private/vendor/flash:2',
      provider: 'Private',
      name: 'Flash'
    };
    const { token } = await keys.create({
      tenantId: 'tenant-a',
      userId: 'user-a',
      name: 'test',
      scopes: { models: [model.id] }
    });
    let live = true;
    let revokeBeforeDispatch = false;
    registerGatewayRoutes(server, {
      keys,
      keyAccess: async () => (live ? [model] : []),
      listAuthorizedModels: async () => [],
      modelCall: null,
      nativeCall: async ({ modelIdentifier, responseModelId, request }) => {
        expect(modelIdentifier).toBe(model.id);
        expect(responseModelId).toBe(model.modelId);
        if (revokeBeforeDispatch) live = false;
        await request.validateInput?.();
        return { status: 200, headers: {}, body: new Response('{}').body! };
      }
    });
    const send = () =>
      server.inject({
        method: 'POST',
        url: '/api/llm/v1/models/private/vendor/flash:2:generateContent',
        headers: { 'x-goog-api-key': token },
        payload: { contents: [] }
      });
    expect((await send()).statusCode).toBe(200);
    revokeBeforeDispatch = true;
    expect((await send()).statusCode).toBe(403);
  });

  it('binds copies and dispatches to the live account and exact model grants', async () => {
    const server = Fastify();
    cleanup.push(() => server.close());
    const model = {
      id: newEntityId(),
      modelId: 'private:flash',
      upstreamModelId: 'flash',
      name: 'Flash',
      provider: 'H100'
    };
    const other = {
      ...model,
      id: newEntityId(),
      modelId: 'custom',
      upstreamModelId: 'vendor/other:2'
    };
    let authorized = true;
    const provider = {
      id: newEntityId(),
      providerKey: 'private',
      name: model.provider,
      status: 'active',
      ownerUserId: 'user-a',
      credentialRef: newEntityId()
    };
    const records = [model, other].map((m) => ({
      ...m,
      providerId: provider.id,
      status: 'enabled',
      ownerUserId: provider.ownerUserId
    }));
    const catalog = keyCatalog(
      {
        listModels: async () => records,
        listProviders: async () => [provider],
        getModel: async (_tenant: string, id: string) => records.find((m) => m.id === id) ?? null,
        getProvider: async () => provider
      } as never,
      {
        canUse: async (_actor: unknown, m: { id: string }) => authorized || m.id === other.id
      } as never
    );
    const actor = { tenantId: 'tenant-a', userId: 'user-a' };
    expect(await catalog(actor, true)).toEqual([]);
    const audit: string[] = [];
    const calls: string[] = [];
    const pool = {
      query: async (sql: string, params: string[]) => ({
        rows: sql.includes('AS account_id')
          ? [
              {
                account_id: 'account-' + params[0],
                owner_user_id: params[0],
                authentication_mode: 'account'
              }
            ]
          : [{ id: actor.userId, tenant_id: actor.tenantId, kind: 'organization', name: 'tenant' }]
      })
    } as never;
    const store = new InMemoryGatewayApiKeyStore();
    const keys = new GatewayKeyService(store, {
      secrets: new SecretsBox({ masterKey: generateMasterKey() })
    });
    registerSelfGatewayRoutes(server, {
      pool,
      keys,
      keyCatalog: catalog,
      resolveActor: () => actor,
      auditCopy: async (_pool, _actor, id) => {
        audit.push(id);
      },
      modelCall: null,
      listAuthorizedModels: async () => []
    });
    registerGatewayRoutes(server, {
      keys,
      keyAccess: keyAccess(pool, catalog, null),
      modelCall: async ({ modelIdentifier }) => {
        calls.push(modelIdentifier);
        return { content: 'ok' };
      },
      listAuthorizedModels: async () => []
    });
    const url = '/api/self/v1/gateway/api-keys';
    expect((await server.inject({ url: url + '/models' })).json().data).toMatchObject([
      { id: model.id, modelId: 'private/flash', provider: 'H100' },
      { id: other.id, modelId: 'private/vendor/other:2' }
    ]);
    const create = (modelScope: string[]) =>
      server.inject({
        method: 'POST',
        url,
        payload: { name: 'Laptop', modelScope, expiresAt: null }
      });
    expect((await create([])).statusCode).toBe(400);
    expect((await create([model.id, model.id])).statusCode).toBe(400);
    expect((await create([newEntityId()])).statusCode).toBe(403);
    records[1]!.upstreamModelId = model.upstreamModelId;
    expect((await create([model.id, other.id])).statusCode).toBe(403);
    records[1]!.upstreamModelId = other.upstreamModelId;
    const created = await create([model.id]);
    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    const list = async () => (await server.inject({ url })).json().data;
    expect(await list()).toEqual([created.json()]);
    expect(created.json()).toMatchObject({ modelScope: [model.id], recoverable: true });
    for (const field of ['token', 'tokenHash', 'tokenCiphertext', 'purpose', 'appKind'])
      expect(created.json()).not.toHaveProperty(field);
    const action = (name: string) =>
      server.inject({ method: 'POST', url: url + '/' + name + '?id=' + id });
    const copied = await action('copy');
    expect(copied.statusCode).toBe(200);
    expect(copied.headers['cache-control']).toBe('no-store');
    const token = copied.json().token;
    expect((await action('copy')).json().token).toBe(token);
    expect(audit).toEqual([id, id]);
    const stored = await store.findById(actor.tenantId, id);
    expect(stored?.tokenCiphertext).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(token);
    actor.userId = 'other';
    expect(await list()).toEqual([]);
    for (const op of ['copy', 'rotate', 'delete']) expect((await action(op)).statusCode).toBe(404);
    actor.userId = 'user-a';
    const headers = { authorization: 'Bearer ' + token };
    const models = async () =>
      (await server.inject({ url: '/api/llm/v1/models', headers })).json().data;
    expect(await models()).toMatchObject([{ id: 'private/flash' }]);
    const send = (model: string) =>
      server.inject({
        method: 'POST',
        url: '/api/llm/v1/chat/completions',
        headers,
        payload: { model, messages: [{ role: 'user', content: 'hello' }] }
      });
    for (const invalid of [
      model.id,
      model.modelId,
      'flash',
      'H100/flash',
      'private/vendor/other:2'
    ])
      expect((await send(invalid)).statusCode).toBe(403);
    expect((await send('private/flash')).statusCode).toBe(200);
    provider.status = 'disabled';
    expect(await models()).toEqual([]);
    provider.status = 'active';
    authorized = false;
    expect(await models()).toEqual([]);
    expect((await send('private/flash')).statusCode).toBe(403);
    expect(calls).toEqual([model.id]);
    expect((await action('rotate')).statusCode).toBe(200);
    expect((await action('copy')).json().token).not.toBe(token);
    expect((await send('private/flash')).statusCode).toBe(401);
    expect((await action('delete')).statusCode).toBe(200);
    expect((await action('copy')).statusCode).toBe(403);
    expect((await store.findById(actor.tenantId, id))?.tokenCiphertext).toBeNull();
  });
});
