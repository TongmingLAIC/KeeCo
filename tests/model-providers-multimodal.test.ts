import { EventEmitter } from 'node:events';
import type { ModelProtocol } from '@keeco/contracts/model-protocol';
import { expect, it } from 'vitest';
import { modelServiceDirectory } from '@keeco/contracts/omniroute/model-service-setup';
import { executeNativeModel, ProviderHttpError, type NativeReceipt } from '@keeco/model-adapters';
import { adapterExchange } from '@keeco/model-adapters/providers/adapter-exchange';
import { runModelAdapter } from '@keeco/model-adapters/providers/adapter-sandbox';
import { modelAdapterSource } from '@keeco/model-adapters/model-services/compile';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import {
  createNativeModelCall,
  openRealtimeModel,
  resolveNativeBinding,
  validateNativeBinding,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy
} from '@keeco/model-gateway';

const registry = modelServiceDirectory.builtin();
const routeFor = (provider: string, protocol: string) =>
  registry
    .find((r) => r.service.id === 'Model/keeco/' + provider)!
    .routes.find((r) => r.protocol === protocol)!;
const op = (operation: string, input: Record<string, unknown>) => ({
  operation,
  version: '1.0.0',
  input
});

async function request(
  provider: string,
  protocol: string,
  body: Record<string, unknown> | FormData,
  fetchImpl: typeof fetch,
  model = 'bound-model'
) {
  const route = routeFor(provider, protocol);
  return adapterExchange({
    route,
    model,
    baseUrl: route.baseUrl,
    operation: 'inference',
    body,
    signal: AbortSignal.timeout(10000),
    apiKey: 'only-for-upstream',
    timeout: 5000,
    fetchImpl,
    authorize: async () => {},
    accepted: async () => {},
    usage: () => {},
    touch: () => {}
  });
}
it('binds all shipped routes to their registered endpoints and exposes their contracts through the gateway', async () => {
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({
      store,
      credentials,
      fetchImpl: async () => {
        throw Error();
      }
    }),
    policy
  );
  for (const registration of registry) {
    const providers = new Map<string, string>();
    for (const route of registration.routes) {
      const name = newEntityId();
      if (!providers.has(route.baseUrl)) {
        const p = await service.createProvider(actor, {
          name,
          providerKey: name,
          baseUrl: route.baseUrl,
          apiKey: 'test-only'
        });
        expect(p.modelService?.id, route.baseUrl).toBe(registration.service.id);
        providers.set(route.baseUrl, p.id);
      }
      const providerId = providers.get(route.baseUrl)!;
      const model = await service.createModel(actor, {
        providerId,
        protocol: route.protocol as ModelProtocol,
        name,
        modelId: name,
        upstreamModelId: 'test-model',
        maxOutputTokens: 500
      });
      const binding = await resolveNativeBinding(store, policy, actor, name, route.protocol);
      await validateNativeBinding(store, policy, actor, binding);
      const interfaces = await service.providerInterfaces(actor, providerId);
      const exposed = interfaces.routes.find((r) => r.protocol === route.protocol)!;
      expect(exposed?.contracts, route.baseUrl + route.protocol).toEqual(route.operations);
      expect(exposed.wireOperations.length).toBeGreaterThan(0);
      const cap = await service.operationCapabilities(actor, model.id);
      expect(cap.operations[0]?.configured, route.baseUrl + route.protocol).toBe(true);
      if (route.protocol === 'model.extension')
        expect(exposed.operationSchemas).toEqual(route.operationSchemas);
    }
  }
}, 20000);

it('submits Runway media to the operation path and keeps the version and authentication on authorized GET polling', async () => {
  const store = new InMemoryModelCatalogStore();
  const policy = new TenantScopeModelAccessPolicy(store);
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const requests: Request[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push(new Request(url, init));
    return Response.json(
      requests.length === 1
        ? { id: 'task-123' }
        : { id: 'task-123', status: 'SUCCEEDED', output: ['https://example.org/file.mp3'] }
    );
  };
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl }),
    policy
  );
  const provider = await service.createProvider(actor, {
    name: 'Runway',
    providerKey: 'runway',
    baseUrl: 'https://api.dev.runwayml.com/v1',
    apiKey: 'test-only'
  });
  await service.createModel(actor, {
    providerId: provider.id,
    name: 'music',
    modelId: 'music',
    upstreamModelId: 'eleven_music_v2_5',
    protocol: 'model.extension'
  });
  const invoke = createNativeModelCall({ store, policy, credentials, fetchImpl });
  const result = await invoke({
    ...actor,
    modelIdentifier: 'music',
    request: {
      protocol: 'model.extension',
      body: op('model.audio.music', { model: 'other', promptText: 'instrumental' })
    }
  });
  expect(await new Response(result.body).json()).toMatchObject({ status: 'SUCCEEDED' });
  expect(requests.map((r) => [r.method, r.url])).toEqual([
    ['POST', 'https://api.dev.runwayml.com/v1/text_to_music'],
    ['GET', 'https://api.dev.runwayml.com/v1/tasks/task-123']
  ]);
  expect(await requests[0]!.json()).toEqual({
    model: 'eleven_music_v2_5',
    promptText: 'instrumental'
  });
  for (const r of requests) {
    expect(r.headers.get('x-runway-version')).toBe('2024-11-06');
    expect(r.headers.get('authorization')).toBe('Bearer test-only');
    expect(r.redirect).toBe('manual');
  }
}, 10000);

