import { describe, expect, it, vi } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  generateWithEmptyCompletionRetry,
  ProviderHttpError,
  type ModelGenerateRequest,
  type ModelStreamDelta
} from '@keeco/agent-runtime';
import { settleTurn } from '@keeco/model-adapters/providers/parse';
const request: ModelGenerateRequest = {
  transcript: [{ role: 'user', content: '写报告' }],
  tools: [],
  instructions: ['Original instruction']
};
const usage = { promptTokens: 10, completionTokens: 20, totalTokens: 30 };
describe('single provider dispatch with explicit caller retry', () => {
  it('bounds host-authorized transient HTTP retries and reuses the exact request', async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new ProviderHttpError('provider_http_error', 502, 'refused'))
      .mockResolvedValueOnce({ content: 'ok', toolCalls: [], usage });
    const wait = vi.fn();
    await expect(
      generateWithEmptyCompletionRetry(generate, request, wait, { transientHttpRetries: 2 })
    ).resolves.toMatchObject({ content: 'ok' });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1]![0].transcript).toEqual(request.transcript);
    expect(wait).toHaveBeenCalledTimes(1);
    generate
      .mockReset()
      .mockRejectedValue(new ProviderHttpError('provider_http_error', 503, 'refused'));
    await expect(
      generateWithEmptyCompletionRetry(generate, request, wait, { transientHttpRetries: 2 })
    ).rejects.toMatchObject({ status: 503 });
    expect(generate).toHaveBeenCalledTimes(3);
  });
  it.each(['provider_timeout', 'provider_stream_interrupted', 'provider_http_error'] as const)(
    'host policy does not replay %s with recorded usage',
    async (code) => {
      const error = new ProviderHttpError(code, 502, 'failed', usage);
      const generate = vi.fn().mockRejectedValue(error);
      await expect(
        generateWithEmptyCompletionRetry(generate, request, vi.fn(), { transientHttpRetries: 2 })
      ).rejects.toBe(error);
      expect(generate).toHaveBeenCalledTimes(1);
    }
  );
  it.each([
    'provider_timeout',
    'provider_stream_interrupted',
    'provider_truncated',
    'provider_empty_completion',
    'provider_unreachable'
  ] as const)('does not replay %s, preserving spent usage', async (code) => {
    const error = new ProviderHttpError(code, 502, 'failed', usage);
    const generate = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ content: 'ok', toolCalls: [], usage });
    const wait = vi.fn();
    await expect(generateWithEmptyCompletionRetry(generate, request, wait)).rejects.toBe(error);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
    expect(generate.mock.calls[0]![0].transcript).toEqual(request.transcript);
    // Only a new explicit invocation can send another billable request.
    await expect(generateWithEmptyCompletionRetry(generate, request)).resolves.toMatchObject({
      content: 'ok',
      usage
    });
    expect(generate).toHaveBeenCalledTimes(2);
  });
  it.each([401, 408, 429, 500, 503])(
    'surfaces HTTP %i without replaying an uncertain billable request',
    async (status) => {
      const generate = vi
        .fn()
        .mockRejectedValue(new ProviderHttpError('provider_http_error', status, 'failed'));
      await expect(generateWithEmptyCompletionRetry(generate, request)).rejects.toMatchObject({
        status
      });
      expect(generate).toHaveBeenCalledTimes(1);
    }
  );
  it('discards incomplete tool fragments and resets partial previews on failure', async () => {
    const streamed: ModelStreamDelta[] = [];
    const broken = { id: 'broken', name: 'office.use', arguments: '{"plan":' };
    const generate = vi.fn(async (r: ModelGenerateRequest) => {
      r.onDelta?.({ text: 'partial', toolCall: { index: 0, ...broken } });
      return settleTurn({ content: null, toolCalls: [broken], finishReason: 'length', usage });
    });
    await expect(
      generateWithEmptyCompletionRetry(generate, { ...request, onDelta: (d) => streamed.push(d) })
    ).rejects.toMatchObject({ code: 'provider_truncated', usage });
    expect(streamed).toEqual([{ text: 'partial' }, { reset: true }]);
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('emits tool fragments only after successful validation', async () => {
    const streamed: ModelStreamDelta[] = [];
    const tool = { id: 'valid', name: 'office.use', arguments: '{"operation":"inspect"}' };
    const generate = vi.fn(async (r: ModelGenerateRequest) => {
      r.onDelta?.({ toolCall: { index: 0, ...tool } });
      expect(streamed).toEqual([]);
      return { content: null, toolCalls: [tool], usage };
    });
    await expect(
      generateWithEmptyCompletionRetry(generate, { ...request, onDelta: (d) => streamed.push(d) })
    ).resolves.toMatchObject({ toolCalls: [tool], usage });
    expect(streamed).toEqual([{ toolCall: { index: 0, ...tool } }]);
  });
  it('does not dispatch an already cancelled request', async () => {
    const generate = vi.fn();
    await expect(
      generateWithEmptyCompletionRetry(generate, { ...request, signal: AbortSignal.abort() })
    ).rejects.toMatchObject({ code: 'provider_cancelled' });
    expect(generate).not.toHaveBeenCalled();
  });
  it('keeps partial payload out of public errors', () => {
    try {
      settleTurn({ content: 'private content', toolCalls: [], finishReason: 'length', usage });
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('private content');
    }
  });
});

