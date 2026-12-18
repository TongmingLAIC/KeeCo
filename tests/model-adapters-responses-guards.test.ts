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
  it('extracts reasoningSummary and reasoning from non-streaming reasoning output items', async () => {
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
      reasoning: 'Private chain',
      reasoningSummary: 'Plan step',
      toolCalls: [],
      finishReason: 'stop'
    });
  });

  it('streams reasoning deltas and preserves streamed text when response.completed carries empty output', async () => {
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
      { reasoning: 'internal trace' },
      { text: 'Final' }
    ]);
    expect(result).toMatchObject({
      content: 'Final',
      reasoning: 'internal trace',
      reasoningSummary: 'Check facts',
      toolCalls: [],
      finishReason: 'stop'
    });
  });

  it('retains streamed tool calls and tool_calls finishReason when response.completed omits output', async () => {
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
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'run' }],
      tools: [{ id: 'test.echo' }],
      stream: true
    });
    expect(result).toMatchObject({
      content: null,
      toolCalls: [{ id: 'call_1', name: 'test.echo', arguments: '{"x":1}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 }
    });
  });

  it('mints an id for streamed tool calls lacking wire call_id on minimal response.completed', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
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
          event: 'response.completed',
          data: { type: 'response.completed', response: { status: 'completed' } }
        }
      ])
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl,
      model: 'gpt-5',
      apiKey: 'test-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'run' }],
      tools: [{ id: 'test.echo' }],
      stream: true
    });
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.id).toMatch(/^call_/);
    expect(result.toolCalls[0]!.name).toBe('test.echo');
    expect(result.toolCalls[0]!.arguments).toBe('{"y":2}');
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
