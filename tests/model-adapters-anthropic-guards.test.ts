import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelStreamDelta } from '@keeco/agent-protocol';
import { AnthropicMessagesModelAdapter } from '@keeco/model-adapters';

const activeServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!();
  }
});

async function startLocalServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<{ baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');
  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

function sseFrame(event: string | undefined, payload: unknown): string {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  return event ? `event: ${event}\n${data}` : data;
}

function respondSse(response: ServerResponse, chunks: readonly string[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  for (const chunk of chunks) response.write(chunk);
  response.end();
}

describe('AnthropicMessagesModelAdapter SSE tool_use, error, block-index, and usage guards', () => {
  it('preserves zero-argument tool_use and emits toolCallComplete when input_json_delta has empty partial_json', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 12, output_tokens: 1 } }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_zero', name: 'test.ping', input: {} }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 8 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ])
    );

    const deltas: ModelStreamDelta[] = [];
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl,
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      modelOutputCapacity: 1024
    });

    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'ping' }],
      tools: [{ id: 'test.ping' }],
      stream: true,
      streamToolDeclarations: true,
      onDelta: (delta) => deltas.push(delta)
    });

    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toEqual([{ id: 'toolu_zero', name: 'test.ping', arguments: '{}' }]);
    expect(deltas.some((delta) => delta.toolCall?.arguments === '')).toBe(false);
    expect(deltas.filter((delta) => delta.toolCallComplete)).toEqual([
      {
        toolCallComplete: {
          index: 0,
          id: 'toolu_zero',
          name: 'test.ping',
          arguments: '{}'
        }
      }
    ]);
  });

  it('ignores input_json_delta frames targeted at non-tool_use blocks', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 7, output_tokens: 1 } }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'hello' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"injected":true}' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 4 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ])
    );

    const deltas: ModelStreamDelta[] = [];
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl,
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      modelOutputCapacity: 1024
    });

    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      streamToolDeclarations: true,
      onDelta: (delta) => deltas.push(delta)
    });

    expect(result.content).toBe('hello');
    expect(result.toolCalls).toEqual([]);
    expect(deltas.some((delta) => delta.toolCall !== undefined)).toBe(false);
    expect(deltas.some((delta) => delta.toolCallComplete !== undefined)).toBe(false);
  });

  it('rejects mid-stream payload.error frames without event: error as provider_stream_interrupted', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 15, output_tokens: 0 } }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Partial ' }
        }),
        sseFrame(undefined, {
          error: { type: 'overloaded_error', message: 'Overloaded' }
        }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 3 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ])
    );

    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl,
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      modelOutputCapacity: 1024
    });

    await expect(
      adapter.generate({
        transcript: [{ role: 'user', content: 'question' }],
        tools: [],
        stream: true
      })
    ).rejects.toMatchObject({
      code: 'provider_stream_interrupted',
      usage: { promptTokens: 15, completionTokens: 0, totalTokens: 15 }
    });
  });

  it('does not overwrite an existing block on duplicate content_block_start and ignores invalid indices', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 9, output_tokens: 1 } }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_keep', name: 'test.read', input: {} }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: 'clobbered' }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: -1,
          content_block: { type: 'tool_use', id: 'toolu_neg', name: 'test.bad', input: {} }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 1.5,
          delta: { type: 'text_delta', text: 'bogus' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 11 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ])
    );

    const deltas: ModelStreamDelta[] = [];
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl,
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      modelOutputCapacity: 1024
    });

    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'read file' }],
      tools: [{ id: 'test.read' }],
      stream: true,
      streamToolDeclarations: true,
      onDelta: (delta) => deltas.push(delta)
    });

    expect(result.content).toBeNull();
    expect(result.toolCalls).toEqual([
      { id: 'toolu_keep', name: 'test.read', arguments: '{"path":"a.txt"}' }
    ]);
    expect(deltas.some((delta) => delta.toolCall?.index === -1)).toBe(false);
    expect(deltas.some((delta) => delta.toolCallComplete !== undefined)).toBe(false);
  });

  it('preserves cumulative promptTokens with cache buckets when message_delta repeats input_tokens', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        sseFrame('message_start', {
          type: 'message_start',
          message: {
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 500,
              output_tokens: 1
            }
          }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'cached reply' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { input_tokens: 100, output_tokens: 42 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ])
    );

    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl,
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      modelOutputCapacity: 1024
    });

    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'summarize' }],
      tools: [],
      stream: true
    });

    expect(result.content).toBe('cached reply');
    expect(result.usage).toMatchObject({
      promptTokens: 2600,
      completionTokens: 42,
      totalTokens: 2642,
      cacheReadTokens: 2000,
      cacheWriteTokens: 500
    });
  });

  it('streams normal text and chunked tool_use arguments cleanly', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 20, output_tokens: 1 } }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Checking' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_ok', name: 'test.echo', input: {} }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"msg":' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '"ok"}' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 1 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 12 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ])
    );

    const deltas: ModelStreamDelta[] = [];
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl,
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      modelOutputCapacity: 1024
    });

    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'echo ok' }],
      tools: [{ id: 'test.echo' }],
      stream: true,
      streamToolDeclarations: true,
      onDelta: (delta) => deltas.push(delta)
    });

    expect(result.content).toBe('Checking');
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toEqual([
      { id: 'toolu_ok', name: 'test.echo', arguments: '{"msg":"ok"}' }
    ]);
    expect(result.usage).toMatchObject({
      promptTokens: 20,
      completionTokens: 12,
      totalTokens: 32
    });
    expect(deltas.filter((delta) => delta.toolCallComplete)).toEqual([
      {
        toolCallComplete: {
          index: 1,
          id: 'toolu_ok',
          name: 'test.echo',
          arguments: '{"msg":"ok"}'
        }
      }
    ]);
  });
});
