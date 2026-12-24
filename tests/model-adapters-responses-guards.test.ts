import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelStreamDelta } from '@keeco/agent-protocol';
import { OpenAIResponsesModelAdapter } from '@keeco/model-adapters';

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

function respondSse(
  response: ServerResponse,
  frames: readonly { event?: string; data: unknown }[]
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  for (const frame of frames) {
    if (frame.event) response.write(`event: ${frame.event}\n`);
    response.write(`data: ${JSON.stringify(frame.data)}\n\n`);
  }
  response.end();
}

describe('OpenAIResponsesModelAdapter reasoning and stream fallback guards', () => {
  it('extracts the public summary and omits private non-streaming reasoning content', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondJson(res, {
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'Plan step' }],
            content: [{ type: 'reasoning_text', text: 'Private chain' }]
          },
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'Answer' }]
          }
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
      })
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl,
      model: 'gpt-5',
      apiKey: 'test-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'question' }],
      tools: []
    });
    expect(result).toMatchObject({
      content: 'Answer',
      reasoningSummary: 'Plan step',
      toolCalls: [],
      finishReason: 'stop'
    });
  });

  it('streams only public summary deltas and preserves text when completion output is empty', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        {
          event: 'response.reasoning_summary_text.delta',
          data: { type: 'response.reasoning_summary_text.delta', delta: 'Check ' }
        },
        {
          event: 'response.reasoning_summary_text.delta',
          data: { type: 'response.reasoning_summary_text.delta', delta: 'facts' }
        },
        {
          event: 'response.reasoning_text.delta',
          data: { type: 'response.reasoning_text.delta', delta: 'internal trace' }
        },
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'Final' }
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [],
              usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 }
            }
          }
        }
      ])
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl,
      model: 'gpt-5',
      apiKey: 'test-key'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'question' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(deltas).toEqual([
      { reasoningSummary: 'Check ' },
      { reasoningSummary: 'facts' },
      { text: 'Final' }
    ]);
    expect(result).toMatchObject({
      content: 'Final',
      reasoningSummary: 'Check facts',
      toolCalls: [],
      finishReason: 'stop'
    });
  });

  it('rejects a streamed item missing from the final response and retains usage', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        {
          event: 'response.output_item.added',
          data: {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'test.echo',
              arguments: ''
            }
          }
        },
        {
          event: 'response.function_call_arguments.delta',
          data: {
            type: 'response.function_call_arguments.delta',
            output_index: 0,
            item_id: 'fc_1',
            delta: '{"x":1}'
          }
        },
        {
          event: 'response.output_item.done',
          data: {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'test.echo',
              status: 'completed',
              arguments: '{"x":1}'
            }
          }
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              status: 'completed',
              usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 }
            }
          }
        }
      ])
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl,
      model: 'gpt-5',
      apiKey: 'test-key'
    });
    const deltas: ModelStreamDelta[] = [];
    await expect(
      adapter.generate({
        transcript: [{ role: 'user', content: 'run' }],
        tools: [{ id: 'test.echo' }],
        stream: true,
        onDelta: (delta) => deltas.push(delta)
      })
    ).rejects.toMatchObject({
      code: 'provider_empty_completion',
      usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 }
    });
    expect(deltas.flatMap((delta) => delta.toolCallComplete ?? [])).toEqual([]);
  });

  it.each(['omitted', 'empty', 'interrupted'])('refuses partial calls (%s)', async (mode) => {
    const interrupted = mode === 'interrupted';
    const event = interrupted ? 'response.in_progress' : 'response.completed';
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'Draft' }
        },
        {
          event: 'response.output_item.added',
          data: {
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'function_call', name: 'test.echo', arguments: '' }
          }
        },
        {
          event: 'response.function_call_arguments.delta',
          data: {
            type: 'response.function_call_arguments.delta',
            output_index: 0,
            delta: '{"y":2}'
          }
        },
        {
          event,
          data: {
            type: event,
            response: {
              status: interrupted ? 'in_progress' : 'completed',
              output: mode === 'empty' ? [] : undefined,
              usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 }
            }
          }
        }
      ])
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl,
      model: 'gpt-5',
      apiKey: 'test-key'
    });
    const deltas: ModelStreamDelta[] = [];
    await expect(
      adapter.generate({
        transcript: [{ role: 'user', content: 'run' }],
        tools: [{ id: 'test.echo' }],
        stream: true,
        streamToolDeclarations: true,
        onDelta: (delta) => deltas.push(delta)
      })
    ).rejects.toMatchObject({
      code: interrupted ? 'provider_stream_interrupted' : 'provider_empty_completion',
      usage: { totalTokens: 10 }
    });
    expect(deltas).toEqual([{ text: 'Draft' }, { toolCall: { index: 0, arguments: '{"y":2}' } }]);
  });

  it('preserves standard non-streaming message and function_call responses unchanged', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondJson(res, {
        status: 'completed',
        output: [
          { type: 'message', content: [{ type: 'output_text', text: 'Hi' }] },
          {
            type: 'function_call',
            call_id: 'call_ok_1',
            name: 'test.echo',
            arguments: '{"ok":true}'
          }
        ]
      })
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl,
      model: 'gpt-5',
      apiKey: 'test-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [{ id: 'test.echo' }]
    });
    expect(result).toMatchObject({
      content: 'Hi',
      toolCalls: [{ id: 'call_ok_1', name: 'test.echo', arguments: '{"ok":true}' }],
      finishReason: 'tool_calls'
    });
    expect(result.reasoning).toBeUndefined();
    expect(result.reasoningSummary).toBeUndefined();
  });
});
