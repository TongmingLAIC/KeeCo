import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { expect, it, onTestFinished, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { importManifestPackage } from '@keeco/imports';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { modelServiceDirectory } from '@keeco/contracts/omniroute/model-service-setup';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import {
  InMemoryModelCatalogStore,
  InMemoryGatewayApiKeyStore,
  GatewayKeyService,
  ModelCatalogService,
  ModelServiceOwner,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  REALTIME_FRAME_BYTES,
  type GatewayTraceRecord
} from '@keeco/model-gateway';
import { gatewayKeyAdmission } from '../apps/api/src/gateway.js';
import {
  MODEL_REALTIME_KEY_PATH,
  MODEL_REALTIME_PATH,
  MODEL_REALTIME_PROTOCOL,
  registerRealtimeGateway
} from '../apps/api/src/gateway-realtime.js';
import { CatalogSpeechModels } from '../apps/api/src/speech-models.js';
import { dialModelRealtime } from '../apps/api/src/model-realtime-socket.js';

class Provider extends EventEmitter {
  frames: (string | Uint8Array)[] = [];
  closed = false;
  autoReady = true;
  send(data: string | Uint8Array, cb: (err?: Error) => void) {
    this.frames.push(data);
    cb();
    if (this.autoReady && this.frames.length === 1) this.reply({ event: 'started' });
  }
  reply(data: Record<string, unknown> | Buffer) {
    this.emit(
      'message',
      Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)),
      Buffer.isBuffer(data)
    );
  }
  terminate() {
    this.closed = true;
  }
}

async function fixture(pcm24k = false) {
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const owner = new ModelServiceOwner();
  const { supply } = importManifestPackage(
    ['keeco.yaml', 'adapter.js'].map((path) => ({
      path,
      content: Buffer.from(
        readFileSync(
          new URL('../examples/model-realtime-provider/' + path, import.meta.url),
          'utf8'
        ).replace(
          'path: /asr',
          pcm24k
            ? 'path: /asr\n            inputSampleRate: 24000\n            modelQuery: model\n            query: { intent: transcription }\n            headers: { OpenAI-Beta: realtime=v1 }'
            : 'path: /asr'
        )
      )
    }))
  );
  const ctx = { actor, acquisitionKey: newEntityId(), component: supply.components[0]! };
  await owner.acquire(ctx);
  onTestFinished(() =>
    modelServiceDirectory.configure(actor.tenantId, { installed: [], disabled: [] })
  );
  const store = new InMemoryModelCatalogStore();
  const policy = new TenantScopeModelAccessPolicy(store);
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({
      store,
      credentials,
      fetchImpl: async () => {
        throw Error('unexpected fetch');
      }
    }),
    policy
  );
  const provider = await service.createProvider(actor, {
    providerKey: 'atlas-live',
    name: 'Atlas Live',
    baseUrl: 'https://stream.atlas.example/v1',
    apiKey: 'test-only'
  });
  const create = (protocol: 'model.realtime' | 'dashscope.asr.realtime') =>
    service.createModel(actor, {
      providerId: provider.id,
      protocol,
      name: protocol,
      modelId: protocol,
      upstreamModelId: 'atlas-1'
    });
  const model = await create('model.realtime');
  const speech = await create('dashscope.asr.realtime');
  const upstream = new Provider();
  const dial = vi.fn((_url: string, _headers: Record<string, string>) => {
    queueMicrotask(() => upstream.emit('open'));
    return upstream;
  });
  const traces: GatewayTraceRecord[] = [];
  const resources = {
    store,
    policy,
    credentials,
    quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
    usageMeter: null,
    traceSink: {
      write: async (record: GatewayTraceRecord) => {
        traces.push(record);
      }
    }
  };
  const keys = new GatewayKeyService(new InMemoryGatewayApiKeyStore(), {
    secrets: new SecretsBox({ masterKey: generateMasterKey() })
  });
  const modelId = 'atlas-live/atlas-1';
  const issue = (endpoint: string) =>
    keys.create({ ...actor, name: 'test', scopes: { models: [model.id], endpoints: [endpoint] } });
  const key = await issue('model.realtime');
  const app = Fastify();
  await app.register(websocket);
  registerRealtimeGateway(app, MODEL_REALTIME_KEY_PATH, {
    ...resources,
    resolveActor: gatewayKeyAdmission(keys, async () => [
      { id: model.id, modelId, name: model.name ?? modelId, provider: provider.name }
    ]),
    dial
  });
  registerRealtimeGateway(app, MODEL_REALTIME_PATH, {
    ...resources,
    resolveActor: async () => actor,
    dial
  });
  await app.ready();
  onTestFinished(async () => {
    for (const client of app.websocketServer.clients) client.terminate();
    await app.close();
  });
  const connect = (token: string | null = key.token) =>
    app.injectWS(
      token === null
        ? MODEL_REALTIME_PATH + '?model=' + model.id
        : MODEL_REALTIME_KEY_PATH + '?model=' + modelId,
      {
        headers: {
          'sec-websocket-protocol': MODEL_REALTIME_PROTOCOL,
          ...(token && { authorization: 'Bearer ' + token })
        }
      }
    );
  return {
    actor,
    speech,
    service,
    resources,
    dial,
    traces,
    upstream,
    connect,
    issue,
    release: () => owner.release(ctx),
    revoke: () => keys.revoke(actor.tenantId, key.key.id)
  };
}

