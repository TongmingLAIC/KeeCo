import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiGenerateContentModelAdapter,
  OpenAIChatModelAdapter,
  ProviderHttpError,
  generateWithEmptyCompletionRetry as generateWithRetry,
  withEmptyCompletionRetry,
  type ModelGenerateRequest,
  type ModelResponse,
  type ModelStreamDelta
} from '@keeco/agent-runtime';

const generateWithEmptyCompletionRetry = (
  generate: Parameters<typeof generateWithRetry>[0],
  request: ModelGenerateRequest
) => generateWithRetry(generate, request, async () => {});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function sse(frames: string[]): Promise<string> {
  const server = createServer((_request, response: ServerResponse) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(frames.map((frame) => `data: ${frame}\n\n`).join(''));
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const request = (extra: Partial<ModelGenerateRequest> = {}): ModelGenerateRequest => ({
  transcript: [{ role: 'user', content: 'hi' }],
  tools: [],
  stream: true,
  ...extra
});

const reasoningFrame = (text: string) =>
  JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] });

describe('permanent provider authorization failures', () => {
  it.each([401, 502])(
    'does not retry structured authentication denial over HTTP %i',
    async (status) => {
      let calls = 0;
      const server = createServer((_req, res) => {
        calls++;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'provider_authentication_failed', message: 'private upstream detail' }
          })
        );
      });
      servers.push(server);
      await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
      const adapter = new OpenAIChatModelAdapter({
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        model: 'm',
        apiKey: 'isolated'
      });
      await expect(
        generateWithEmptyCompletionRetry((next) => adapter.generate(next), request())
      ).rejects.toMatchObject({
        code: 'provider_authentication_failed',
        message: '模型认证失败，请检查模型连接凭据。'
      });
      expect(calls).toBe(1);
    }
  );
});

describe('empty completion classification', () => {
  it('rejects partial text and a complete-looking tool when the stream has no terminal marker', async () => {
    for (const delta of [
      { content: '尚未完成的答案' },
      { tool_calls: [{ index: 0, id: 'call', function: { name: 'write', arguments: '{}' } }] }
    ]) {
      const baseUrl = await sse([JSON.stringify({ choices: [{ delta, finish_reason: null }] })]);
      await expect(
        new OpenAIChatModelAdapter({ baseUrl, model: 'm', apiKey: 'isolated' }).generate(request())
      ).rejects.toMatchObject({ code: 'provider_stream_interrupted' });
    }
  });

  it('keeps tool identities when argument continuation chunks carry empty ids or names', async () => {
    const chunk = (tool_calls: unknown[], finish_reason: string | null = null) =>
      JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason }] });
    const baseUrl = await sse([
      chunk([
        { index: 0, id: 'call-office', function: { name: 'session_office', arguments: '{"op":' } },
        { index: 1, id: 'call-read', function: { name: 'read', arguments: '{"id":' } }
      ]),
      chunk(
        [
          { index: 1, id: '', function: { name: '', arguments: '"b"}' } },
          { index: 0, id: '', function: { arguments: '"inspect"}' } }
        ],
        'tool_calls'
      ),
      '[DONE]'
    ]);
    const generate = vi.fn((next: ModelGenerateRequest) =>
      new OpenAIChatModelAdapter({ baseUrl, model: 'm', apiKey: 'k' }).generate(next)
    );
    const turn = await generateWithEmptyCompletionRetry(
      generate,
      request({ onDelta: () => undefined })
    );
    expect(generate).toHaveBeenCalledTimes(1);
    expect(turn.toolCalls).toEqual([
      { id: 'call-office', name: 'session_office', arguments: '{"op":"inspect"}' },
      { id: 'call-read', name: 'read', arguments: '{"id":"b"}' }
    ]);
    expect(turn).toMatchObject({ finishReason: 'tool_calls' });
  });

  it('names a finished, reasoning-only OpenAI stream an empty completion and keeps its usage', async () => {
    const baseUrl = await sse([
      reasoningFrame('材料已足够。'),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 }
      }),
      '[DONE]'
    ]);
    const error = await new OpenAIChatModelAdapter({ baseUrl, model: 'm', apiKey: 'k' })
      .generate(request())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(error).toMatchObject({
      code: 'provider_empty_completion',
      usage: { promptTokens: 10, completionTokens: 40, totalTokens: 50 }
    });
  });

  it('names a stream cut before its finish reason and [DONE] an interruption', async () => {
    const baseUrl = await sse([reasoningFrame('先想一想')]);
    await expect(
      new OpenAIChatModelAdapter({ baseUrl, model: 'm', apiKey: 'k' }).generate(request())
    ).rejects.toMatchObject({ code: 'provider_stream_interrupted' });
  });

  it('skips a Gemini frame that carries only the finish reason', async () => {
    const baseUrl = await sse([
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '你好' }] } }] }),
      JSON.stringify({
        candidates: [{ finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 }
      })
    ]);
    const turn = await new GeminiGenerateContentModelAdapter({
      baseUrl,
      model: 'g',
      apiKey: 'k'
    }).generate(request());
    expect(turn.content).toBe('你好');
  });
});

const empty = (usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }) =>
  new ProviderHttpError(
    'provider_empty_completion',
    200,
    'model provider finished without an answer or tool call',
    usage
  );

