/**
 * A harness model dispatch repeats a transient refusal (HTTP 429/5xx before any
 * output or usage) instead of failing the turn, and only that:
 * - The governed adapter answers from a retried attempt and streams that attempt alone.
 * - Persistent refusals, streamed output, permanent statuses and caller aborts do not repeat.
 * - On the real bridge path one logical ledger call covers every attempt, so a run
 *   that survives a refusal settles as an ordinary completed turn.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRunOrchestrator, GovernedLlmAdapter, HarnessBootstrap } from '@keeco/execution-plane';
import { isTransientProviderRefusal, ProviderHttpError } from '@keeco/model-adapters';
import type {
  ModelClient,
  ModelGenerateRequest,
  ModelResponse,
  ModelStreamDelta
} from '@keeco/agent-runtime';
import type { SessionClaimInput } from '@keeco/harness';
import { createUserMessage } from '@keeco/harness/runtime/types';
import type { GenerateOptions, StreamChunk } from '@keeco/harness/runtime/types';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';

const ANSWER: ModelResponse = { content: 'ok', toolCalls: [] };
const refusal = (status: number) =>
  new ProviderHttpError('provider_http_error', status, `model provider HTTP ${status}`);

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

  it.each([400, 401, 403, 404, 408, 413, 422, 500, 501, 502, 504])('leaves HTTP %i alone', (status) => {
    expect(isTransientProviderRefusal(refusal(status))).toBe(false);
  });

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

  it('gives up after the third refusal with the provider error', async () => {
    const client = new ScriptedClient();
    client.script = () => Promise.reject(refusal(503));
    await expect(collect(streamOf(client))).rejects.toMatchObject({
      code: 'provider_http_error',
      status: 503
    });
    expect(client.calls).toHaveLength(3);
  });

  it('does not repeat a refusal once text was streamed', async () => {
    const client = new ScriptedClient();
    client.script = (_attempt, request) => {
      const delta: ModelStreamDelta = { text: 'partial answer' };
      request.onDelta?.(delta);
      throw refusal(503);
    };
    await expect(collect(streamOf(client))).rejects.toMatchObject({ status: 503 });
    expect(client.calls).toHaveLength(1);
  });

  it.each([400, 401, 404, 413])('does not repeat HTTP %i', async (status) => {
    const client = new ScriptedClient();
    client.script = () => Promise.reject(refusal(status));
    await expect(collect(streamOf(client))).rejects.toMatchObject({ status });
    expect(client.calls).toHaveLength(1);
  });

  it('stops waiting when the caller aborts', async () => {
    const client = new ScriptedClient();
    const controller = new AbortController();
    client.script = () => {
      setTimeout(() => controller.abort(), 50);
      return Promise.reject(refusal(429));
    };
    await expect(collect(streamOf(client, controller.signal))).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(client.calls).toHaveLength(1);
  });
});

describe('a bridged run meets a transient refusal', () => {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new ScriptedClient();
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'transient-owner' });
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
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
    const settlements: (string | undefined)[] = [];
    const selection = await orchestrator.selectOrCreate(
      {
        ownership,
        agentOptions: { provider: 'governed', model: 'transient-model' },
        resume: false
      },
      async (_runId, context) => {
        settlements.push(context.controlFailure);
      }
    );
    if (selection.path !== 'bridge') throw new Error('expected the bridge path');
    const before = client.calls.length;
    client.script = script;
    expect(await orchestrator.deliver(ownership.runId, 'initial', 'Say ok')).toBe(true);
    await selection.run.whenIdle();
    await until(() => settlements.length === 1, 2000);
    const events = selection.run.agent.session.workingEvents();
    return {
      controlFailure: settlements[0],
      attempts: client.calls.length - before,
      modelCalls: ledger.correlationsOf(ownership.runId).filter((row) => row.kind === 'model'),
      turnEnd: events.findLast((event) => event.type === 'turn/end')?.data.reason,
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
      routes: { governed: { name: 'transient refusal fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
  });

  afterAll(async () => {
    await orchestrator.dispose().then(
      () => undefined,
      () => undefined
    );
    await bootstrap.close();
  });

  it('retries inside one durable dispatch and settles as a completed turn', async () => {
    const result = await runToSettlement('retry', (attempt) =>
      attempt === 1 ? Promise.reject(refusal(429)) : ANSWER
    );
    expect(result.controlFailure).toBeUndefined();
    expect(result.attempts).toBe(2);
    expect(result.modelCalls).toHaveLength(1);
    expect(result.modelCalls[0]!.receipt?.outcome).toBe('succeeded');
    expect(result.turnEnd).toEqual({ kind: 'completed' });
    expect(result.replies).toBe(1);
  });

  it('ends the turn with the provider failure once the provider keeps refusing', async () => {
    const result = await runToSettlement('exhausted', () => Promise.reject(refusal(503)));
    expect(result.controlFailure).toContain('HTTP 503');
    expect(result.attempts).toBe(3);
    expect(result.modelCalls).toHaveLength(1);
    expect(result.modelCalls[0]!.receipt?.outcome).toBe('failed');
    expect(result.turnEnd).toMatchObject({ kind: 'error' });
    expect(result.replies).toBe(0);
  });
});
