import { describe, expect, it } from 'vitest';
import type { NativeModelRequest, NativeModelResult } from '@keeco/agent-protocol';
import {
  ProviderHttpError,
  translateProtocolResult
} from '@keeco/model-adapters';

function jsonResult(body: unknown): NativeModelResult {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: new Response(JSON.stringify(body)).body!
  };
}

function sseFrame(event: string | undefined, payload: unknown): string {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  return event ? `event: ${event}\n${data}` : data;
}

function sseResult(chunks: readonly string[]): NativeModelResult {
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: new Response(chunks.join('')).body!
  };
}

function requestFor(protocol: string, stream: boolean): NativeModelRequest {
  return {
    protocol,
    method: 'POST',
    path: '/v1/test',
    body: { model: 'test-model', stream }
  };
}

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

function parseSseData(raw: string): Array<Record<string, unknown>> {
  return raw
    .split('\n\n')
    .map((block) =>
      block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n')
    )
    .filter((data) => data.length > 0 && data !== '[DONE]')
    .map((data) => JSON.parse(data) as Record<string, unknown>);
}

describe('translateProtocolResult tool, usage, and refusal guards', () => {
  it('preserves zero-argument Anthropic SSE tool_use when translating to openai.responses and openai.chat', async () => {
    const frames = [
      sseFrame('message_start', {
        type: 'message_start',
        message: { usage: { input_tokens: 12, output_tokens: 1 } }
      }),
      sseFrame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_zero', name: 'get_time', input: {} }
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
        usage: { output_tokens: 5 }
      }),
      sseFrame('message_stop', { type: 'message_stop' })
    ];

    const responsesTranslated = await translateProtocolResult(
      sseResult(frames),
      'anthropic.messages',
      requestFor('openai.responses', true),
      'claude-sonnet-4-20250514'
    );
    const responsesEvents = parseSseData(await readText(responsesTranslated.body));
    const completed = responsesEvents.find((event) => event['type'] === 'response.completed');
    expect(completed).toBeDefined();
    const response = completed?.['response'] as {
      output?: Array<{ type: string; call_id?: string; name?: string; arguments?: string }>;
    };
    expect(response.output).toEqual([
      {
        id: 'toolu_zero',
        type: 'function_call',
        call_id: 'toolu_zero',
        name: 'get_time',
        arguments: '{}',
        status: 'completed'
      }
    ]);

    const chatTranslated = await translateProtocolResult(
      sseResult(frames),
      'anthropic.messages',
      requestFor('openai.chat', true),
      'claude-sonnet-4-20250514'
    );
    const chatEvents = parseSseData(await readText(chatTranslated.body));
    const argFragments = chatEvents.flatMap((event) => {
      const choices =
        (event['choices'] as Array<{
          delta?: { tool_calls?: Array<{ function?: { arguments?: string } }> };
        }>) ?? [];
      return (choices[0]?.delta?.tool_calls ?? []).map((call) => call.function?.arguments ?? '');
    });
    expect(argFragments.join('')).toBe('{}');
  });

  it('normalizes Gemini functionCall with omitted args and Anthropic tool_use with omitted input', async () => {
    const geminiJsonTranslated = await translateProtocolResult(
      jsonResult({
        candidates: [
          {
            content: { role: 'model', parts: [{ functionCall: { name: 'get_status' } }] },
            finishReason: 'STOP'
          }
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 }
      }),
      'gemini.generate_content',
      requestFor('anthropic.messages', false),
      'gemini-2.5-pro'
    );
    const anthropicBody = JSON.parse(await readText(geminiJsonTranslated.body)) as {
      content: Array<{ type: string; name?: string; input?: unknown }>;
    };
    expect(anthropicBody.content).toHaveLength(1);
    expect(anthropicBody.content[0]).toMatchObject({
      type: 'tool_use',
      name: 'get_status',
      input: {}
    });

    const geminiSseTranslated = await translateProtocolResult(
      sseResult([
        sseFrame(undefined, {
          candidates: [
            {
              content: { role: 'model', parts: [{ functionCall: { name: 'get_status' } }] },
              finishReason: 'STOP'
            }
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 }
        })
      ]),
      'gemini.generate_content',
      requestFor('openai.responses', true),
      'gemini-2.5-pro'
    );
    const geminiSseEvents = parseSseData(await readText(geminiSseTranslated.body));
    const completed = geminiSseEvents.find((event) => event['type'] === 'response.completed');
    const output = (
      completed?.['response'] as { output?: Array<{ name?: string; arguments?: string }> }
    )?.output;
    expect(output).toHaveLength(1);
    expect(output?.[0]).toMatchObject({ name: 'get_status', arguments: '{}' });

    const anthropicJsonTranslated = await translateProtocolResult(
      jsonResult({
        id: 'msg_omitted_input',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_no_input', name: 'get_status' }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 8, output_tokens: 3 }
      }),
      'anthropic.messages',
      requestFor('gemini.generate_content', false),
      'claude-sonnet-4-20250514'
    );
    const geminiBody = JSON.parse(await readText(anthropicJsonTranslated.body)) as {
      candidates: Array<{
        content: { parts: Array<{ functionCall?: { name: string; args: unknown } }> };
      }>;
    };
    expect(geminiBody.candidates[0]?.content.parts[0]?.functionCall).toEqual({
      name: 'get_status',
      args: {}
    });
  });

  it('preserves Anthropic cache token buckets in JSON translation and prevents streaming usage regression', async () => {
    const jsonTranslated = await translateProtocolResult(
      jsonResult({
        id: 'msg_cache',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'cached ok' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 20,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 30,
          output_tokens: 15
        }
      }),
      'anthropic.messages',
      requestFor('openai.chat', false),
      'claude-sonnet-4-20250514'
    );
    const chatBody = JSON.parse(await readText(jsonTranslated.body)) as {
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    expect(chatBody.usage).toEqual({
      prompt_tokens: 150,
      completion_tokens: 15,
      total_tokens: 165
    });

    const sseTranslated = await translateProtocolResult(
      sseResult([
        sseFrame('message_start', {
          type: 'message_start',
          message: {
            usage: {
              input_tokens: 25,
              cache_read_input_tokens: 80,
              cache_creation_input_tokens: 15,
              output_tokens: 2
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
          delta: { type: 'text_delta', text: 'hi' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 9
          }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ]),
      'anthropic.messages',
      requestFor('openai.chat', true),
      'claude-sonnet-4-20250514'
    );
    const sseEvents = parseSseData(await readText(sseTranslated.body));
    const finalWithUsage = sseEvents.find((event) => Boolean(event['usage']));
    expect(finalWithUsage?.['usage']).toEqual({
      prompt_tokens: 120,
      completion_tokens: 9,
      total_tokens: 129
    });
  });

  it('rejects Anthropic stop_reason refusal with provider_refused in both JSON and SSE translation', async () => {
    await expect(
      translateProtocolResult(
        jsonResult({
          id: 'msg_refused',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'I cannot help with that.' }],
          stop_reason: 'refusal',
          usage: { input_tokens: 10, output_tokens: 6 }
        }),
        'anthropic.messages',
        requestFor('openai.chat', false),
        'claude-sonnet-4-20250514'
      )
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ProviderHttpError &&
        error.code === 'provider_refused' &&
        error.status === 502
    );

    const sseTranslated = await translateProtocolResult(
      sseResult([
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 10, output_tokens: 1 } }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Cannot comply.' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'refusal' },
          usage: { output_tokens: 4 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ]),
      'anthropic.messages',
      requestFor('openai.responses', true),
      'claude-sonnet-4-20250514'
    );
    await expect(readText(sseTranslated.body)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ProviderHttpError &&
        error.code === 'provider_refused' &&
        error.status === 502
    );
  });

  it('preserves normal Anthropic chunked tool_use streaming and Gemini functionCall with arguments', async () => {
    const sseTranslated = await translateProtocolResult(
      sseResult([
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 14, output_tokens: 1 } }
        }),
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_args', name: 'lookup_weather', input: {} }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"city":' }
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '"Tokyo"}' }
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 11 }
        }),
        sseFrame('message_stop', { type: 'message_stop' })
      ]),
      'anthropic.messages',
      requestFor('openai.responses', true),
      'claude-sonnet-4-20250514'
    );
    const events = parseSseData(await readText(sseTranslated.body));
    const completed = events.find((event) => event['type'] === 'response.completed');
    const output = (
      completed?.['response'] as { output?: Array<{ name?: string; arguments?: string }> }
    )?.output;
    expect(output).toEqual([
      {
        id: 'toolu_args',
        type: 'function_call',
        call_id: 'toolu_args',
        name: 'lookup_weather',
        arguments: '{"city":"Tokyo"}',
        status: 'completed'
      }
    ]);

    const geminiTranslated = await translateProtocolResult(
      jsonResult({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'lookup_weather', args: { city: 'Tokyo' } } }]
            },
            finishReason: 'STOP'
          }
        ],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 6 }
      }),
      'gemini.generate_content',
      requestFor('openai.chat', false),
      'gemini-2.5-pro'
    );
    const chatBody = JSON.parse(await readText(geminiTranslated.body)) as {
      choices: Array<{
        message: { tool_calls?: Array<{ function: { name: string; arguments: string } }> };
      }>;
    };
    expect(chatBody.choices[0]?.message.tool_calls?.[0]?.function).toEqual({
      name: 'lookup_weather',
      arguments: '{"city":"Tokyo"}'
    });
  });
});
