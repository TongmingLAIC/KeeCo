import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelStreamDelta } from '@keeco/agent-protocol';
import { OpenAIChatModelAdapter } from '@keeco/model-adapters';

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

function respondJson(response: ServerResponse, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    connection: 'close'
  });
  response.end(body);
}

function respondSse(response: ServerResponse, chunks: readonly string[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  for (const chunk of chunks) response.write(chunk);
  response.end();
}

describe('OpenAIChatModelAdapter SSE error, tool-call, reasoning, and audio guards', () => {
  it('rejects mid-stream SSE error frames as provider_stream_interrupted even when followed by [DONE]', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        'data: {"choices":[{"delta":{"content":"Partial "}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
        'data: {"error":{"message":"upstream overloaded","type":"server_error"}}\n\n',
        'data: [DONE]\n\n'
      ])
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl,
      model: 'gpt-4.1',
      apiKey: 'test-key'
    });
    await expect(
      adapter.generate({
        transcript: [{ role: 'user', content: 'question' }],
        tools: [],
        stream: true
      })
    ).rejects.toMatchObject({
      code: 'provider_stream_interrupted',
      usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 }
    });
  });

  it('normalizes empty streamed tool-call arguments to valid empty JSON object "{}"', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_zero","type":"function","function":{"name":"test.ping","arguments":""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n'
      ])
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl,
      model: 'gpt-4.1',
      apiKey: 'test-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'ping' }],
      tools: [{ id: 'test.ping' }],
      stream: true
    });
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toEqual([{ id: 'call_zero', name: 'test.ping', arguments: '{}' }]);
  });

  it('extracts OpenAI-compatible reasoning field in both JSON and streaming SSE responses', async () => {
    let mode: 'json' | 'sse' = 'json';
    const { baseUrl } = await startLocalServer((_req, res) => {
      if (mode === 'json') {
        respondJson(res, {
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', reasoning: 'json step', content: 'Done' }
            }
          ]
        });
        return;
      }
      respondSse(res, [
        'data: {"choices":[{"delta":{"reasoning":"sse step"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl,
      model: 'gpt-4.1',
      apiKey: 'test-key'
    });

    const jsonResult = await adapter.generate({
      transcript: [{ role: 'user', content: 'q' }],
      tools: []
    });
    expect(jsonResult).toMatchObject({ content: 'Done', reasoning: 'json step' });

    mode = 'sse';
    const deltas: ModelStreamDelta[] = [];
    const sseResult = await adapter.generate({
      transcript: [{ role: 'user', content: 'q' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(deltas).toEqual([{ reasoning: 'sse step' }, { text: 'Done' }]);
    expect(sseResult).toMatchObject({ content: 'Done', reasoning: 'sse step' });
  });

  it('omits empty text contentParts on non-streaming audio-only responses', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondJson(res, {
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: '', audio: { data: 'AQID', format: 'wav' } }
          }
        ]
      })
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl,
      model: 'gpt-4.1',
      apiKey: 'test-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'speak' }],
      tools: []
    });
    expect(result.contentParts).toEqual([
      { type: 'audio', source: { kind: 'inline', data: 'AQID', mediaType: 'audio/wav' } }
    ]);
  });

  it('preserves standard reasoning_content, content, and tool_calls responses unchanged', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondJson(res, {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              reasoning_content: 'check input',
              content: 'Calling tool',
              tool_calls: [
                {
                  id: 'call_ok',
                  type: 'function',
                  function: { name: 'test.ping', arguments: '{"a":1}' }
                }
              ]
            }
          }
        ]
      })
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl,
      model: 'gpt-4.1',
      apiKey: 'test-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'ok' }],
      tools: [{ id: 'test.ping' }]
    });
    expect(result).toMatchObject({
      content: 'Calling tool',
      reasoning: 'check input',
      toolCalls: [{ id: 'call_ok', name: 'test.ping', arguments: '{"a":1}' }],
      finishReason: 'tool_calls'
    });
  });
});
