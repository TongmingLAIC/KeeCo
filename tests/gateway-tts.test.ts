import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import {
  gatewaySecurityPolicySchema,
  InMemoryModelCatalogStore,
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  PersonalLocalModelAccessPolicy,
  type GatewayTraceRecord
} from '@keeco/model-gateway';
import {
  GATEWAY_TTS_PROTOCOLS,
  gatewayTtsMediaSynthesis,
  gatewayTtsSynthesizeTimeline,
  gatewayTtsSynthesize,
  rejectionReason,
  resolveGatewayTts,
  resolveSpeechModelByName,
  transportReason,
  upstreamExcerpt,
  type GatewayTtsOptions
} from '../apps/api/src/gateway-tts.js';
import {
  pluginHostErrorCode,
  pluginHostErrorLogFields
} from '../apps/api/src/plugin-host-capabilities.js';

const text = '这是一段不应出现在日志里的口播';
async function fixture(fetchImpl: typeof fetch, baseUrl = 'https://tts.example.test') {
  const actor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    admin: false,
    managementScope: 'own' as const
  };
  const store = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const service = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials, fetchImpl }),
    new PersonalLocalModelAccessPolicy(store)
  );
  const provider = await service.createProvider(actor, {
    providerKey: 'voice',
    name: 'Voice',
    baseUrl,
    apiKey: 'short-key'
  });
  const model = await service.createModel(actor, {
    providerId: provider.id,
    protocol: 'openai.audio.speech',
    name: 'Voice',
    modelId: 'voice-alias',
    upstreamModelId: 'speech-model'
  });
  const traces: GatewayTraceRecord[] = [];
  const dispatch = vi.fn(fetchImpl);
  const assertCurrent = vi.fn(async () => {});
  const settings: GatewayTtsOptions = {
    store,
    credentials,
    principal: actor,
    quotaGuard: new QuotaGuard(createInMemoryRateWindows()),
    usageMeter: null,
    traceSink: {
      write: async (record) => {
        traces.push(record);
      }
    },
    fetchImpl: dispatch,
    assertCurrent
  };
  const resolved = await resolveGatewayTts(settings, model.id);
  if (!resolved) throw Error('Missing speech route');
  const speak = gatewayTtsSynthesize(settings, resolved.binding);
  return {
    synthesize: (signal = new AbortController().signal) =>
      speak({ text, voice: 'Cherry', model: resolved.binding.route.upstreamModelId, signal }),
    disable: () => service.updateProvider(actor, provider.id, { status: 'disabled' }),
    dispatch,
    assertCurrent,
    traces
  };
}

it('uses the catalog adapter for each narrated segment, meters it and stops on revocation', async () => {
  const f = await fixture(
    async () => Response.json({ audio_data: '//s=' }),
    'https://api.mistral.ai/v1'
  );
  const speech = await f.synthesize();
  expect(speech.audio).toEqual(new Uint8Array([255, 251]));
  // The adapter was asked for MP3 and the answer states no type of its own.
  expect(speech.mediaType).toBe('audio/mpeg');
  const [url, init] = f.dispatch.mock.calls[0]!;
  expect(url).toBe('https://api.mistral.ai/v1/audio/speech');
  expect(JSON.parse(String(init?.body))).toEqual({
    input: text,
    model: 'speech-model',
    voice_id: 'Cherry',
    response_format: 'mp3'
  });
  expect(f.assertCurrent).toHaveBeenCalled();
  expect(f.traces.at(-1)).toMatchObject({ status: 'succeeded', protocol: 'openai.audio.speech' });
  await f.disable();
  await expect(f.synthesize()).rejects.toThrow('app_host_speech_route_changed');
  expect(f.dispatch).toHaveBeenCalledTimes(1);
});
it('uses the adapter endpoint and authentication for a WAV provider', async () => {
  const f = await fixture(
    async () =>
      Response.json({ outputs: [{ type: 'audio', mime_type: 'audio/wav', data: 'UklGRg==' }] }),
    'https://generativelanguage.googleapis.com/v1beta'
  );
  const speech = await f.synthesize();
  expect(speech.audio).toEqual(new Uint8Array([82, 73, 70, 70]));
  // Labelled with what the provider said it sent, which is not always MP3.
  expect(speech.mediaType).toBe('audio/wav');
  const [url, init] = f.dispatch.mock.calls[0]!;
  expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
  expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('short-key');
});
it('keeps native MP3 requests bound to the authorized upstream model', async () => {
  const f = await fixture(
    async () =>
      new Response(new Uint8Array([255, 251]), { headers: { 'content-type': 'audio/mpeg' } })
  );
  await f.synthesize();
  const [url, init] = f.dispatch.mock.calls[0]!;
  expect(String(url)).toBe('https://tts.example.test/v1/audio/speech');
  expect(JSON.parse(String(init?.body))).toEqual({
    model: 'speech-model',
    input: text,
    voice: 'Cherry',
    response_format: 'mp3'
  });
});
it('checks the plugin grant again immediately before sending the segment', async () => {
  const f = await fixture(async () => new Response(new Uint8Array([255, 251])));
  f.assertCurrent.mockRejectedValueOnce(new Error('grant revoked'));
  await expect(f.synthesize()).rejects.toThrow();
  expect(f.dispatch).not.toHaveBeenCalled();
});
it('classifies failures without retaining credentials, provider messages or narration', async () => {
  const f = await fixture(async () =>
    Response.json({ error: { message: 'short-key ' + text } }, { status: 400 })
  );
  const error = await f.synthesize().catch((e: unknown) => e);
  expect(error).toMatchObject({
    message: 'app_host_speech_upstream_rejected_400',
    speechDiagnostic: { reason: 'provider_http_error', status: 400 }
  });
  const logged = JSON.stringify(pluginHostErrorLogFields(error));
  expect(logged).not.toContain('short-key');
  expect(logged).not.toContain(text);
  expect(JSON.stringify(f.traces)).not.toContain(text);
});
it('distinguishes transport failure, interrupted audio and caller cancellation', async () => {
  const f = await fixture(async () => {
    throw new TypeError('fetch failed');
  });
  await expect(f.synthesize()).rejects.toThrow('app_host_speech_upstream_unreachable');
  const controller = new AbortController();
  controller.abort();
  await expect(f.synthesize(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.dispatch).toHaveBeenCalledTimes(1);
  const stream = await fixture(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('read ECONNRESET'));
          }
        })
      )
  );
  await expect(stream.synthesize()).rejects.toThrow('app_host_speech_upstream_interrupted');
});
it('refuses empty audio, non-audio content and oversized responses', async () => {
  for (const response of [
    new Response(),
    Response.json({ text }),
    new Response(new Uint8Array(8_000_001))
  ]) {
    const f = await fixture(async () => response);
    await expect(f.synthesize()).rejects.toThrow('app_host_speech_upstream_');
  }
});

const provider = {
  id: '0196a000-0000-7000-8000-000000000001',
  tenantId: '0196a000-0000-7000-8000-000000000002',
  status: 'active',
  credentialRef: 'sealed',
  baseUrl: 'https://tts.example.test/v1'
};
const route = {
  id: '0196a000-0000-7000-8000-000000000003',
  providerId: provider.id,
  upstreamModelId: 'seed-tts-2.0',
  protocol: 'volcengine.tts.http',
  status: 'enabled'
};
const binding = {
  model: {
    id: '0196a000-0000-7000-8000-000000000004',
    tenantId: provider.tenantId,
    status: 'enabled',
    ownerUserId: null
  },
  provider,
  route
} as unknown as Parameters<typeof gatewayTtsSynthesizeTimeline>[1];
function speechStore(entry: typeof binding) {
  return {
    getProvider: async () => entry.provider,
    getModel: async () => entry.model,
    listRoutes: async () => [entry.route],
    getSecurityPolicy: async () => gatewaySecurityPolicySchema.parse({})
  };
}
const options = {
  store: speechStore(binding),
  credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
  principal: { tenantId: provider.tenantId, userId: 'owner' }
} as unknown as GatewayTtsOptions;