it('keeps a Runway submission dispatched when its first poll fails before connecting', async () => {
  const route = routeFor('runway', 'model.extension');
  const methods: string[] = [];
  const receipts: NativeReceipt[] = [];
  await expect(
    executeNativeModel({
      adapterRoute: route,
      binding: {
        protocol: 'model.extension',
        baseUrl: route.baseUrl,
        apiKey: 'fixture',
        model: 'eleven_music_v2_5'
      },
      request: {
        protocol: 'model.extension',
        body: op('model.audio.music', { promptText: 'instrumental' })
      },
      beforeDispatch: async () => {},
      beforePoll: async () => {},
      fetchImpl: async (url, init) => {
        methods.push(new Request(url, init).method);
        if (methods.length === 1) return Response.json({ id: 'task-123' });
        throw Object.assign(new ProviderHttpError('provider_unreachable', 502, 'Poll failed'), {
          dispatched: false
        });
      },
      onSettled: async (receipt) => {
        receipts.push(receipt);
      }
    })
  ).rejects.toMatchObject({ code: 'provider_unreachable', retryable: false });
  expect(methods).toEqual(['POST', 'GET']);
  expect(receipts).toMatchObject([{ status: 'failed', dispatched: true }]);
}, 10000);

it('sends Claude documents and OpenAI content blocks to the matching authenticated endpoints', async () => {
  const pdf = await request(
    'anthropic',
    'model.extension',
    op('model.document.analyze', { data: 'YQ==', prompt: 'read' }),
    async (url, init) => {
      const headers = new Headers(init?.headers);
      expect(url).toBe('https://api.anthropic.com/v1/messages');
      expect(headers.get('x-api-key')).toBe('only-for-upstream');
      expect(headers.get('anthropic-version')).toBe('2023-06-01');
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: 'bound-model',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'document', source: { media_type: 'application/pdf', data: 'YQ==' } },
              { type: 'text', text: 'read' }
            ]
          }
        ]
      });
      return Response.json({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 4, output_tokens: 2 }
      });
    }
  );
  expect((await pdf.json()).content[0].text).toBe('ok');
  const input = [{ type: 'image_url', image_url: { url: 'https://example.org/image.png' } }];
  const moderation = await request(
    'openai',
    'model.extension',
    op('model.moderate', { input }),
    async (url, init) => {
      expect(url).toBe('https://api.openai.com/v1/moderations');
      expect(JSON.parse(String(init?.body))).toEqual({ input, model: 'bound-model' });
      return Response.json({ results: [{ flagged: false }] });
    }
  );
  expect(await moderation.json()).toEqual({ results: [{ flagged: false }] });
});

it('maps Gemini image parts and rejects unsafe model or poll IDs before the next request', async () => {
  const file = new FormData();
  file.set('prompt', 'edit');
  file.set('image', new Blob(['a'], { type: 'image/png' }), 'input.png');
  const image = await request('gemini', 'openai.images.edits', file, async (url, init) => {
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('only-for-upstream');
    expect(JSON.parse(String(init?.body)).input[0].content[1]).toEqual({
      type: 'image',
      mime_type: 'image/png',
      data: 'YQ=='
    });
    return Response.json({
      steps: [
        { type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: 'Yg==' }] }
      ]
    });
  });
  expect(await image.json()).toEqual({ data: [{ b64_json: 'Yg==', mime_type: 'image/png' }] });
  const tokens = op('model.content.tokens', { contents: [{ parts: [{ text: 'hi' }] }] });
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (url) => {
    urls.push(String(url));
    return Response.json({ totalTokens: 4 });
  };
  await request('gemini', 'model.extension', tokens, fetchImpl);
  await expect(
    request('gemini', 'model.extension', tokens, fetchImpl, '../other')
  ).rejects.toThrow();
  expect(urls).toEqual([
    'https://generativelanguage.googleapis.com/v1beta/models/bound-model:countTokens'
  ]);
  await expect(
    request('xai', 'openai.images.generations', { prompt: 'a' }, async (url) => {
      urls.push(String(url));
      return Response.json({ request_id: '../../admin' });
    })
  ).rejects.toThrow();
  expect(urls).toHaveLength(2);
});

