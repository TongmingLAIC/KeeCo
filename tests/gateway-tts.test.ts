import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewaySecurityPolicySchema } from '@keeco/model-gateway';
import {
  gatewayTtsSynthesize,
  rejectionReason,
  resolveGatewayTts,
  transportReason,
  upstreamExcerpt,
  type GatewayTtsOptions
} from '../apps/api/src/gateway-tts.js';
import {
  pluginHostErrorCode,
  pluginHostErrorLogFields
} from '../apps/api/src/plugin-host-capabilities.js';

// A transport failure used to collapse into one opaque code that the plugin
// adapter then reported as "the provider refused this voice". These tests pin
// each failure class to its own code and to the diagnostic facts the operator
// log needs, and pin that credentials and narration never reach the log.

const provider = {
  id: '0196a000-0000-7000-8000-000000000001',
  tenantId: '0196a000-0000-7000-8000-000000000002',
  status: 'active',
  baseUrl: 'https://tts.example.test'
};
const route = {
  id: '0196a000-0000-7000-8000-000000000003',
  protocol: 'openai.audio.speech'
};
const binding = {
  model: { tenantId: provider.tenantId },
  provider,
  route
} as unknown as Parameters<typeof gatewayTtsSynthesize>[1];
const options = {
  store: {
    getProvider: async () => provider,
    getRoute: async () => route
  } as unknown as GatewayTtsOptions['store'],
  credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
  principal: { tenantId: provider.tenantId, userId: 'owner' }
} as unknown as GatewayTtsOptions;

const synthesize = (signal = new AbortController().signal) =>
  gatewayTtsSynthesize(
    options,
    binding
  )({
    text: '这是一段不应出现在日志里的口播',
    model: 'qwen3-tts-flash',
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
        url: 'https://tts.example.test/v1/audio/speech',
        model: 'qwen3-tts-flash',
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
  });

  it('is not a synthesis voice when its route speaks another protocol', async () => {
    expect(await resolveGatewayTts(optionsFor('openai.chat'), modelId)).toBeNull();
  });
});

// Admission, tracing and billing wrap every upstream synthesis, whichever
// protocol speaks it. Without governance injected nothing of the sort happens.
describe('gateway TTS governance', () => {
  const modelId = '0196a000-0000-7000-8000-000000000004';
  const route = {
    id: '0196a000-0000-7000-8000-000000000005',
    tenantId: provider.tenantId,
    modelCatalogId: modelId,
    providerId: provider.id,
    upstreamModelId: 'qwen3-tts-flash',
    priority: 100,
    weight: 100,
    status: 'enabled',
    protocol: 'openai.audio.speech'
  };
  const model = {
    id: modelId,
    tenantId: provider.tenantId,
    ownerUserId: null,
    status: 'enabled',
    modelId: 'volcengine:qwen3-tts-flash',
    pricing: { inferencePricing: { 'openai.audio.speech': { unit: 'input_character' } } }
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
    typeof gatewayTtsSynthesize
  >[1];
  const audio = () => new Response(new Uint8Array([0xff, 0xfb]));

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
        getProvider: async () => providerWithLimits,
        getRoute: async () => route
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
    await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好，世界。',
      model: 'qwen3-tts-flash',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(traces).toHaveLength(2);
    expect(traces[0]).toMatchObject({ status: 'started', protocol: 'openai.audio.speech' });
    expect(traces[1]).toMatchObject({
      status: 'succeeded',
      protocol: 'openai.audio.speech',
      modelCatalogId: modelId,
      upstreamModel: 'qwen3-tts-flash',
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
    await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好，世界。',
      model: 'qwen3-tts-flash',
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
    const synthesize = gatewayTtsSynthesize(options, binding);
    const input = {
      text: '你好',
      model: 'qwen3-tts-flash',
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
    await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好',
      model: 'qwen3-tts-flash',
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
    const error = await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好',
      model: 'qwen3-tts-flash',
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
    await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好',
      model: 'qwen3-tts-flash',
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
      store: { getProvider: async () => owned, getRoute: async () => route },
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' }
    } as unknown as GatewayTtsOptions;
    const result = await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好',
      model: 'qwen3-tts-flash',
      voice: 'Cherry',
      signal: new AbortController().signal
    });
    expect(Array.from(result)).toEqual([0xff, 0xfb]);
  });

  it('traces without billing when only a trace sink is injected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => audio())
    );
    const traces: unknown[] = [];
    const options = {
      store: { getProvider: async () => owned, getRoute: async () => route },
      credentials: { resolve: () => 'sk-live-secret-0123456789abcdef' },
      principal: { tenantId: provider.tenantId, userId: 'owner' },
      traceSink: { write: async (record: unknown) => void traces.push(record) }
    } as unknown as GatewayTtsOptions;
    await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好',
      model: 'qwen3-tts-flash',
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
    await gatewayTtsSynthesize(
      options,
      binding
    )({
      text: '你好',
      model: 'qwen3-tts-flash',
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
  const error = await gatewayTtsSynthesize(
    scoped,
    binding
  )({
    text,
    model: 'qwen3-tts-flash',
    voice: 'Cherry',
    signal: new AbortController().signal
  }).catch((cause) => cause);
  const logged = JSON.stringify(pluginHostErrorLogFields(error));
  expect(logged).toContain('Unsupported voice');
  expect(logged).not.toContain(key);
  expect(logged).not.toContain(text);
});
