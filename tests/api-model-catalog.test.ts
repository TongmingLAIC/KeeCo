import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { ProviderHttpError } from '@keeco/model-adapters';
import { ModelAuthorityError } from '@keeco/agent-runtime/portable';
import { SecretsBox } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  type CatalogActor
} from '@keeco/model-gateway';
import {
  registerModelCatalogRoutes,
  type ModelCatalogRouteOptions
} from '../apps/api/src/model-catalog.js';
import { ArkModelConnection } from '@keeco/plugins/volcengine-ark/service';

/**
 * REST-surface tests for the model catalog. buildApp wiring belongs to P00,
 * so these register the routes on a bare Fastify instance with an explicit
 * dev-fixture actor resolver (header-driven; production identity is P01's).
 */

const CANARY = 'sk-live-do-not-leak-1234';

function fixtureActor(header: string | undefined): CatalogActor {
  // Dev fixture only: x-test-user names the acting user; "admin-1" carries
  // the tenant-admin bit. Real actor resolution is injected by P00/P01.
  const userId = header ?? 'admin-1';
  return { tenantId: 't1', userId, admin: userId === 'admin-1' };
}

async function server(
  fakeFetch: { impl: typeof fetch } = { impl: fetch },
  checkModel?: () => Promise<void>,
  batch?: Pick<
    ModelCatalogRouteOptions,
    | 'canEnableProviderModels'
    | 'validateGrantSubject'
    | 'arkConnection'
    | 'sourceAuthor'
    | 'onSpeechModelRemoved'
    | 'connected'
  >
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' })
  );
  const probe = new ProviderProbe({
    store,
    credentials,
    fetchImpl: ((input: string | URL | Request, init?: RequestInit) =>
      fakeFetch.impl(input, init)) as typeof fetch
  });
  const service = new ModelCatalogService(
    store,
    credentials,
    probe,
    new TenantScopeModelAccessPolicy(store)
  );
  registerModelCatalogRoutes(app, {
    service,
    ...(checkModel ? { checkModel } : {}),
    ...batch,
    resolveActor: (request) => fixtureActor(request.headers['x-test-user'] as string | undefined)
  });
  return app;
}

const admin = { 'x-test-user': 'admin-1' };
const userA = { 'x-test-user': 'user-a' };
const userB = { 'x-test-user': 'user-b' };

