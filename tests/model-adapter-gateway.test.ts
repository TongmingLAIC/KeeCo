import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';
import type { ModelProtocol } from '@keeco/contracts/model-protocol';
import { newEntityId } from '@keeco/ids';
import { importManifestPackage } from '@keeco/imports';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { modelServiceDirectory } from '@keeco/contracts/omniroute/model-service-setup';
import type { NativeReceipt } from '@keeco/model-adapters';
import {
  createDispatchModelClient,
  createNativeModelCall,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ModelServiceOwner,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy
} from '@keeco/model-gateway';
import { registerNativeMediaRoutes } from '../apps/api/src/gateway-native.js';

const example = (file: string) =>
  readFileSync(new URL('../examples/model-provider/' + file, import.meta.url), 'utf8');
const manifest = example('keeco.yaml');
const script = example('adapter.js');
const topic = { operation: 'model.topic', version: '1.0.0', input: { text: 'hello' } };

async function fixture(
  options: {
    manifest?: string;
    script?: string;
    protocols?: ModelProtocol[];
    respond?: (url: string) => Response | Promise<Response>;
    beforeSend?: () => Promise<void>;
  } = {}
) {
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const owner = new ModelServiceOwner();
  const acquire = async (source: string) => {
    const { supply } = importManifestPackage([
      { path: 'keeco.yaml', content: Buffer.from(options.manifest ?? manifest) },
      { path: 'adapter.js', content: Buffer.from(source) }
    ]);
    const ctx = { actor, acquisitionKey: newEntityId(), component: supply.components[0]! };
    await owner.acquire(ctx);
    return () => owner.release(ctx);
  };
  const release = await acquire(options.script ?? script);
  onTestFinished(() =>
    modelServiceDirectory.configure(actor.tenantId, { installed: [], disabled: [] })
  );
  const store = new InMemoryModelCatalogStore();
  const policy = new TenantScopeModelAccessPolicy(store);
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const requests: { url: string; body: unknown; headers: Headers }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push({
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: new Headers(init?.headers)
    });
    return (
      options.respond?.(String(url)) ??
      Response.json({ category: 'news', usage: { prompt_tokens: 4, completion_tokens: 1 } })
    );
  };
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl }),
    policy
  );
  const provider = await service.createProvider(actor, {
    providerKey: 'atlas',
    name: 'Atlas',
    baseUrl: 'https://api.atlas.example/v1',
    apiKey: 'test-only'
  });
  for (const protocol of ['model.extension', 'openai.chat', ...(options.protocols ?? [])] as const)
    await service.createModel(actor, {
      providerId: provider.id,
      protocol,
      name: protocol,
      modelId: protocol,
      upstreamModelId: 'atlas-1'
    });
  const receipts: NativeReceipt[] = [];
  const nativeCall = createNativeModelCall({
    store,
    policy,
    credentials,
    fetchImpl,
    onStart: async () => ({
      ...(options.beforeSend && { beforeSend: options.beforeSend }),
      settle: async (receipt) => {
        receipts.push(receipt);
      }
    })
  });
  const call = async (body: Record<string, unknown> | FormData, protocol = 'model.extension') => {
    const result = await nativeCall({
      ...actor,
      modelIdentifier: protocol,
      request: { protocol, body }
    });
    return new Response(result.body, { headers: result.headers });
  };
  return {
    service,
    provider,
    actor,
    requests,
    receipts,
    call,
    nativeCall,
    acquire,
    release,
    store,
    credentials,
    policy,
    fetchImpl
  };
}

