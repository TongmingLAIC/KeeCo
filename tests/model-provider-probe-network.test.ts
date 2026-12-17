import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderProbe,
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createModelProviderFetch,
  createNativeModelCall,
  createWebModelProviderTransport
} from '@keeco/model-gateway';

const actor = {
  tenantId: newEntityId(),
  userId: newEntityId(),
  admin: false,
  managementScope: 'own' as const
};
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}
async function provider(baseUrl: string, fetchImpl?: typeof fetch) {
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const probe = new ProviderProbe({ store, credentials, ...(fetchImpl ? { fetchImpl } : {}) });
  const service = new ModelCatalogService(
    store,
    credentials,
    probe,
    new TenantScopeModelAccessPolicy(store)
  );
  const { id } = await service.createProvider(actor, {
    name: 'Probe',
    providerKey: 'custom',
    apiKey: 'fixture-only',
    baseUrl
  });
  return { service, id, store, credentials };
}

it('revalidates DNS and the exact provider before reusing an authorized connection', async () => {
  const sockets: import('node:net').Socket[] = [];
  const baseUrl =
    (
      await listen((req, res) => {
        sockets.push(req.socket);
        req.resume();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
          })
        );
      })
    ).replace('127.0.0.1', 'fixture.example') + '/v1';
  let allowed = true,
    revoke = false,
    blocked = false,
    lookups = 0;
  const fetchImpl = createModelProviderFetch({
    allowPrivate: true,
    reuseModelTransport: true,
    resolve: (async () => {
      lookups++;
      if (revoke) allowed = false;
      return [
        { address: '127.0.0.1', family: 4 },
        ...(blocked ? [{ address: '169.254.1.1', family: 4 }] : [])
      ];
    }) as never
  });
  const { service, id, store, credentials } = await provider(baseUrl, fetchImpl);
  const policy = new TenantScopeModelAccessPolicy(store, async () => (allowed ? [actor] : []));
  const call = createNativeModelCall({ store, credentials, policy, fetchImpl });
  const accountId = newEntityId();
  async function send(providerId = id, account = accountId) {
    const result = await call({
      ...actor,
      accountAuthentication: {
        kind: 'account-session',
        accountId: account,
        sessionId: newEntityId()
      },
      modelIdentifier: 'personal/' + providerId + '/model',
      request: { protocol: 'openai.chat', body: { messages: [{ role: 'user', content: 'test' }] } }
    });
    await new Response(result.body).text();
  }
  try {
    await send();
    await send();
    expect(sockets[1]).toBe(sockets[0]);
    await send(id, newEntityId());
    expect(sockets[2]).not.toBe(sockets[0]);
    blocked = true;
    await expect(send()).rejects.toMatchObject({ code: 'provider_permission_denied' });
    blocked = false;
    revoke = true;
    await expect(send()).rejects.toMatchObject({ code: 'provider_permission_denied' });
    expect(lookups).toBe(5);
    expect(sockets).toHaveLength(3);
    revoke = false;
    allowed = true;
    await service.updateProvider(actor, id, { apiKey: 'rotated' });
    await send();
    expect(sockets[3]).not.toBe(sockets[0]);
    await service.deleteProvider(actor, id);
    const replacement = await service.createProvider(actor, {
      name: 'Probe',
      providerKey: 'custom',
      apiKey: 'rotated',
      baseUrl
    });
    await expect(send()).rejects.toMatchObject({ code: 'model_not_authorized' });
    await send(replacement.id);
    expect(sockets).toHaveLength(5);
    expect(sockets[4]).not.toBe(sockets[3]);
  } finally {
    fetchImpl.close();
  }
});

it('blocks Web probes to loopback before connecting while allowing the personal host to discover local models', async () => {
  let hits = 0;
  const url = await listen((_req, res) => {
    hits++;
    res.end(JSON.stringify({ data: [{ id: 'local-model' }] }));
  });
  const web = await provider(url);
  await expect(web.service.discoverModels(actor, web.id)).rejects.toMatchObject({
    code: 'modelhub_unavailable'
  });
  await expect(web.service.checkProtocol(actor, web.id, 'openai.chat')).resolves.toMatchObject({
    status: 'failed'
  });
  expect(hits).toBe(0);
  const local = await provider(url, createModelProviderFetch({ allowPrivate: true }));
  await expect(local.service.discoverModels(actor, local.id)).resolves.toMatchObject([
    { upstreamModelId: 'local-model' }
  ]);
  expect(hits).toBe(1);
});