const synthesize = (signal = new AbortController().signal) =>
  gatewayTtsSynthesizeTimeline(
    options,
    binding
  )({
    text: '这是一段不应出现在日志里的口播',
    model: 'seed-tts-2.0',
    voice: 'Cherry',
    signal
  });

/** The error plus every string it could leak through: message, cause, diagnostic. */
const leakable = (error: unknown): string[] => {
  const record = error as { message?: string; cause?: { message?: string } };
  const detail = (error as { speechDiagnostic?: Record<string, unknown> }).speechDiagnostic ?? {};
  return [
    record.message ?? '',
    record.cause?.message ?? '',
    ...Object.values(detail).map((value) => String(value))
  ];
};

afterEach(() => vi.unstubAllGlobals());

describe('transport failure classification', () => {
  it('reads the real code from the fetch cause chain, never from its message', () => {
    expect(transportReason({ code: 'ECONNREFUSED', syscall: 'connect' })).toBe('ECONNREFUSED');
    expect(transportReason({ code: 'UND_ERR_HEADERS_TIMEOUT' })).toBe('UND_ERR_HEADERS_TIMEOUT');
    expect(transportReason({ cause: { code: 'ETIMEDOUT' } })).toBe('ETIMEDOUT');
  });

  it('refuses anything that is not a bounded code instead of logging free text', () => {
    expect(transportReason({ code: 'ECONNREFUSED http://10.0.0.1' })).toBe('unknown');
    expect(transportReason({ code: 'x'.repeat(65) })).toBe('unknown');
    expect(transportReason(null)).toBe('unknown');
  });

  it('classifies a provider refusal by its JSON error code', () => {
    expect(
      rejectionReason(
        '{"error":{"message":"x","type":"invalid_request_error","code":"invalid_parameter"}}'
      )
    ).toBe('invalid_parameter');
    expect(rejectionReason('{"error":{"message":"x","type":"invalid_request_error"}}')).toBe(
      'invalid_request_error'
    );
    expect(rejectionReason('<html>502</html>')).toBe('http');
  });

  it('classifies a refusal that states its code at the top level, as Alibaba Cloud does', () => {
    expect(rejectionReason('{"code":"InvalidApiKey","message":"x","request_id":"r"}')).toBe(
      'InvalidApiKey'
    );
    // The nested code wins when both are present, and a non-code is not read.
    expect(rejectionReason('{"code":"outer","error":{"code":"inner","message":"x"}}')).toBe(
      'inner'
    );
    expect(rejectionReason('{"code":"a code with spaces","message":"x"}')).toBe('http');
  });
});

describe('provider message excerpt', () => {
  it('keeps the part that explains a refused voice', () => {
    expect(
      upstreamExcerpt(
        '{"error":{"message":"Cherry is not a supported voice","code":"invalid_parameter"}}'
      )
    ).toBe('Cherry is not a supported voice');
  });

  it.each([
    [
      'bearer token',
      'Authorization: Bearer sk-abcdef0123456789',
      'Authorization: Bearer [redacted]'
    ],
    [
      'OpenAI style key',
      'Incorrect API key provided: sk-9f8e7d6c5e4f3a2b1c0d9e8f',
      'Incorrect API key provided: [redacted]'
    ],
    [
      'opaque key',
      'Invalid API-key: 9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d',
      'Invalid API-key: [redacted]'
    ],
    ['url carrying a secret', 'see https://api.example.test/v1?key=abcdefgh12345678', 'see [url]']
  ])('redacts a %s echoed by the provider', (_label, message, expected) => {
    expect(upstreamExcerpt(`{"error":{"message":"${message}"}}`)).toBe(expected);
  });

  it('removes whole escape sequences and control characters and bounds the length', () => {
    // Words, not a long unbroken run: a 24+ character alphanumeric run is
    // deliberately treated as a key-shaped secret and redacted (covered below).
    const sentence = 'the requested voice is not available for this model ';
    const excerpt = upstreamExcerpt(
      JSON.stringify({ error: { message: 'refused\u001b[31m\u0007\n' + sentence.repeat(20) } })
    );
    expect(excerpt).toHaveLength(300);
    expect(excerpt).toMatch(/^refused (the requested voice )/);
    // The assertion is that no control byte survived, so matching them is the point.
    // eslint-disable-next-line no-control-regex -- asserts control bytes were removed
    expect(excerpt).not.toMatch(/[\u0000-\u001f\u007f]|\[31m/);
  });

  it('treats a long unbroken alphanumeric run as a key-shaped secret', () => {
    expect(upstreamExcerpt('{"error":{"message":"token d41d8cd98f00b204e9800998ecf8427e"}}')).toBe(
      'token [redacted]'
    );
  });
});

describe('gateway TTS failure reporting', () => {
  it('reports a transport failure as unreachable with the underlying code, not as a refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
        });
      })
    );
    const error = await synthesize().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('app_host_speech_upstream_unreachable');
    expect((error as { speechDiagnostic: Record<string, unknown> }).speechDiagnostic).toMatchObject(
      {
        url: 'https://tts.example.test/v1/tts/unidirectional',
        model: 'seed-tts-2.0',
        voice: 'Cherry',
        inputChars: 15,
        reason: 'ECONNREFUSED'
      }
    );
  });

  it('reports a 400 as a rejected request carrying the status and the classified reason', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            '{"error":{"message":"Cherry is not a supported voice","type":"invalid_request_error","code":"invalid_parameter"}}',
            { status: 400 }
          )
      )
    );
    const error = await synthesize().catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected_400');
    expect((error as { speechDiagnostic: Record<string, unknown> }).speechDiagnostic).toMatchObject(
      {
        status: 400,
        reason: 'invalid_parameter',
        upstreamMessage: 'Cherry is not a supported voice'
      }
    );
  });

  it('reports a dropped audio stream as interrupted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0xff, 0xfb]));
            controller.error(new Error('read ECONNRESET'));
          }
        });
        return new Response(body, { status: 200 });
      })
    );
    const error = await synthesize().catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_interrupted');
    expect((error as { speechDiagnostic: Record<string, unknown> }).speechDiagnostic).toMatchObject(
      {
        status: 200
      }
    );
  });

  it('does not relabel a caller abort as a provider failure', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('This operation was aborted', 'AbortError');
      })
    );
    const error = await synthesize(controller.signal).catch((cause: unknown) => cause);
    expect((error as Error).name).toBe('AbortError');
    expect((error as { speechDiagnostic?: unknown }).speechDiagnostic).toBeUndefined();
  });

  it('never lets the credential or the narration reach an error or its diagnostics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url: URL, init: RequestInit) =>
          new Response(
            `{"error":{"message":"rejected ${init.headers instanceof Headers ? init.headers.get('Authorization') : 'none'} for ${(init.body as string).slice(0, 40)}"}}`,
            { status: 400 }
          )
      )
    );
    const error = await synthesize().catch((cause: unknown) => cause);
    for (const text of leakable(error)) {
      expect(text).not.toContain('sk-live-secret');
      expect(text).not.toContain('口播');
    }
  });

  it('bounds how much of an oversized error body it reads', async () => {
    let pulled = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled > 50) controller.close();
            else controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
          }
        });
        return new Response(body, { status: 502 });
      })
    );
    const error = await synthesize().catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected_502');
    expect(pulled).toBeLessThan(50);
  });
});

