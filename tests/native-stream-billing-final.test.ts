import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { executeNativeModel, type NativeReceipt } from '@keeco/model-adapters';
import { usageFromUnknown } from '../packages/model-adapters/src/providers/parse.js';

async function replay(start: object, delta: object) {
  const wire = [
    { type: 'message_start', message: { usage: start } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: delta },
    { type: 'message_stop' }
  ]
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .join('');
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(wire);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const receipts: NativeReceipt[] = [];
  try {
    const result = await executeNativeModel({
      binding: {
        protocol: 'anthropic.messages',
        model: 'synthetic',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        apiKey: 'synthetic'
      },
      request: {
        protocol: 'anthropic.messages',
        body: {
          model: 'synthetic',
          stream: true,
          messages: [{ role: 'user', content: 'synthetic' }]
        }
      },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        receipts.push(r);
      }
    });
    expect(await new Response(result.body).text()).toBe(wire);
    expect(receipts).toHaveLength(1);
    return receipts[0]!.usage;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('final Anthropic streaming billing', () => {
  it('preserves standard disjoint input/cache counts on output-only deltas', async () => {
    expect(
      await replay(
        {
          input_tokens: 100,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 20,
          output_tokens: 0
        },
        { output_tokens: 7 }
      )
    ).toMatchObject({
      promptTokens: 150,
      completionTokens: 7,
      totalTokens: 157,
      cacheReadTokens: 30,
      cacheWriteTokens: 20
    });
  });
  it('replaces provisional zero input with final supplier counts', async () => {
    expect(
      await replay(
        { input_tokens: 0, output_tokens: 0 },
        { input_tokens: 207, output_tokens: 61, total_tokens: 268 }
      )
    ).toMatchObject({ promptTokens: 207, completionTokens: 61, totalTokens: 268 });
  });
  it('replaces final input and cache buckets, retaining explicit zero corrections', async () => {
    expect(
      await replay(
        { input_tokens: 93, cache_read_input_tokens: 10, output_tokens: 0 },
        { input_tokens: 192, cache_read_input_tokens: 256, output_tokens: 40 }
      )
    ).toMatchObject({
      promptTokens: 448,
      completionTokens: 40,
      totalTokens: 488,
      cacheReadTokens: 256
    });
    expect(
      await replay(
        { input_tokens: 93, cache_read_input_tokens: 10, output_tokens: 0 },
        { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }
      )
    ).toMatchObject({ promptTokens: 0, totalTokens: 1, cacheReadTokens: 0 });
  });
  it('preserves message_start input and cache counts when message_delta emits null fields', async () => {
    expect(
      await replay(
        {
          input_tokens: 100,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 20,
          output_tokens: 0
        },
        {
          input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
          output_tokens: 25
        }
      )
    ).toMatchObject({
      promptTokens: 150,
      completionTokens: 25,
      totalTokens: 175,
      cacheReadTokens: 30,
      cacheWriteTokens: 20
    });
  });
  it('uses declared OpenAI billing semantics without double-counting wrapped cache tokens', async () => {
    expect(
      await replay(
        { input_tokens: 97, output_tokens: 0 },
        {
          input_tokens: 421,
          cache_read_input_tokens: 256,
          output_tokens: 46,
          billing_usage: {
            source: 'oai_chat',
            semantic: 'openai',
            openai_usage: {
              prompt_tokens: 421,
              completion_tokens: 46,
              total_tokens: 467,
              prompt_tokens_details: { cached_tokens: 256 }
            }
          }
        }
      )
    ).toMatchObject({
      promptTokens: 421,
      completionTokens: 46,
      totalTokens: 467,
      cacheReadTokens: 256,
      implicitCacheHitTokens: 256,
      explicitCacheReadTokens: 0
    });
  });
  it('does not reinterpret unknown billing envelopes or accept malformed known ones', () => {
    expect(
      usageFromUnknown(
        {
          input_tokens: 10,
          output_tokens: 2,
          billing_usage: { source: 'other', semantic: 'openai' }
        },
        'anthropic'
      )
    ).toMatchObject({ promptTokens: 10, totalTokens: 12 });
    expect(
      usageFromUnknown(
        {
          input_tokens: 10,
          output_tokens: 2,
          billing_usage: {
            source: 'oai_chat',
            semantic: 'openai',
            openai_usage: { prompt_tokens: -2 }
          }
        },
        'anthropic'
      )
    ).toBeUndefined();
  });
});