describe('model provider interfaces', () => {
  const providers = '/api/self/v1/maas/providers';
  const platform = '/api/v1/model-providers';

  it('imports an authorized Ark profile into an owned connection without exposing the Key', async () => {
    const login = Promise.withResolvers<string>();
    let owner = 'trn:fixture';
    const command = vi.fn(async (args: string[]) => {
      if (args[0] === 'auth') return login.promise;
      if (args[1] === 'list')
        return JSON.stringify({
          profiles: [
            {
              name: 'main',
              type: 'platform',
              region: 'cn-beijing',
              project: 'workspace',
              owner_trn: owner
            },
            { name: 'plan', type: 'coding-plan', region: 'cn-beijing', project: '' },
            { name: 'another-region', type: 'platform', region: 'cn-shanghai', project: '' }
          ]
        });
      if (args.join(' ') === 'profile apikey get --profile main --plain') return CANARY + '\n';
      throw new Error('unexpected fixture CLI command');
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ data: [] }));
    const sourceAuthor = vi.fn<NonNullable<ModelCatalogRouteOptions['sourceAuthor']>>(
      async () => undefined
    );
    const app = await server({ impl: fetchImpl }, undefined, {
      arkConnection: new ArkModelConnection(command),
      sourceAuthor
    });
    const authorize = `${providers}/ark/authorize`;
    try {
      const started = await app.inject({
        method: 'POST',
        url: authorize,
        headers: userA,
        payload: { preset: 'volcengine-ark' }
      });
      expect(started.statusCode, started.body).toBe(200);
      expect(started.json().data.status).toBe('authorizing');
      expect(sourceAuthor).not.toHaveBeenCalled();
      const id = started.json().data.id;
      const read = (headers = userA) => app.inject({ url: `${authorize}?id=${id}`, headers });
      const connect = (profile: string, headers = userA) =>
        app.inject({
          method: 'POST',
          url: `${providers}/ark/import`,
          headers,
          payload: { id, profile, providerKey: 'ark-cli-fixture' }
        });
      expect((await read(userB)).statusCode).toBe(404);
      expect((await connect('main')).statusCode).toBe(409);
      login.resolve('{}');
      await vi.waitFor(async () =>
        expect((await read()).json().data).toMatchObject({
          status: 'ready',
          profiles: [{ name: 'main', region: 'cn-beijing', project: 'workspace' }]
        })
      );
      expect((await connect('plan')).statusCode).toBe(409);
      expect((await connect('main', userB)).statusCode).toBe(404);
      const competing = await app.inject({
        method: 'POST',
        url: authorize,
        headers: userB,
        payload: { preset: 'volcengine-ark' }
      });
      expect(competing.statusCode, competing.body).toBe(409);
      expect((await read()).json().data.status).toBe('ready');
      owner = 'trn:another-fixture';
      expect((await connect('main')).statusCode).toBe(404);
      expect(command.mock.calls.some(([args]) => args.includes('apikey'))).toBe(false);
      owner = 'trn:fixture';
      const created = await connect('main');
      expect(created.statusCode, created.body).toBe(201);
      expect(sourceAuthor).toHaveBeenLastCalledWith(
        expect.objectContaining({ url: `${providers}/ark/import` }),
        expect.objectContaining({ userId: 'user-a', managementScope: 'own' })
      );
      expect(created.body).not.toContain(CANARY);
      expect(created.json().data).toMatchObject({
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        credentialStatus: 'ok'
      });
      expect((await connect('main')).statusCode).toBe(404);
      const providerId = created.json().data.id;
      expect(
        (
          await app.inject({
            url: `${providers}/models?id=${providerId}&query=base-models`,
            headers: userA
          })
        ).statusCode
      ).toBe(200);
      expect(fetchImpl).toHaveBeenCalledWith(
        'https://ark.cn-beijing.volces.com/api/v3/models',
        expect.objectContaining({ headers: { authorization: `Bearer ${CANARY}` } })
      );
    } finally {
      login.resolve('{}');
      await app.close();
    }
  });

  async function connect(
    app: FastifyInstance,
    providerKey: string,
    baseUrl: string,
    shared = false
  ): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: shared ? platform : providers,
      headers: shared ? admin : userA,
      payload: { providerKey, name: providerKey, baseUrl, apiKey: CANARY }
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().data.id;
  }

  const usageWindow = {
    adminKey: 'synthetic-management-key',
    from: '2026-12-01T00:00:00.000Z',
    to: '2026-12-03T00:00:00.000Z'
  };

  it('isolates organization usage from saved credentials and authorizes each cursor', async () => {
    const impl = vi.fn<typeof fetch>();
    const app = await server({ impl });
    try {
      const id = await connect(app, 'openai', 'https://api.openai.com/v1');
      const url = `${providers}/usage?id=${id}&query=organization-language`;
      const read = (payload: object = usageWindow, headers = userA) =>
        app.inject({ method: 'POST', url, headers, payload });
      expect((await read(usageWindow, userB)).statusCode).toBe(404);
      expect((await read(usageWindow, admin)).statusCode).toBe(404);
      expect((await read({ ...usageWindow, adminKey: '' })).statusCode).toBe(400);
      expect((await read({ ...usageWindow, baseUrl: 'https://attacker.invalid' })).statusCode).toBe(
        400
      );
      expect((await read({ ...usageWindow, to: '2027-01-02T00:00:00Z' })).statusCode).toBe(400);
      expect(impl).not.toHaveBeenCalled();

      const start = Date.parse(usageWindow.from) / 1000;
      const end = Date.parse(usageWindow.to) / 1000;
      const page = {
        data: [
          {
            start_time: start,
            end_time: start + 86400,
            results: [
              {
                input_tokens: 8,
                input_cached_tokens: 2,
                input_cache_write_tokens: 1,
                output_tokens: 4,
                num_model_requests: 1
              }
            ]
          }
        ],
        has_more: true,
        next_page: 'more +/='
      };
      impl.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(
        Response.json({
          data: [{ start_time: start + 86400, end_time: end, results: [] }],
          has_more: false
        })
      );
      const result = await read();
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers['cache-control']).toContain('no-store');
      expect(result.json().data).toMatchObject({
        scope: 'organization',
        buckets: [
          {
            from: usageWindow.from,
            inputTokens: 8,
            outputTokens: 4,
            cacheReadTokens: 2,
            cacheWriteTokens: 1,
            requests: 1
          },
          { to: usageWindow.to, inputTokens: 0, requests: 0 }
        ]
      });
      expect(JSON.stringify(impl.mock.calls)).not.toContain(CANARY);
      expect(result.body).not.toContain(usageWindow.adminKey);
      expect(impl).toHaveBeenCalledTimes(2);
      for (const [index, [address, init]] of impl.mock.calls.entries()) {
        const target = new URL(String(address));
        expect(target.origin + target.pathname).toBe(
          'https://api.openai.com/v1/organization/usage/completions'
        );
        expect(target.searchParams.get('start_time')).toBe(String(start));
        expect(target.searchParams.get('end_time')).toBe(String(end));
        expect(target.searchParams.get('page')).toBe(index ? page.next_page : null);
        expect(target.href).not.toContain(usageWindow.adminKey);
        expect(init).toMatchObject({
          method: 'GET',
          redirect: 'error',
          headers: { authorization: 'Bearer ' + usageWindow.adminKey }
        });
      }
      impl.mockResolvedValueOnce(new Response(usageWindow.adminKey, { status: 403 }));
      const failure = await read();
      expect(failure.statusCode).toBe(502);
      expect(failure.body).not.toContain(usageWindow.adminKey);
      impl.mockResolvedValueOnce(Response.json({ ...page, next_page: usageWindow.adminKey }));
      expect((await read()).statusCode).toBe(502);
      impl.mockImplementationOnce(async () => {
        await app.inject({
          method: 'POST',
          url: `${providers}/update?id=${id}`,
          headers: userA,
          payload: { status: 'disabled' }
        });
        return Response.json(page);
      });
      expect((await read()).statusCode).toBe(409);
      expect(impl).toHaveBeenCalledTimes(5);
    } finally {
      await app.close();
    }
  });

  it('requires management authority for a platform query and normalizes Claude usage', async () => {
    const impl = vi.fn<typeof fetch>();
    const app = await server({ impl });
    try {
      const id = await connect(app, 'claude', 'https://api.anthropic.com/v1', true);
      const path = `${platform}/usage?id=${id}&query=organization-language&tenantId=t1`;
      const read = (headers = admin, suffix = '') =>
        app.inject({ method: 'POST', url: path + suffix, headers, payload: usageWindow });
      expect((await read(userA)).statusCode).toBe(403);
      expect((await read(userA, '&scope=own')).statusCode).toBe(404);
      expect((await read(admin, '&scope=own')).statusCode).toBe(404);
      expect(impl).not.toHaveBeenCalled();
      impl.mockResolvedValueOnce(
        Response.json({
          data: [
            {
              starting_at: usageWindow.from,
              ending_at: '2026-12-02T00:00:00Z',
              results: [
                {
                  uncached_input_tokens: 10,
                  output_tokens: 4,
                  cache_read_input_tokens: 3,
                  cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 2 }
                }
              ]
            }
          ],
          has_more: false,
          next_page: null
        })
      );
      const result = await read();
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().data.buckets).toMatchObject([
        {
          inputTokens: 16,
          outputTokens: 4,
          cacheReadTokens: 3,
          cacheWriteTokens: 3,
          requests: null
        }
      ]);
      const [address, init] = impl.mock.calls[0]!;
      const target = new URL(String(address));
      expect(target.origin + target.pathname).toBe(
        'https://api.anthropic.com/v1/organizations/usage_report/messages'
      );
      expect(target.searchParams.get('starting_at')).toBe(usageWindow.from);
      expect(target.searchParams.get('ending_at')).toBe(usageWindow.to);
      expect(init?.headers).toEqual({
        'x-api-key': usageWindow.adminKey,
        'anthropic-version': '2026-10-21'
      });
    } finally {
      await app.close();
    }
  });

  it('signs each Ark directory page and discards undisclosed fields', async () => {
    const impl = vi.fn<typeof fetch>();
    const app = await server({ impl });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(usageWindow.from));
    try {
      const id = await connect(app, 'ark', 'https://ark.cn-beijing.volces.com/api/v3');
      const payload = {
        accessKeyId: 'synthetic-access-id',
        secretAccessKey: 'test-administration-secret',
        projectName: 'demo'
      };
      const read = (query = 'inference-endpoints') =>
        app.inject({
          method: 'POST',
          url: `${providers}/models?id=${id}&query=${query}`,
          headers: userA,
          payload
        });
      expect((await read('base-models')).statusCode).toBe(422);
      expect(impl).not.toHaveBeenCalled();
      for (const Id of ['ep-a', 'ep-b'])
        impl.mockResolvedValueOnce(
          Response.json({
            ResponseMetadata: { RequestId: 'supplier-id' },
            Result: {
              TotalCount: 2,
              Items: [
                {
                  Id,
                  Status: 'Running',
                  ProjectName: 'demo',
                  Extra: payload.secretAccessKey,
                  ModelReference: { FoundationModel: { Name: 'sample', ModelVersion: '1' } }
                }
              ]
            }
          })
        );
      const result = await read();
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().data).toMatchObject({
        scope: 'inference-endpoints',
        endpoints: [
          { id: 'ep-a', projectName: 'demo', model: 'sample', version: '1', status: 'Running' },
          { id: 'ep-b' }
        ]
      });
      expect(result.body).not.toContain(payload.secretAccessKey);
      expect(JSON.stringify(impl.mock.calls)).not.toContain(payload.secretAccessKey);
      expect(JSON.stringify(impl.mock.calls)).not.toContain(CANARY);
      expect(impl).toHaveBeenNthCalledWith(
        1,
        'https://ark.cn-beijing.volcengineapi.com/?Action=ListEndpoints&Version=2024-01-01',
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          headers: expect.objectContaining({
            'x-date': '20261201T000000Z',
            authorization:
              'HMAC-SHA256 Credential=synthetic-access-id/20261201/cn-beijing/ark/request, SignedHeaders=host;x-content-sha256;x-date, Signature=d9673dde4808ec39c5cae0afbe50be8caccca3f9aa34a6676b453ceb3937895f'
          })
        })
      );
      expect(JSON.parse(String(impl.mock.calls[1]![1]?.body))).toEqual({
        PageNumber: 2,
        PageSize: 100,
        ProjectName: 'demo'
      });
    } finally {
      clock.mockRestore();
      await app.close();
    }
  });

  it('reports automatic request reconciliation only for eligible SophNet connections', async () => {
    const impl = vi.fn<typeof fetch>();
    const app = await server({ impl });
    try {
      const openApis = 'https://www.sophnet.com/api/open-apis/v1';
      for (const [baseUrl, shared, availability] of [
        [openApis, true, 'automatic'],
        [openApis, false, 'connection-required'],
        ['https://api.sophnet.com/v1', true, 'connection-required']
      ] as const) {
        const id = await connect(
          app,
          shared && baseUrl === openApis ? 'sophnet-shared' : 'sophnet',
          baseUrl,
          shared
        );
        const result = await app.inject({
          url: `${shared ? platform : providers}/interfaces?id=${id}`,
          headers: shared ? admin : userA
        });
        expect(result.json().data.requestUsage).toMatchObject({
          protocol: 'sophnet.request-usage',
          interface: { execution: 'gateway', path: '/usages/detail' },
          availability
        });
      }
      expect(impl).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('describes the gateway operations, formats and organization-only credentials', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = await server({ impl: fetchImpl });
    try {
      const openai = await connect(app, 'openai-fixture', 'https://api.openai.com/v1');
      const result = await app.inject({
        url: `${providers}/interfaces?id=${openai}`,
        headers: userA
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers['cache-control']).toBe('private, no-store');
      expect(result.body).not.toContain(CANARY);
      expect(result.json().data).toMatchObject({
        identity: { match: 'exact', id: 'Model/keeco/openai', endpoint: 'openai' },
        routes: expect.arrayContaining([
          expect.objectContaining({
            protocol: 'openai.chat',
            authentication: { scheme: 'bearer', header: 'authorization' },
            discovery: expect.objectContaining({
              mode: 'list',
              method: 'GET',
              path: '/models',
              pagination: { mode: 'single' }
            }),
            wireOperations: [
              expect.objectContaining({
                method: 'POST',
                path: '/chat/completions',
                responseEncodings: ['json', 'sse']
              })
            ]
          }),
          expect.objectContaining({
            protocol: 'openai.images.edits',
            contracts: { 'model.image.edit': '1.0.0' },
            wireOperations: [
              expect.objectContaining({
                method: 'POST',
                path: '/images/edits',
                requestEncoding: 'multipart'
              })
            ]
          }),
          expect.objectContaining({
            protocol: 'openai.audio.speech',
            contracts: { 'model.audio.synthesize': '1.0.0' },
            wireOperations: [
              expect.objectContaining({ path: '/audio/speech', responseEncodings: ['binary'] })
            ]
          })
        ]),
        usageQueries: [
          {
            id: 'organization-language',
            availability: 'credential-required',
            credential: { id: 'admin-key', kind: 'api-key', purpose: 'administration' },
            interface: {
              path: '/organization/usage/completions',
              scope: 'organization',
              window: { from: 'start_time', encoding: 'unix-seconds' },
              pagination: { request: 'page', response: 'next_page' }
            }
          }
        ]
      });
      const adminUsage = await app.inject({
        url: `${providers}/usage?id=${openai}&query=organization-language`,
        headers: userA
      });
      expect(adminUsage.statusCode).toBe(422);
      expect(
        (await app.inject({ url: `${providers}/interfaces?id=${openai}`, headers: userB }))
          .statusCode
      ).toBe(404);

      const zhipu = await connect(
        app,
        'zhipu-fixture',
        'https://open.bigmodel.cn/api/anthropic/v1'
      );
      const zhipuResult = await app.inject({
        url: `${providers}/interfaces?id=${zhipu}`,
        headers: userA
      });
      expect(zhipuResult.json().data.routes[0]).toMatchObject({
        baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1',
        authentication: { scheme: 'api-key', header: 'x-api-key' },
        wireOperations: [
          expect.objectContaining({ path: '/messages' }),
          expect.objectContaining({ path: '/messages/count_tokens', billable: false })
        ],
        discovery: {
          endpoint: 'coding-catalog',
          baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
          authentication: { scheme: 'bearer', header: 'authorization' }
        }
      });

      const gemini = await connect(
        app,
        'gemini-fixture',
        'https://generativelanguage.googleapis.com/v1beta'
      );
      const geminiResult = await app.inject({
        url: `${providers}/interfaces?id=${gemini}`,
        headers: userA
      });
      expect(
        geminiResult
          .json()
          .data.routes.find(
            ({ protocol }: { protocol: string }) => protocol === 'gemini.generate_content'
          )
      ).toMatchObject({
        authentication: { scheme: 'api-key', header: 'x-goog-api-key' },
        wireOperations: [
          expect.objectContaining({
            path: '/models/{model}:generateContent',
            responseEncodings: ['json']
          }),
          expect.objectContaining({
            path: '/models/{model}:streamGenerateContent',
            query: { alt: 'sse' },
            responseEncodings: ['sse']
          })
        ],
        discovery: {
          pagination: { mode: 'cursor', request: 'pageToken', response: 'nextPageToken' }
        }
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('lists Ark foundation models on the standard connection and describes its separate management API', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({
        data: [
          {
            id: 'seedance-fixture',
            domain: 'VideoGeneration',
            modalities: { input_modalities: ['image', 'text'], output_modalities: ['video'] },
            status: 'Published'
          },
          {
            id: 'doubao-fixture',
            domain: 'VLM',
            token_limits: { context_window: 100000, max_output_token_length: 10000 }
          }
        ]
      })
    );
    const app = await server({ impl: fetchImpl });
    const host = 'https://ark.cn-beijing.volces.com';
    try {
      const standard = await connect(app, 'ark-standard', `${host}/api/v3`);
      const coding = await connect(app, 'ark-coding', `${host}/api/coding/v3`);
      const interfaces = (id: string) =>
        app.inject({ url: `${providers}/interfaces?id=${id}`, headers: userA });
      expect((await interfaces(standard)).json().data).toMatchObject({
        identity: { endpoint: 'standard', credentials: [{ id: 'ark-key' }] },
        routes: expect.arrayContaining([
          expect.objectContaining({
            protocol: 'ark.video',
            execution: 'task',
            wireOperations: [
              expect.objectContaining({ method: 'POST', path: '/contents/generations/tasks' }),
              expect.objectContaining({
                method: 'GET',
                path: '/contents/generations/tasks/{taskId}'
              })
            ]
          })
        ]),
        modelQueries: [
          {
            id: 'base-models',
            availability: 'configured',
            interface: { method: 'GET', path: '/models', scope: 'foundation-models' }
          },
          {
            id: 'inference-endpoints',
            availability: 'credential-required',
            credential: { kind: 'access-key-pair', purpose: 'administration' },
            interface: {
              method: 'POST',
              query: { Action: 'ListEndpoints', Version: '2024-01-01' },
              authentication: {
                scheme: 'volcengine-hmac-sha256',
                region: 'cn-beijing',
                service: 'ark'
              }
            }
          }
        ]
      });
      expect((await interfaces(coding)).json().data).toMatchObject({
        identity: { endpoint: 'coding', credentials: [{ id: 'coding-key' }] },
        routes: [expect.objectContaining({ protocol: 'openai.chat' })],
        modelQueries: [
          expect.objectContaining({ id: 'base-models', availability: 'connection-required' }),
          expect.objectContaining({ availability: 'credential-required' })
        ]
      });
      const models = (id: string, query: string) =>
        app.inject({ url: `${providers}/models?id=${id}&query=${query}`, headers: userA });
      expect((await models(standard, 'inference-endpoints')).statusCode).toBe(422);
      expect((await models(coding, 'base-models')).statusCode).toBe(409);
      const result = await models(standard, 'base-models');
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().data).toEqual({
        source: 'provider',
        providerId: standard,
        queryId: 'base-models',
        scope: 'foundation-models',
        models: [
          {
            id: 'seedance-fixture',
            domain: 'VideoGeneration',
            inputModalities: ['image', 'text'],
            outputModalities: ['video'],
            lifecycleStatus: 'Published'
          },
          { id: 'doubao-fixture', domain: 'VLM', contextWindow: 100000, maxOutputTokens: 10000 }
        ]
      });
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        `${host}/api/v3/models`,
        expect.objectContaining({
          method: 'GET',
          redirect: 'error',
          headers: { authorization: `Bearer ${CANARY}` }
        })
      );
      const chat = await app.inject({
        method: 'POST',
        url: `${providers}/discover-models`,
        headers: userA,
        payload: { providerId: standard, protocol: 'openai.chat' }
      });
      expect(chat.statusCode, chat.body).toBe(200);
      expect(chat.json().data).toMatchObject([
        { id: 'doubao-fixture', contextLength: 100000, maxOutputTokens: 10000 }
      ]);
    } finally {
      await app.close();
    }
  });

  it('refuses Ark-only protocols on connections other than their registered endpoint', async () => {
    const app = await server();
    const host = 'https://ark.cn-beijing.volces.com';
    const post = (url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers: userA, payload });
    try {
      const standard = await connect(app, 'ark-standard', `${host}/api/v3`);
      const coding = await connect(app, 'ark-coding', `${host}/api/coding/v3`);
      const model = (providerId: string, modelId: string) =>
        post('/api/self/v1/maas/models', {
          providerId,
          modelId,
          name: modelId,
          upstreamModelId: 'seedance-fixture',
          protocol: 'ark.video'
        });
      const refused = await model(coding, 'coding-video');
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json().error.code).toBe('modelhub_protocol_unsupported');
      const created = await model(standard, 'standard-video');
      expect(created.statusCode, created.body).toBe(201);
      const route = await post(`/api/v1/models/routes?scope=own&id=${created.json().data.id}`, {
        providerId: coding,
        upstreamModelId: 'seedance-fixture',
        protocol: 'ark.video'
      });
      expect(route.statusCode, route.body).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('queries OpenRouter key credits exactly and rejects stale connection results', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(
        async () =>
          new Response(
            '{"data":{"usage":0.01234567890123456789,"usage_daily":0,"usage_weekly":1e-9,"label":"private-key-label"}}'
          )
      );
    const app = await server({ impl: fetchImpl });
    try {
      const id = await connect(
        app,
        'openrouter-real-endpoint',
        'https://OPENROUTER.AI:443/api/v1/'
      );
      const custom = await connect(
        app,
        'openrouter',
        'https://openrouter.ai.example.invalid/api/v1'
      );
      const usage = (providerId = id, headers = userA) =>
        app.inject({ url: `${providers}/usage?id=${providerId}&query=current-key`, headers });
      expect((await usage(custom)).statusCode).toBe(422);
      expect((await usage(id, userB)).statusCode).toBe(404);
      const result = await usage();
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers['cache-control']).toBe('private, no-store');
      expect(result.json().data).toEqual({
        providerId: id,
        queryId: 'current-key',
        source: 'provider',
        scope: 'api-key',
        unit: 'credit',
        total: '0.01234567890123456789',
        daily: '0',
        weekly: '1e-9',
        monthly: null
      });
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        'https://openrouter.ai/api/v1/key',
        expect.objectContaining({
          method: 'GET',
          redirect: 'error',
          headers: { authorization: `Bearer ${CANARY}` }
        })
      );

      const started = Promise.withResolvers<void>();
      const upstream = Promise.withResolvers<Response>();
      fetchImpl.mockImplementationOnce(() => {
        started.resolve();
        return upstream.promise;
      });
      const pending = usage();
      await started.promise;
      const rotated = await app.inject({
        method: 'POST',
        url: `${providers}/update?id=${id}`,
        headers: userA,
        payload: { apiKey: 'rotated-fixture' }
      });
      upstream.resolve(Response.json({ data: { usage: 1 } }));
      expect(rotated.statusCode, rotated.body).toBe(200);
      expect((await pending).statusCode).toBe(409);
      fetchImpl.mockResolvedValueOnce(Response.json({ data: {} }));
      expect((await usage()).statusCode).toBe(502);
      expect(fetchImpl).toHaveBeenLastCalledWith(
        'https://openrouter.ai/api/v1/key',
        expect.objectContaining({ headers: { authorization: 'Bearer rotated-fixture' } })
      );
    } finally {
      await app.close();
    }
  });
});