it.each(['text', 'reasoning', 'tool', 'twice'] as const)(
  'recovers confirmed session output truncation once, with separate receipts (%s)',
  async (kind) => {
    const store = new InMemoryRunStore();
    vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const calls: ModelGenerateRequest[] = [];
    const service = new AgentRunService({
      store,
      authority: 'local-test',
      scope: { tenantId: 'test', workspaceId: 'test' },
      targets: [
        new LocalTrustedTarget(
          {
            id: 'length-stop',
            async generate(input) {
              calls.push(input);
              if (calls.length > 1 && kind !== 'twice')
                return { content: 'done', toolCalls: [], continuedFromCallId: 'untrusted' };
              return {
                usage,
                content: kind === 'text' ? 'prefix' : null,
                reasoning: 'private reasoning',
                termination: 'max-tokens',
                toolCalls:
                  kind === 'tool' ? [{ id: 'unfinished', name: 'bad-tool', arguments: '{' }] : []
              };
            }
          },
          []
        )
      ]
    });
    const submitted = await service.submit(
      { prompt: 'complete', idempotencyKey: 'output-recovery-test', tools: [] },
      {
        principal: null,
        sessionContext: {
          sessionId: 'session',
          sourceInputSeq: 1,
          policyRevision: 1,
          digest: 'test',
          sections: []
        }
      }
    );
    if (submitted.outcome === 'refused') throw new Error(submitted.reason);
    await service.drain(5);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.acceptTruncatedOutput).toBe(true);
    expect(calls[1]?.previousOutputTokens).toBe(usage.completionTokens);
    const transcript = calls[1]!.transcript;
    expect(JSON.stringify(transcript)).not.toMatch(/private reasoning|bad-tool/);
    if (kind === 'text')
      expect(transcript.at(-2)).toMatchObject({ role: 'assistant', content: 'prefix' });
    const receipts = await store.listCalls(submitted.run.id);
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({
      status: 'failed',
      error: { code: 'provider_truncated' },
      result: { usage, toolCalls: [] }
    });
    expect(receipts[1]?.id).not.toBe(receipts[0]?.id);
    expect(receipts[1]?.result?.continuedFromCallId).toBe(
      kind === 'text' ? receipts[0]?.id : undefined
    );
    expect(await store.getRun(submitted.run.id)).toMatchObject(
      kind === 'twice'
        ? { status: 'failed', failure: { code: 'provider_truncated' } }
        : { status: 'succeeded' }
    );
  }
);