it('exposes only the installed tenant operation contracts and dispatches through the authorized gateway', async () => {
  const f = await fixture();
  const view = await f.service.providerInterfaces(f.actor, f.provider.id);
  const model = (await f.service.listModelsForUser(f.actor, 'execution', 'all')).find(
    (row) => row.modelId === 'model.extension'
  )!;
  expect(await f.service.operationCapabilities(f.actor, model.id)).toMatchObject({
    operations: [
      {
        configured: true,
        modelService: {
          adapterProtocol: 'atlas.classify',
          operationSchemas: { 'model.topic': { input: { required: ['text'] } } }
        }
      }
    ]
  });
  expect(view.routes.map((r) => r.adapterProtocol)).toEqual(['atlas.chat', 'atlas.classify']);
  expect(view.routes[0]!.discovery).toMatchObject({
    path: '/catalog',
    authentication: { header: 'x-api-key' }
  });
  expect(view.routes[1]).toMatchObject({
    wireOperations: [{ path: '/classify', operation: 'model.topic' }],
    authentication: { header: 'x-api-key' }
  });
  expect(JSON.stringify(await f.service.modelServices(f.actor))).not.toContain(
    'globalThis.request'
  );
  const app = Fastify();
  onTestFinished(() => app.close());
  registerNativeMediaRoutes(app, '/gateway', async () => f.actor, { nativeCall: f.nativeCall });
  const post = (body: object) =>
    app.inject({
      method: 'POST',
      url: '/gateway/operations',
      payload: { model: 'model.extension', ...body }
    });
  const description = await post({ describe: true });
  expect(description.json()).toMatchObject({
    operations: { 'model.topic': '1.0.0' },
    operationSchemas: { 'model.topic': { input: { required: ['text'] } } }
  });
  for (const change of [
    { operation: 'model.unknown' },
    { version: '2.0.0' },
    { input: { text: 3 } },
    { input: { text: 'x', extra: true } }
  ])
    expect((await post({ ...topic, ...change })).statusCode).toBe(400);
  await expect(
    f.nativeCall({
      ...f.actor,
      userId: newEntityId(),
      modelIdentifier: 'model.extension',
      request: { protocol: 'model.extension', body: { describe: true } }
    })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  const result = await post(topic);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toEqual({ label: 'news' });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({
    url: 'https://api.atlas.example/v1/classify',
    body: { engine: 'atlas-1', text: 'hello' }
  });
  expect(f.requests[0]!.headers.get('x-api-key')).toBe('test-only');
  expect(f.requests[0]!.headers.has('authorization')).toBe(false);
  expect(f.receipts).toMatchObject([{ status: 'succeeded', usage: { totalTokens: 5 } }]);
  await f.release();
  await expect(f.call(topic)).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
});

it('uses the registered adapter for structured Agent messages and refuses generic protocol probes', async () => {
  const f = await fixture({ respond: () => Response.json({ answer: 'Hello from Atlas' }) });
  await expect(
    f.service.checkProtocol(f.actor, f.provider.id, 'openai.chat')
  ).rejects.toMatchObject({ code: 'modelhub_protocol_unsupported' });
  await expect(
    f.service.discoverModels(f.actor, f.provider.id, 'anthropic.messages')
  ).rejects.toMatchObject({ code: 'modelhub_protocol_unsupported' });
  const client = createDispatchModelClient({
    store: f.store,
    policy: f.policy,
    credentials: f.credentials,
    fetchImpl: f.fetchImpl,
    fallbackPrincipal: f.actor,
    resolveDefaultIdentifier: async () => 'openai.chat'
  });
  await expect(
    client.generate({ transcript: [{ role: 'user', content: 'Hello' }], tools: [] })
  ).resolves.toMatchObject({ content: 'Hello from Atlas' });
  expect(f.requests).toMatchObject([
    {
      url: 'https://api.atlas.example/v1/chat',
      body: { engine: 'atlas-1', messages: [{ role: 'user', content: 'Hello' }] }
    }
  ]);
});

it('cancels a waiting vendor stream and settles it once when the consumer disconnects', async () => {
  let cancelled = false;
  const f = await fixture({
    respond: () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          }
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      )
  });
  const result = await f.call({ stream: true, messages: [] }, 'openai.chat');
  await result.body!.cancel();
  expect(cancelled).toBe(true);
  expect(f.receipts).toMatchObject([{ dispatched: true, status: 'cancelled' }]);
});

