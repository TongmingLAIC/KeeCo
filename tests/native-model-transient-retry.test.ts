/**
 * Governed model requests retry transient failures. Replacement streams reset
 * uncommitted output and one durable dispatch records the final result or the
 * last failure after the retry budget.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MODEL_EXECUTION_TIMEOUT_MS } from '@keeco/agent-protocol';
import {
  AgentRunOrchestrator,
  catalogInvocationResolver,
  catalogRouteId,
  GovernedLlmAdapter,
  HarnessBootstrap
} from '@keeco/execution-plane';
import { isTransientProviderRefusal, ProviderHttpError } from '@keeco/model-adapters';
import { QuotaExceededError } from '@keeco/quota';
import { MonthlyBudgetError } from '@keeco/usage';
import {
  buildExecutionBinding,
  modelSemanticDigest,
  ModelAuthorityError,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelResponse
} from '@keeco/agent-runtime';
import type { MonitorTiming, SessionModelRetry } from '@keeco/contracts';
import type { SessionClaimInput } from '@keeco/harness';
import { createUserMessage } from '@keeco/harness/runtime/types';
import type { GenerateOptions, StreamChunk } from '@keeco/harness/runtime/types';
import { readDeviceModelResponse } from '../apps/api/src/device-model-stream.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  until
} from './fixtures/dsh-run-path/helpers.js';

vi.mock('@keeco/model-adapters', async (importOriginal) => {
  const adapters = await importOriginal<typeof import('@keeco/model-adapters')>();
  return {
    ...adapters,
    // Exercise the real abortable wait with a small delay in this fixture.
    transientRetryDelay: (_retry: number, signal?: AbortSignal, minimumMs?: number) =>
      adapters.transientRetryDelay(-10, signal, minimumMs)
  };
});

const ANSWER: ModelResponse = { content: 'ok', toolCalls: [] };
const refusal = (status: number) =>
  new ProviderHttpError('provider_http_error', status, `model provider HTTP ${status}`);
const connectedUnavailable = (request: ModelGenerateRequest): Promise<never> =>
  readDeviceModelResponse(
    new Response('{"type":"error","code":"connected_model_unavailable"}\n', {
      headers: { 'content-type': 'application/x-ndjson' }
    }),
    {
      signal: request.signal ?? new AbortController().signal,
      assertCurrent: async () => {},
      onProgress: () => {}
    }
  ).then(() => {
    throw new Error('expected the device stream to fail');
  });

type Script = (
  attempt: number,
  request: ModelGenerateRequest
) => ModelResponse | Promise<ModelResponse>;

/** A governed client whose provider decides each attempt from a script. */
class ScriptedClient implements ModelClient {
  readonly id = 'transient-retry-fixture';
  readonly calls: ModelGenerateRequest[] = [];
  script: Script = () => ANSWER;
  async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
    this.calls.push(request);
    return this.script(this.calls.length, request);
  }
}

const options = (signal?: AbortSignal): GenerateOptions => ({
  provider: 'governed',
  model: 'transient-model',
  ...(signal ? { signal } : {}),
  messages: [
    createUserMessage({
      content: [{ type: 'text', text: 'Say ok' }],
      source: { kind: 'user' }
    })
  ]
});

const streamOf = (client: ScriptedClient, signal?: AbortSignal) =>
  new GovernedLlmAdapter(
    { governed: { name: 'transient refusal fixture route' } },
    () => client
  ).stream(options(signal));

const collect = async (source: AsyncIterable<StreamChunk>) => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
};

const textOf = (chunks: readonly StreamChunk[]) =>
  chunks
    .filter(
      (chunk): chunk is Extract<StreamChunk, { type: 'block-end' }> =>
        chunk.type === 'block-end' && chunk.block.type === 'text'
    )
    .map((chunk) => (chunk.block.type === 'text' ? chunk.block.text : ''))
    .join('');