// The protocol is the one the model's route was bound to, read off the route
// rather than tried in turn against the catalog.
describe('gateway TTS protocol binding', () => {
  const modelId = '0196a000-0000-7000-8000-000000000004';
  const optionsFor = (routeProtocol: string) =>
    ({
      store: {
        getModel: async () => ({
          id: modelId,
          tenantId: provider.tenantId,
          ownerUserId: null,
          status: 'enabled',
          modelId: 'volcengine:seed-tts-2.0'
        }),
        findModelsByIdentifier: async () => [],
        // The route the model was created with carries its protocol.
        listRoutes: async () => [
          {
            id: route.id,
            tenantId: provider.tenantId,
            modelCatalogId: modelId,
            providerId: provider.id,
            upstreamModelId: 'seed-tts-2.0',
            priority: 100,
            weight: 100,
            status: 'enabled',
            protocol: routeProtocol
          }
        ],
        getProvider: async () => ({ ...provider, credentialRef: 'sealed' }),
        getRoute: async () => null,
        listGrants: async () => [],
        // Resolution reads the content policy; an empty one imposes no restriction.
        getSecurityPolicy: async () => gatewaySecurityPolicySchema.parse({})
      },
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' }
    }) as unknown as GatewayTtsOptions;

  it('binds the caption style to the protocol the route was created with', async () => {
    const volcengine = await resolveGatewayTts(optionsFor('volcengine.tts.http'), modelId);
    expect(volcengine?.speechCues).toBe('word-timeline');
    expect(volcengine?.binding.route.protocol).toBe('volcengine.tts.http');
    const volcengine3 = await resolveGatewayTts(optionsFor('volcengine.tts-3.http'), modelId);
    expect(volcengine3?.speechCues).toBe('word-timeline');
    expect(volcengine3?.binding.route.protocol).toBe('volcengine.tts-3.http');
    const openai = await resolveGatewayTts(optionsFor('openai.audio.speech'), modelId);
    expect(openai?.speechCues).toBe('segment-duration');
    // Qwen-Audio-TTS reports word timestamps; Qwen-TTS reports none.
    const audioTts = await resolveGatewayTts(optionsFor('dashscope.audio-tts.http'), modelId);
    expect(audioTts?.speechCues).toBe('word-timeline');
    expect(audioTts?.binding.route.protocol).toBe('dashscope.audio-tts.http');
    const tts = await resolveGatewayTts(optionsFor('dashscope.tts.http'), modelId);
    expect(tts?.speechCues).toBe('segment-duration');
    expect(tts?.binding.route.protocol).toBe('dashscope.tts.http');
  });

  it('is not a synthesis voice when its route speaks another protocol', async () => {
    expect(await resolveGatewayTts(optionsFor('openai.chat'), modelId)).toBeNull();
  });
});

describe('Volcengine timeline synthesis governance', () => {
  const modelId = '0196a000-0000-7000-8000-000000000004';
  const route = {
    id: '0196a000-0000-7000-8000-000000000005',
    tenantId: provider.tenantId,
    modelCatalogId: modelId,
    providerId: provider.id,
    upstreamModelId: 'seed-tts-2.0',
    priority: 100,
    weight: 100,
    status: 'enabled',
    protocol: 'volcengine.tts.http'
  };
  const model = {
    id: modelId,
    tenantId: provider.tenantId,
    ownerUserId: null,
    status: 'enabled',
    modelId: 'volcengine:seed-tts-2.0',
    pricing: { inferencePricing: { 'volcengine.tts.http': { unit: 'input_character' } } }
  };
  // A platform provider (owner null): its traffic is billed, not provider-direct.
  const owned = {
    ...provider,
    ownerUserId: null,
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null
  };
  const binding = { model, route, provider: owned } as unknown as Parameters<
    typeof gatewayTtsSynthesizeTimeline
  >[1];
  const audio = () => new Response('{"code":0,"data":"//s="}\n{"code":20000000}\n');

  function governed(
    overrides: {
      rpmLimit?: number | null;
      tpmLimit?: number | null;
      peek?: { allowed: boolean } | null;
    } = {}
  ) {
    const providerWithLimits = {
      ...owned,
      rpmLimit: overrides.rpmLimit ?? null,
      tpmLimit: overrides.tpmLimit ?? null
    };
    const traces: Record<string, unknown>[] = [];
    const quota = {
      enforceRequest: vi.fn(async () => ({ allowed: true })),
      peekRequest: vi.fn(async () => overrides.peek ?? { allowed: true, retryAfterMs: 0 })
    };
    const meter = {
      reconciliation: { markDispatched: vi.fn(async () => {}) },
      reserve: vi.fn(async () => true),
      saveRecoveryReceipt: vi.fn(async () => {}),
      recordWithPricing: vi.fn(async () => ({
        outcome: 'recorded',
        costMicros: 1,
        currency: 'CNY'
      })),
      recordUnbilled: vi.fn(async () => ({ outcome: 'recorded', costMicros: null, currency: null }))
    };
    const options = {
      store: {
        ...speechStore(binding),
        getProvider: async () => providerWithLimits
      },
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' },
      quotaGuard: quota,
      traceSink: { write: async (record: Record<string, unknown>) => void traces.push(record) },
      usageMeter: meter
    } as unknown as GatewayTtsOptions;
    return { options, traces, quota, meter };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('writes a started and an ended trace per synthesis, with the route protocol', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const { options, traces } = governed();
    await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好，世界。',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(traces).toHaveLength(2);
    expect(traces[0]).toMatchObject({ status: 'started', protocol: 'volcengine.tts.http' });
    expect(traces[1]).toMatchObject({
      status: 'succeeded',
      protocol: 'volcengine.tts.http',
      modelCatalogId: modelId,
      upstreamModel: 'seed-tts-2.0',
      requestSummary: { operation: 'speech-synthesis', inputChars: 6, voice: 'Cherry' },
      responseSummary: { estimatedChars: 6 }
    });
    // The narration itself never reaches the trace.
    expect(JSON.stringify(traces)).not.toContain('你好，世界');
    expect(JSON.stringify(traces)).not.toContain('sk-live-secret');
  });

  it('bills the estimate when the protocol reports no billed count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const { options, meter } = governed();
    await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好，世界。',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(meter.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        estimatedMeasurements: [{ unit: 'character', quantity: '6' }],
        pricing: model.pricing
      })
    );
    expect(meter.recordWithPricing).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'succeeded',
        measurements: [{ unit: 'character', quantity: '6' }]
      }),
      { pricing: model.pricing }
    );
  });

  it('enforces the provider rpm limit once per synthesis', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const { options, quota } = governed({ rpmLimit: 30 });
    const synthesize = gatewayTtsSynthesizeTimeline(options, binding);
    const input = {
      text: '你好',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    };
    await synthesize(input);
    await synthesize(input);
    expect(quota.enforceRequest).toHaveBeenCalledTimes(2);
    expect(quota.enforceRequest).toHaveBeenCalledWith(
      expect.objectContaining({ subject: `provider:${provider.id}:rpm`, limit: 30 })
    );
  });

  it('does not enforce rpm when the provider sets no limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const { options, quota } = governed();
    await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(quota.enforceRequest).not.toHaveBeenCalled();
    expect(quota.peekRequest).not.toHaveBeenCalled();
  });

  it('refuses before the upstream when a window is over, and never bills it', async () => {
    const fetchMock = vi.fn(async () => audio());
    vi.stubGlobal('fetch', fetchMock);
    const { options, traces, meter, quota } = governed({
      tpmLimit: 1000,
      peek: { allowed: false }
    });
    const error = await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    }).catch((cause: unknown) => cause);
    expect((error as Error).name).toBe('QuotaExceededError');
    expect(quota.peekRequest).toHaveBeenCalledWith(
      expect.objectContaining({ subject: `provider:${provider.id}:tpm`, limit: 1000 })
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ status: 'failed', errorReason: 'quota_exceeded' });
    expect(meter.recordWithPricing).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        measurements: [{ unit: 'character', quantity: '0' }]
      }),
      { pricing: model.pricing }
    );
  });

  it('records a refused synthesis as failed and releases its hold', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":{"message":"no"}}', { status: 400 }))
    );
    const { options, traces, meter } = governed();
    await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    }).catch(() => undefined);
    expect(traces).toHaveLength(2);
    expect(traces[1]).toMatchObject({
      status: 'failed',
      errorReason: 'app_host_speech_upstream_rejected_400'
    });
    expect(meter.recordWithPricing).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        measurements: [{ unit: 'character', quantity: '0' }]
      }),
      { pricing: model.pricing }
    );
  });

  it('does none of it when no governance is injected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const options = {
      store: speechStore(binding),
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' }
    } as unknown as GatewayTtsOptions;
    const result = await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(Array.from(result.audio)).toEqual([0xff, 0xfb]);
  });

  it('traces without billing when only a trace sink is injected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const traces: unknown[] = [];
    const options = {
      store: speechStore(binding),
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' },
      traceSink: { write: async (record: unknown) => void traces.push(record) }
    } as unknown as GatewayTtsOptions;
    await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(traces).toHaveLength(2);
  });

  it('records, but never bills, a provider the person connected themselves', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const { options, meter } = governed();
    // The person's own connection: metered, but the platform does not price it.
    options.store.getProvider = async () => ({ ...owned, ownerUserId: 'owner' }) as never;
    await gatewayTtsSynthesizeTimeline(
      options,
      binding
    )({
      text: '你好',
      model: 'seed-tts-2.0',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(meter.reserve).not.toHaveBeenCalled();
    expect(meter.recordWithPricing).not.toHaveBeenCalled();
    expect(meter.recordUnbilled).toHaveBeenCalledWith(
      expect.objectContaining({ measurements: [{ unit: 'character', quantity: '2' }] })
    );
  });
});