it('converts chat media input, SSE frames and usage without handing the adapter a credential', async () => {
  const f = await fixture({
    respond: () =>
      new Response(
        'data: {"text":"hello","done":true,"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      )
  });
  const messages = [
    {
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]
    }
  ];
  const result = await f.call({ stream: true, messages }, 'openai.chat');
  const text = await result.text();
  expect(text).toContain('"delta":{"content":"hello"}');
  expect(text).toContain('data: [DONE]');
  expect(f.requests[0]!.body).toEqual({
    engine: 'atlas-1',
    messages,
    stream: true,
    max_tokens: expect.any(Number)
  });
  expect(f.receipts).toMatchObject([{ status: 'succeeded', usage: { totalTokens: 4 } }]);
});

it('refuses changed adapter bytes after admission and invalid extension results after dispatch', async () => {
  const f = await fixture({
    beforeSend: async () => {
      await f.release();
      await f.acquire(script + '\n');
    }
  });
  await expect(f.call(topic)).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  expect(f.receipts).toMatchObject([{ dispatched: false, status: 'failed' }]);
  const bad = await fixture({ respond: () => Response.json({ category: 123 }) });
  await expect(bad.call(topic)).rejects.toMatchObject({ code: 'provider_invalid_response' });
  expect(bad.receipts).toMatchObject([{ dispatched: true, status: 'failed' }]);
});

it('polls only the declared task path and rechecks authorization before polling', async () => {
  const options = {
    manifest: manifest.replace(
      'path: /classify',
      'path: /classify\n            poll: {path: /status, intervalMs: 500, maxAttempts: 2}'
    ),
    script:
      script +
      '\nglobalThis.poll=({pending})=>pending; globalThis.response=({body})=>body.ticket?{pending:body}:{body:{label:body.category}};'
  };
  for (const revoke of [false, true]) {
    const f = await fixture({
      ...options,
      respond: async (url) => {
        if (revoke) await f.release();
        return Response.json(url.endsWith('/status') ? { category: 'done' } : { ticket: 'job' });
      }
    });
    if (revoke) {
      await expect(f.call(topic)).rejects.toThrow();
      expect(f.requests).toHaveLength(1);
    } else {
      expect(await (await f.call(topic)).json()).toEqual({ label: 'done' });
      expect(f.requests[1]).toMatchObject({
        url: 'https://api.atlas.example/v1/status',
        body: { ticket: 'job' }
      });
    }
  }
});

it('selects only the fixed path of the approved operation on a shared endpoint', async () => {
  const doc = parse(manifest);
  const route = doc.spec.services.extension.routes['atlas-topic'];
  route.operations['model.score'] = '2.0.0';
  route.operationSchemas['model.score'] = {
    ...route.operationSchemas['model.topic'],
    path: '/score'
  };
  const f = await fixture({
    manifest: JSON.stringify(doc),
    script: script.replaceAll("operation === 'model.topic'", "operation.startsWith('model.')")
  });
  const result = await f.call({ ...topic, operation: 'model.score', version: '2.0.0' });
  expect(await result.json()).toEqual({ label: 'news' });
  expect(f.requests[0]?.url).toBe('https://api.atlas.example/v1/score');
  const view = await f.service.providerInterfaces(f.actor, f.provider.id);
  expect(view.routes[1]?.wireOperations).toContainEqual(
    expect.objectContaining({ operation: 'model.score', path: '/score' })
  );
});