describe('transient refusal classification', () => {
  it.each([429, 503, 529])('treats HTTP %i as a transient refusal', (status) => {
    expect(isTransientProviderRefusal(refusal(status))).toBe(true);
  });

  it.each([400, 401, 403, 404, 408, 413, 422, 500, 501, 502, 504])(
    'leaves HTTP %i alone',
    (status) => {
      expect(isTransientProviderRefusal(refusal(status))).toBe(false);
    }
  );

  it('requires an unused request and a definite refusal', () => {
    expect(
      isTransientProviderRefusal(
        new ProviderHttpError('provider_http_error', 503, 'model provider HTTP 503', {
          promptTokens: 1,
          completionTokens: 0,
          totalTokens: 1
        })
      )
    ).toBe(false);
    for (const code of [
      'provider_timeout',
      'provider_unreachable',
      'provider_stream_interrupted',
      'provider_context_exceeded',
      'provider_authentication_failed'
    ] as const)
      expect(isTransientProviderRefusal(new ProviderHttpError(code, 503, code))).toBe(false);
    expect(isTransientProviderRefusal(new Error('provider_http_error'))).toBe(false);
    expect(isTransientProviderRefusal(undefined)).toBe(false);
  });

  it('only retries a device-model peer that reports rate limiting', () => {
    const limited = Object.assign(new Error('rate limited'), { code: 'provider_rate_limited' });
    const unavailable = Object.assign(new Error('unavailable'), {
      code: 'provider_service_unavailable'
    });
    expect(isTransientProviderRefusal(limited)).toBe(true);
    expect(isTransientProviderRefusal(unavailable)).toBe(false);
    expect(
      isTransientProviderRefusal(Object.assign(new Error('x'), { code: 'model_unavailable' }))
    ).toBe(false);
  });
});