it('runs the declared WSS exchange on the API key gateway and accounts for the stream once', async () => {
  const { connect, issue, dial, upstream, traces } = await fixture();
  await expect(connect('')).rejects.toThrow('401');
  await expect(connect((await issue('openai.chat')).token)).rejects.toThrow('403');
  expect(dial).not.toHaveBeenCalled();
  const client = await connect();
  expect(String((await once(client, 'message'))[0])).toBe('{"type":"ready"}');
  expect(dial).toHaveBeenCalledWith('wss://stream.atlas.example/v1/live', {
    'x-api-key': 'test-only'
  });
  const start = JSON.parse(String(upstream.frames[0]));
  expect(start).toMatchObject({ action: 'start', engine: 'atlas-1', id: expect.any(String) });
  const pcm = Buffer.from([0, 1, 2, 255]);
  client.send('{"text":"hello"}');
  client.send(pcm);
  await vi.waitFor(() => expect(upstream.frames.slice(1)).toEqual(['{"text":"hello"}', pcm]));
  upstream.reply({ message: 'hi' });
  expect(String((await once(client, 'message'))[0])).toBe('{"message":"hi"}');
  upstream.reply(pcm);
  expect(await once(client, 'message')).toEqual([pcm, true]);
  client.send('{"type":"finish"}');
  await vi.waitFor(() => expect(upstream.frames.length).toBe(4));
  expect(JSON.parse(String(upstream.frames[3]))).toEqual({ action: 'stop', id: start.id });
  upstream.reply({ event: 'ended' });
  expect((await once(client, 'close'))[0]).toBe(1000);
  expect(upstream.closed).toBe(true);
  await vi.waitFor(() => expect(traces.map((t) => t.status)).toEqual(['started', 'succeeded']));
  expect(JSON.stringify(traces)).not.toMatch(/hello|test-only/);
});

it.each(['revoke', 'release', 'oversize', 'disconnect', 'policy', 'invalid frame'] as const)(
  'closes both sides on %s and stops forwarding',
  async (kind) => {
    const { connect, upstream, release, revoke, traces, resources, actor } = await fixture();
    const client = await connect(kind === 'revoke' ? undefined : null);
    await once(client, 'message');
    const closed = once(client, 'close');
    if (kind === 'revoke') await revoke();
    if (kind === 'policy') {
      const rules = await resources.store.getSecurityPolicy(actor.tenantId);
      vi.spyOn(resources.store, 'getSecurityPolicy').mockResolvedValue({
        ...rules,
        maxBodyBytes: 4
      });
    }
    if (kind === 'release') await release();
    else if (kind === 'disconnect') client.close();
    else if (kind === 'invalid frame') upstream.emit('message', Buffer.from('[]'), false);
    else
      client.send(
        kind === 'oversize' ? Buffer.alloc(REALTIME_FRAME_BYTES + 1) : '{"text":"blocked"}'
      );
    await closed;
    await vi.waitFor(() => expect(upstream.closed).toBe(true), { timeout: 2500 });
    expect(upstream.frames).toHaveLength(1);
    await vi.waitFor(() =>
      expect(traces.at(-1)?.status).toBe(kind === 'disconnect' ? 'cancelled' : 'failed')
    );
  }
);