it('encodes xAI multipart uploads and sends only inspected audio back to callers', async () => {
  const form = new FormData();
  form.set('file', new Blob(['voice'], { type: 'audio/wav' }), 'sample.wav');
  form.set('language', 'zh');
  const result = await request('xai', 'openai.audio.transcriptions', form, async (url, init) => {
    expect(url).toBe('https://api.x.ai/v1/stt');
    expect(new Headers(init?.headers).has('content-type')).toBe(false);
    const data = init!.body as FormData;
    expect(await (data.get('file') as File).text()).toBe('voice');
    expect(data.get('language')).toBe('zh');
    return Response.json({ text: '转写' });
  });
  expect(await result.json()).toEqual({ text: '转写' });
  const audio = await request(
    'xai',
    'openai.audio.speech',
    { input: 'hi', voice: 'eve' },
    async (url, init) => {
      expect(url).toBe('https://api.x.ai/v1/tts');
      expect(JSON.parse(String(init?.body))).toEqual({
        text: 'hi',
        language: 'auto',
        voice_id: 'eve'
      });
      return new Response('RIFF1234WAVE', {
        headers: { 'content-type': 'application/octet-stream', 'set-cookie': 'unsafe' }
      });
    }
  );
  expect(audio.headers.get('content-type')).toBe('audio/wav');
  expect(audio.headers.has('set-cookie')).toBe(false);
  expect(await audio.text()).toBe('RIFF1234WAVE');
  await expect(
    request('xai', 'openai.audio.speech', { input: 'hi' }, async () =>
      Response.json({ error: 'failed' })
    )
  ).rejects.toThrow();
});

it('pins session models and converts xAI video jobs to the durable gateway shape', async () => {
  const open = async (provider: string, protocol: string) => {
    const route = routeFor(provider, protocol);
    return runModelAdapter(modelAdapterSource(route)!, 'request', {
      model: 'bound',
      protocol,
      body: { type: 'open' }
    });
  };
  expect(await open('gemini', 'model.realtime')).toMatchObject({
    waitForReady: true,
    data: { setup: { model: 'models/bound' } }
  });
  expect(await open('openai', 'dashscope.asr.realtime')).toMatchObject({
    data: {
      session: { audio: { input: { transcription: { model: 'bound' }, format: { rate: 24000 } } } }
    }
  });
  const video = modelAdapterSource(routeFor('xai', 'video.generations'))!;
  const context = { model: 'video-1', protocol: 'video.generations' };
  expect(
    await runModelAdapter(video, 'request', {
      ...context,
      body: {
        size: '1280x720',
        seconds: 5,
        prompt: 'run',
        image: { media_type: 'image/png', data: 'YQ==' }
      }
    })
  ).toMatchObject({ duration: 5, image: { url: 'data:image/png;base64,YQ==' } });
  expect(
    await runModelAdapter(video, 'response', {
      ...context,
      taskId: 'job',
      body: { status: 'done', video: { url: 'https://example.org/output', duration: 5 } }
    })
  ).toMatchObject({ body: { id: 'job', status: 'succeeded', usage: { video_seconds: 5 } } });
});

it('selects the declared OpenAI Responses socket and pins response.create to the authorized model', async () => {
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new TenantScopeModelAccessPolicy(store);
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({
      store,
      credentials,
      fetchImpl: async () => {
        throw Error();
      }
    }),
    policy
  );
  const provider = await service.createProvider(actor, {
    name: 'OpenAI',
    providerKey: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'fixture'
  });
  await service.createModel(actor, {
    name: 'socket',
    modelId: 'socket',
    upstreamModelId: 'gpt-bound',
    protocol: 'model.realtime',
    providerId: provider.id
  });
  const binding = await resolveNativeBinding(store, policy, actor, 'socket', 'model.realtime');
  if ('kind' in binding) throw Error();
  const frames: string[] = [];
  const socket = await openRealtimeModel({
    store,
    policy,
    credentials,
    actor,
    binding,
    authorize: async () => {},
    receive: async () => {},
    settled: async () => {},
    dial: (url, headers) => {
      expect(url).toBe('wss://api.openai.com/v1/responses');
      expect(new Headers(headers).get('authorization')).toBe('Bearer fixture');
      const channel = Object.assign(new EventEmitter(), {
        send(data: string | Uint8Array, cb: (err?: Error) => void) {
          frames.push(String(data));
          cb();
        },
        terminate() {}
      });
      queueMicrotask(() => channel.emit('open'));
      return channel;
    }
  });
  try {
    await socket.send(
      Buffer.from(JSON.stringify({ type: 'response.create', input: 'hello', model: 'override' })),
      false
    );
    expect(JSON.parse(frames[0]!)).toEqual({
      type: 'response.create',
      input: 'hello',
      model: 'gpt-bound'
    });
  } finally {
    await socket.close();
  }
});