describe('governed model dispatch', () => {
  it('answers from a retried attempt and streams only that attempt', async () => {
    const client = new ScriptedClient();
    client.script = (attempt) => (attempt === 1 ? Promise.reject(refusal(429)) : ANSWER);
    const chunks = await collect(streamOf(client));
    expect(client.calls).toHaveLength(2);
    expect(client.calls.map((request) => request.recoveryAttempt)).toEqual([undefined, 1]);
    expect(textOf(chunks)).toBe('ok');
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([
      { type: 'finish', reason: { kind: 'stop' } }
    ]);
    expect(chunks.some((chunk) => chunk.type === 'stream-reset')).toBe(false);
  });

  it('gives up after ten retries with the last provider error', async () => {
    const client = new ScriptedClient();
    client.script = (attempt) => Promise.reject(refusal(attempt === 11 ? 429 : 503));
    await expect(collect(streamOf(client))).rejects.toMatchObject({
      code: 'provider_rate_limited',
      failure: { retryCount: 10, status: 429, message: 'model provider HTTP 429' }
    });
    expect(client.calls.map((request) => request.recoveryAttempt)).toEqual([
      undefined,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      9,
      10
    ]);
  });

  it('resets streamed text before retrying an interrupted model response', async () => {
    const client = new ScriptedClient();
    client.script = (attempt, request) => {
      if (attempt > 1) return ANSWER;
      request.onDelta?.({ text: 'partial answer' });
      throw new ProviderHttpError('provider_stream_interrupted', 0, 'interrupted stream');
    };
    const chunks = await collect(streamOf(client));
    expect(chunks.filter((chunk) => chunk.type === 'stream-reset')).toHaveLength(1);
    expect(textOf(chunks)).toBe('ok');
    expect(client.calls).toHaveLength(2);
  });

  it('retries a connected model peer that returned a terminal server error', async () => {
    const client = new ScriptedClient();
    client.script = (attempt) => {
      if (attempt > 1) return ANSWER;
      throw Object.assign(new Error('provider_service_unavailable'), {
        code: 'provider_service_unavailable'
      });
    };
    expect(textOf(await collect(streamOf(client)))).toBe('ok');
    expect(client.calls).toHaveLength(2);
  });

  it.each(['provider_stream_interrupted', 'provider_timeout', 'provider_unreachable'] as const)(
    'repeats a sent request that ended in %s at most five times',
    async (code) => {
      const client = new ScriptedClient();
      const usage = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
      client.script = () => {
        throw new ProviderHttpError(code, 0, code, usage, false);
      };
      await expect(collect(streamOf(client))).rejects.toMatchObject({
        code,
        failure: { retryCount: 5 }
      });
      expect(client.calls).toHaveLength(6);
    }
  );

  it('does not repeat a request its transport refused to send', async () => {
    const client = new ScriptedClient();
    client.script = () => {
      throw Object.assign(
        new ProviderHttpError('provider_unreachable', 502, 'certificate', undefined, false),
        { dispatched: false }
      );
    };
    await expect(collect(streamOf(client))).rejects.toMatchObject({ code: 'provider_unreachable' });
    expect(client.calls).toHaveLength(1);
  });

  it('replaces a response that broke after declaring a tool and reserves its identity', async () => {
    const client = new ScriptedClient();
    const call = { id: 'example-1', name: 'example.read', arguments: '{}' };
    client.script = (attempt, request) => {
      request.onDelta?.({ toolCall: { index: 0, ...call } });
      request.onDelta?.({ toolCallComplete: { index: 0, ...call } });
      if (attempt === 1)
        throw new ProviderHttpError('provider_stream_interrupted', 0, 'interrupted stream');
      return { content: null, toolCalls: [call] };
    };
    const chunks = await collect(streamOf(client));
    expect(client.calls.map((request) => request.reservedToolCallIds)).toEqual([
      undefined,
      [call.id]
    ]);
    const replacement = chunks.slice(chunks.findIndex((chunk) => chunk.type === 'stream-reset'));
    expect(
      replacement.filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    ).toHaveLength(1);
  });

  it.each([400, 401, 404, 408, 413, 500, 502, 504])('does not repeat HTTP %i', async (status) => {
    const client = new ScriptedClient();
    client.script = () => Promise.reject(refusal(status));
    await expect(collect(streamOf(client))).rejects.toMatchObject({ status });
    expect(client.calls).toHaveLength(1);
  });

  it('waits for a local token window before re-entering admission', async () => {
    const client = new ScriptedClient();
    client.script = (attempt) => {
      if (attempt === 1) throw new QuotaExceededError('provider:example:tokens', 60_000);
      return ANSWER;
    };
    vi.useFakeTimers();
    try {
      const pending = collect(streamOf(client));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(client.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(textOf(await pending)).toBe('ok');
      expect(client.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule a retry beyond the generation deadline', async () => {
    const client = new ScriptedClient();
    const limited = new ProviderHttpError(
      'provider_http_error',
      429,
      'busy',
      undefined,
      undefined,
      MODEL_EXECUTION_TIMEOUT_MS
    );
    client.script = () => Promise.reject(limited);
    await expect(collect(streamOf(client))).rejects.toMatchObject({ status: 429 });
    expect(client.calls).toHaveLength(1);
  });

  it('stops waiting when the caller aborts', async () => {
    const client = new ScriptedClient();
    const controller = new AbortController();
    client.script = () => {
      setTimeout(() => controller.abort(), 0);
      return Promise.reject(
        new ProviderHttpError('provider_http_error', 429, 'busy', undefined, undefined, 60_000)
      );
    };
    await expect(collect(streamOf(client, controller.signal))).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(client.calls).toHaveLength(1);
  });
});

describe('a bridged run meets a transient refusal', () => {
  function bindingFor(id: string, owner = 'session-owner') {
    const model = {
      identifier: id,
      modelCatalogId: id,
      providerId: `provider-${id}`,
      routeProtocol: 'openai-chat',
      routeId: `route-${id}`,
      upstreamModelId: id,
      providerBaseUrl: 'https://provider.invalid'
    };
    return buildExecutionBinding({
      principal: {
        tenantId: 'tenant-transient',
        workspaceId: 'workspace-transient',
        subject: { kind: 'user', id: owner },
        source: 'trusted-local',
        delegatedBy: null
      },
      model: { ...model, semanticDigest: modelSemanticDigest(model) },
      agent: null,
      tools: [],
      skills: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
      compilerVersion: 'test',
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
    });
  }
  const original = bindingFor('transient-model');
  const provider = catalogRouteId(original.model!.providerId);
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new ScriptedClient();
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'transient-owner' });
  const retryFrames: {
    runId: string;
    attemptId: string;
    progress: SessionModelRetry | null;
    calls: number;
  }[] = [];
  const timings: MonitorTiming[] = [];
  const orchestrator = new AgentRunOrchestrator({
    bootstrap,
    ledger,
    timing: (value) => timings.push(value),
    preview: {
      publish(frame) {
        if (frame.modelRetry !== undefined) {
          retryFrames.push({
            runId: frame.runId,
            attemptId: frame.attemptId,
            progress: frame.modelRetry,
            calls: client.calls.length
          });
        }
      }
    }
  });
  const backends: MemorySessionPersistence[] = [];

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-transient',
    conversationId: `conv-transient-${suffix}`,
    runId: `run-transient-${suffix}`,
    runtimeSessionId: `sess-transient-${suffix}`,
    publicationId: 'pub-transient',
    generationId: 'gen-transient',
    createdAt: new Date().toISOString()
  });

  /** Drive one input to a settled run; report the settlement, the attempts and the ledger. */
  const runToSettlement = async (suffix: string, script: Script) => {
    const ownership = ownershipFor(suffix);
    ledger.seedRun(ownership.runId);
    const settlements: {
      controlFailure?: string;
      failureCode?: string;
      failureRetryCount?: number;
    }[] = [];
    const selection = await orchestrator.selectOrCreate(
      {
        ownership,
        executionBinding: original,
        agentOptions: { provider, model: original.model!.identifier },
        resume: false
      },
      async (_runId, context) => {
        settlements.push(context);
      }
    );
    if (selection.path !== 'bridge') throw new Error('expected the bridge path');
    const before = client.calls.length;
    client.script = (attempt, request) => script(attempt - before, request);
    expect(await orchestrator.deliver(ownership.runId, 'initial', 'Say ok')).toBe(true);
    await selection.run.whenIdle();
    await until(() => settlements.length === 1, 2000);
    const events = selection.run.agent.session.workingEvents();
    return {
      controlFailure: settlements[0]?.controlFailure,
      failureCode: settlements[0]?.failureCode,
      failureRetryCount: settlements[0]?.failureRetryCount,
      attempts: client.calls.length - before,
      timings: timings.filter((event) => event.runId === ownership.runId),
      retryFrames: retryFrames
        .filter((frame) => frame.runId === ownership.runId)
        .map((frame) => ({ progress: frame.progress, calls: frame.calls - before })),
      modelCalls: ledger.correlationsOf(ownership.runId).filter((row) => row.kind === 'model'),
      turnEnd: events.findLast((event) => event.type === 'turn/end')?.data.reason,
      source: events.findLast((event) => event.type === 'assistant/message')?.data.message.source,
      replies: events.filter((event) => event.type === 'assistant/message').length
    };
  };

  beforeAll(async () => {
    await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-transient',
      ownerId: 'transient-owner',
      entries: [{ id: 'e-transient-persist', name: 'transient-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'transient-memory-persistence',
            createMemoryPersistencePlugin('transient-memory-persistence', backends, table)
          ]
        ])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { [provider]: { name: 'transient refusal fixture route' } },
      clientFor: () => client,
      resolveInvocation: catalogInvocationResolver({
        ledger,
        runs: { loadRunBinding: async () => ({ ...original.principal, binding: original }) }
      })
    });
  });

  afterAll(async () => {
    await orchestrator.dispose().then(
      () => undefined,
      () => undefined
    );
    await bootstrap.close();
  });

  it.each(['backoff', 'in-flight'])('switches only the active retry during %s', async (phase) => {
    const key = `switch-${phase}`;
    const { runId } = ownershipFor(key);
    const next = bindingFor('replacement-model');
    const start = client.calls.length;
    const pending = runToSettlement(key, (attempt, request) => {
      if (attempt === 1)
        throw new ProviderHttpError(
          'provider_http_error',
          503,
          'busy',
          undefined,
          undefined,
          phase === 'backoff' ? 60_000 : 0
        );
      if (request.invocation?.modelIdentifier === original.model!.identifier)
        return new Promise((_, reject) => {
          request.signal!.addEventListener('abort', () => reject(request.signal!.reason), {
            once: true
          });
        });
      request.onDelta?.({ text: 'ok' });
      return ANSWER;
    });
    const calls = phase === 'backoff' ? 1 : 2;
    await until(() => retryFrames.at(-1)?.runId === runId && client.calls.length === start + calls);
    const { attemptId } = retryFrames.at(-1)!;
    expect(orchestrator.retryModel(runId, 'obsolete', next)).toBe(false);
    expect(orchestrator.retryModel(runId, attemptId, bindingFor('other-model', 'foreign'))).toBe(
      false
    );
    expect(orchestrator.retryModel(runId, attemptId, next)).toBe(true);
    expect(orchestrator.retryModel(runId, attemptId, original)).toBe(false);
    const result = await pending;
    expect(result.turnEnd).toEqual({ kind: 'completed' });
    expect(result.replies).toBe(1);
    expect(result.modelCalls).toHaveLength(1);
    expect(result.attempts).toBe(calls + 1);
    expect(result.retryFrames.at(-1)?.progress).toBeNull();
    const route = {
      provider: catalogRouteId(next.model!.providerId),
      model: next.model!.identifier
    };
    expect(result.source).toMatchObject(route);
    expect(result.modelCalls[0]?.receipt?.result).toMatchObject({ retryRoute: route, text: 'ok' });
    expect(client.calls.at(-1)).toMatchObject({
      transcript: client.calls[start]!.transcript,
      recoveryAttempt: calls,
      invocation: {
        runId,
        attemptId,
        bindingDigest: original.closureDigest,
        callId: client.calls[start]!.invocation!.callId,
        modelCatalogId: next.model!.modelCatalogId,
        modelIdentifier: next.model!.identifier
      }
    });
    expect(orchestrator.retryModel(runId, attemptId, original)).toBe(false);
  });

  it('keeps the selected model on the next step of the same run', async () => {
    const key = 'switch-then-tool';
    const { runId } = ownershipFor(key);
    const next = bindingFor('replacement-model');
    const start = client.calls.length;
    const pending = runToSettlement(key, (attempt) => {
      if (attempt === 1)
        throw new ProviderHttpError(
          'provider_http_error',
          503,
          'busy',
          undefined,
          undefined,
          60_000
        );
      if (attempt === 2)
        return {
          content: null,
          reasoning: 'Check availability',
          toolCalls: [{ id: 'probe', name: 'lookup', arguments: '{}' }]
        };
      return ANSWER;
    });
    await until(() => retryFrames.at(-1)?.runId === runId);
    expect(orchestrator.retryModel(runId, retryFrames.at(-1)!.attemptId, next)).toBe(true);
    const result = await pending;
    expect(result.turnEnd).toEqual({ kind: 'completed' });
    expect(client.calls.slice(start).map((call) => call.invocation?.modelIdentifier)).toEqual([
      original.model!.identifier,
      next.model!.identifier,
      next.model!.identifier
    ]);
    expect(client.calls.at(-1)?.transcript).toContainEqual(
      expect.objectContaining({ role: 'assistant', reasoning: 'Check availability' })
    );
    expect(result.source).toMatchObject({ model: next.model!.identifier });
  });

  it.each([
    ['rate-recovers', () => refusal(429), 'provider_rate_limited'],
    [
      'local-rate-recovers',
      () => new QuotaExceededError('provider:example:rpm', 100),
      'provider_rate_limited'
    ]
  ])(
    'clears the status on recovery inside one durable dispatch (%s)',
    async (key, fail, reason) => {
      const result = await runToSettlement(key, (attempt, request) => {
        if (attempt === 1) throw fail();
        request.onDelta?.({ text: 'ok' });
        return ANSWER;
      });
      expect(result.controlFailure).toBeUndefined();
      expect(result.attempts).toBe(2);
      expect(result.timings.map((event) => event.phase)).toEqual(
        expect.arrayContaining(['routing', 'context', 'retry'])
      );
      expect(result.timings).toContainEqual(
        expect.objectContaining({ phase: 'context', strategyVersion: expect.any(String) })
      );
      expect(result.timings.filter((event) => event.phase === 'retry')).toEqual([
        expect.objectContaining({ errorCode: reason, elapsedMs: expect.any(Number) })
      ]);
      expect(result.retryFrames).toEqual([
        { calls: 1, progress: { attempt: 1, maxRetries: 10, reason } },
        { calls: 2, progress: null }
      ]);
      expect(result.modelCalls).toHaveLength(1);
      expect(result.modelCalls[0]!.receipt?.outcome).toBe('succeeded');
      expect(result.turnEnd).toEqual({ kind: 'completed' });
      expect(result.replies).toBe(1);
      expect(result.modelCalls[0]?.receipt?.result).toMatchObject({
        contextStatistics: { version: 1, precision: 'estimate', method: 'utf8-json-bytes' }
      });
    }
  );

  it.each([
    [
      'provider-quota',
      () => new ProviderHttpError('provider_quota_exceeded', 429, '模型服务额度不足。'),
      '模型服务额度不足。'
    ],
    [
      'monthly-quota',
      () => new MonthlyBudgetError('monthly_quota_exceeded'),
      'monthly_quota_exceeded'
    ],
    [
      'connected-quota',
      () =>
        Object.assign(new Error('budget'), { code: 'connected_model_inference_budget_exhausted' }),
      'connected_model_inference_budget_exhausted'
    ],
    [
      'local-cost',
      () => new QuotaExceededError('provider:example:cost', 86_400_000),
      'provider_quota_exceeded'
    ],
    [
      'local-spend',
      () => new QuotaExceededError('provider:example:spend', 86_400_000),
      'provider_quota_exceeded'
    ]
  ])('settles %s without waiting or retrying', async (key, fail, message) => {
    const result = await runToSettlement(key, () => {
      throw fail();
    });
    expect(result.attempts).toBe(1);
    expect(result.retryFrames).toEqual([]);
    expect(result.timings.filter((event) => event.phase === 'retry')).toEqual([]);
    expect(result.failureCode).toBe('provider_quota_exceeded');
    expect(result.failureRetryCount).toBeUndefined();
    expect(result.modelCalls).toHaveLength(1);
    expect(result.modelCalls[0]!.receipt).toMatchObject({
      outcome: 'failed',
      result: { finish: { kind: 'error', failure: { code: 'provider_quota_exceeded', message } } }
    });
    expect(result.replies).toBe(0);
  });

  it('stops an active retry when the provider reports exhausted quota', async () => {
    const result = await runToSettlement('rate-then-quota', (attempt) => {
      if (attempt === 1) throw refusal(429);
      throw new ProviderHttpError('provider_quota_exceeded', 429, '模型服务额度不足。');
    });
    expect(result.attempts).toBe(2);
    expect(result.retryFrames).toEqual([
      { calls: 1, progress: { attempt: 1, maxRetries: 10, reason: 'provider_rate_limited' } }
    ]);
    expect(result.failureCode).toBe('provider_quota_exceeded');
    expect(result.failureRetryCount).toBe(1);
    expect(result.modelCalls).toHaveLength(1);
    expect(result.modelCalls[0]!.receipt?.result).toMatchObject({
      finish: {
        kind: 'error',
        failure: { code: 'provider_quota_exceeded', status: 429, retryCount: 1 }
      }
    });
  });

  it.each([
    ['provider-rate', () => refusal(429), 'provider_rate_limited'],
    [
      'local-rate',
      () => new QuotaExceededError('provider:example:tokens', 1),
      'provider_rate_limited'
    ]
  ])('shows all ten retries and the final reason for %s', async (key, fail, reason) => {
    const result = await runToSettlement(key, () => {
      throw fail();
    });
    expect(result.attempts).toBe(11);
    expect(result.retryFrames).toEqual([
      ...Array.from({ length: 10 }, (_, index) => ({
        calls: index + 1,
        progress: { attempt: index + 1, maxRetries: 10, reason }
      }))
    ]);
    expect(result.failureCode).toBe(reason);
    expect(result.failureRetryCount).toBe(10);
    expect(result.modelCalls).toHaveLength(1);
    expect(result.modelCalls[0]!.receipt?.outcome).toBe('failed');
  });

  it('retries the connected peer’s terminal refusal and retains the failure after exhaustion', async () => {
    const result = await runToSettlement('connected-unavailable', (_attempt, request) =>
      connectedUnavailable(request)
    );
    const reason = 'connected_model_unavailable';
    expect(result.attempts).toBe(11);
    expect(result.retryFrames).toEqual([
      ...Array.from({ length: 10 }, (_, index) => ({
        calls: index + 1,
        progress: { attempt: index + 1, maxRetries: 10, reason }
      }))
    ]);
    expect(result.failureCode).toBe(reason);
    expect(result.failureRetryCount).toBe(10);
    expect(result.modelCalls).toHaveLength(1);
    expect(result.modelCalls[0]!.receipt?.result).toMatchObject({
      finish: { kind: 'error', failure: { code: reason, retryCount: 10 } }
    });
    expect(result.replies).toBe(0);
  });

  it('preserves the model authority refusal at settlement without retrying it', async () => {
    const result = await runToSettlement('connected-authority-refusal', () => {
      throw new ModelAuthorityError('model_unavailable', 'connected_model_unavailable');
    });
    expect(result.attempts).toBe(1);
    expect(result.retryFrames).toEqual([]);
    expect(result.failureCode).toBe('model_unavailable');
    expect(result.failureRetryCount).toBeUndefined();
    expect(result.modelCalls[0]!.receipt?.result).toMatchObject({
      finish: { kind: 'error', failure: { code: 'model_unavailable' } }
    });
  });

  it('keeps a provider-declared hard limit terminal even without inference usage', async () => {
    const result = await runToSettlement('hard-limit', () => {
      throw new ProviderHttpError(
        'provider_quota_exceeded',
        429,
        '已达到周用量上限',
        undefined,
        false
      );
    });
    expect(result.attempts).toBe(1);
    expect(result.retryFrames).toEqual([]);
    expect(result.failureCode).toBe('provider_quota_exceeded');
  });

  it('does not retry a quota error that already reports inference usage', async () => {
    const usage = { promptTokens: 1, completionTokens: 0, totalTokens: 1 };
    const result = await runToSettlement('quota-after-inference', () => {
      throw new ProviderHttpError('provider_quota_exceeded', 429, '模型服务额度不足。', usage);
    });
    expect(result.attempts).toBe(1);
    expect(result.retryFrames).toEqual([]);
    expect(result.modelCalls[0]!.receipt).toMatchObject({ outcome: 'failed', usage });
  });

  it('waits out ten minutes without a network, shows the status and then continues', async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const pending = runToSettlement('offline', () => {
        if (Date.now() - startedAt < 10 * 60_000)
          throw new ProviderHttpError('provider_unreachable', 502, 'Model provider request failed');
        return ANSWER;
      });
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      const result = await pending;
      expect(result.turnEnd).toEqual({ kind: 'completed' });
      expect(result.modelCalls).toHaveLength(1);
      expect(result.retryFrames[0]?.progress).toEqual({
        attempt: 1,
        reason: 'provider_unreachable'
      });
      expect(result.retryFrames.at(-1)?.progress).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting for the network when the person cancels', async () => {
    const { runId } = ownershipFor('offline-cancel');
    // A cancelled run has no settlement to wait for.
    void runToSettlement('offline-cancel', () => {
      throw new ProviderHttpError('provider_unreachable', 502, 'Model provider request failed');
    }).catch(() => undefined);
    await until(() => retryFrames.at(-1)?.runId === runId);
    expect(await orchestrator.cancelBridgedRun(runId)).toBe(true);
    expect(ledger.correlationsOf(runId)[0]?.receipt?.outcome).toBe('cancelled');
  });

  it('preserves the public summary, usage and failure code of a billed interruption', async () => {
    const usage = { promptTokens: 7, completionTokens: 5, totalTokens: 12 };
    const result = await runToSettlement('billed-interruption', (_attempt, request) => {
      request.onDelta?.({ reasoning: 'Provider continuity' });
      request.onDelta?.({ reasoningSummary: '先核对条件。' });
      throw new ProviderHttpError(
        'provider_stream_interrupted',
        502,
        'Model stream interrupted',
        usage
      );
    });

    expect(result.attempts).toBe(6);
    expect(result.retryFrames.findLast((frame) => frame.progress)?.progress).toEqual({
      attempt: 5,
      maxRetries: 5,
      reason: 'provider_stream_interrupted'
    });
    expect(result.failureCode).toBe('provider_stream_interrupted');
    expect(result.modelCalls[0]!.receipt).toMatchObject({
      outcome: 'failed',
      usage,
      result: {
        finish: { kind: 'error', failure: { code: 'provider_stream_interrupted', status: 502 } }
      },
      blocks: [
        { type: 'reasoning', text: 'Provider continuity' },
        { type: 'reasoning', text: '先核对条件。', publicSummary: true }
      ]
    });
    expect(result.modelCalls[0]!.receipt?.blocks?.[0]).not.toHaveProperty('publicSummary');
  });

  it('ends the turn with the provider failure once the provider keeps refusing', async () => {
    const result = await runToSettlement('exhausted', (attempt) =>
      Promise.reject(refusal(attempt <= 2 ? 429 : 503))
    );
    expect(result.controlFailure).toContain('HTTP 503');
    expect(result.attempts).toBe(11);
    expect(result.retryFrames).toEqual([
      ...Array.from({ length: 10 }, (_, index) => ({
        calls: index + 1,
        progress: {
          attempt: index + 1,
          maxRetries: 10,
          reason: index < 2 ? 'provider_rate_limited' : 'provider_service_unavailable'
        }
      }))
    ]);
    expect(result.modelCalls).toHaveLength(1);
    expect(result.modelCalls[0]!.receipt?.outcome).toBe('failed');
    expect(result.turnEnd).toMatchObject({ kind: 'error', error: { retryCount: 10 } });
    expect(result.failureCode).toBe('provider_service_unavailable');
    expect(result.failureRetryCount).toBe(10);
    expect(result.modelCalls[0]!.receipt?.result).toMatchObject({
      finish: { kind: 'error', failure: { retryCount: 10, status: 503 } }
    });
    expect(result.replies).toBe(0);
  });
});