it('aborts a provider that never acknowledges the open frame', async () => {
  const { connect, upstream, traces } = await fixture();
  vi.spyOn(upstream, 'reply').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const client = await connect();
    const closed = once(client, 'close');
    await vi.waitFor(() => expect(upstream.frames.length).toBe(1));
    await vi.advanceTimersByTimeAsync(15_001);
    expect((await closed)[0]).toBe(1011);
    expect(upstream.closed).toBe(true);
    expect(traces.at(-1)?.status).toBe('failed');
  } finally {
    vi.useRealTimers();
  }
});

it('runs the same Model package through the live speech consumer with PCM, transcript and usage', async () => {
  const { resources, dial, actor, speech, upstream, traces } = await fixture();
  const models = new CatalogSpeechModels({
    ...resources,
    realtimeDial: dial,
    dial: async () => {
      throw Error('unexpected built-in dial');
    }
  });
  expect((await models.list(actor)).map((m) => m.modelId)).toEqual([speech.id]);
  const client = await models.open(actor, speech.id);
  onTestFinished(() => client.close());
  expect(dial).toHaveBeenCalledWith('wss://stream.atlas.example/v1/asr', {
    'x-api-key': 'test-only'
  });
  expect(JSON.parse(String(upstream.frames[0])).audio).toMatchObject({
    sampleRate: 16000,
    channels: 1
  });
  const pcm = Buffer.from([1, 2, 3, 4]);
  await client.sendAudio(pcm);
  expect(upstream.frames[1]).toEqual(pcm);
  await client.finish();
  upstream.reply({ event: 'partial', transcript: 'hel' });
  upstream.reply({ event: 'final', transcript: 'hello' });
  upstream.reply({ event: 'usage', seconds: 1 });
  upstream.reply({ event: 'ended' });
  const events = [];
  for await (const event of client.events()) events.push(event);
  expect(events).toEqual([
    { kind: 'partial', text: 'hel' },
    { kind: 'final', text: 'hello' },
    { kind: 'ended' }
  ]);
  await client.close();
  expect(upstream.closed).toBe(true);
  expect(traces.at(-1)).toMatchObject({
    status: 'succeeded',
    responseSummary: { billedAudioSeconds: 1 }
  });
});

it('keeps PCM interpolation aligned across odd packet boundaries and pins WS parameters', async () => {
  const { resources, actor, dial, speech, upstream } = await fixture(true);
  const models = new CatalogSpeechModels({ ...resources, realtimeDial: dial });
  const stream = await models.open(actor, speech.id);
  onTestFinished(() => stream.close());
  expect(dial).toHaveBeenCalledWith(
    'wss://stream.atlas.example/v1/asr?model=atlas-1&intent=transcription',
    { 'x-api-key': 'test-only', 'OpenAI-Beta': 'realtime=v1' }
  );
  const pcm = (samples: number[]) => {
    const bytes = Buffer.alloc(samples.length * 2);
    samples.forEach((value, index) => bytes.writeInt16LE(value, index * 2));
    return bytes;
  };
  await stream.sendAudio(pcm([-300, 0, 300]));
  await stream.sendAudio(pcm([600, 900, 1200]));
  expect(upstream.frames.slice(1)).toEqual([
    pcm([-300, -200, 0, 200]),
    pcm([400, 600, 800, 1000, 1200])
  ]);
});

it('rejects unsafe transport destinations before opening a socket', () => {
  for (const url of [
    'ws://127.0.0.1',
    'wss://127.0.0.1',
    'wss://[::1]',
    'wss://localhost/?key=1'
  ]) {
    expect(() => dialModelRealtime(url, {})).toThrow('model_provider_address_denied');
  }
});

