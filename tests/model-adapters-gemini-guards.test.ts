import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelStreamDelta } from '@keeco/agent-protocol';
import { GeminiGenerateContentModelAdapter } from '@keeco/model-adapters';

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

function respondSse(response: ServerResponse, frames: readonly unknown[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  for (const frame of frames) {
    response.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  response.end();
}

describe('GeminiGenerateContentModelAdapter thought separation and tool call id guards', () => {
  it('separates thought parts into reasoning without leaking them into non-streaming content', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondJson(res, {
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ text: 'internal reasoning step', thought: true }, { text: 'Final answer.' }]
            }
          }
        ],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          thoughtsTokenCount: 4,
          totalTokenCount: 19
        }
      })
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl,
      model: 'gemini-2.5-flash',
      apiKey: 'goog-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'question' }],
      tools: []
    });
    expect(result).toMatchObject({
      content: 'Final answer.',
      reasoning: 'internal reasoning step',
      contentParts: [{ type: 'text', text: 'Final answer.' }],
      toolCalls: [],
      finishReason: 'stop'
    });
  });

  it('streams thought chunks through reasoning deltas instead of visible text deltas', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        {
          candidates: [{ content: { role: 'model', parts: [{ text: 'step 1', thought: true }] } }]
        },
        {
          candidates: [{ content: { role: 'model', parts: [{ text: 'step 2', thought: true }] } }]
        },
        { candidates: [{ content: { role: 'model', parts: [{ text: 'Hello ' }] } }] },
        {
          candidates: [
            { finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'world' }] } }
          ]
        }
      ])
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl,
      model: 'gemini-2.5-flash',
      apiKey: 'goog-key'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'question' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(deltas).toEqual([
      { reasoning: 'step 1' },
      { reasoning: 'step 2' },
      { text: 'Hello ' },
      { text: 'world' }
    ]);
    expect(result).toMatchObject({
      content: 'Hello world',
      reasoning: 'step 1step 2',
      toolCalls: [],
      finishReason: 'stop'
    });
  });

  it('mints fresh tool call ids when Gemini reuses a wire id already present in the transcript', async () => {
    let requests = 0;
    const { baseUrl } = await startLocalServer((_req, res) => {
      requests += 1;
      if (requests === 1) {
        respondJson(res, {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [{ functionCall: { id: 'tc_1', name: 'test.echo', args: { a: 2 } } }]
              }
            }
          ]
        });
        return;
      }
      respondSse(res, [
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { id: 'tc_1', name: 'test.echo', args: { a: 2 } } }]
              }
            }
          ]
        },
        {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [{ functionCall: { id: 'tc_1', name: 'test.echo', args: { a: 2 } } }]
              }
            }
          ]
        }
      ]);
    });
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl,
      model: 'gemini-2.5-flash',
      apiKey: 'goog-key'
    });
    const transcript = [
      { role: 'user' as const, content: 'run tool' },
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'test.echo', arguments: '{"a":1}' }]
      },
      {
        role: 'tool' as const,
        toolCallId: 'tc_1',
        toolName: 'test.echo',
        content: '{"ok":true}'
      }
    ];

    const jsonResult = await adapter.generate({
      transcript,
      tools: [{ id: 'test.echo' }]
    });
    expect(jsonResult.toolCalls).toHaveLength(1);
    expect(jsonResult.toolCalls[0]!.id).not.toBe('tc_1');
    expect(jsonResult.toolCalls[0]!.id.length).toBeGreaterThan(0);

    const sseResult = await adapter.generate({
      transcript,
      tools: [{ id: 'test.echo' }],
      stream: true
    });
    expect(sseResult.toolCalls).toHaveLength(1);
    expect(sseResult.toolCalls[0]!.id).not.toBe('tc_1');
    expect(sseResult.toolCalls[0]!.id.length).toBeGreaterThan(0);
  });

  it.each([false, true])(
    'withholds unfinished calls from execution (stream %s)',
    async (stream) => {
      const call = { name: 'test.echo', args: { a: 1 } };
      const frames = [
        { functionCall: call },
        { functionCall: { ...call, willContinue: true }, finishReason: 'STOP' },
        { functionCall: call, finishReason: 'MAX_TOKENS' }
      ];
      const { baseUrl } = await startLocalServer((_req, res) => {
        const { functionCall, finishReason } = frames.shift()!;
        const body = {
          candidates: [
            { content: { parts: [{ text: 'partial' }, { functionCall }] }, finishReason }
          ]
        };
        if (stream) respondSse(res, [body]);
        else respondJson(res, body);
      });
      const adapter = new GeminiGenerateContentModelAdapter({
        baseUrl,
        model: 'gemini-test',
        apiKey: 'key'
      });
      const deltas: ModelStreamDelta[] = [];
      const generate = () =>
        adapter.generate({
          transcript: [{ role: 'user', content: 'echo' }],
          tools: [{ id: 'test.echo' }],
          stream,
          acceptTruncatedOutput: true,
          streamToolDeclarations: true,
          onDelta: (delta) => deltas.push(delta)
        });
      await expect(generate()).rejects.toMatchObject({ code: 'provider_stream_interrupted' });
      await expect(generate()).rejects.toMatchObject({ code: 'provider_invalid_response' });
      await expect(generate()).resolves.toMatchObject({
        content: 'partial',
        termination: 'max-tokens',
        toolCalls: []
      });
      expect(deltas.some((delta) => delta.toolCallComplete)).toBe(false);
    }
  );

  it('omits empty text parts when a streamed Gemini response emits only thought and media', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondSse(res, [
        {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'planning image', thought: true }] } }
          ]
        },
        {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }]
              }
            }
          ]
        }
      ])
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl,
      model: 'gemini-2.5-flash',
      apiKey: 'goog-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'draw' }],
      tools: [],
      stream: true
    });
    expect(result).toMatchObject({
      content: null,
      reasoning: 'planning image',
      contentParts: [
        {
          type: 'image',
          source: { kind: 'inline', data: 'AQID', mediaType: 'image/png' }
        }
      ],
      finishReason: 'stop'
    });
  });

  it('preserves plain visible text and fresh wire tool call ids unchanged', async () => {
    const { baseUrl } = await startLocalServer((_req, res) =>
      respondJson(res, {
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: 'Plain answer' },
                { functionCall: { id: 'fresh_call_99', name: 'test.echo', args: { ok: true } } }
              ]
            }
          }
        ]
      })
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl,
      model: 'gemini-2.5-flash',
      apiKey: 'goog-key'
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [{ id: 'test.echo' }]
    });
    expect(result).toMatchObject({
      content: 'Plain answer',
      toolCalls: [{ id: 'fresh_call_99', name: 'test.echo', arguments: '{"ok":true}' }],
      finishReason: 'tool_calls'
    });
    expect(result.reasoning).toBeUndefined();
  });
});