it('uses a deployment grant for discovery, detection, and inference on the same live enterprise provider', async () => {
  const requests: { path?: string; authorization?: string }[] = [];
  const baseUrl = `${await listen((req, res) => {
    requests.push({
      ...(req.url ? { path: req.url } : {}),
      ...(req.headers.authorization ? { authorization: req.headers.authorization } : {})
    });
    res.setHeader('Content-Type', 'application/json');
    const body =
      req.url === '/v1/models'
        ? { data: [{ id: 'private-chat' }] }
        : {
            choices: [
              { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }
            ]
          };
    res.end(JSON.stringify(body));
  })}/v1`;
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const admin = { ...actor, admin: true, managementScope: 'platform' as const };
  const providerInput = {
    providerKey: 'private-inference',
    name: 'Private inference',
    baseUrl,
    apiKey: 'fixture-only'
  };
  const catalog = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials }),
    policy
  );
  const approved = await catalog.createProvider(admin, providerInput);
  const unapproved = await catalog.createProvider(admin, {
    ...providerInput,
    providerKey: 'other'
  });
  const personal = await catalog.createProvider(actor, providerInput);
  const config = configSchema.parse({
    modelGateway: {
      privateProviders: [
        { tenantId: admin.tenantId, providerId: approved.id, baseUrl },
        { tenantId: admin.tenantId, providerId: personal.id, baseUrl }
      ]
    }
  });
  const transport = createWebModelProviderTransport(store, config.modelGateway?.privateProviders);
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, ...transport }),
    policy
  );
  await expect(service.discoverModels(admin, unapproved.id)).rejects.toMatchObject({
    code: 'modelhub_unavailable'
  });
  await expect(service.discoverModels(actor, personal.id)).rejects.toMatchObject({
    code: 'modelhub_unavailable'
  });
  expect(requests).toHaveLength(0);
  await expect(service.discoverModels(admin, approved.id)).resolves.toMatchObject([
    { upstreamModelId: 'private-chat' }
  ]);
  await expect(
    service.checkProtocol(admin, approved.id, 'openai.chat', 'private-chat')
  ).resolves.toMatchObject({ status: 'passed' });
  const model = await service.createModel(admin, {
    providerId: approved.id,
    modelId: 'private-chat',
    upstreamModelId: 'private-chat',
    name: 'Private Chat',
    protocol: 'openai.chat'
  });
  const call = createNativeModelCall({ store, policy, credentials, ...transport });
  const result = await call({
    tenantId: admin.tenantId,
    userId: admin.userId,
    modelIdentifier: model.id,
    request: { protocol: 'openai.chat', body: { messages: [{ role: 'user', content: 'ping' }] } }
  });
  expect(result.status).toBe(200);
  await expect(new Response(result.body).json()).resolves.toMatchObject({
    choices: [{ message: { content: 'OK' } }]
  });
  const current = (await store.getProvider(admin.tenantId, approved.id))!;
  const fetchApproved = transport.fetchForProvider!(current)!;
  await service.deleteProvider(admin, approved.id);
  await expect(fetchApproved(baseUrl + '/models')).rejects.toMatchObject({
    code: 'provider_permission_denied'
  });
  const replacement = await service.createProvider(admin, providerInput);
  await expect(service.discoverModels(admin, replacement.id)).rejects.toMatchObject({
    code: 'modelhub_unavailable'
  });
  expect(requests).toEqual(
    ['/v1/models', '/v1/chat/completions', '/v1/chat/completions'].map((path) => ({
      path,
      authorization: 'Bearer fixture-only'
    }))
  );
});

it('requires pinned addresses for a private provider hostname and checks the actual destination', async () => {
  const grant = {
    tenantId: newEntityId(),
    providerId: newEntityId(),
    baseUrl: 'https://inference.internal/v1'
  };
  expect(configSchema.safeParse({ modelGateway: { privateProviders: [grant] } }).success).toBe(
    false
  );
  expect(
    configSchema.safeParse({
      modelGateway: { privateProviders: [{ ...grant, addresses: ['10.0.0.2'] }] }
    }).success
  ).toBe(true);
  const baseUrl = `${await listen((_req, res) => res.end('{}'))}/v1`;
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const admin = { ...actor, admin: true, managementScope: 'platform' as const };
  const probe = new ProviderProbe({ store, credentials });
  expect(() =>
    createWebModelProviderTransport(store, [{ ...grant, baseUrl: 'http://169.254.1.1/v1' }])
  ).toThrow('Private model provider addresses must be permitted private IPs');
  const catalog = new ModelCatalogService(store, credentials, probe, policy);
  const provider = await catalog.createProvider(admin, {
    providerKey: 'private-inference',
    name: 'Private inference',
    baseUrl,
    apiKey: 'fixture-only'
  });
  const transport = createWebModelProviderTransport(store, [
    { tenantId: admin.tenantId, providerId: provider.id, baseUrl, addresses: ['127.0.0.2'] }
  ]);
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, ...transport }),
    policy
  );
  await expect(service.discoverModels(admin, provider.id)).rejects.toMatchObject({
    message: '此供应商地址未获当前部署的出站授权。'
  });
});

it.each([
  ['anthropic.messages', 'x-api-key'],
  ['gemini.generate_content', 'x-goog-api-key']
])('never forwards %s credentials to a redirect destination', async (protocol, header) => {
  let redirected = 0;
  const target = await listen((_req, res) => {
    redirected++;
    res.end('{}');
  });
  const seen: unknown[] = [];
  const url = await listen((req, res) => {
    seen.push(req.headers[header!]);
    res.writeHead(307, { location: target });
    res.end();
  });
  for (const transport of [fetch, createModelProviderFetch({ allowPrivate: true })]) {
    const { service, id } = await provider(url, transport);
    await expect(service.checkProtocol(actor, id, protocol!)).resolves.toMatchObject({
      status: 'failed'
    });
  }
  expect(seen).toEqual(['fixture-only', 'fixture-only']);
  expect(redirected).toBe(0);
});