// The port the model media tool calls: it resolves the model the person named,
// governs the request once and hands back only the audio.
describe('gateway TTS media synthesis', () => {
  const modelId = '0196a000-0000-7000-8000-000000000006';
  const model = {
    id: modelId,
    tenantId: provider.tenantId,
    ownerUserId: null,
    status: 'enabled',
    modelId: 'volcengine:seed-tts-2.0',
    pricing: { inferencePricing: { 'volcengine.tts.http': { unit: 'input_character' } } }
  };
  const route = {
    id: '0196a000-0000-7000-8000-000000000007',
    tenantId: provider.tenantId,
    modelCatalogId: modelId,
    providerId: provider.id,
    upstreamModelId: 'seed-tts-2.0',
    priority: 100,
    weight: 100,
    status: 'enabled',
    protocol: 'volcengine.tts.http'
  };
  const input = (
    overrides: {
      modelIdentifier?: string;
      protocol?:
        | 'volcengine.tts.http'
        | 'volcengine.tts-3.http'
        | 'dashscope.audio-tts.http'
        | 'dashscope.tts.http';
      text?: string;
    } = {}
  ) => ({
    protocol: 'volcengine.tts.http' as const,
    modelIdentifier: 'volcengine:seed-tts-2.0',
    text: '你好，世界。',
    voice: 'zh_female_vv_uranus_bigtts',
    signal: new AbortController().signal,
    ...overrides
  });
  /** A well-formed Volcengine reply for either protocol, carrying two bytes of audio. */
  const volcengineReply = (
    protocol: 'volcengine.tts.http' | 'volcengine.tts-3.http' = 'volcengine.tts.http'
  ) => {
    const line = (value: object) => JSON.stringify(value).concat('\n');
    const audio = Buffer.from([0xff, 0xfb]).toString('base64');
    const body =
      protocol === 'volcengine.tts.http'
        ? line({ code: 0, message: '', data: audio }) +
          line({ code: 20000000, message: 'ok', data: null })
        : line({ event: 'ready', session_id: 's-1' }) +
          line({ event: 'audio', audio }) +
          line({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });
    return vi.fn(async () => new Response(body, { status: 200 }));
  };

  function port(
    overrides: {
      routeProtocol?: string;
      /** Extra catalog models the person also owns, all authorized. */
      extraModels?: Array<{ model: Record<string, unknown>; route: Record<string, unknown> }>;
    } = {}
  ) {
    const routeProtocol = overrides.routeProtocol ?? route.protocol;
    const modelRoute = { ...route, protocol: routeProtocol };
    const others = overrides.extraModels ?? [];
    const allModels = [model, ...others.map((item) => item.model)] as Array<
      Record<string, unknown> & { id: string; tenantId: string; modelId: string }
    >;
    const routeOf = (id: unknown) =>
      id === modelId ? modelRoute : (others.find((item) => item.model.id === id)?.route ?? null);
    const traces: Record<string, unknown>[] = [];
    const quota = {
      enforceRequest: vi.fn(async () => ({ allowed: true })),
      peekRequest: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 }))
    };
    const meter = {
      reconciliation: { markDispatched: vi.fn(async () => {}) },
      reserve: vi.fn(async () => true),
      saveRecoveryReceipt: vi.fn(async () => {}),
      recordWithPricing: vi.fn(async () => ({
        outcome: 'recorded',
        costMicros: 1,
        currency: 'CNY'
      })),
      recordUnbilled: vi.fn(async () => ({ outcome: 'recorded', costMicros: null, currency: null }))
    };
    // A Volcengine 2.0 base address ends in its version segment.
    const ownedProvider = {
      ...provider,
      baseUrl: 'https://openspeech.bytedance.com/api/v1',
      ownerUserId: null,
      credentialRef: 'sealed',
      // A limit makes the rpm gate count one admission per governed request.
      rpmLimit: 30
    };
    const options = {
      store: {
        getModel: async (_tenantId: string, id: string) =>
          allModels.find((item) => item.id === id) ?? null,
        // The catalog answers a model's public id (its alias) here.
        findModelsByIdentifier: async (_tenantId: string, identifier: string) =>
          allModels.filter((item) => item.modelId === identifier),
        listModels: async () => allModels.filter((item) => item.status === 'enabled'),
        listRoutes: async (_tenantId: string, id: string) => {
          const found = routeOf(id);
          return found ? [found] : [];
        },
        getProvider: async () => ownedProvider,
        // Synthesis re-reads the route before transmitting, to refuse a changed one.
        getRoute: async (_tenantId: string, id: string) =>
          id === modelRoute.id
            ? modelRoute
            : (others.find((item) => item.route.id === id)?.route ?? null),
        listGrants: async () => [],
        getSecurityPolicy: async () => gatewaySecurityPolicySchema.parse({})
      },
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' },
      quotaGuard: quota,
      traceSink: { write: async (record: Record<string, unknown>) => void traces.push(record) },
      usageMeter: meter
    } as unknown as GatewayTtsOptions;
    return { options, traces, quota, meter, fetch: volcengineReply() };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('resolves the model by its catalog alias, governs once and returns the audio', async () => {
    const fetchMock = volcengineReply();
    vi.stubGlobal('fetch', fetchMock);
    const { options, traces, quota, meter } = port();
    const resolved = await resolveGatewayTts(options, 'volcengine:seed-tts-2.0');
    expect(resolved?.speechCues).toBe('word-timeline');
    const bytes = await gatewayTtsMediaSynthesis(options, input());
    expect([...bytes.audio]).toEqual([0xff, 0xfb]);
    // Volcengine answers with the MP3 it was asked for.
    expect(bytes.mediaType).toBe('audio/mpeg');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Exactly one governed request: admission, a started and an ended trace, one metering.
    expect(quota.enforceRequest).toHaveBeenCalledTimes(1);
    expect(traces).toHaveLength(2);
    expect(traces[0]).toMatchObject({ status: 'started', protocol: 'volcengine.tts.http' });
    expect(meter.reserve).toHaveBeenCalledTimes(1);
  });

  it('refuses the provider/model form, which carries no catalog route', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { options, quota, meter, traces } = port();
    for (const modelIdentifier of [
      'volcengine/seed-tts-2.0',
      'personal/0196a000-0000-7000-8000-000000000001/seed-tts-2.0'
    ]) {
      const error = await gatewayTtsMediaSynthesis(options, { ...input(), modelIdentifier }).catch(
        (cause: unknown) => cause
      );
      expect((error as Error).message).toBe('app_host_speech_route_changed');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    // Refused before governance: no admission, no trace, nothing metered.
    expect(quota.enforceRequest).not.toHaveBeenCalled();
    expect(meter.reserve).not.toHaveBeenCalled();
    expect(traces).toHaveLength(0);
  });

  // The tool is told protocol names but not which model speaks which, so for a
  // model it does not know it guesses. The catalog knows: the refusal says
  // which protocol the named model does speak, so the next call is not a guess.
  describe('a model named under the wrong protocol', () => {
    const openrouterModel = {
      model: {
        ...model,
        id: '0196a000-0000-7000-8000-000000000008',
        modelId: 'setup-6f0d:qwen/qwen-audio-3.0-tts-flash'
      },
      route: {
        ...route,
        id: '0196a000-0000-7000-8000-000000000009',
        protocol: 'openai.audio.speech',
        upstreamModelId: 'qwen/qwen-audio-3.0-tts-flash'
      }
    };
    const refused = async (options: GatewayTtsOptions, modelIdentifier: string) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const error = (await gatewayTtsMediaSynthesis(options, input({ modelIdentifier })).catch(
        (cause: unknown) => cause
      )) as Error & { userGuidance?: string };
      expect(error.message).toBe('app_host_speech_route_changed');
      expect(fetchMock).not.toHaveBeenCalled();
      return error.userGuidance ?? '';
    };

    it('names the protocol the model really speaks', async () => {
      const { options } = port({ extraModels: [openrouterModel] });
      const guidance = await refused(options, 'qwen/qwen-audio-3.0-tts-flash');
      expect(guidance).toContain('openai.audio.speech');
      expect(guidance).toContain('不是火山引擎语音合成 2.0');
      // The model itself was named correctly, so the name is not what to change.
      expect(guidance).not.toContain('没有叫');
    });

    it('lets an upstream name containing a slash through, when it is a model', async () => {
      const { options } = port({ extraModels: [openrouterModel] });
      // `qwen/…` is a vendor namespace, not the `connection/model` form.
      const guidance = await refused(options, 'qwen/qwen-audio-3.0-tts-flash');
      expect(guidance).toContain('openai.audio.speech');
    });

    it('still refuses the connection/model form, which names no model', async () => {
      const { options } = port({ extraModels: [openrouterModel] });
      const guidance = await refused(options, 'setup-6f0d/qwen/qwen-audio-3.0-tts-flash');
      expect(guidance).toContain('不要用「连接/模型 ID」的写法');
    });

    it('does not name a protocol for a name that is no model at all', async () => {
      const { options } = port({ extraModels: [openrouterModel] });
      const guidance = await refused(options, 'gpt-4o-mini-tts');
      expect(guidance).not.toContain('而是');
      expect(guidance).toContain('没有叫');
    });

    it('does not reveal the protocol of a model the person may not use', async () => {
      const { options } = port({
        extraModels: [
          { model: { ...openrouterModel.model, status: 'disabled' }, route: openrouterModel.route }
        ]
      });
      const guidance = await refused(options, 'qwen/qwen-audio-3.0-tts-flash');
      expect(guidance).not.toContain('openai.audio.speech');
    });

    it('lists every protocol a model with several routes speaks', async () => {
      const { options } = port({
        extraModels: [
          openrouterModel,
          {
            model: { ...openrouterModel.model, id: '0196a000-0000-7000-8000-000000000028' },
            route: {
              ...openrouterModel.route,
              id: '0196a000-0000-7000-8000-000000000029',
              protocol: 'openai.chat',
              upstreamModelId: 'qwen/qwen-audio-3.0-tts-flash'
            }
          }
        ]
      });
      const guidance = await refused(options, 'qwen/qwen-audio-3.0-tts-flash');
      expect(guidance).toContain('openai.audio.speech');
      expect(guidance).toContain('openai.chat');
    });
  });

  it('refuses a model the person is not authorized for, without calling the client', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { options, quota, meter } = port();
    const error = await gatewayTtsMediaSynthesis(options, {
      ...input(),
      modelIdentifier: '0196a000-0000-7000-8000-000000000099'
    }).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_route_changed');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(quota.enforceRequest).not.toHaveBeenCalled();
    expect(meter.reserve).not.toHaveBeenCalled();
  });

  // The tool is told protocol names but not model names, so it passes the
  // protocol itself as the model, or nothing. The host answers with the
  // person's one model for that protocol instead of refusing.
  it.each([
    ['the protocol name in place of a model', { modelIdentifier: 'volcengine.tts.http' }],
    ['an empty model', { modelIdentifier: '' }]
  ])(
    "picks the person's one model for the protocol when the tool passes %s",
    async (_label, extra) => {
      const fetchMock = volcengineReply();
      vi.stubGlobal('fetch', fetchMock);
      const { options, traces } = port();
      const bytes = await gatewayTtsMediaSynthesis(options, input(extra));
      expect([...bytes.audio]).toEqual([0xff, 0xfb]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // The resolved model is the person's own 2.0 model, not some other one.
      expect(traces[1]).toMatchObject({
        status: 'succeeded',
        protocol: 'volcengine.tts.http',
        modelCatalogId: modelId,
        upstreamModel: 'seed-tts-2.0'
      });
    }
  );

  it("finds the 3.0 model for the 3.0 protocol among the person's other speech models", async () => {
    const fetchMock = volcengineReply('volcengine.tts-3.http');
    vi.stubGlobal('fetch', fetchMock);
    const thirdId = '0196a000-0000-7000-8000-000000000008';
    const { options, traces } = port({
      extraModels: [
        {
          model: { ...model, id: thirdId, modelId: 'volcengine:doubao-seed-tts-3.0' },
          route: {
            ...route,
            id: '0196a000-0000-7000-8000-000000000009',
            protocol: 'volcengine.tts-3.http'
          }
        }
      ]
    });
    await gatewayTtsMediaSynthesis(
      options,
      input({ protocol: 'volcengine.tts-3.http', modelIdentifier: '' })
    );
    expect(traces[1]).toMatchObject({
      protocol: 'volcengine.tts-3.http',
      modelCatalogId: thirdId
    });
  });

  it('refuses, without guessing, when the person has two models for the protocol', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const otherId = '0196a000-0000-7000-8000-000000000008';
    const { options, traces } = port({
      extraModels: [
        {
          model: { ...model, id: otherId, modelId: 'volcengine:another-2.0' },
          route: { ...route, id: '0196a000-0000-7000-8000-000000000009' }
        }
      ]
    });
    const error = (await gatewayTtsMediaSynthesis(options, input({ modelIdentifier: '' })).catch(
      (cause: unknown) => cause
    )) as Error & { userGuidance?: string };
    expect(error.message).toBe('app_host_speech_route_changed');
    // The person is told both ids so the next call can name one.
    expect(error.userGuidance).toContain(modelId);
    expect(error.userGuidance).toContain(otherId);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(traces).toHaveLength(0);
  });

  it("refuses, in the person's terms, when no model speaks the protocol yet", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { options } = port();
    const error = (await gatewayTtsMediaSynthesis(
      options,
      input({ protocol: 'volcengine.tts-3.http', modelIdentifier: '' })
    ).catch((cause: unknown) => cause)) as Error & { userGuidance?: string };
    expect(error.message).toBe('app_host_speech_route_changed');
    expect(error.userGuidance).toContain('火山引擎语音合成 3.0');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a named model whose route speaks another protocol than the call asked for', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { options, quota } = port();
    const error = (await gatewayTtsMediaSynthesis(
      options,
      input({ protocol: 'volcengine.tts-3.http' })
    ).catch((cause: unknown) => cause)) as Error & { userGuidance?: string };
    expect(error.message).toBe('app_host_speech_route_changed');
    // Names the model's real protocol so the caller can correct the call.
    expect(error.userGuidance).toContain('volcengine.tts.http');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(quota.enforceRequest).not.toHaveBeenCalled();
  });

  it("never swaps a named model for the protocol's other model", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { options } = port();
    const error = await gatewayTtsMediaSynthesis(
      options,
      input({ modelIdentifier: 'volcengine:not-added' })
    ).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_route_changed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A person reads the upstream model name in a model's details, so that is the
  // name they type. It is not the catalog id, which carries a generated prefix.
  it.each([
    ['the upstream model name', 'seed-tts-2.0'],
    ['the upstream model name in another case', 'Seed-TTS-2.0']
  ])('resolves a model named by %s', async (_label, modelIdentifier) => {
    const fetchMock = volcengineReply();
    vi.stubGlobal('fetch', fetchMock);
    const { options, traces } = port();
    await gatewayTtsMediaSynthesis(options, input({ modelIdentifier }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(traces[1]).toMatchObject({ status: 'succeeded', modelCatalogId: modelId });
  });

  it('lists the usable models, with their ids, when the named one fits none', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { options } = port();
    const error = (await gatewayTtsMediaSynthesis(
      options,
      input({ modelIdentifier: 'doubao-seed-tts-9.0' })
    ).catch((cause: unknown) => cause)) as Error & { userGuidance?: string };
    expect(error.message).toBe('app_host_speech_route_changed');
    // Says what can be used instead of only that the name was wrong.
    expect(error.userGuidance).toContain('seed-tts-2.0');
    expect(error.userGuidance).toContain(modelId);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an upstream name two models share, naming both', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const otherId = '0196a000-0000-7000-8000-000000000008';
    const { options } = port({
      extraModels: [
        {
          model: { ...model, id: otherId, modelId: 'volcengine:seed-tts-2.0-copy' },
          route: { ...route, id: '0196a000-0000-7000-8000-000000000009' }
        }
      ]
    });
    const error = (await gatewayTtsMediaSynthesis(
      options,
      input({ modelIdentifier: 'seed-tts-2.0' })
    ).catch((cause: unknown) => cause)) as Error & { userGuidance?: string };
    expect(error.message).toBe('app_host_speech_route_changed');
    expect(error.userGuidance).toContain(modelId);
    expect(error.userGuidance).toContain(otherId);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not match an upstream name against a model of another protocol', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { options } = port({
      extraModels: [
        {
          model: {
            ...model,
            id: '0196a000-0000-7000-8000-000000000008',
            modelId: 'volcengine:only-3.0'
          },
          route: {
            ...route,
            id: '0196a000-0000-7000-8000-000000000009',
            protocol: 'volcengine.tts-3.http'
          }
        }
      ]
    });
    const error = (await gatewayTtsMediaSynthesis(
      options,
      input({ modelIdentifier: 'only-3.0' })
    ).catch((cause: unknown) => cause)) as Error;
    expect(error.message).toBe('app_host_speech_route_changed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The same lookup, exported for the protocols the shared transport serves:
  // the model media tool calls it before the transport, which answers only to
  // catalog ids and aliases.
  describe('speech model named by its upstream name', () => {
    const thirdId = '0196a000-0000-7000-8000-000000000008';
    const thirdRouteId = '0196a000-0000-7000-8000-000000000009';
    const openaiSpeech = {
      model: { ...model, id: thirdId, modelId: 'volcengine:qwen-audio-3.0-tts-flash' },
      route: {
        ...route,
        id: thirdRouteId,
        protocol: 'openai.audio.speech',
        upstreamModelId: 'qwen/qwen-audio-3.0-tts-flash'
      }
    };
    const named = (modelIdentifier: string, protocol = 'openai.audio.speech') => ({
      modelIdentifier,
      protocol
    });

    it("answers the catalog id for a model's upstream name, whatever its case", async () => {
      const { options } = port({ extraModels: [openaiSpeech] });
      expect(await resolveSpeechModelByName(options, named('qwen/qwen-audio-3.0-tts-flash'))).toBe(
        thirdId
      );
      expect(await resolveSpeechModelByName(options, named('Qwen/Qwen-Audio-3.0-TTS-Flash'))).toBe(
        thirdId
      );
    });

    it('leaves a name the catalog already answers for to the transport', async () => {
      const { options } = port({ extraModels: [openaiSpeech] });
      // The catalog id and the prefixed alias resolve without the upstream-name lookup.
      expect(await resolveSpeechModelByName(options, named(modelId))).toBeNull();
      expect(await resolveSpeechModelByName(options, named(model.modelId))).toBeNull();
    });

    it('answers null for a name no model of that protocol has', async () => {
      const { options } = port({ extraModels: [openaiSpeech] });
      expect(await resolveSpeechModelByName(options, named('gpt-4o-mini-tts'))).toBeNull();
    });

    it('does not match the name against a model of another protocol', async () => {
      const { options } = port({ extraModels: [openaiSpeech] });
      expect(
        await resolveSpeechModelByName(
          options,
          named('qwen/qwen-audio-3.0-tts-flash', 'volcengine.tts.http')
        )
      ).toBeNull();
    });

    it('answers null when two models of the protocol share the name', async () => {
      const copyId = '0196a000-0000-7000-8000-000000000018';
      const copyRouteId = '0196a000-0000-7000-8000-000000000019';
      const { options } = port({
        extraModels: [
          openaiSpeech,
          {
            model: { ...model, id: copyId, modelId: 'volcengine:qwen-audio-3.0-tts-flash-again' },
            route: { ...openaiSpeech.route, id: copyRouteId }
          }
        ]
      });
      expect(
        await resolveSpeechModelByName(options, named('qwen/qwen-audio-3.0-tts-flash'))
      ).toBeNull();
    });

    it('answers null for an empty name or the protocol itself, which are not names', async () => {
      const { options } = port({ extraModels: [openaiSpeech] });
      expect(await resolveSpeechModelByName(options, named(''))).toBeNull();
      expect(await resolveSpeechModelByName(options, named('openai.audio.speech'))).toBeNull();
    });

    it('ignores a disabled model', async () => {
      const { options } = port({
        extraModels: [{ ...openaiSpeech, model: { ...openaiSpeech.model, status: 'disabled' } }]
      });
      expect(
        await resolveSpeechModelByName(options, named('qwen/qwen-audio-3.0-tts-flash'))
      ).toBeNull();
    });
  });
});

// The two Alibaba Cloud protocols through the media port: Qwen-Audio-TTS
// reports word timestamps and Qwen-TTS does not, so the port must route each
// by the caption style its descriptor declares rather than by a fixed one.
describe('gateway TTS media synthesis for Alibaba Cloud', () => {
  const modelId = '0196a000-0000-7000-8000-000000000046';
  const routeId = '0196a000-0000-7000-8000-000000000047';
  const dashscopeProvider = {
    ...provider,
    baseUrl: 'https://ws-123.cn-beijing.maas.aliyuncs.com',
    ownerUserId: null,
    credentialRef: 'sealed',
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null
  };
  const sse = (payload: object) => `event:result\ndata:${JSON.stringify(payload)}\n\n`;
  const audioEvent = (bytes: number[]) =>
    sse({
      output: {
        type: 'sentence-synthesis',
        audio: { data: Buffer.from(bytes).toString('base64') },
        finish_reason: 'null'
      },
      request_id: 'r-1'
    });

  function port(protocol: 'dashscope.audio-tts.http' | 'dashscope.tts.http', unit: string) {
    const model = {
      id: modelId,
      tenantId: provider.tenantId,
      ownerUserId: null,
      status: 'enabled',
      modelId: 'setup-6f0d:qwen-tts',
      pricing: { inferencePricing: { [protocol]: { unit } } }
    };
    const route = {
      id: routeId,
      tenantId: provider.tenantId,
      modelCatalogId: modelId,
      providerId: provider.id,
      upstreamModelId: 'qwen-model',
      priority: 100,
      weight: 100,
      status: 'enabled',
      protocol
    };
    const traces: Record<string, unknown>[] = [];
    const meter = {
      reconciliation: { markDispatched: vi.fn(async () => {}) },
      reserve: vi.fn(async () => true),
      saveRecoveryReceipt: vi.fn(async () => {}),
      recordWithPricing: vi.fn(async () => ({
        outcome: 'recorded',
        costMicros: 1,
        currency: 'CNY'
      })),
      recordUnbilled: vi.fn(async () => ({ outcome: 'recorded', costMicros: null, currency: null }))
    };
    const options = {
      store: {
        getModel: async () => model,
        findModelsByIdentifier: async () => [],
        listModels: async () => [model],
        listRoutes: async () => [route],
        getProvider: async () => dashscopeProvider,
        getRoute: async () => route,
        listGrants: async () => [],
        getSecurityPolicy: async () => gatewaySecurityPolicySchema.parse({})
      },
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' },
      traceSink: { write: async (record: Record<string, unknown>) => void traces.push(record) },
      usageMeter: meter
    } as unknown as GatewayTtsOptions;
    return { options, traces, meter };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('serves Qwen-Audio-TTS through the word-timeline path and records its tokens', async () => {
    const fetchMock = vi.fn(
      async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
        new Response(
          audioEvent([0xff, 0xfb]) +
            sse({
              output: { audio: { data: '' }, finish_reason: 'stop' },
              usage: { input_tokens: 11, output_tokens: 30, total_tokens: 41, characters: 21 },
              request_id: 'r-1'
            })
        )
    );
    vi.stubGlobal('fetch', fetchMock);
    const { options, traces, meter } = port('dashscope.audio-tts.http', 'token');
    const bytes = await gatewayTtsMediaSynthesis(options, {
      protocol: 'dashscope.audio-tts.http',
      modelIdentifier: '',
      text: '欢迎使用百炼语音合成。',
      voice: 'longanhuan_v3.1',
      signal: new AbortController().signal
    });
    expect([...bytes.audio]).toEqual([0xff, 0xfb]);
    // Qwen-Audio-TTS was asked for MP3 and answers with it.
    expect(bytes.mediaType).toBe('audio/mpeg');
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer'
    );
    expect(fetchMock.mock.calls[0]![1]!.headers).toMatchObject({
      Authorization: 'Bearer sk-live-secret-0123456789abcdef',
      'X-DashScope-SSE': 'enable'
    });
    expect(traces).toHaveLength(2);
    expect(traces[1]).toMatchObject({
      status: 'succeeded',
      protocol: 'dashscope.audio-tts.http',
      responseSummary: {
        estimatedChars: 11,
        billedChars: 21,
        promptTokens: 11,
        completionTokens: 30,
        totalTokens: 41
      }
    });
    // The upstream's token counts reach the settlement, alongside its characters.
    expect(meter.recordWithPricing).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: { promptTokens: 11, completionTokens: 30, totalTokens: 41 },
        measurements: [{ unit: 'character', quantity: '21' }]
      }),
      { pricing: { inferencePricing: { 'dashscope.audio-tts.http': { unit: 'token' } } } }
    );
    // A token-priced model holds an estimated token count before the request:
    // 11 characters at 4 tokens each.
    expect(meter.reserve).toHaveBeenCalledWith(expect.objectContaining({ estimatedTokens: 44 }));
  });

  it('serves Qwen-TTS through the segment-duration path and refuses an audio URL outside the allow-list', async () => {
    const { options, traces, meter } = port('dashscope.tts.http', 'input_character');
    // The answer names a file outside the allow-list, so nothing is downloaded:
    // this pins the routing and the refusal, not the download itself.
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST')
        return new Response(
          JSON.stringify({
            output: {
              finish_reason: 'stop',
              audio: { data: '', url: 'https://cdn.example.test/a.wav' }
            },
            usage: { input_tokens: 0, output_tokens: 0, characters: 195 }
          }),
          { status: 200 }
        );
      throw new Error('unexpected request');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      gatewayTtsMediaSynthesis(options, {
        protocol: 'dashscope.tts.http',
        modelIdentifier: '',
        text: '你好，世界。',
        voice: 'Cherry',
        signal: new AbortController().signal
      })
    ).rejects.toThrow('app_host_speech_upstream_invalid');
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(String(post[0])).toBe(
      'https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
    );
    expect(JSON.parse(post[1]!.body as string)).toEqual({
      model: 'qwen-model',
      input: { text: '你好，世界。', voice: 'Cherry' }
    });
    expect(traces[1]).toMatchObject({ status: 'failed', protocol: 'dashscope.tts.http' });
    // A failed synthesis is recorded and never billed.
    expect(meter.recordWithPricing).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
      expect.anything()
    );
  });

  // Qwen-TTS takes no format parameter and answers with wav. The media port
  // hands that on labelled as what it is, so a conversation keeps a wav file
  // and nothing on this path needs an FFmpeg.
  it('hands Qwen-TTS audio to the media tool as wav, with no FFmpeg involved', async () => {
    const { options, traces } = port('dashscope.tts.http', 'input_character');
    const wav = [0x52, 0x49, 0x46, 0x46, 0x01, 0x02];
    const download = vi.fn(
      async () => new Response(new Uint8Array(wav), { headers: { 'content-type': 'audio/x-wav' } })
    );
    options.fetchMedia = download;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              output: {
                finish_reason: 'stop',
                audio: { url: 'https://x.oss-cn-beijing.aliyuncs.com/a.wav' }
              },
              usage: { characters: 6 }
            }),
            { status: 200 }
          )
      )
    );
    const result = await gatewayTtsMediaSynthesis(options, {
      protocol: 'dashscope.tts.http',
      modelIdentifier: '',
      text: '你好，世界。',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect([...result.audio]).toEqual(wav);
    expect(result.mediaType).toBe('audio/wav');
    expect(download).toHaveBeenCalledTimes(1);
    expect(traces[1]).toMatchObject({ status: 'succeeded', protocol: 'dashscope.tts.http' });
  });

  it('names the Alibaba Cloud protocols in a refusal, in the person terms', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const { options } = port('dashscope.audio-tts.http', 'token');
    const error = (await gatewayTtsMediaSynthesis(options, {
      protocol: 'dashscope.audio-tts.http',
      modelIdentifier: 'volcengine/seed-tts-2.0',
      text: '你好',
      voice: 'longanhuan_v3.1',
      signal: new AbortController().signal
    }).catch((cause: unknown) => cause)) as Error & { userGuidance?: string };
    expect(error.message).toBe('app_host_speech_route_changed');
    expect(error.userGuidance).toContain('阿里云 Qwen-Audio-TTS');
    expect(error.userGuidance).toContain('不要用「连接/模型 ID」的写法');
  });

  it('routes both DashScope TTS protocols through the host-supplied fetchImpl', async () => {
    const globalFetch = vi.fn(async () => {
      throw new Error('global fetch must not be called when fetchImpl is provided');
    });
    vi.stubGlobal('fetch', globalFetch);

    const tts = port('dashscope.tts.http', 'input_character');
    const ttsFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            output: {
              finish_reason: 'stop',
              audio: { data: Buffer.from([1, 2, 3]).toString('base64') }
            },
            usage: { characters: 2 }
          }),
          { status: 200 }
        )
    );
    const ttsResult = await gatewayTtsMediaSynthesis(
      { ...tts.options, fetchImpl: ttsFetch },
      {
        protocol: 'dashscope.tts.http',
        modelIdentifier: '',
        text: '你好',
        voice: 'Cherry',
        signal: new AbortController().signal
      }
    );
    expect([...ttsResult.audio]).toEqual([1, 2, 3]);
    expect(ttsFetch).toHaveBeenCalledTimes(1);

    const audioTts = port('dashscope.audio-tts.http', 'token');
    const audioStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `event:result\ndata:${JSON.stringify({
              output: {
                type: 'sentence-synthesis',
                audio: { data: Buffer.from([4, 5, 6]).toString('base64') },
                finish_reason: 'null'
              }
            })}\n\n` +
              `event:result\ndata:${JSON.stringify({
                output: { finish_reason: 'stop', audio: { data: '' } }
              })}\n\n`
          )
        );
        controller.close();
      }
    });
    const audioFetch = vi.fn(async () => new Response(audioStream, { status: 200 }));
    const audioResult = await gatewayTtsMediaSynthesis(
      { ...audioTts.options, fetchImpl: audioFetch },
      {
        protocol: 'dashscope.audio-tts.http',
        modelIdentifier: '',
        text: '你好',
        voice: 'longanhuan_v3.1',
        signal: new AbortController().signal
      }
    );
    expect([...audioResult.audio]).toEqual([4, 5, 6]);
    expect(audioFetch).toHaveBeenCalledTimes(1);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('lists every synthesis protocol a catalog route may speak', () => {
    expect(GATEWAY_TTS_PROTOCOLS).toEqual([
      'openai.audio.speech',
      'volcengine.tts.http',
      'volcengine.tts-3.http',
      'dashscope.audio-tts.http',
      'dashscope.tts.http'
    ]);
  });
});

