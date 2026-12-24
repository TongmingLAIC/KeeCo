import { afterEach, expect, it, vi } from 'vitest';
import { combineSignals } from '@keeco/model-adapters/providers/http';
import { completeProviderTurn } from '@keeco/model-adapters/providers/complete';
import { OpenAIChatModelAdapter } from '@keeco/model-adapters';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('uses the last content deadline without scheduling a native timer per delta', () => {
  vi.useFakeTimers();
  const deadline = combineSignals(100, undefined, 250);
  const schedule = vi.spyOn(globalThis, 'setTimeout');
  vi.advanceTimersByTime(50);
  deadline.touch();
  vi.advanceTimersByTime(40);
  deadline.touch();
  expect(schedule).not.toHaveBeenCalled();
  vi.advanceTimersByTime(99);
  expect(deadline.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(deadline.signal.reason.name).toBe('TimeoutError');
  deadline.touch();
  expect(vi.getTimerCount()).toBe(0);
});

it('content cannot rearm the absolute stream deadline', async () => {
  vi.useFakeTimers();
  const deadline = combineSignals(100, undefined, 250);
  await vi.advanceTimersByTimeAsync(90);
  deadline.touch();
  await vi.advanceTimersByTimeAsync(90);
  deadline.touch();
  await vi.advanceTimersByTimeAsync(70);
  expect(deadline.signal.aborted).toBe(true);
  expect(deadline.signal.reason.name).toBe('TimeoutError');
  deadline.clear();
});

it('touch() after clear() does not rearm a leaked timeout timer', async () => {
  vi.useFakeTimers();
  const deadline = combineSignals(100, undefined, 250);
  deadline.clear();
  deadline.touch();
  await vi.advanceTimersByTimeAsync(500);
  expect(deadline.signal.aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('ping, comments and malformed frames do not extend the content deadline', async () => {
  vi.useFakeTimers();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    }
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, options: RequestInit) => {
      options.signal?.addEventListener('abort', () => stream.error(options.signal!.reason));
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    })
  );
  const result = completeProviderTurn({
    protocol: 'openai.chat',
    url: 'https://provider.invalid',
    headers: {},
    body: {},
    options: { timeoutMs: 100, maxResponseBytes: 10000 } as Parameters<
      typeof completeProviderTurn
    >[0]['options'],
    request: { transcript: [], tools: [], stream: true },
    parseJson: () => {
      throw new Error('unexpected JSON');
    },
    consumeSse: async (frames) => {
      for await (const _frame of frames) {
        /* no content parsed */
      }
      throw new Error('unexpected end');
    }
  });
  const rejected = expect(result).rejects.toMatchObject({ code: 'provider_timeout' });
  await vi.advanceTimersByTimeAsync(60);
  stream.enqueue(
    new TextEncoder().encode(': ping\n\nevent: ping\ndata: {"type":"ping"}\n\ndata: broken\n\n')
  );
  await vi.advanceTimersByTimeAsync(45);
  await rejected;
});

it('accepted audio chunks refresh the content deadline without requiring text', async () => {
  vi.useFakeTimers();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let signal: AbortSignal | null | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    }
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, options: RequestInit) => {
      signal = options.signal;
      signal?.addEventListener('abort', () => stream.error(signal!.reason));
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    })
  );
  const model = new OpenAIChatModelAdapter({
    baseUrl: 'https://provider.invalid',
    apiKey: 'test',
    model: 'audio',
    timeoutMs: 100
  });
  const result = model.generate({ transcript: [], tools: [], stream: true });
  await vi.advanceTimersByTimeAsync(60);
  stream.enqueue(
    new TextEncoder().encode(
      'data: {"choices":[{"delta":{"audio":{"data":"YQ==","format":"mp3"}}}]}\n\n'
    )
  );
  await vi.advanceTimersByTimeAsync(70);
  expect(signal?.aborted).toBe(false);
  stream.enqueue(
    new TextEncoder().encode(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    )
  );
  stream.close();
  expect((await result).contentParts).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: 'audio' })])
  );
});

it('reports a broken transport before the deadline and keeps observed usage', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    }
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
  );
  const model = new OpenAIChatModelAdapter({
    baseUrl: 'https://provider.invalid',
    apiKey: 'test',
    model: 'chat'
  });
  const result = model.generate({
    transcript: [],
    tools: [],
    stream: true,
    onDelta: () => stream.error(new TypeError('transport closed'))
  });
  stream.enqueue(
    new TextEncoder().encode(
      'data: {"choices":[{"delta":{"content":"partial"}}],"usage":{"prompt_tokens":7,"completion_tokens":5}}\n\n'
    )
  );
  await expect(result).rejects.toMatchObject({
    code: 'provider_stream_interrupted',
    usage: { promptTokens: 7, completionTokens: 5 }
  });
});