it('bridges multipart media, repeated fields and speech audio through the same adapter', async () => {
  const doc = parse(manifest);
  const transcribe = 'openai.audio.transcriptions';
  const speech = 'openai.audio.speech';
  function audioRoute(protocol: string, operation: string, path: string) {
    return {
      endpoint: 'main',
      protocol,
      operations: { [operation]: '1.0.0' },
      discovery: { mode: 'manual' },
      adapter: { protocol: 'atlas.audio', module: 'adapter.js', path }
    };
  }
  doc.spec.services.audio = {
    routes: {
      listen: audioRoute(transcribe, 'model.audio.transcribe', '/listen'),
      speak: audioRoute(speech, 'model.audio.synthesize', '/speak')
    }
  };
  const f = await fixture({
    manifest: JSON.stringify(doc),
    protocols: [speech, transcribe],
    script: script + '\nglobalThis.request=({body})=>body; globalThis.response=({body})=>({body});',
    respond: (url) =>
      Response.json(
        url.endsWith('/listen') ? { text: 'hello' } : { mediaType: 'audio/mpeg', data: 'SUQz' }
      )
  });
  const form = new FormData();
  form.append('file', new Blob(['ID3'], { type: 'audio/mpeg' }), 'voice.mp3');
  form.append('hint', 'a');
  form.append('hint', 'b');
  expect(await (await f.call(form, transcribe)).json()).toEqual({ text: 'hello' });
  expect(f.requests[0]).toMatchObject({
    url: 'https://api.atlas.example/v1/listen',
    body: {
      file: { mediaType: 'audio/mpeg', name: 'voice.mp3', data: 'SUQz' },
      hint: ['a', 'b'],
      model: 'atlas-1'
    }
  });
  const generated = await f.call({ input: 'hello' }, speech);
  expect(generated.headers.get('content-type')).toBe('audio/mpeg');
  expect(await generated.text()).toEqual('ID3');
  expect(f.receipts.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
});

it('describes video and WebSocket routes through the catalog without dispatching them as synchronous HTTP', async () => {
  const doc = parse(manifest);
  const video = { statusPath: '/status', contentPath: '/file', cancelPath: '/stop' };
  const protocols = ['video.generations', 'model.realtime', 'dashscope.asr.realtime'] as const;
  for (const [i, protocol] of protocols.entries()) {
    const role = ['video', 'realtime', 'audio'][i]!;
    const operation = [
      'model.video.generate',
      'model.realtime.stream',
      'model.audio.transcribe.realtime'
    ][i]!;
    doc.spec.services[role] = {
      routes: {
        [role]: {
          endpoint: 'main',
          protocol,
          discovery: { mode: 'manual' },
          operations: { [operation]: '1.0.0' },
          adapter: {
            module: 'adapter.js',
            protocol: 'atlas.' + role,
            path: '/' + role,
            ...(i === 0 && { video })
          }
        }
      }
    };
  }
  const f = await fixture({ manifest: JSON.stringify(doc), protocols: [...protocols] });
  const { routes } = await f.service.providerInterfaces(f.actor, f.provider.id);
  const models = await f.service.listModelsForUser(f.actor, 'execution', 'all');
  for (const protocol of protocols) {
    const route = routes.find((r) => r.protocol === protocol)!;
    const task = protocol === 'video.generations';
    expect(route.baseUrl).toBe((task ? 'https' : 'wss') + '://api.atlas.example/v1');
    expect(route.wireOperations.map((o) => o.method + ' ' + o.path)).toEqual(
      task
        ? ['POST /video', 'GET /status/{taskId}', 'GET /file/{taskId}', 'DELETE /stop/{taskId}']
        : ['WebSocket /' + route.role]
    );
    const model = models.find((item) => item.modelId === protocol)!;
    expect((await f.service.operationCapabilities(f.actor, model.id)).operations).toMatchObject([
      {
        configured: true,
        gateway: {
          execution: task ? 'task' : 'websocket',
          websocket: !task,
          ...(protocol === 'model.realtime' && {
            realtime: { subprotocol: 'keeco.model.realtime.v1', encodings: ['json', 'binary'] }
          }),
          operations: [{ name: Object.keys(route.contracts)[0], billable: true }]
        }
      }
    ]);
    await expect(f.call({}, protocol)).rejects.toMatchObject({
      code: 'provider_unsupported_protocol'
    });
  }
  expect(f.requests).toEqual([]);
});