it('selects the shipped transcription route and exchanges duplex speech events through its packaged adapter', async () => {
  const { actor, service, resources, upstream, dial, traces } = await fixture();
  const provider = await service.createProvider(actor, {
    providerKey: 'asr',
    name: 'Speech',
    baseUrl: 'https://dashscope.aliyuncs.com/api-ws/v1',
    apiKey: 'test-only'
  });
  const speech = await service.createModel(actor, {
    providerId: provider.id,
    modelId: 'speech-test',
    name: 'Speech',
    protocol: 'dashscope.asr.realtime',
    upstreamModelId: 'paraformer-realtime-v2'
  });
  const models = new CatalogSpeechModels({ ...resources, realtimeDial: dial });
  const reply = upstream.reply.bind(upstream);
  const opened = () => JSON.parse(String(upstream.frames[0]));
  vi.spyOn(upstream, 'reply').mockImplementationOnce(() =>
    reply({
      header: { event: 'task-started', task_id: opened().header.task_id }
    })
  );
  const client = await models.open(actor, speech.id);
  onTestFinished(() => client.close());
  expect(dial).toHaveBeenCalledWith('wss://dashscope.aliyuncs.com/api-ws/v1/inference', {
    authorization: 'Bearer test-only'
  });
  expect(opened()).toMatchObject({
    header: { action: 'run-task', streaming: 'duplex' },
    payload: {
      model: 'paraformer-realtime-v2',
      parameters: { sample_rate: 16000, format: 'pcm' }
    }
  });
  await client.sendAudio(Buffer.from([1, 2]));
  await client.finish();
  const task_id = opened().header.task_id;
  expect(JSON.parse(String(upstream.frames[2])).header).toMatchObject({
    task_id,
    action: 'finish-task'
  });
  reply({
    header: { task_id, event: 'result-generated' },
    payload: { output: { sentence: { heartbeat: true } } }
  });
  reply({
    header: { task_id, event: 'result-generated' },
    payload: { output: { sentence: { text: '今' } } }
  });
  reply({
    header: { task_id, event: 'result-generated' },
    payload: { usage: { duration: 1 }, output: { sentence: { text: '今天', sentence_end: true } } }
  });
  reply({ header: { task_id, event: 'task-finished' } });
  const events = [];
  for await (const event of client.events()) events.push(event);
  expect(events).toEqual([
    { kind: 'partial', text: '今' },
    { kind: 'final', text: '今天' },
    { kind: 'ended' }
  ]);
  await client.close();
  expect(traces.at(-1)?.responseSummary).toMatchObject({ billedAudioSeconds: 1 });
});

it('keeps SophNet query credentials outside the socket address and accepts final speech before a clean close', async () => {
  const { resources, actor, service, traces } = await fixture();
  const provider = await service.createProvider(actor, {
    providerKey: 'sophnet',
    name: 'SophNet',
    baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
    apiKey: 'test-speech-only'
  });
  const model = await service.createModel(actor, {
    name: 'Speech',
    modelId: 'speech-live',
    upstreamModelId: 'stream-speech',
    protocol: 'dashscope.asr.realtime',
    providerId: provider.id
  });
  const upstream = new Provider();
  upstream.autoReady = false;
  const models = new CatalogSpeechModels({
    ...resources,
    realtimeDial: (url, headers, auth) => {
      expect(url).toBe(
        'wss://www.sophnet.com/api/open-apis/projects/easyllms/stream-speech?format=pcm&sample_rate=16000&heartbeat=true'
      );
      expect(headers).toEqual({});
      expect(auth).toEqual({ parameter: 'apikey', value: 'test-speech-only' });
      queueMicrotask(() => {
        upstream.emit('open');
        upstream.reply({ status: 'ok' });
      });
      return upstream;
    }
  });
  const client = await models.open(actor, model.id);
  onTestFinished(() => client.close());
  await client.sendAudio(Buffer.from([0, 1]));
  await client.finish();
  expect(upstream.frames).toEqual([Buffer.from([0, 1]), 'BYE']);
  upstream.reply({ text: '你好', is_sentence_end: true });
  upstream.emit('close', 1000);
  const events = [];
  for await (const event of client.events()) events.push(event);
  expect(events).toEqual([{ kind: 'final', text: '你好' }, { kind: 'ended' }]);
  expect(JSON.stringify(traces)).not.toContain('test-speech-only');
});