describe('model catalog API', () => {
  it('persists a personal provider alias separately from its name and clears it at the default', async () => {
    const app = await server();
    const url = '/api/self/v1/maas/providers';
    try {
      const created = await app.inject({
        method: 'POST',
        url,
        headers: userA,
        payload: {
          providerKey: 'alias-test',
          name: 'Provider',
          baseUrl: 'https://example.invalid/v1'
        }
      });
      expect(created.statusCode).toBe(201);
      const { id } = created.json().data;
      const update = (payload: object, headers = userA) =>
        app.inject({ method: 'POST', url: `${url}/update?id=${id}`, headers, payload });

      expect((await update({ alias: 'Personal' }, userB)).statusCode).toBe(404);
      expect((await update({ alias: '  Main account  ' })).json().data).toMatchObject({
        id,
        name: 'Provider',
        alias: 'Main account'
      });
      expect((await update({ rpmLimit: 10 })).json().data.alias).toBe('Main account');
      const listed = await app.inject({ url, headers: userA });
      expect(listed.json().data).toEqual([expect.objectContaining({ id, alias: 'Main account' })]);
      expect((await update({ alias: 'Provider' })).json().data).not.toHaveProperty('alias');
    } finally {
      await app.close();
    }
  });

  it('returns only safe diagnostic fields when readiness fails and allows a fresh check', async () => {
    let first = true;
    const app = await server(undefined, async () => {
      if (first) {
        first = false;
        throw new ProviderHttpError('provider_http_error', 429, CANARY);
      }
    });
    try {
      const check = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/models/check',
          headers: userA,
          payload: { modelId: 'requested-model' }
        });
      const refused = await check();
      expect(refused.json()).toMatchObject({
        status: 'unavailable',
        failure: { code: 'provider_http_error', status: 429 }
      });
      expect(refused.body).not.toContain(CANARY);
      expect((await check()).json()).toMatchObject({ status: 'available' });
    } finally {
      await app.close();
    }
  });
  it('filters and sorts the catalog before paging the matching models', async () => {
    const app = await server();
    try {
      const provider = await app.inject({
        method: 'POST',
        url: '/api/v1/model-providers',
        headers: admin,
        payload: {
          providerKey: 'group',
          name: 'Test provider',
          baseUrl: 'https://example.invalid/v1'
        }
      });
      expect(provider.statusCode).toBe(201);
      for (const [modelId, modelSource] of [
        ['alpha-3', 'open'],
        ['alpha-1', 'open'],
        ['alpha-2', 'closed'],
        ['beta', 'open']
      ]) {
        const created = await app.inject({
          method: 'POST',
          url: '/api/v1/models',
          headers: admin,
          payload: {
            providerId: provider.json().data.id,
            name: modelId,
            modelId,
            upstreamModelId: modelId,
            modelSource
          }
        });
        expect(created.statusCode).toBe(201);
      }
      const list = await app.inject({
        url: '/api/v1/models?search=alpha&modelSource=open&sort=modelId&order=asc&page=2&pageSize=1',
        headers: admin
      });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toMatchObject({
        data: [{ modelId: 'alpha-3' }],
        pagination: { current: 2, pageSize: 1, total: 2 }
      });
    } finally {
      await app.close();
    }
  });

  it.each(['platform', 'own'])(
    'returns stored pricing to management, user and documentation views (%s)',
    async (scope) => {
      const app = await server();
      try {
        const headers = scope === 'own' ? userA : admin;
        const provider = await app.inject({
          method: 'POST',
          url: `/api/v1/model-providers?scope=${scope}`,
          headers,
          payload: {
            providerKey: 'pricing',
            name: 'Pricing',
            baseUrl: 'https://example.invalid/v1'
          }
        });
        expect(provider.statusCode).toBe(201);
        const pricing = {
          currency: 'USD',
          inputPer1k: '0.002',
          outputPer1k: '0.006',
          implicitCacheHitPer1k: '0',
          explicitCacheReadPer1k: '0.0002',
          cacheCreationPer1k: '0.0025',
          timeOfDayPricing: {
            version: 1,
            timeZone: 'Asia/Shanghai',
            bands: [{ start: '00:00', end: '08:00', prices: { inputPer1k: '0.001' } }]
          }
        };
        const created = await app.inject({
          method: 'POST',
          url: `/api/v1/models?scope=${scope}`,
          headers,
          payload: {
            providerId: provider.json().data.id,
            modelId: 'priced-model',
            upstreamModelId: 'priced-model',
            name: 'Priced model',
            pricing
          }
        });
        expect(created.statusCode).toBe(201);
        const id = created.json().data.id;
        if (scope === 'platform') {
          const grant = await app.inject({
            method: 'POST',
            url: '/api/v1/model-grants',
            headers: admin,
            payload: { modelCatalogId: id, scope: 'tenant', subjectId: 't1' }
          });
          expect(grant.statusCode).toBe(201);
        }
        const expected = {
          id,
          pricing,
          priceCurrency: 'USD',
          inputPriceCurrency: 'USD',
          inputPricePer1k: 0.002,
          inputPriceCentsPer1k: 0.2,
          outputPricePer1k: 0.006,
          outputPriceCentsPer1k: 0.6,
          implicitCacheHitPricePer1k: 0,
          explicitCacheReadPricePer1k: 0.0002,
          cacheCreationPricePer1k: 0.0025
        };
        for (const url of [
          `/api/v1/models?scope=${scope}`,
          '/api/self/v1/models',
          '/api/v1/models/available'
        ]) {
          const result = await app.inject({
            url,
            headers: url.includes('?scope=') ? headers : userA
          });
          expect(result.statusCode).toBe(200);
          expect(result.json().data).toEqual([expect.objectContaining(expected)]);
        }
        const detail = await app.inject({
          url: `/api/self/v1/models/detail?modelId=${id}`,
          headers: userA
        });
        expect(detail.statusCode).toBe(200);
        expect(detail.json().data).toMatchObject(expected);
        const cleared = await app.inject({
          method: 'POST',
          url: `/api/v1/models/update?id=${id}&scope=${scope}`,
          headers,
          payload: { pricing: null }
        });
        expect(cleared.statusCode).toBe(200);
        expect(cleared.json().data.pricing).toBeNull();
        expect(cleared.json().data).not.toHaveProperty('inputPricePer1k');
      } finally {
        await app.close();
      }
    }
  );

  it('tests the actual personal model without admin access and protects other owners', async () => {
    const requests: { url: string; body: unknown }[] = [];
    const app = await server({
      impl: (async (url, init) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: 200 });
      }) as typeof fetch
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers',
        headers: userA,
        payload: {
          providerKey: 'setup-1',
          name: 'Personal',
          baseUrl: 'https://example.invalid/v1',
          apiKey: CANARY
        }
      });
      const providerId = created.json().data.id;
      const payload = {
        providerId,
        protocol: 'anthropic.messages',
        upstreamModelId: 'actual-model'
      };
      const result = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers/test-connection?scope=platform',
        headers: userA,
        payload
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().data.status).toBe('passed');
      expect(requests).toEqual([
        {
          url: 'https://example.invalid/v1/messages',
          body: {
            model: 'actual-model',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }]
          }
        }
      ]);
      expect(result.body).not.toContain(CANARY);
      const denied = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers/test-connection',
        headers: userB,
        payload
      });
      expect([403, 404]).toContain(denied.statusCode);
      expect(requests).toHaveLength(1);
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers/test-connection',
        headers: userA,
        payload: { ...payload, upstreamModelId: ' ' }
      });
      expect(invalid.statusCode).toBe(400);
      expect(requests).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('reports rejected credentials without leaking upstream content', async () => {
    const app = await server({
      impl: (async () => new Response(CANARY, { status: 401 })) as typeof fetch
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers',
        headers: userA,
        payload: {
          providerKey: 'setup-1',
          name: 'Personal',
          baseUrl: 'https://example.invalid/v1',
          apiKey: CANARY
        }
      });
      const result = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers/test-connection',
        headers: userA,
        payload: {
          providerId: created.json().data.id,
          protocol: 'openai.chat',
          upstreamModelId: 'actual-model'
        }
      });
      expect(result.json().data).toMatchObject({
        status: 'failed',
        failureKind: 'auth_rejected',
        statusCode: 401
      });
      expect(result.body).not.toContain(CANARY);
    } finally {
      await app.close();
    }
  });

  it('keeps personal ownership when the same person also manages shared models', async () => {
    const app = await server();
    try {
      const personal = await app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/providers',
        headers: admin,
        payload: {
          providerKey: 'personal-admin',
          name: 'Personal',
          baseUrl: 'https://example.invalid/v1'
        }
      });
      expect(personal.statusCode).toBe(201);
      const provider = personal.json().data;
      expect(provider.ownerUserId).toBe('admin-1');
      const ownList = await app.inject({
        url: '/api/v1/model-providers?scope=own',
        headers: admin
      });
      expect(ownList.statusCode).toBe(200);
      expect(ownList.json().data.map((row: { id: string }) => row.id)).toEqual([provider.id]);
      const shared = await app.inject({ url: '/api/v1/model-providers', headers: admin });
      expect(shared.json().data).toEqual([]);
      const model = await app.inject({
        method: 'POST',
        url: '/api/v1/models?scope=own',
        headers: admin,
        payload: {
          providerId: provider.id,
          modelId: 'personal-admin',
          upstreamModelId: 'upstream',
          name: 'Personal'
        }
      });
      expect(model.statusCode).toBe(201);
      expect(model.json().data.ownerUserId).toBe('admin-1');
      const modelId = model.json().data.id;
      const routes = await app.inject({
        url: `/api/v1/models/routes?scope=own&id=${modelId}`,
        headers: admin
      });
      expect(routes.json().data).toMatchObject([
        { providerId: provider.id, routeKind: 'catalog_default' }
      ]);
      const renamed = await app.inject({
        method: 'POST',
        url: `/api/self/v1/maas/models/update?id=${modelId}`,
        headers: admin,
        payload: { name: 'Renamed' }
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().data.ownerUserId).toBe('admin-1');
      // The legacy path fixes its mapping even if a caller supplies a conflicting scope.
      const legacy = await app.inject({
        url: '/api/self/v1/maas/models?scope=platform',
        headers: admin
      });
      expect(legacy.json().data).toMatchObject([{ id: modelId, name: 'Renamed' }]);
      const removed = await app.inject({
        method: 'POST',
        url: `/api/v1/models/delete?scope=own&id=${modelId}`,
        headers: admin
      });
      expect(removed.statusCode).toBe(200);
      const removeProvider = await app.inject({
        method: 'POST',
        url: `/api/self/v1/maas/providers/delete?id=${provider.id}`,
        headers: admin
      });
      expect(removeProvider.statusCode).toBe(200);
      expect(
        (await app.inject({ url: '/api/self/v1/maas/providers', headers: admin })).json().data
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('authorizes an explicit target and rejects foreign provider rebinding before mutation', async () => {
    const app = await server();
    try {
      const providers: string[] = [];
      for (const headers of [userA, userB]) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/model-providers?scope=own',
          headers,
          payload: { providerKey: 'mine', name: 'Mine', baseUrl: 'https://example.invalid/v1' }
        });
        expect(response.statusCode).toBe(201);
        providers.push(response.json().data.id);
      }
      const forbiddenShared = await app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=platform',
        headers: userA,
        payload: { providerKey: 'shared', name: 'Shared', baseUrl: 'https://example.invalid/v1' }
      });
      expect(forbiddenShared.statusCode).toBe(403);
      const invalid = await app.inject({
        url: '/api/v1/model-providers?scope=everyone',
        headers: admin
      });
      expect(invalid.statusCode).toBe(400);
      const model = await app.inject({
        method: 'POST',
        url: '/api/v1/models?scope=own',
        headers: userA,
        payload: {
          providerId: providers[0],
          modelId: 'mine',
          upstreamModelId: 'before',
          name: 'Mine'
        }
      });
      expect(model.statusCode).toBe(201);
      const modelId = model.json().data.id;
      const hijack = await app.inject({
        method: 'POST',
        url: `/api/v1/models/update?scope=own&id=${modelId}`,
        headers: userA,
        payload: { providerId: providers[1], upstreamModelId: 'stolen', name: 'Changed' }
      });
      expect(hijack.statusCode).toBe(404);
      const readBack = await app.inject({ url: '/api/v1/models?scope=own', headers: userA });
      expect(readBack.json().data).toMatchObject([
        { id: modelId, providerId: providers[0], upstreamModelId: 'before', name: 'Mine' }
      ]);
      const routes = await app.inject({
        url: `/api/v1/models/routes?scope=own&id=${modelId}`,
        headers: userA
      });
      expect(routes.json().data).toMatchObject([
        { providerId: providers[0], upstreamModelId: 'before' }
      ]);
      // Shared-model management does not authorize using somebody else's private credential.
      const stolen = await app.inject({
        method: 'POST',
        url: '/api/v1/models',
        headers: admin,
        payload: {
          providerId: providers[1],
          modelId: 'stolen',
          upstreamModelId: 'upstream',
          name: 'Stolen'
        }
      });
      expect(stolen.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('creates providers with write-only keys and masked views', async () => {
    const app = await server();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers',
      headers: admin,
      payload: {
        providerKey: 'openai-main',
        name: 'OpenAI',
        baseUrl: 'https://provider.example.com/v1',
        apiKey: CANARY
      }
    });
    expect(created.statusCode).toBe(201);
    const provider = (created.json() as { data: Record<string, unknown> }).data;
    expect(provider['hasCredential']).toBe(true);
    expect(provider['credentialStatus']).toBe('ok');
    expect(provider['apiKeyPreview']).toBe('sk***34');
    expect(JSON.stringify(provider)).not.toContain(CANARY);
    expect(provider['credentialRef']).toBeUndefined();

    const update = await app.inject({
      method: 'POST',
      url: `/api/v1/model-providers/update?id=${provider['id']}`,
      headers: admin,
      payload: { name: 'Renamed' }
    });
    expect(update.statusCode).toBe(200);
    expect((update.json() as { data: { apiKeyPreview: string } }).data.apiKeyPreview).toBe(
      'sk***34'
    );
    await app.close();
  });

  it('reads, saves and re-reads a model grant, and refuses a caller without grant authority', async () => {
    const app = await server();
    const provider = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers',
      headers: admin,
      payload: {
        providerKey: 'grant-provider',
        name: 'Grant provider',
        baseUrl: 'https://example.invalid/v1'
      }
    });
    expect(provider.statusCode).toBe(201);
    const model = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: admin,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'grant-model',
        upstreamModelId: 'grant-model',
        name: '推理模型'
      }
    });
    expect(model.statusCode).toBe(201);
    const modelCatalogId = model.json().data.id;
    const deniedList = await app.inject({ url: '/api/v1/model-grants', headers: userA });
    expect(deniedList.statusCode).toBe(403);
    expect(deniedList.json().error.code).toBe('modelhub_unauthorized');
    const deniedCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/model-grants',
      headers: userA,
      payload: { modelCatalogId, scope: 'user', subjectId: 'member' }
    });
    expect(deniedCreate.statusCode).toBe(403);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/model-grants',
      headers: admin,
      payload: { modelCatalogId, scope: 'user', subjectId: 'member' }
    });
    expect(created.statusCode).toBe(201);
    const reread = await app.inject({ url: '/api/v1/model-grants', headers: admin });
    expect(reread.statusCode).toBe(200);
    expect(reread.json().data).toEqual([
      expect.objectContaining({
        id: created.json().data.id,
        modelCatalogId,
        scope: 'user',
        subjectId: 'member',
        status: 'active'
      })
    ]);
    await app.close();
  });

  it('rejects non-admin access to the admin surface and validates bodies', async () => {
    const app = await server();
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/v1/model-providers',
      headers: userA
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({
      error: { code: 'modelhub_unauthorized' }
    });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers',
      headers: admin,
      payload: { providerKey: '', name: 'x', baseUrl: 'not-a-url' }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({
      error: { code: 'modelhub_invalid_request', requestId: expect.any(String) }
    });
    await app.close();
  });

  it('lists models with the legacy pagination envelope', async () => {
    const app = await server();
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/model-providers',
          headers: admin,
          payload: {
            providerKey: 'openai-main',
            name: 'OpenAI',
            baseUrl: 'https://provider.example.com/v1',
            apiKey: 'sk-admin'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    for (const modelId of ['m-one', 'm-two', 'm-three']) {
      await app.inject({
        method: 'POST',
        url: '/api/v1/models',
        headers: admin,
        payload: {
          providerId: provider.id,
          modelId,
          upstreamModelId: `${modelId}-up`,
          name: modelId
        }
      });
    }
    const plain = await app.inject({ method: 'GET', url: '/api/v1/models', headers: admin });
    expect(plain.json()).not.toHaveProperty('pagination');
    expect((plain.json() as { data: unknown[] }).data).toHaveLength(3);

    const paged = await app.inject({
      method: 'GET',
      url: '/api/v1/models?current=2&pageSize=2',
      headers: admin
    });
    const body = paged.json() as {
      data: unknown[];
      pagination: { current: number; pageSize: number; total: number };
    };
    expect(body.data).toHaveLength(1);
    expect(body.pagination).toEqual({ current: 2, pageSize: 2, total: 3 });

    const firstModelId = (plain.json() as { data: { id: string }[] }).data[0]!.id;
    const routes = await app.inject({
      method: 'GET',
      url: `/api/v1/models/routes?id=${firstModelId}`,
      headers: admin
    });
    expect(routes.statusCode).toBe(200);
    const routeList = (routes.json() as { data: { routeKind: string }[] }).data;
    expect(routeList.map((r) => r.routeKind)).toEqual(['catalog_default']);
    await app.close();
  });

  it('serves self views: execution includes platform, authoring is own only', async () => {
    const app = await server();
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/model-providers',
          headers: admin,
          payload: {
            providerKey: 'openai-main',
            name: 'OpenAI',
            baseUrl: 'https://provider.example.com/v1',
            apiKey: 'sk-admin'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: admin,
      payload: {
        providerId: provider.id,
        modelId: 'gpt-pro',
        upstreamModelId: 'gpt-pro-up',
        name: 'GPT Pro'
      }
    });
    const own = await app.inject({
      method: 'POST',
      url: '/api/self/v1/maas/providers',
      headers: userA,
      payload: {
        providerKey: 'mine',
        name: 'Mine',
        baseUrl: 'https://mine.example.com/v1',
        apiKey: 'sk-mine-0011'
      }
    });
    expect(own.statusCode).toBe(201);
    const ownProvider = (own.json() as { data: { id: string; ownerUserId: string } }).data;
    expect(ownProvider.ownerUserId).toBe('user-a');
    const privateModel = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/models',
          headers: userA,
          payload: {
            providerId: ownProvider.id,
            modelId: 'private-a',
            upstreamModelId: 'private-a-up',
            name: 'Private A'
          }
        })
      ).json() as { data: { id: string } }
    ).data;

    const execution = await app.inject({
      method: 'GET',
      url: '/api/self/v1/models?view=execution',
      headers: userA
    });
    const execIds = (execution.json() as { data: { modelId: string }[] }).data
      .map((m) => m.modelId)
      .sort();
    expect(execIds).toEqual(['gpt-pro', 'private-a']);

    const authoring = await app.inject({
      method: 'GET',
      url: '/api/self/v1/models?view=authoring',
      headers: userA
    });
    expect(
      (authoring.json() as { data: { modelId: string }[] }).data.map((m) => m.modelId)
    ).toEqual(['private-a']);

    const bExecution = await app.inject({
      method: 'GET',
      url: '/api/self/v1/models?view=execution',
      headers: userB
    });
    expect(
      (bExecution.json() as { data: { modelId: string }[] }).data.map((m) => m.modelId)
    ).toEqual(['gpt-pro']);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/self/v1/models/detail?modelId=${privateModel.id}`,
      headers: userB
    });
    expect(detail.statusCode).toBe(404);
    await app.close();
  });

  it('drops models that lose their execution routes when a personal service is deleted', async () => {
    const app = await server();
    const post = (url: string, payload?: object) =>
      app.inject({ method: 'POST', url, headers: userA, ...(payload ? { payload } : {}) });
    const create = async (url: string, payload: object) => {
      const response = await post(url, payload);
      expect(response.statusCode).toBe(201);
      return response.json<{ data: { id: string } }>().data.id;
    };
    const listExecution = async (query = '') => {
      const response = await app.inject({
        url: `/api/self/v1/models?view=execution${query}`,
        headers: userA
      });
      expect(response.statusCode).toBe(200);
      return response.json<{ data: { id: string; nativeProtocols: string[] }[] }>().data;
    };
    try {
      const providersUrl = '/api/self/v1/maas/providers';
      const modelsUrl = '/api/self/v1/maas/models';
      const defaultUrl = '/api/self/v1/models/default';
      const removed = await create(providersUrl, {
        providerKey: 'removed',
        name: 'Removed service',
        baseUrl: 'https://removed.example.test/v1',
        apiKey: 'fixture'
      });
      const live = await create(providersUrl, {
        providerKey: 'live',
        name: 'Live service',
        baseUrl: 'https://live.example.test/v1',
        apiKey: 'fixture'
      });
      const register = (providerId: string, modelId: string) =>
        create(modelsUrl, { providerId, modelId, name: modelId, upstreamModelId: 'chat-model' });
      const orphaned = await register(removed, 'orphaned');
      const rerouted = await register(removed, 'rerouted');
      const independent = await register(live, 'independent');
      await create(`/api/v1/models/routes?scope=own&id=${rerouted}`, {
        providerId: live,
        upstreamModelId: 'chat-model',
        protocol: 'anthropic.messages'
      });
      expect((await post(defaultUrl, { defaultModelId: orphaned })).json()).toMatchObject({
        available: true
      });
      expect((await listExecution()).map(({ id }) => id)).toEqual([
        orphaned,
        rerouted,
        independent
      ]);

      expect((await post(`${providersUrl}/delete?id=${removed}`)).statusCode).toBe(200);

      const survivors = [
        expect.objectContaining({ id: rerouted, nativeProtocols: ['anthropic.messages'] }),
        expect.objectContaining({ id: independent, nativeProtocols: ['openai.chat'] })
      ];
      expect(await listExecution()).toEqual(survivors);
      expect(await listExecution('&operation=all')).toEqual(survivors);
      expect((await app.inject({ url: defaultUrl, headers: userA })).json()).toMatchObject({
        defaultModelId: orphaned,
        available: false
      });
    } finally {
      await app.close();
    }
  });

  it('owns the maas model lifecycle: create, list own, update and delete by query id', async () => {
    const app = await server();
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/providers',
          headers: userA,
          payload: {
            providerKey: 'mine',
            name: 'Mine',
            baseUrl: 'https://mine.example.com/v1',
            apiKey: 'sk-mine-0011'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    const model = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/models',
          headers: userA,
          payload: {
            providerId: provider.id,
            modelId: 'private-a',
            upstreamModelId: 'private-a-up',
            name: 'Private A'
          }
        })
      ).json() as { data: { id: string; ownerUserId: string } }
    ).data;
    expect(model.ownerUserId).toBe('user-a');

    const mine = await app.inject({
      method: 'GET',
      url: '/api/self/v1/maas/models',
      headers: userA
    });
    expect((mine.json() as { data: { id: string }[] }).data.map((m) => m.id)).toEqual([model.id]);
    const theirs = await app.inject({
      method: 'GET',
      url: '/api/self/v1/maas/models',
      headers: userB
    });
    expect((theirs.json() as { data: unknown[] }).data).toHaveLength(0);

    const renamed = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/models/update?id=${model.id}`,
      headers: userA,
      payload: { name: 'Private A v2' }
    });
    expect(renamed.statusCode).toBe(200);
    expect((renamed.json() as { data: { name: string } }).data.name).toBe('Private A v2');

    // Another user cannot touch A's row even with the id in hand.
    const hijack = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/models/delete?id=${model.id}`,
      headers: userB
    });
    expect(hijack.statusCode).toBe(404);

    const removed = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/models/delete?id=${model.id}`,
      headers: userA
    });
    expect(removed.statusCode).toBe(200);
    expect((removed.json() as { data: { status: string } }).data.status).toBe('deleted');
    await app.close();
  });

  // Saved narration voices are keyed by catalog model id. Only a deleted speech
  // model reports to the hook: a chat model has no voices to forget.
  it('reports a deleted Volcengine speech model to the voice hook as well', async () => {
    const forgotten: string[] = [];
    const app = await server({ impl: async () => Response.json({ data: [] }) }, undefined, {
      onSpeechModelRemoved: async (_request, modelId) => {
        forgotten.push(modelId);
      }
    });
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/providers',
          headers: userA,
          payload: {
            providerKey: 'volc',
            name: 'Volcengine',
            baseUrl: 'https://openspeech.bytedance.com/api/v3',
            apiKey: 'volc-key'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    const speech = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/models',
          headers: userA,
          payload: {
            providerId: provider.id,
            modelId: 'volc:seed-tts-2.0',
            upstreamModelId: 'seed-tts-2.0',
            name: 'seed-tts-2.0',
            protocol: 'volcengine.tts.http'
          }
        })
      ).json() as { data: { id: string } }
    ).data;

    const removed = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/models/delete?id=${speech.id}`,
      headers: userA
    });
    expect(removed.statusCode).toBe(200);
    expect(forgotten).toEqual([speech.id]);
    await app.close();
  });

  it('reports a deleted speech model, and only a speech model, to the voice hook', async () => {
    const forgotten: string[] = [];
    const app = await server({ impl: async () => Response.json({ data: [] }) }, undefined, {
      onSpeechModelRemoved: async (_request, modelId) => {
        forgotten.push(modelId);
      }
    });
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/providers',
          headers: userA,
          payload: {
            providerKey: 'mine',
            name: 'Mine',
            baseUrl: 'https://mine.example.com/v1',
            apiKey: 'sk-mine-0011'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    const create = (modelId: string, protocol: string) =>
      app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/models',
        headers: userA,
        payload: {
          providerId: provider.id,
          modelId,
          upstreamModelId: modelId,
          name: modelId,
          protocol
        }
      });
    const speech = (
      (await create('voice-a', 'openai.audio.speech')).json() as { data: { id: string } }
    ).data;
    const chat = ((await create('chat-a', 'openai.chat')).json() as { data: { id: string } }).data;

    const removedChat = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/models/delete?id=${chat.id}`,
      headers: userA
    });
    expect(removedChat.statusCode).toBe(200);
    expect(forgotten).toEqual([]);

    const removedSpeech = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/models/delete?id=${speech.id}`,
      headers: userA
    });
    expect(removedSpeech.statusCode).toBe(200);
    expect(forgotten).toEqual([speech.id]);
    await app.close();
  });

  it('reports every speech model of a deleted connection to the voice hook', async () => {
    const forgotten: string[] = [];
    const app = await server({ impl: async () => Response.json({ data: [] }) }, undefined, {
      onSpeechModelRemoved: async (_request, modelId) => {
        forgotten.push(modelId);
      }
    });
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/providers',
          headers: userA,
          payload: {
            providerKey: 'mine',
            name: 'Mine',
            baseUrl: 'https://mine.example.com/v1',
            apiKey: 'sk-mine-0011'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    const create = (modelId: string, protocol: string) =>
      app.inject({
        method: 'POST',
        url: '/api/self/v1/maas/models',
        headers: userA,
        payload: {
          providerId: provider.id,
          modelId,
          upstreamModelId: modelId,
          name: modelId,
          protocol
        }
      });
    const speech = (
      (await create('voice-a', 'openai.audio.speech')).json() as { data: { id: string } }
    ).data;
    const chat = ((await create('chat-a', 'openai.chat')).json() as { data: { id: string } }).data;

    const removed = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/providers/delete?id=${provider.id}`,
      headers: userA
    });
    expect(removed.statusCode).toBe(200);
    expect(forgotten).toEqual([speech.id]);
    expect(forgotten).not.toContain(chat.id);
    await app.close();
  });

  it('still deletes the model when the voice hook fails', async () => {
    const app = await server({ impl: async () => Response.json({ data: [] }) }, undefined, {
      onSpeechModelRemoved: async () => {
        throw new Error('voices locked');
      }
    });
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/providers',
          headers: userA,
          payload: {
            providerKey: 'mine',
            name: 'Mine',
            baseUrl: 'https://mine.example.com/v1',
            apiKey: 'sk-mine-0011'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    const speech = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/models',
          headers: userA,
          payload: {
            providerId: provider.id,
            modelId: 'voice-a',
            upstreamModelId: 'voice-a',
            name: 'voice-a',
            protocol: 'openai.audio.speech'
          }
        })
      ).json() as { data: { id: string } }
    ).data;

    const removed = await app.inject({
      method: 'POST',
      url: `/api/self/v1/maas/models/delete?id=${speech.id}`,
      headers: userA
    });
    expect(removed.statusCode).toBe(200);
    expect((removed.json() as { data: { status: string } }).data.status).toBe('deleted');
    const list = await app.inject({
      method: 'GET',
      url: '/api/self/v1/maas/models',
      headers: userA
    });
    expect((list.json() as { data: unknown[] }).data).toEqual([]);
    await app.close();
  });

  it('lets a catalog manager enable without grant permission and checks authorization before any team import', async () => {
    const app = await server(
      { impl: async () => Response.json({ data: [{ id: 'new-chat' }] }) },
      undefined,
      {
        canEnableProviderModels: async (_actor, granting) => !granting,
        validateGrantSubject: async () => true
      }
    );
    try {
      const post = (url: string, payload: object) =>
        app.inject({ method: 'POST', url, payload, headers: admin });
      const saved = await post('/api/v1/model-providers', {
        providerKey: 'managed',
        name: 'Managed',
        baseUrl: 'https://example.invalid',
        apiKey: 'fixture'
      });
      const body = {
        providerId: saved.json().data.id,
        protocol: 'openai.chat',
        upstreamModelIds: ['new-chat']
      };
      const enable = '/api/v1/model-providers/enable?enterpriseId=t1';
      expect((await post(enable, { ...body, teamId: 'team-1' })).statusCode).toBe(403);
      expect((await app.inject({ url: '/api/v1/models', headers: admin })).json().data).toEqual([]);
      expect(
        (await post('/api/v1/model-providers/enable-for-team?enterpriseId=t1', body)).statusCode
      ).toBe(400);
      const prepared = await post(enable, body);
      expect(prepared.statusCode, prepared.body).toBe(200);
      expect(prepared.json().results).toMatchObject([
        { upstreamModelId: 'new-chat', modelCatalogId: expect.any(String) }
      ]);
      expect(
        (await app.inject({ url: '/api/v1/model-grants', headers: admin })).json().data
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['anthropic.messages', 'https://example.invalid/v1', 'anthropic.messages'],
    ['gemini.generate_content', 'https://example.invalid/v1beta', 'gemini.generate_content'],
    ['anthropic.messages', 'https://api.anthropic.com/v1', undefined],
    ['gemini.generate_content', 'https://generativelanguage.googleapis.com/v1beta', undefined]
  ] as const)(
    'reads every %s discovery page at %s before exposing the selection',
    async (expectedProtocol, baseUrl, protocol) => {
      const gemini = expectedProtocol === 'gemini.generate_content';
      const cursor = 'next/1+';
      const requests: URL[] = [];
      const fakeFetch = {
        impl: async (input: RequestInfo | URL, init?: RequestInit) => {
          expect(new Headers(init?.headers).get(gemini ? 'x-goog-api-key' : 'x-api-key')).toBe(
            'fixture'
          );
          expect(init?.redirect).toBe('error');
          const url = new URL(String(input));
          requests.push(url);
          const first = !url.search;
          const ids = first ? ['m1'] : ['m1', 'm2'];
          return Response.json(
            gemini
              ? {
                  models: ids.map((id) => ({
                    name: 'models/' + id,
                    supportedGenerationMethods: ['generateContent']
                  })),
                  ...(first ? { nextPageToken: cursor } : {})
                }
              : { data: ids.map((id) => ({ id })), has_more: first, last_id: first ? cursor : 'm2' }
          );
        }
      };
      const app = await server(fakeFetch);
      try {
        const saved = await app.inject({
          method: 'POST',
          url: '/api/v1/model-providers',
          headers: admin,
          payload: { providerKey: 'paged', name: 'Paged', baseUrl, apiKey: 'fixture' }
        });
        expect(saved.statusCode).toBe(201);
        const discover = () =>
          app.inject({
            method: 'POST',
            url: '/api/v1/model-providers/discover-models',
            headers: admin,
            payload: { providerId: saved.json().data.id, protocol }
          });
        const result = await discover();
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json().models.map((model: { id: string }) => model.id)).toEqual(['m1', 'm2']);
        expect(result.json().pagination).toMatchObject({
          pageSize: 1,
          pagesFetched: 2,
          total: 2,
          hasMore: false,
          truncated: false
        });
        expect(requests.map((url) => url.origin + url.pathname)).toEqual([
          baseUrl + '/models',
          baseUrl + '/models'
        ]);
        expect(requests[1]?.searchParams.get(gemini ? 'pageToken' : 'after_id')).toBe(cursor);

        fakeFetch.impl = async () =>
          Response.json(
            gemini
              ? { models: [], nextPageToken: cursor }
              : { data: [], has_more: true, last_id: cursor }
          );
        expect((await discover()).statusCode).toBe(502);
      } finally {
        await app.close();
      }
    }
  );

  it.each([
    ['https://open.bigmodel.cn/api/anthropic/v1', 'anthropic.messages'],
    ['https://open.bigmodel.cn/api/anthropic/', undefined]
  ])('refreshes the Coding Plan model directory for %s', async (baseUrl, protocol) => {
    const modelsUrl = 'https://open.bigmodel.cn/api/coding/paas/v4/models';
    const messagesUrl = 'https://open.bigmodel.cn/api/anthropic/v1/messages';
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === modelsUrl)
        return Response.json({
          data: [{ id: 'glm-5.3', max_output_tokens: 4096, supported_parameters: ['tools'] }]
        });
      if (String(input) === messagesUrl) return new Response(null, { status: 200 });
      return Response.json({ code: 404, success: false });
    });
    const app = await server({ impl: fetchImpl });
    const post = (path: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: `/api/self/v1/maas/providers${path}`,
        headers: userA,
        payload
      });
    try {
      const saved = await post('', {
        providerKey: 'fixture-coding-plan',
        name: 'GLM Coding Plan',
        baseUrl,
        apiKey: 'fixture'
      });
      expect(saved.statusCode, saved.body).toBe(201);
      const { id: providerId } = saved.json().data;
      const refreshed = await post('/discover-models', { providerId, protocol });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      const { data } = refreshed.json();
      expect(data.map((model: { id: string }) => model.id)).toEqual(['glm-5.3']);
      expect(data[0]).not.toHaveProperty('maxOutputTokens');
      expect(data[0]).not.toHaveProperty('providerCapabilities');
      expect(fetchImpl).toHaveBeenNthCalledWith(
        1,
        modelsUrl,
        expect.objectContaining({ headers: { authorization: 'Bearer fixture' }, redirect: 'error' })
      );

      const checked = await post('/test-connection', {
        providerId,
        protocol: 'anthropic.messages',
        upstreamModelId: 'glm-5.3'
      });
      expect(checked.json().data.status).toBe('passed');
      expect(fetchImpl).toHaveBeenNthCalledWith(
        2,
        messagesUrl,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'x-api-key': 'fixture' })
        })
      );
    } finally {
      await app.close();
    }
  });

  it('allows manual Ark registration without an upstream directory request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = await server({ impl: fetchImpl });
    const post = (path: string, payload: object) =>
      app.inject({ method: 'POST', url: `/api/self/v1/maas/${path}`, headers: userA, payload });
    try {
      const saved = await post('providers', {
        providerKey: 'ark-fixture',
        name: 'Ark',
        baseUrl: 'https://ARK.CN-BEIJING.VOLCES.COM:443/api/v3/',
        apiKey: 'fixture'
      });
      expect(saved.statusCode, saved.body).toBe(201);
      const { id: providerId } = saved.json().data;
      const registered = await post('models', {
        providerId,
        modelId: 'ark-fixture-model',
        upstreamModelId: 'ep-fixture',
        name: 'Ark model'
      });
      expect(registered.statusCode, registered.body).toBe(201);
      expect(registered.json().data).toMatchObject({ providerId, upstreamModelId: 'ep-fixture' });
      const capabilities = await app.inject({
        url: `/api/self/v1/models/capabilities?id=${registered.json().data.id}`,
        headers: userA
      });
      expect(capabilities.json().data.operations).toMatchObject([
        {
          protocol: 'openai.chat',
          configured: true,
          modelVerification: 'not-probed',
          modelService: {
            id: 'Model/keeco/volcengine-ark',
            route: 'volcengine-ark',
            version: '0.2.0',
            operations: { 'model.language.generate': '1.0.0' }
          }
        }
      ]);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects discovery results from a credential replaced during the request', async () => {
    const started = Promise.withResolvers<void>();
    const upstream = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => {
      started.resolve();
      return upstream.promise;
    });
    const app = await server({ impl: fetchImpl });
    const post = (path: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: `/api/self/v1/maas/providers${path}`,
        headers: userA,
        payload
      });
    try {
      const saved = await post('', {
        providerKey: 'discovery-fixture',
        name: 'Discovery service',
        baseUrl: 'https://discovery.example.test/v1',
        apiKey: 'original-fixture-key'
      });
      expect(saved.statusCode, saved.body).toBe(201);
      const { id: providerId } = saved.json().data;
      const refreshing = post('/discover-models', { providerId });
      await Promise.race([started.promise, refreshing]);
      expect(fetchImpl).toHaveBeenCalledOnce();
      const updated = await post(`/update?id=${providerId}`, { apiKey: 'new-fixture-key' });
      expect(updated.statusCode, updated.body).toBe(200);

      upstream.resolve(Response.json({ data: [{ id: 'old-account-model' }] }));
      const stale = await refreshing;
      expect(stale.statusCode, stale.body).toBe(409);
      expect(stale.json().error.code).toBe('modelhub_conflict');

      fetchImpl.mockResolvedValueOnce(Response.json({ data: [{ id: 'new-account-model' }] }));
      const fresh = await post('/discover-models', { providerId });
      expect(fresh.statusCode, fresh.body).toBe(200);
      expect(fresh.json().data).toEqual([expect.objectContaining({ id: 'new-account-model' })]);
    } finally {
      upstream.resolve(Response.json({ data: [] }));
      await app.close();
    }
  });

  it('runs discovery and protocol checks against the provider, recording evidence', async () => {
    const fakeFetch = { impl: fetch as typeof fetch };
    const app = await server(fakeFetch);
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/model-providers',
          headers: admin,
          payload: {
            providerKey: 'openai-main',
            name: 'OpenAI',
            baseUrl: 'https://provider.example.com/v1',
            apiKey: 'sk-admin'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    fakeFetch.impl = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'disc-1', context_length: 1000000, max_output_tokens: 48000 },
            { id: 'disc-2' }
          ]
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' }
        }
      )) as typeof fetch;
    const discovered = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers/discover-models',
      headers: admin,
      payload: { providerId: provider.id }
    });
    expect(discovered.statusCode).toBe(200);
    const discoveryBody = discovered.json() as {
      data: { id: string; ownedBy: string | null }[];
      models: { id: string }[];
      pagination: { total: number; hasMore: boolean };
    };
    expect(discoveryBody.data).toEqual([
      {
        id: 'disc-1',
        displayName: null,
        ownedBy: null,
        contextLength: 1000000,
        maxOutputTokens: 48000,
        createdAt: null
      },
      { id: 'disc-2', displayName: null, ownedBy: null, contextLength: null, createdAt: null }
    ]);
    expect(discoveryBody.models.map((m) => m.id)).toEqual(['disc-1', 'disc-2']);
    expect(discoveryBody.pagination).toMatchObject({ total: 2, hasMore: false });

    // models/check is the same discovery, addressed by query id.
    const checked = await app.inject({
      method: 'POST',
      url: `/api/v1/model-providers/models/check?id=${provider.id}`,
      headers: admin
    });
    expect((checked.json() as { data: { id: string }[] }).data).toHaveLength(2);

    fakeFetch.impl = (async () =>
      new Response('{"error":"denied"}', { status: 401 })) as typeof fetch;
    const check = await app.inject({
      method: 'POST',
      url: `/api/v1/model-providers/protocols/check?id=${provider.id}&protocol=openai.chat`,
      headers: admin
    });
    expect(check.statusCode).toBe(200);
    const record = (check.json() as { data: Record<string, unknown> }).data;
    expect(record['status']).toBe('failed');
    expect(record['failureKind']).toBe('auth_rejected');
    expect(record['endpointPath']).toBe('/v1/chat/completions');

    const history = await app.inject({
      method: 'GET',
      url: `/api/v1/model-providers/protocol-checks?id=${provider.id}`,
      headers: admin
    });
    expect((history.json() as { data: unknown[] }).data).toHaveLength(1);

    const badProtocol = await app.inject({
      method: 'POST',
      url: `/api/v1/model-providers/protocols/check?id=${provider.id}&protocol=made.up`,
      headers: admin
    });
    expect(badProtocol.statusCode).toBe(400);
    await app.close();
  });

  it('round-trips runtime preferences for the acting user', async () => {
    const app = await server();
    const provider = (
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/model-providers',
          headers: admin,
          payload: {
            providerKey: 'openai-main',
            name: 'OpenAI',
            baseUrl: 'https://provider.example.com/v1',
            apiKey: 'sk-admin'
          }
        })
      ).json() as { data: { id: string } }
    ).data;
    await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: admin,
      payload: {
        providerId: provider.id,
        modelId: 'gpt-pro',
        upstreamModelId: 'gpt-pro-up',
        name: 'GPT Pro'
      }
    });
    const saved = await app.inject({
      method: 'POST',
      url: '/api/self/v1/runtime/model-preference/update',
      headers: userA,
      payload: {
        modelScope: 'personal',
        defaultModelId: 'gpt-pro',
        defaultModelName: 'Untrusted label'
      }
    });
    expect(saved.statusCode).toBe(200);
    const read = await app.inject({
      method: 'GET',
      url: '/api/self/v1/runtime/model-preference?modelScope=personal',
      headers: userA
    });
    const pref = (read.json() as { data: { defaultModelId: string; defaultModelName: string } })
      .data;
    expect(pref.defaultModelId).toBe('gpt-pro');
    expect(pref.defaultModelName).toBe('GPT Pro');
    const legacy = '/api/v1/models/preference';
    expect((await app.inject({ url: legacy, headers: userB })).json()).toEqual({ data: null });
    expect((await app.inject({ url: legacy, headers: userA })).json()).toEqual(saved.json());
    const cleared = await app.inject({
      method: 'POST',
      url: legacy + '/update',
      headers: userA,
      payload: { modelScope: 'tenant', defaultModelId: 'auto', defaultModelName: 'Untrusted' }
    });
    expect(cleared.json().data).toMatchObject({
      modelScope: 'personal',
      defaultModelId: 'auto',
      defaultModelName: null
    });
    const current = await app.inject({ url: '/api/self/v1/models/default', headers: userA });
    expect(current.json().defaultModelId).toBe('auto');

    // A preference for a model the user cannot run is rejected.
    const denied = await app.inject({
      method: 'POST',
      url: '/api/self/v1/runtime/model-preference/update',
      headers: userA,
      payload: { modelScope: 'personal', defaultModelId: 'no-such-model' }
    });
    expect(denied.statusCode).toBe(404);
    await app.close();
  });
});