describe('empty completion retry', () => {
  it('surfaces reasoning-only failures and resets their preview without replay', async () => {
    const deltas: ModelStreamDelta[] = [];
    const generate = vi.fn(async (next: ModelGenerateRequest) => {
      next.onDelta?.({ reasoning: '想法' });
      throw empty();
    });
    await expect(
      generateWithEmptyCompletionRetry(generate, request({ onDelta: (d) => deltas.push(d) }))
    ).rejects.toMatchObject({ code: 'provider_empty_completion', usage: { totalTokens: 15 } });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(deltas).toEqual([{ reasoning: '想法' }, { reset: true }]);
  });
  it('resets partial text and withholds incomplete tools on an interrupted request', async () => {
    for (const delta of [{ text: '半句' }, { toolCall: { index: 0, name: 'search' } }]) {
      const deltas: ModelStreamDelta[] = [];
      const generate = vi.fn(async (next: ModelGenerateRequest) => {
        next.onDelta?.(delta);
        throw new ProviderHttpError('provider_stream_interrupted', 200, 'cut');
      });
      await expect(
        generateWithEmptyCompletionRetry(generate, request({ onDelta: (d) => deltas.push(d) }))
      ).rejects.toMatchObject({ code: 'provider_stream_interrupted' });
      expect(generate).toHaveBeenCalledTimes(1);
      expect(deltas).toEqual('text' in delta ? [delta, { reset: true }] : []);
    }
  });

  it('lets a host preview tool arguments before confirmation and retracts interrupted previews', async () => {
    const deltas: ModelStreamDelta[] = [];
    const fragment = {
      toolCall: { index: 0, id: 'finish', name: 'agent.finish', arguments: '{"summary":"部分' }
    };
    const generate = vi.fn(async (next: ModelGenerateRequest) => {
      next.onDelta?.(fragment);
      expect(deltas).toEqual([fragment]);
      throw new ProviderHttpError('provider_stream_interrupted', 200, 'cut');
    });
    await expect(
      generateWithEmptyCompletionRetry(
        generate,
        request({
          streamToolArguments: true,
          onDelta: (delta) => deltas.push(delta)
        })
      )
    ).rejects.toMatchObject({ code: 'provider_stream_interrupted' });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(deltas).toEqual([fragment, { reset: true }]);
  });

  it('does not replace a generation after releasing an item completion', async () => {
    const call = { index: 0, id: 'call', name: 'lookup', arguments: '{}' };
    const onDelta = vi.fn();
    const generate = vi.fn(async (next: ModelGenerateRequest) => {
      next.onDelta?.({ toolCall: call });
      next.onDelta?.({ toolCallComplete: call });
      throw new ProviderHttpError('provider_http_error', 502, 'repairable before streaming');
    });
    await expect(
      generateWithRetry(
        generate,
        request({ streamToolDeclarations: true, onDelta }),
        async () => {},
        { transientHttpRetries: 1 }
      )
    ).rejects.toMatchObject({ code: 'provider_http_error' });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(onDelta.mock.calls.map(([delta]) => delta)).toEqual([
      { toolCall: call },
      { toolCallComplete: call }
    ]);
  });

  it('leaves other failures and cancelled calls alone', async () => {
    const refused = vi.fn(async () => {
      throw new ProviderHttpError('provider_refused', 200, 'refused');
    });
    await expect(generateWithEmptyCompletionRetry(refused, request())).rejects.toMatchObject({
      code: 'provider_refused'
    });
    expect(refused).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const cancelled = vi.fn(async () => {
      controller.abort();
      throw empty();
    });
    await expect(
      generateWithEmptyCompletionRetry(cancelled, request({ signal: controller.signal }))
    ).rejects.toMatchObject({ code: 'provider_empty_completion' });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('wraps a client without changing its identity or a first-try answer', async () => {
    const answer = { content: 'ok', toolCalls: [] };
    const client = withEmptyCompletionRetry({ id: 'm', generate: async () => answer });
    expect(client.id).toBe('m');
    expect(await client.generate(request())).toBe(answer);
  });
});

describe('transient refusal retry', () => {
  const policy = { transientHttpRetries: 2 as const };

  it('repeats a transient refusal up to the policy, then rethrows the last one', async () => {
    const waits: number[] = [];
    const generate = vi.fn(async () => {
      throw new ProviderHttpError('provider_http_error', 503, 'model provider HTTP 503');
    });
    await expect(
      generateWithRetry(
        generate,
        request(),
        async (attempt) => {
          waits.push(attempt);
        },
        policy
      )
    ).rejects.toMatchObject({ code: 'provider_http_error', status: 503 });
    expect(generate).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1, 2]);
  });

  it('keeps reported usage, cut streams, timeouts and unreachable providers out of the policy', async () => {
    for (const error of [
      new ProviderHttpError('provider_http_error', 503, 'model provider HTTP 503', {
        promptTokens: 1,
        completionTokens: 0,
        totalTokens: 1
      }),
      new ProviderHttpError('provider_stream_interrupted', 200, 'cut'),
      new ProviderHttpError('provider_timeout', 0, 'timed out'),
      new ProviderHttpError('provider_unreachable', 0, 'model provider unreachable')
    ]) {
      const generate = vi.fn(async () => {
        throw error;
      });
      await expect(generateWithRetry(generate, request(), async () => {}, policy)).rejects.toBe(
        error
      );
      expect(generate).toHaveBeenCalledTimes(1);
    }
  });

  it('repeats a refusal a device-model peer already classified', async () => {
    const answer: ModelResponse = { content: 'ok', toolCalls: [] };
    const generate = vi.fn(async (): Promise<ModelResponse> => {
      if (generate.mock.calls.length < 2)
        throw Object.assign(new Error('provider_rate_limited'), { code: 'provider_rate_limited' });
      return answer;
    });
    expect(await generateWithRetry(generate, request(), async () => {}, policy)).toBe(answer);
    expect(generate).toHaveBeenCalledTimes(2);
  });
});