// The fields the host writes to `plugin host port failed` in backend.log.
describe('plugin host log fields', () => {
  it('carries the classified detail for an error the speech port annotated', () => {
    const error = Object.assign(new Error('app_host_speech_upstream_rejected_400'), {
      speechDiagnostic: {
        url: 'https://tts.example.test/v1/audio/speech',
        model: 'qwen3-tts-flash',
        voice: 'Cherry',
        status: 400,
        reason: 'invalid_parameter',
        upstreamMessage: 'Cherry is not a supported voice',
        segmentIndex: 3,
        segmentCount: 12
      }
    });
    expect(pluginHostErrorCode(error)).toBe('app_host_speech_upstream_rejected_400');
    expect(pluginHostErrorLogFields(error)).toEqual({
      detail: {
        url: 'https://tts.example.test/v1/audio/speech',
        model: 'qwen3-tts-flash',
        voice: 'Cherry',
        status: 400,
        reason: 'invalid_parameter',
        upstreamMessage: 'Cherry is not a supported voice',
        segmentIndex: 3,
        segmentCount: 12
      }
    });
  });

  it('falls back to the underlying transport code when no detail was attached', () => {
    // Before this change a bare `fetch failed` left only an opaque code in
    // the log; the real ECONNREFUSED on `cause` was discarded.
    const error = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
        code: 'ECONNREFUSED'
      })
    });
    expect(pluginHostErrorLogFields(error)).toEqual({ cause: 'ECONNREFUSED' });
    expect(pluginHostErrorCode(error)).toBe('TypeError');
    expect(pluginHostErrorLogFields(new Error('app_host_video_unavailable'))).toEqual({});
    expect(pluginHostErrorLogFields('not an error')).toEqual({});
  });

  it('reads only codes from the cause chain, never messages', () => {
    const error = new TypeError('fetch failed', {
      cause: { code: 'https://user:pass@host', message: 'secret', cause: { code: 'ECONNRESET' } }
    });
    expect(JSON.stringify(pluginHostErrorLogFields(error))).not.toContain('secret');
    expect(pluginHostErrorLogFields(error)).toEqual({ cause: 'ECONNRESET' });
  });

  it('keeps only whitelisted keys and bounded primitives from the detail', () => {
    const error = Object.assign(new Error('app_host_speech_upstream_rejected_400'), {
      speechDiagnostic: {
        model: 'qwen3-tts-flash',
        input: '不应进入日志的口播正文',
        authorization: 'Bearer sk-live-secret',
        nested: { model: 'x' },
        huge: 'z'.repeat(301),
        status: 400
      }
    });
    const fields = pluginHostErrorLogFields(error);
    expect(fields).toEqual({ detail: { model: 'qwen3-tts-flash', status: 400 } });
    expect(JSON.stringify(fields)).not.toContain('口播正文');
    expect(JSON.stringify(fields)).not.toContain('sk-live-secret');
  });
});

it('redacts the actual short credential and echoed narration from a provider refusal', async () => {
  const key = 'short-key';
  const text = '私有的测试旁白';
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: `Unsupported voice for ${text}; credential=${key}` }
          }),
          { status: 400 }
        )
    )
  );
  const scoped = {
    ...options,
    credentials: { resolve: () => key }
  } as unknown as GatewayTtsOptions;
  const error = await gatewayTtsSynthesizeTimeline(
    scoped,
    binding
  )({
    text,
    model: 'seed-tts-2.0',
    voice: 'Cherry',
    signal: new AbortController().signal
  }).catch((cause) => cause);
  const logged = JSON.stringify(pluginHostErrorLogFields(error));
  expect(logged).toContain('Unsupported voice');
  expect(logged).not.toContain(key);
  expect(logged).not.toContain(text);
});