describe('account default model API', () => {
  it('checks the same live connection for default and preference writes', async () => {
    const saveDefault = vi.fn(async () => {
      throw new ModelAuthorityError('model_not_authorized', 'device_access_revoked');
    });
    const app = await server(undefined, undefined, {
      connected: { list: vi.fn(), defaultView: vi.fn(), saveDefault }
    });
    try {
      const defaultModelId = 'connected/link/device/tenant/model';
      for (const url of [
        '/api/self/v1/models/default',
        '/api/self/v1/runtime/model-preference/update',
        '/api/v1/models/preference/update'
      ]) {
        const refused = await app.inject({
          method: 'POST',
          url,
          headers: userA,
          payload: { defaultModelId, modelScope: 'personal' }
        });
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error.code).toBe('model_not_authorized');
        expect(saveDefault).toHaveBeenLastCalledWith(
          expect.objectContaining({ tenantId: 't1', userId: 'user-a' }),
          defaultModelId
        );
      }
    } finally {
      await app.close();
    }
  });

  it('uses one effective default for settings and admission, preserves unavailable choices and clears to auto', async () => {
    const app = await server();
    try {
      const provider = (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/providers',
          headers: userA,
          payload: {
            providerKey: 'personal-default',
            name: 'Personal',
            baseUrl: 'https://example.invalid/v1',
            apiKey: 'test-secret'
          }
        })
      ).json().data;
      expect(provider?.id).toBeTruthy();
      const model = (
        await app.inject({
          method: 'POST',
          url: '/api/self/v1/maas/models',
          headers: userA,
          payload: {
            providerId: provider.id,
            modelId: 'preferred',
            upstreamModelId: 'preferred',
            name: 'Preferred'
          }
        })
      ).json().data;
      const saved = await app.inject({
        method: 'POST',
        url: '/api/self/v1/models/default',
        headers: userA,
        payload: { defaultModelId: model.id }
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toMatchObject({
        defaultModelId: model.id,
        effectiveModelId: model.id,
        available: true,
        displayName: 'Preferred'
      });
      const denied = await app.inject({
        method: 'POST',
        url: '/api/self/v1/models/default',
        headers: userB,
        payload: { defaultModelId: model.id }
      });
      expect(denied.statusCode).toBe(403);
      await app.inject({
        method: 'POST',
        url: `/api/self/v1/maas/models/update?id=${model.id}`,
        headers: userA,
        payload: { status: 'disabled' }
      });
      const unavailable = await app.inject({ url: '/api/self/v1/models/default', headers: userA });
      expect(unavailable.json()).toMatchObject({
        defaultModelId: model.id,
        effectiveModelId: model.id,
        available: false
      });
      const cleared = await app.inject({
        method: 'POST',
        url: '/api/self/v1/models/default',
        headers: userA,
        payload: { defaultModelId: 'auto' }
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toMatchObject({ defaultModelId: 'auto' });
    } finally {
      await app.close();
    }
  });
});
