import type { ModelParameterProfile } from '@keeco/agent-runtime';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunOrchestrator, GovernedLlmAdapter, HarnessBootstrap } from '@keeco/execution-plane';
import { createUserMessage } from '@keeco/harness/runtime/types';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor
} from './fixtures/dsh-run-path/helpers.js';
import {
  AgentRunService,
  AnthropicMessagesModelAdapter,
  createProviderModelClient,
  GeminiGenerateContentModelAdapter,
  InMemoryRunStore,
  LocalTrustedTarget,
  OpenAIChatModelAdapter,
  OpenAIResponsesModelAdapter,
  ProviderHttpError,
  builtinTestCapabilities,
  type DriverTranscriptEntry,
  type ModelClient,
  type ModelStreamDelta
} from '@keeco/agent-runtime';
import { modelProtocolRoles } from '@keeco/contracts/model-protocol';
import {
  PROTOCOL_CATALOG,
  executeNativeModel,
  translateProtocolRequest,
  translateProtocolResult,
  type NativeReceipt,
  type ProviderModelOptions
} from '@keeco/model-adapters';
import {
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage
} from '@keeco/harness/runtime/types';

/**
 * HTTP provider adapter contract against local node:http mock servers.
 * Covers URL/auth, P02 transcript replay, public-safe errors, truncation,
 * redirects, size limits, SSE, cancel settlement, and protocol factory.
 */

/**
 * Narrows the round-20 submit union — these suites proceed on the run the
 * ledger accepted, so a refusal fails the test with its reason instead of a
 * TypeError on a missing property.
 */
const runOf = (submitted: Awaited<ReturnType<AgentRunService['submit']>>) => {
  if (submitted.outcome === 'refused')
    throw new Error(`submission refused: ${submitted.reason} (${submitted.message})`);
  return submitted.run;
};

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown> | null;
}

const servers: Server[] = [];

function respondJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function mockServer(
  handler: (request: CapturedRequest, response: ServerResponse) => void,
  modelMetadata: unknown = { max_tokens: 200_000 }
): Promise<{ baseUrl: string; requests: CapturedRequest[]; modelRequests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const modelRequests: CapturedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const captured: CapturedRequest = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: { ...request.headers },
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null
      };
      if (captured.method === 'GET' && captured.url.startsWith('/v1/models/')) {
        modelRequests.push(captured);
        respondJson(response, modelMetadata);
        return;
      }
      requests.push(captured);
      handler(captured, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, modelRequests };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
});

const OPENAI_BODY = {
  choices: [
    {
      finish_reason: 'tool_calls',
      message: {
        content: 'hi there',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'test.echo', arguments: '{"text":"x"}' }
          }
        ]
      }
    }
  ],
  usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 }
};

it.each(['openai.chat', 'anthropic.messages'])(
  'retries a %s provider-declared output range once and rechecks authorization',
  async (protocol) => {
    const mock = await mockServer((request, response) => {
      if (Number(request.body?.max_tokens) > 131072)
        respondJson(
          response,
          { error: { code: '1210', message: 'max_tokens参数非法：限制数值范围[1,131072]' } },
          400
        );
      else respondJson(response, protocol === 'anthropic.messages' ? ANTHROPIC_BODY : OPENAI_BODY);
    });
    const Adapter =
      protocol === 'anthropic.messages' ? AnthropicMessagesModelAdapter : OpenAIChatModelAdapter;
    const adapter = new Adapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'key',
      requestedOutputTokens: 256000
    });
    let authorized = 0,
      accounted = 0;
    await adapter.generate({
      transcript: [{ role: 'user', content: 'hello' }],
      tools: [],
      beforeDispatch: async () => {
        authorized++;
      },
      beforeInferenceDispatch: async () => {
        accounted++;
      }
    });
    expect(mock.requests.map((request) => request.body?.max_tokens)).toEqual([256000, 131072]);
    expect(authorized).toBe(4);
    expect(accounted).toBe(2);
  }
);

it.each([
  ['1210', 'max_tokens参数非法：限制数值范围[1,0]'],
  ['1210', 'max_tokens参数非法：限制数值范围[1,256000]'],
  ['1210', 'invalid parameter; private-token'],
  ['other', 'max_tokens参数非法：限制数值范围[1,131072]']
])('does not retry an unverified output range %s / %s', async (code, message) => {
  const mock = await mockServer((_request, response) =>
    respondJson(response, { error: { code, message } }, 400)
  );
  const adapter = new OpenAIChatModelAdapter({
    baseUrl: mock.baseUrl,
    model: 'm',
    apiKey: 'key',
    requestedOutputTokens: 256000
  });
  const pending = adapter.generate({ transcript: [{ role: 'user', content: 'hello' }], tools: [] });
  await expect(pending).rejects.toBeInstanceOf(ProviderHttpError);
  await expect(pending).rejects.not.toThrow('private-token');
  expect(mock.requests).toHaveLength(1);
});

it.each([
  [
    'nested',
    'Range of max_tokens should be [1, 131072]',
    'invalid_parameter_error',
    [256000, 131072]
  ],
  [
    'direct',
    'Range of max_tokens should be [1, 131072]',
    'invalid_parameter_error',
    [256000, 131072]
  ],
  [
    'nested',
    'Range of max_tokens should be [1, 131072] extra text',
    'invalid_parameter_error',
    [256000]
  ],
  ['direct', 'Range of max_tokens should be [1, 131072]', 'different_error', [256000]]
] as const)(
  'validates the %s provider range before replaying %s / %s',
  async (format, message, code, expected) => {
    const mock = await mockServer((req, res) => {
      if (req.body?.max_tokens === 131072) return respondJson(res, OPENAI_BODY);
      const payload = {
        error: { code, type: 'invalid_request_error', param: null, message },
        id: 'test-id'
      };
      respondJson(
        res,
        format === 'direct'
          ? payload
          : {
              status: 400,
              error: null,
              message: '[invalid_params]: data: ' + JSON.stringify(payload) + '\n\n'
            },
        400
      );
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'key',
      requestedOutputTokens: 256000
    });
    const result = adapter.generate({
      transcript: [{ role: 'user', content: 'hello' }],
      tools: []
    });
    if (expected.length === 2) await expect(result).resolves.toBeDefined();
    else await expect(result).rejects.toMatchObject({ code: 'provider_http_error' });
    expect(mock.requests.map((request) => request.body?.max_tokens)).toEqual(expected);
  }
);

it('implements exactly the protocols and roles the shared protocol table publishes', () => {
  expect(Object.fromEntries(PROTOCOL_CATALOG.map(({ id, role }) => [id, role]))).toEqual(
    modelProtocolRoles
  );
});

it('stops after one output-limit retry even when the provider rejects it again', async () => {
  let attempts = 0;
  const mock = await mockServer((_request, response) =>
    respondJson(
      response,
      {
        error: {
          code: '1210',
          message: `max_tokens参数非法：限制数值范围[1,${++attempts === 1 ? 131072 : 64000}]`
        }
      },
      400
    )
  );
  const adapter = new OpenAIChatModelAdapter({
    baseUrl: mock.baseUrl,
    model: 'm',
    apiKey: 'key',
    requestedOutputTokens: 256000
  });
  await expect(
    adapter.generate({ transcript: [{ role: 'user', content: 'hello' }], tools: [] })
  ).rejects.toMatchObject({ code: 'provider_output_limit_exceeded' });
  expect(mock.requests).toHaveLength(2);
});

it('does not transmit an output-limit retry after authorization has been revoked', async () => {
  let allowed = true;
  const mock = await mockServer((_request, response) => {
    allowed = false;
    respondJson(
      response,
      {
        error: { code: '1210', message: 'max_tokens参数非法：限制数值范围[1,131072]' }
      },
      400
    );
  });
  const adapter = new OpenAIChatModelAdapter({
    baseUrl: mock.baseUrl,
    model: 'm',
    apiKey: 'key',
    requestedOutputTokens: 256000
  });
  await expect(
    adapter.generate({
      transcript: [{ role: 'user', content: 'hello' }],
      tools: [],
      beforeDispatch: async () => {
        if (!allowed) throw Error('authorization_revoked');
      }
    })
  ).rejects.toThrow('authorization_revoked');
  expect(mock.requests).toHaveLength(1);
});

const ANTHROPIC_BODY = {
  stop_reason: 'tool_use',
  content: [
    { type: 'text', text: 'answer text' },
    { type: 'tool_use', id: 'tu_1', name: 'test.echo', input: { text: 'x' } }
  ],
  usage: { input_tokens: 8, output_tokens: 3 }
};

it('preserves a streamed truncated response and usage for host continuation with no opaque retry', async () => {
  const mock = await mockServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of [
      { choices: [{ delta: { content: 'streamed prefix' }, finish_reason: null }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'partial',
                  type: 'function',
                  function: { name: 'write', arguments: '{' }
                }
              ]
            },
            finish_reason: null
          }
        ]
      },
      {
        choices: [{ delta: {}, finish_reason: 'length' }],
        usage: { prompt_tokens: 10, completion_tokens: 256000, total_tokens: 256010 }
      }
    ])
      response.write(`data: ${JSON.stringify(frame)}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  const adapter = createProviderModelClient({
    protocol: 'openai.chat',
    baseUrl: mock.baseUrl,
    model: 'm',
    apiKey: 'k'
  });
  const result = await adapter.generate({
    transcript: [{ role: 'user', content: 'long answer' }],
    tools: [],
    stream: true,
    acceptTruncatedOutput: true
  });
  expect(result).toMatchObject({
    content: 'streamed prefix',
    termination: 'max-tokens',
    usage: { completionTokens: 256000 }
  });
  expect(mock.requests).toHaveLength(1);
});

it.each([
  'openai.chat',
  'ark.chat',
  'openai.responses',
  'anthropic.messages',
  'gemini.generate_content'
])(
  'returns confirmed partial %s output to the durable harness without retrying the original request',
  async (protocol) => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        choices: [{ finish_reason: 'length', message: { content: 'partial answer' } }],
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial answer' }] }],
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        content: [{ type: 'text', text: 'partial answer' }],
        stop_reason: 'max_tokens',
        candidates: [
          { content: { parts: [{ text: 'partial answer' }] }, finishReason: 'MAX_TOKENS' }
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 256000,
          prompt_tokens: 10,
          completion_tokens: 256000,
          total_tokens: 256010
        },
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 256000,
          totalTokenCount: 256010
        }
      })
    );
    const adapter = createProviderModelClient({
      protocol,
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k',
      modelOutputCapacity: 256000
    });
    const request = {
      transcript: [{ role: 'user' as const, content: 'long answer' }],
      tools: [],
      acceptTruncatedOutput: true
    };
    await expect(adapter.generate(request)).resolves.toMatchObject({
      content: 'partial answer',
      termination: 'max-tokens',
      usage: { completionTokens: 256000 }
    });
    expect(mock.requests).toHaveLength(1);
    await adapter.generate({
      ...request,
      transcript: [
        ...request.transcript,
        { role: 'assistant', content: 'partial answer' },
        { role: 'user', content: 'continue' }
      ]
    });
    expect(mock.requests).toHaveLength(2);
    const field =
      protocol === 'gemini.generate_content'
        ? 'generationConfig.maxOutputTokens'
        : protocol === 'openai.responses'
          ? 'max_output_tokens'
          : 'max_tokens';
    expect(mock.requests[1]?.body).toHaveProperty(field, 25_600);
  }
);

it('uses catalog-advertised Anthropic capacity without requiring a models endpoint', async () => {
  const mock = await mockServer((_request, response) => respondJson(response, ANTHROPIC_BODY), {});
  const adapter = createProviderModelClient({
    protocol: 'anthropic.messages',
    baseUrl: mock.baseUrl,
    model: 'catalog-model',
    apiKey: 'fixture-key',
    modelOutputCapacity: 16_000
  });
  await adapter.generate({ transcript: [{ role: 'user', content: 'hello' }], tools: [] });
  expect(mock.modelRequests).toHaveLength(0);
  expect(mock.requests[0]?.body?.['max_tokens']).toBe(16_000);
  await adapter.generate({
    transcript: [{ role: 'user', content: 'hello' }],
    tools: [],
    callBudget: {
      maxOutputTokens: 1000,
      maxInputTokens: 1000,
      inputAccounting: 'capacity-reservation'
    }
  });
  expect(mock.requests[1]?.body?.['max_tokens']).toBe(1000);
});

it('does not invent output capacity for invalid catalog metadata', async () => {
  const mock = await mockServer((_request, response) => respondJson(response, ANTHROPIC_BODY));
  const adapter = createProviderModelClient({
    protocol: 'anthropic.messages',
    baseUrl: mock.baseUrl,
    model: 'invalid-capacity',
    apiKey: 'fixture-key',
    modelOutputCapacity: 0
  });
  await expect(
    adapter.generate({ transcript: [{ role: 'user', content: 'hello' }], tools: [] })
  ).rejects.toThrow(/invalid model output capacity/i);
  expect(mock.requests).toHaveLength(0);
  expect(mock.modelRequests).toHaveLength(0);
});

const V1_TRANSCRIPT: DriverTranscriptEntry[] = [
  { role: 'user', content: 'use the tool' },
  { role: 'assistant', content: '', toolName: 'test.echo' },
  { role: 'tool', content: 'keeco', toolCallId: 'tc_1', toolName: 'test.echo' }
];

const V2_TRANSCRIPT: DriverTranscriptEntry[] = [
  { role: 'user', content: 'use the tools' },
  {
    role: 'assistant',
    content: '',
    toolCalls: [
      { id: 'tc_1', name: 'test.echo', arguments: '{"text":"verbatim"}' },
      { id: 'tc_2', name: 'test.fail', arguments: '{"reason":"nope"}' }
    ]
  },
  { role: 'tool', content: 'ok', toolCallId: 'tc_1', toolName: 'test.echo' },
  { role: 'tool', content: 'failed', toolCallId: 'tc_2', toolName: 'test.fail' }
];

function expectPublicFailure(
  error: unknown,
  code: string,
  secrets: string[]
): asserts error is ProviderHttpError {
  expect(error).toBeInstanceOf(ProviderHttpError);
  const failure = error as ProviderHttpError;
  expect(failure.code).toBe(code);
  for (const secret of secrets) expect(failure.message).not.toContain(secret);
}

describe('openai chat adapter', () => {
  it.each(['omit', 'replay', undefined] as const)(
    'uses the bound reasoning transport policy on the actual HTTP request (%s)',
    async (assistantReasoning) => {
      const mock = await mockServer((_request, response) => respondJson(response, OPENAI_BODY));
      const adapter = new OpenAIChatModelAdapter({
        baseUrl: mock.baseUrl,
        model: 'test-model',
        apiKey: 'fixture',
        ...(assistantReasoning
          ? {
              parameters: {
                protocol: 'openai.chat',
                profile: { revision: 'transport-v1', controls: [], assistantReasoning },
                selections: {}
              }
            }
          : {})
      });
      const transcript = [
        { role: 'assistant' as const, content: 'visible', reasoning: 'exact continuity' },
        { role: 'user' as const, content: 'continue' }
      ];
      const original = structuredClone(transcript);
      await adapter.generate({ transcript, tools: [] });
      const message = (mock.requests[0]!.body!.messages as Record<string, unknown>[])[0]!;
      if (assistantReasoning === 'omit') expect(message).not.toHaveProperty('reasoning_content');
      else expect(message.reasoning_content).toBe('exact continuity');
      expect(message.content).toBe('visible');
      expect(transcript).toEqual(original);
    }
  );

  it('posts to {base}/v1/chat/completions with Bearer auth and parses tool_calls', async () => {
    const mock = await mockServer((request, response) => respondJson(response, OPENAI_BODY));
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'test-model',
      apiKey: 'sk-test-key'
    });
    expect(adapter.id).toBe('openai-chat:test-model');
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hello' }],
      tools: []
    });
    expect(mock.requests).toHaveLength(1);
    const request = mock.requests[0]!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/v1/chat/completions');
    expect(request.headers['authorization']).toBe('Bearer sk-test-key');
    expect(request.body).toMatchObject({ model: 'test-model', stream: false });
    expect(request.body).toHaveProperty('max_tokens', 25_600);
    expect(request.body?.['messages']).toEqual([{ role: 'user', content: 'hello' }]);
    expect(result).toMatchObject({
      content: 'hi there',
      toolCalls: [{ id: 'call_1', name: 'test.echo', arguments: '{"text":"x"}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 11, completionTokens: 4, totalTokens: 15 }
    });
  });

  it('keeps an explicit version segment in the base URL verbatim', async () => {
    const mock = await mockServer((request, response) => respondJson(response, OPENAI_BODY));
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: `${mock.baseUrl}/v3`,
      model: 'm',
      apiKey: 'k',
      maxTokens: 1234
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'hi' }], tools: [] });
    expect(mock.requests[0]!.url).toBe('/v3/chat/completions');
    expect(mock.requests[0]!.body).toHaveProperty('max_tokens', 25_600);
  });

  it('rebuilds v1 assistant tool_calls with empty arguments from the flat transcript', async () => {
    const mock = await mockServer((request, response) => respondJson(response, OPENAI_BODY));
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({
      transcript: V1_TRANSCRIPT,
      tools: [{ id: 'test.echo', description: 'Echo text', inputSchema: { type: 'object' } }]
    });
    const body = mock.requests[0]!.body!;
    // Slice G: capability ids are dotted; the OpenAI-compatible wire enforces
    // ^[a-zA-Z0-9_-]+$, so names cross the boundary sanitized (test_echo).
    expect(body['messages']).toEqual([
      { role: 'user', content: 'use the tool' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'tc_1', type: 'function', function: { name: 'test_echo', arguments: '{}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'tc_1', content: 'keeco' }
    ]);
    expect(body['tools']).toEqual([
      {
        type: 'function',
        function: {
          name: 'test_echo',
          description: 'Echo text',
          parameters: { type: 'object' }
        }
      }
    ]);
  });

  it('replays v2 toolCalls arguments and multiple tools verbatim', async () => {
    const mock = await mockServer((request, response) => respondJson(response, OPENAI_BODY));
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({
      transcript: V2_TRANSCRIPT,
      tools: [{ id: 'test.echo' }, { id: 'test.fail' }]
    });
    const messages = mock.requests[0]!.body!['messages'] as unknown[];
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'tc_1',
          type: 'function',
          function: { name: 'test_echo', arguments: '{"text":"verbatim"}' }
        },
        {
          id: 'tc_2',
          type: 'function',
          function: { name: 'test_fail', arguments: '{"reason":"nope"}' }
        }
      ]
    });
  });

  it('recovers a rejected wire alias after discovery while refusing live tool name collisions', async () => {
    const server = await mockServer((_request, response) =>
      respondJson(response, {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'second',
                  type: 'function',
                  function: { name: 'catalog_read', arguments: '{}' }
                }
              ]
            }
          }
        ]
      })
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: server.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const tools = [{ id: 'catalog.read', description: 'read' }];
    const transcript = [
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ id: 'first', name: 'catalog_read', arguments: '{}' }]
      },
      { role: 'tool' as const, toolCallId: 'first', content: 'unavailable', isError: true as const }
    ];
    const result = await adapter.generate({ tools, transcript });
    expect(result.toolCalls?.[0]?.name).toBe('catalog.read');
    const resolved = [
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ id: 'resolved', name: 'catalog.read', arguments: '{}' }]
      },
      { role: 'tool' as const, toolCallId: 'resolved', content: 'completed' }
    ];
    // A subsequent turn can have both historical calls before loading any tools.
    for (const replay of [
      [...transcript, ...resolved],
      [...resolved, ...transcript]
    ]) {
      const response = await adapter.generate({ tools: [], transcript: replay });
      expect(response.toolCalls?.[0]?.name).toBe('catalog.read');
    }
    await expect(
      adapter.generate({
        tools: [...tools, { id: 'catalog_read', description: 'other' }],
        transcript
      })
    ).rejects.toThrow('collide');
    await expect(
      adapter.generate({
        tools,
        transcript: [transcript[0]!, { role: 'tool', toolCallId: 'first', content: 'completed' }]
      })
    ).rejects.toThrow('collide');
    await expect(
      adapter.generate({
        tools: [],
        transcript: [
          transcript[0]!,
          { role: 'tool', toolCallId: 'first', content: 'completed' },
          ...resolved
        ]
      })
    ).rejects.toThrow('collide');
    expect(server.requests).toHaveLength(3);
  });

  it('restores sanitized wire tool names to capability ids (JSON and SSE)', async () => {
    const jsonMock = await mockServer((_request, response) =>
      respondJson(response, {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_9',
                  type: 'function',
                  function: { name: 'test_echo', arguments: '{"text":"x"}' }
                }
              ]
            }
          }
        ]
      })
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: jsonMock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const tools = [{ id: 'test.echo', description: 'Echo text' }];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools
    });
    // The wire carried the sanitized name…
    const sentTools = jsonMock.requests[0]!.body!['tools'] as {
      function: { name: string };
    }[];
    expect(sentTools[0]!.function.name).toBe('test_echo');
    // …and the parsed turn carries the capability id again.
    expect(result.toolCalls).toEqual([
      { id: 'call_9', name: 'test.echo', arguments: '{"text":"x"}' }
    ]);

    const sseMock = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"test_echo","arguments":"{\\"text\\":\\"x\\"}"}}]}}]}\n\n' +
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' +
          'data: [DONE]\n\n'
      );
      response.end();
    });
    const sseAdapter = new OpenAIChatModelAdapter({
      baseUrl: sseMock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const sseResult = await sseAdapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools,
      stream: true
    });
    expect(sseResult.toolCalls).toEqual([
      { id: 'call_9', name: 'test.echo', arguments: '{"text":"x"}' }
    ]);
  });
});

describe('anthropic messages adapter', () => {
  it('settles Message Stop and its usage without waiting for the upstream connection to close', async () => {
    const mock = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        [
          'event: message_start\ndata: {"message":{"usage":{"input_tokens":5}}}',
          'event: content_block_start\ndata: {"index":0,"content_block":{"type":"text","text":"答复"}}',
          'event: content_block_stop\ndata: {"index":0}',
          'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
          'event: message_stop\ndata: {}',
          ''
        ].join('\n\n')
      );
    });
    const binding = {
      baseUrl: mock.baseUrl,
      apiKey: 'test',
      model: 'm',
      protocol: 'anthropic.messages',
      timeoutMs: 1_000,
      modelOutputCapacity: 8192
    };
    const receipts: NativeReceipt[] = [];
    const result = await new AnthropicMessagesModelAdapter({
      ...binding,
      dispatch: (request) =>
        executeNativeModel({
          binding,
          request,
          beforeDispatch: async () => {},
          onSettled: async (receipt) => {
            receipts.push(receipt);
          }
        })
    }).generate({ transcript: [{ role: 'user', content: '你好' }], tools: [], stream: true });

    const usage = { promptTokens: 5, completionTokens: 2, totalTokens: 7 };
    expect(result).toMatchObject({ content: '答复', finishReason: 'stop', usage });
    expect(receipts).toEqual([expect.objectContaining({ status: 'succeeded', usage })]);
  });

  it.each([false, true])(
    'reads displayable thinking independently of the answer (stream=%s)',
    async (stream) => {
      const mock = await mockServer((_request, res) => {
        if (!stream)
          return respondJson(res, {
            content: [
              { type: 'redacted_thinking', data: 'opaque' },
              { type: 'thinking', thinking: '核对条件。', signature: 'signature' },
              { type: 'text', text: '答复' }
            ],
            stop_reason: 'end_turn'
          });
        const frame = (type: string, fields: Record<string, unknown>) =>
          'data: ' + JSON.stringify({ type, ...fields }) + '\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          [
            frame('content_block_start', {
              index: 0,
              content_block: { type: 'redacted_thinking', data: 'opaque' }
            }),
            frame('content_block_delta', {
              index: 0,
              delta: { type: 'thinking_delta', thinking: '隐藏内容' }
            }),
            frame('content_block_start', {
              index: 1,
              content_block: { type: 'thinking', thinking: '核对' }
            }),
            frame('content_block_delta', {
              index: 1,
              delta: { type: 'thinking_delta', thinking: '条件。' }
            }),
            frame('content_block_delta', {
              index: 1,
              delta: { type: 'signature_delta', signature: 'signature' }
            }),
            frame('content_block_start', {
              index: 2,
              content_block: { type: 'text', text: '答复' }
            }),
            frame('message_delta', { delta: { stop_reason: 'end_turn' } }),
            frame('message_stop', {})
          ].join('')
        );
      });
      const deltas: ModelStreamDelta[] = [];
      const result = await new AnthropicMessagesModelAdapter({
        baseUrl: mock.baseUrl,
        apiKey: 'k',
        model: 'm'
      }).generate({
        transcript: [{ role: 'user', content: '检查条件' }],
        tools: [],
        stream,
        onDelta: (delta) => deltas.push(delta)
      });
      expect(result).toMatchObject({ content: '答复', reasoningSummary: '核对条件。' });
      expect(deltas).toEqual(
        stream
          ? [{ reasoningSummary: '核对' }, { reasoningSummary: '条件。' }, { text: '答复' }]
          : []
      );
      expect(JSON.stringify(result)).not.toMatch(/signature|隐藏内容|opaque/);
    }
  );

  it.each([
    [{ max_tokens: 8192 }, 8192],
    [{ max_tokens: 200_000 }, 25_600],
    [{ id: 'claude-test' }, 25_600]
  ])('bounds and caches the default using model metadata %j', async (metadata, limit) => {
    const mock = await mockServer(
      (_request, response) => respondJson(response, ANTHROPIC_BODY),
      metadata
    );
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'claude-test',
      apiKey: 'key'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'hello' }], tools: [] });
    await adapter.generate({ transcript: [{ role: 'user', content: 'again' }], tools: [] });
    expect(mock.modelRequests.map((request) => request.url)).toEqual(['/v1/models/claude-test']);
    expect(mock.requests.map((request) => request.body?.max_tokens)).toEqual([limit, limit]);
  });

  it('posts to {base}/v1/messages with x-api-key and version headers', async () => {
    const mock = await mockServer((request, response) => respondJson(response, ANTHROPIC_BODY));
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'claude-test',
      apiKey: 'ant-key'
    });
    expect(adapter.id).toBe('anthropic-messages:claude-test');
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hello' }],
      tools: []
    });
    const request = mock.requests[0]!;
    expect(request.url).toBe('/v1/messages');
    expect(request.headers['x-api-key']).toBe('ant-key');
    expect(request.headers['anthropic-version']).toBe('2023-06-01');
    expect(request.headers['authorization']).toBeUndefined();
    expect(request.body).toMatchObject({ model: 'claude-test', max_tokens: 25_600 });
    expect(result).toMatchObject({
      content: 'answer text',
      toolCalls: [{ id: 'tu_1', name: 'test.echo', arguments: '{"text":"x"}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 }
    });
  });

  it('maps the v1 transcript to tool_use / tool_result blocks and tools to input_schema', async () => {
    const mock = await mockServer((request, response) => respondJson(response, ANTHROPIC_BODY));
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const transcript: DriverTranscriptEntry[] = [
      { role: 'user', content: 'use the tool' },
      { role: 'assistant', content: 'thinking', toolName: 'test.echo' },
      { role: 'tool', content: 'keeco', toolCallId: 'tc_1', toolName: 'test.echo' }
    ];
    await adapter.generate({
      transcript,
      tools: [{ id: 'test.echo', description: 'Echo text' }]
    });
    const body = mock.requests[0]!.body!;
    expect(body['messages']).toEqual([
      { role: 'user', content: 'use the tool' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'thinking' },
          { type: 'tool_use', id: 'tc_1', name: 'test.echo', input: {} }
        ]
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tc_1', content: 'keeco' }]
      }
    ]);
    expect(body['tools']).toEqual([
      {
        name: 'test.echo',
        description: 'Echo text',
        input_schema: { type: 'object', properties: {} }
      }
    ]);
  });

  it('replays v2 tool-use input objects from verbatim arguments', async () => {
    const mock = await mockServer((request, response) => respondJson(response, ANTHROPIC_BODY));
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({ transcript: V2_TRANSCRIPT, tools: [] });
    const messages = mock.requests[0]!.body!['messages'] as { content: unknown[] }[];
    expect(messages[1]!.content).toEqual([
      { type: 'tool_use', id: 'tc_1', name: 'test.echo', input: { text: 'verbatim' } },
      { type: 'tool_use', id: 'tc_2', name: 'test.fail', input: { reason: 'nope' } }
    ]);
  });
});

describe('openai responses adapter', () => {
  it.each(['response.refusal.delta', 'response.output_item.done'])(
    'does not promote provisional text after %s and a sparse completion',
    async (type) => {
      const mock = await mockServer((_request, res) =>
        respondSse(res, [
          eventFrame('response.output_text.delta', { delta: 'partial' }),
          eventFrame(
            type,
            type === 'response.refusal.delta'
              ? { delta: 'refused' }
              : { output_index: 1, item: { type: 'function_call' } }
          ),
          eventFrame('response.completed', { response: { status: 'completed' } })
        ])
      );
      const adapter = new OpenAIResponsesModelAdapter({
        baseUrl: mock.baseUrl,
        model: 'm',
        apiKey: 'k'
      });
      await expect(
        adapter.generate({ transcript: [{ role: 'user', content: 'hi' }], tools: [], stream: true })
      ).rejects.toMatchObject({ code: 'provider_empty_completion' });
    }
  );

  it.each(['json', 'stream', 'stream with sparse completion'])(
    'keeps only public summary parts once across Responses events (%s)',
    async (mode) => {
      const stream = mode !== 'json';
      const item = {
        type: 'reasoning',
        content: [{ type: 'reasoning_text', text: 'private' }],
        encrypted_content: 'opaque',
        summary: [
          { type: 'summary_text', text: '核对条件。' },
          { type: 'summary_text', text: '整理结果。' },
          { type: 'reasoning_text', text: 'private' }
        ]
      };
      const answer = { type: 'message', content: [{ type: 'output_text', text: '答复' }] };
      const response =
        mode === 'stream with sparse completion'
          ? { status: 'completed' }
          : { status: 'completed', output: [item, answer] };
      const mock = await mockServer((_request, res) => {
        if (!stream) return respondJson(res, response);
        const first = { output_index: 0, summary_index: 0 };
        respondSse(res, [
          eventFrame('response.reasoning_text.delta', { delta: 'private' }),
          eventFrame('response.reasoning_summary_text.delta', { ...first, delta: '核对' }),
          eventFrame('response.reasoning_summary_text.delta', { ...first, delta: '条件。' }),
          eventFrame('response.reasoning_summary_text.done', { ...first, text: '核对条件。' }),
          eventFrame('response.reasoning_summary_part.done', { ...first, part: item.summary[0] }),
          eventFrame('response.output_item.done', { output_index: 0, item }),
          eventFrame('response.output_text.delta', { delta: '答复' }),
          eventFrame('response.completed', { response })
        ]);
      });
      const deltas: ModelStreamDelta[] = [];
      const result = await new OpenAIResponsesModelAdapter({
        baseUrl: mock.baseUrl,
        model: 'm',
        apiKey: 'k'
      }).generate({
        transcript: [{ role: 'user', content: '核对' }],
        tools: [],
        stream,
        onDelta: (delta) => deltas.push(delta)
      });
      expect(result).toMatchObject({
        content: '答复',
        reasoningSummary: '核对条件。\n\n整理结果。'
      });
      expect(JSON.stringify(result)).not.toMatch(/private|opaque/);
      expect(deltas).toEqual(
        stream
          ? [
              { reasoningSummary: '核对' },
              { reasoningSummary: '条件。' },
              { reasoningSummary: '\n\n整理结果。' },
              { text: '答复' }
            ]
          : []
      );
    }
  );

  it('posts to {base}/v1/responses and parses function_call output items', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        status: 'completed',
        output: [
          { type: 'message', content: [{ type: 'output_text', text: 'hi' }] },
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'test_echo',
            arguments: '{"text":"x"}'
          }
        ],
        usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 }
      })
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'gpt-test',
      apiKey: 'sk-resp'
    });
    const result = await adapter.generate({
      transcript: V2_TRANSCRIPT,
      tools: [{ id: 'test.echo' }]
    });
    expect(mock.requests[0]!.url).toBe('/v1/responses');
    expect(mock.requests[0]!.headers['authorization']).toBe('Bearer sk-resp');
    expect(mock.requests[0]!.body?.['input']).toEqual([
      { type: 'message', role: 'user', content: 'use the tools' },
      {
        type: 'function_call',
        call_id: 'tc_1',
        name: 'test_echo',
        arguments: '{"text":"verbatim"}'
      },
      {
        type: 'function_call',
        call_id: 'tc_2',
        name: 'test_fail',
        arguments: '{"reason":"nope"}'
      },
      { type: 'function_call_output', call_id: 'tc_1', output: 'ok' },
      { type: 'function_call_output', call_id: 'tc_2', output: 'failed' }
    ]);
    expect(mock.requests[0]!.body?.['tools']).toMatchObject([{ name: 'test_echo' }]);
    expect(result).toMatchObject({
      content: 'hi',
      toolCalls: [{ id: 'call_1', name: 'test.echo', arguments: '{"text":"x"}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 }
    });
  });
  it('rejects wire name collisions with replayed calls before sending', async () => {
    const mock = await mockServer((_request, res) => respondJson(res, {}));
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await expect(
      adapter.generate({ transcript: V2_TRANSCRIPT, tools: [{ id: 'test_echo' }] })
    ).rejects.toThrow(/collide/);
    expect(mock.requests).toHaveLength(0);
  });
});

describe('gemini generateContent adapter', () => {
  it('posts to v1beta models:generateContent with x-goog-api-key', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [{ text: 'hi' }, { functionCall: { name: 'test.echo', args: { text: 'x' } } }]
            }
          }
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 }
      })
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'gemini-test',
      apiKey: 'goog-key'
    });
    const result = await adapter.generate({
      transcript: V2_TRANSCRIPT,
      tools: [{ id: 'test.echo' }]
    });
    const request = mock.requests[0]!;
    expect(request.url).toBe('/v1beta/models/gemini-test:generateContent');
    expect(request.headers['x-goog-api-key']).toBe('goog-key');
    expect(request.headers['authorization']).toBeUndefined();
    expect(result).toMatchObject({
      content: 'hi',
      toolCalls: [{ name: 'test.echo', arguments: '{"text":"x"}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 }
    });
    const contents = request.body!['contents'] as unknown[];
    expect(contents[1]).toMatchObject({
      role: 'model',
      parts: [
        { functionCall: { id: 'tc_1', name: 'test.echo', args: { text: 'verbatim' } } },
        { functionCall: { id: 'tc_2', name: 'test.fail', args: { reason: 'nope' } } }
      ]
    });
    expect(contents.slice(2)).toMatchObject([
      { parts: [{ functionResponse: { id: 'tc_1', name: 'test.echo' } }] },
      { parts: [{ functionResponse: { id: 'tc_2', name: 'test.fail' } }] }
    ]);
  });
});

describe('provider failure behavior', () => {
  const binding = {
    protocol: 'openai.chat',
    baseUrl: 'https://provider.invalid',
    model: 'm',
    apiKey: 'k'
  };

  it.each([
    [429, '12', 12_000],
    [503, 'Thu, 01 Jan 1970 00:00:05 GMT', 4_000],
    [529, '999999999999999999999999', Number.MAX_SAFE_INTEGER],
    [503, 'Thu, 01 Jan 1970 00:00:00 GMT', 0],
    [429, '-1', undefined],
    [429, '1e5', undefined],
    [503, '2026-12-20', undefined],
    [503, 'private-token', undefined],
    [401, '12', undefined]
  ] as const)('parses Retry-After on HTTP %i (%s)', async (status, header, delay) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const result = await executeNativeModel({
        binding,
        request: { protocol: 'openai.chat', body: {} },
        beforeDispatch: async () => {},
        onSettled: async () => {},
        fetchImpl: async () => new Response(null, { status, headers: { 'retry-after': header } })
      }).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(ProviderHttpError);
      expect((result as ProviderHttpError).retryAfterMs).toBe(delay);
      expect(JSON.stringify(result)).not.toContain('private-token');
    } finally {
      now.mockRestore();
    }
  });

  it('keeps reported usage on a refusal and does not advertise a retry', async () => {
    const onSettled = vi.fn(async () => {});
    const failure = executeNativeModel({
      binding,
      request: { protocol: 'openai.chat', body: {} },
      beforeDispatch: async () => {},
      onSettled,
      fetchImpl: async () =>
        Response.json(
          { usage: { prompt_tokens: 5, completion_tokens: 1 } },
          { status: 503, headers: { 'retry-after': '2' } }
        )
    });
    const usage = { promptTokens: 5, completionTokens: 1, totalTokens: 6 };
    await expect(failure).rejects.toMatchObject({
      status: 503,
      usage,
      retryable: false,
      retryAfterMs: undefined
    });
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'failed', usage })
    );
  });

  it('settles a pre-cancelled native request without admission or delivery', async () => {
    const beforeDispatch = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => new Response());
    const onSettled = vi.fn(async () => {});
    await expect(
      executeNativeModel({
        binding,
        request: { protocol: 'openai.chat', body: {}, signal: AbortSignal.abort() },
        beforeDispatch,
        onSettled,
        fetchImpl
      })
    ).rejects.toMatchObject({ code: 'provider_cancelled' });
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ dispatched: false, status: 'cancelled' })
    );
  });

  it.each([
    { code: 'context_length_exceeded', message: 'private prompt sk-private' },
    {
      code: 'InvalidParameter',
      message:
        'Input length 1056215 exceeds the maximum length 1048566. Request id: private-request'
    },
    {
      code: 'InvalidParameter',
      message:
        'Input exceeds the context limit (1048568 tokens). Please shorten the input. Request id: private-request'
    }
  ])('reports context overflow safely without retrying the same input', async (errorBody) => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, { error: errorBody }, 400)
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'sk-private'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_context_exceeded', [
          'private-request',
          'sk-private',
          'private prompt'
        ]);
        expect((error as Error).message).toContain('上下文容量');
      }
    );
    expect(mock.requests).toHaveLength(1);
  });
  it.each([
    [429, { code: 'insufficient_quota' }, 'provider_quota_exceeded'],
    [429, { type: 'insufficient_quota' }, 'provider_quota_exceeded'],
    [402, { code: 'billing_hard_limit_reached' }, 'provider_quota_exceeded'],
    [402, { code: 'monthly_quota_exceeded' }, 'provider_quota_exceeded'],
    [429, { code: 'rate_limit_exceeded' }, 'provider_http_error']
  ])(
    'classifies structured HTTP %i / %j without exposing upstream details',
    async (status, detail, expected) => {
      const mock = await mockServer((_request, response) => {
        response.setHeader('retry-after', '2');
        respondJson(
          response,
          { error: { ...detail, message: 'sk-private and private-prompt' } },
          status
        );
      });
      const adapter = new OpenAIChatModelAdapter({
        baseUrl: mock.baseUrl,
        model: 'm',
        apiKey: 'sk-private'
      });
      await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
        () => {
          throw new Error('expected failure');
        },
        (error: unknown) => {
          expectPublicFailure(error, expected, ['sk-private', 'private-prompt']);
          expect(error).toMatchObject({ status });
          expect(error.retryAfterMs).toBe(expected === 'provider_http_error' ? 2000 : undefined);
        }
      );
      expect(mock.requests).toHaveLength(1);
    }
  );

  it.each([
    ['provider_permission_denied', [1311, '1313', 1315]],
    ['provider_subscription_invalid', ['1309', 1314]],
    ['provider_quota_exceeded', [1308, '1310', 1316]],
    ['provider_http_error', ['1302', 1305, 9999]],
    ['provider_http_error', [1311, '1309', 1308], 'open.bigmodel.cn.example.org']
  ] as const)(
    'classifies Zhipu HTTP 429 as %s for %j',
    async (expected, codes, host: string = 'open.bigmodel.cn') => {
      const baseUrl = `https://${host}/api`;
      const options = { model: 'glm', apiKey: 'sk-private' };
      const protocol = 'openai.chat';
      const messages = [{ role: 'user' as const, content: 'x' }];
      const adapter = new AnthropicMessagesModelAdapter({
        ...options,
        baseUrl: baseUrl + '/anthropic',
        modelOutputCapacity: 8192
      });
      for (const code of codes) {
        const error = { code, message: 'private-prompt sk-private' };
        const remote = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(async () => Response.json({ error }, { status: 429 }));
        try {
          const requests = [
            adapter.generate({ transcript: messages, tools: [] }),
            executeNativeModel({
              binding: { ...options, protocol, baseUrl: baseUrl + '/coding/paas/v4' },
              request: { protocol, body: { messages } },
              beforeDispatch: async () => {},
              onSettled: async () => {}
            })
          ];
          const responses = await Promise.all(requests.map((r) => r.catch((e: unknown) => e)));
          for (const response of responses) {
            expectPublicFailure(response, expected, ['private-prompt', options.apiKey]);
            expect(response.status).toBe(429);
          }
          expect(remote.mock.calls.map(([url]) => String(url)).sort()).toEqual([
            baseUrl + '/anthropic/v1/messages',
            baseUrl + '/coding/paas/v4/chat/completions'
          ]);
        } finally {
          remote.mockRestore();
        }
      }
    }
  );

  it('reports an explicit invalid subscription without copying upstream account details or retrying', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(
        response,
        {
          error: {
            code: 'InvalidSubscription',
            message: 'account-PRIVATE: expired key sk-private',
            param: 'private-param'
          }
        },
        400
      )
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'sk-private'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_subscription_invalid', [
          'account-PRIVATE',
          'sk-private',
          'private-param'
        ]);
        expect((error as Error).message).toContain('订阅无效或已过期');
        expect((error as ProviderHttpError).status).toBe(400);
      }
    );
    expect(mock.requests).toHaveLength(1);
  });

  it.each([
    { error: { code: 'unknown', message: 'InvalidSubscription sk-private' } },
    { error: { code: 'InvalidSubscription sk-private' } },
    { error: { code: 'InvalidSubscription', message: 'x'.repeat(9000) } }
  ])('retains generic status for unknown or oversized errors', async (body) => {
    const mock = await mockServer((_request, response) => respondJson(response, body, 400));
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'sk-private'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected HTTP failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_http_error', ['sk-private', 'InvalidSubscription']);
        expect((error as ProviderHttpError).status).toBe(400);
      }
    );
  });

  it('reports HTTP errors without leaking the api key or upstream body', async () => {
    const apiKey = 'sk-super-secret-value';
    const mock = await mockServer((_request, response) =>
      respondJson(response, { error: `upstream exploded for ${apiKey}` }, 500)
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey
    });
    const failure = adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] });
    await expect(failure).rejects.toBeInstanceOf(ProviderHttpError);
    await failure.catch((error: ProviderHttpError) => {
      expectPublicFailure(error, 'provider_http_error', [apiKey, 'upstream exploded', 'sk-super']);
      expect(error.status).toBe(500);
      expect(error.message).toContain('500');
    });
  });

  it('rejects redirects without following or echoing the Location body', async () => {
    const apiKey = 'sk-redirect-secret';
    const mock = await mockServer((_request, response) => {
      response.writeHead(302, {
        location: `https://evil.example/steal?key=${apiKey}`,
        'content-type': 'application/json'
      });
      response.end(JSON.stringify({ error: apiKey }));
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected redirect failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_redirect', [apiKey, 'evil.example', 'steal']);
        expect((error as ProviderHttpError).status).toBe(302);
      }
    );
  });

  it('rejects truncated OpenAI completions instead of accepting finish_reason=length', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        choices: [{ finish_reason: 'length', message: { content: 'partial answer' } }],
        usage: { prompt_tokens: 9, completion_tokens: 8192, total_tokens: 8201 }
      })
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected truncated failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_truncated', ['partial answer']);
        expect((error as ProviderHttpError).usage).toEqual({
          promptTokens: 9,
          completionTokens: 8192,
          totalTokens: 8201
        });
      }
    );
  });

  it('rejects illegal JSON objects that carry no message', async () => {
    const mock = await mockServer((_request, response) => respondJson(response, { choices: [] }));
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await expect(
      adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] })
    ).rejects.toMatchObject({ code: 'provider_invalid_response' });
  });

  it('preserves the complete response despite legacy response size settings', async () => {
    const blob = 'SECRET-PAYLOAD-' + 'x'.repeat(200);
    const mock = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: blob } }] }));
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k',
      maxResponseBytes: 64
    });
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'x' }],
      tools: []
    });
    expect(result.content).toBe(blob);
  });

  it('surfaces timeouts as status 0', async () => {
    const mock = await mockServer(() => {
      // Handler never responds; the adapter must give up on its own clock.
    });
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k',
      timeoutMs: 250
    });
    await expect(
      adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] })
    ).rejects.toMatchObject({ status: 0, code: 'provider_timeout' });
  });

  it('settles caller abort as provider_cancelled', async () => {
    const controller = new AbortController();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mock = await mockServer(async () => {
      release?.();
      await new Promise(() => undefined);
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k',
      timeoutMs: 5_000
    });
    const pending = adapter.generate({
      transcript: [{ role: 'user', content: 'x' }],
      tools: [],
      signal: controller.signal
    });
    await gate;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'provider_cancelled', status: 0 });
  });
});

describe('streaming SSE', () => {
  it('keeps provider reasoning separate from the public answer', async () => {
    const mock = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: {"choices":[{"delta":{"reasoning_content":"先核对"}}]}\n\n' +
          'data: {"choices":[{"delta":{"reasoning_content":"证据"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"结论"},"finish_reason":"stop"}]}\n\n' +
          'data: [DONE]\n\n'
      );
      response.end();
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'GLM-5.2',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(deltas).toEqual([{ reasoning: '先核对' }, { reasoning: '证据' }, { text: '结论' }]);
    expect(result.content).toBe('结论');
    expect(result.reasoning).toBe('先核对证据');
  });

  it('assembles OpenAI chat deltas, finish_reason and usage', async () => {
    const mock = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n' +
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3,"prompt_tokens_details":{"cached_tokens":1}}}\n\n' +
          'data: [DONE]\n\n'
      );
      response.end();
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(mock.requests[0]!.body?.['stream']).toBe(true);
    expect(deltas.map((delta) => delta.text).filter(Boolean)).toEqual(['hel', 'lo']);
    expect(result).toMatchObject({
      content: 'hello',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, cacheReadTokens: 1 }
    });
  });

  it('lets a long stream finish while it keeps producing, and times out only on silence', async () => {
    const steady = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      let sent = 0;
      const timer = setInterval(() => {
        sent += 1;
        if (sent <= 8) {
          response.write(`data: {"choices":[{"delta":{"content":"${sent}"}}]}\n\n`);
          return;
        }
        clearInterval(timer);
        response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }, 100);
    });
    // 8 chunks over ~900ms, each gap well under the 300ms window.
    const result = await new OpenAIChatModelAdapter({
      baseUrl: steady.baseUrl,
      model: 'm',
      apiKey: 'k',
      timeoutMs: 300
    }).generate({ transcript: [{ role: 'user', content: 'hi' }], tools: [], stream: true });
    expect(result.content).toBe('12345678');

    const stalled = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      // Then nothing: the provider went silent.
    });
    await expect(
      new OpenAIChatModelAdapter({
        baseUrl: stalled.baseUrl,
        model: 'm',
        apiKey: 'k',
        timeoutMs: 300
      }).generate({ transcript: [{ role: 'user', content: 'hi' }], tools: [], stream: true })
    ).rejects.toMatchObject({ status: 0, code: 'provider_timeout' });
  });

  it('keeps usage on stream cancel instead of treating it as zero-cost', async () => {
    const controller = new AbortController();
    const mock = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: {"choices":[{"delta":{"content":"hel"}}],"usage":{"prompt_tokens":4,"completion_tokens":1,"total_tokens":5}}\n\n'
      );
      setTimeout(() => controller.abort(), 20);
    });
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k',
      timeoutMs: 5_000
    });
    await adapter
      .generate({
        transcript: [{ role: 'user', content: 'hi' }],
        tools: [],
        stream: true,
        signal: controller.signal
      })
      .then(
        () => {
          throw new Error('expected cancel');
        },
        (error: unknown) => {
          expectPublicFailure(error, 'provider_cancelled', []);
          expect((error as ProviderHttpError).usage).toEqual({
            promptTokens: 4,
            completionTokens: 1,
            totalTokens: 5
          });
        }
      );
  });
});

describe('protocol factory', () => {
  it('rejects known non-language protocols instead of deleting them', () => {
    expect(() =>
      createProviderModelClient({
        protocol: 'openai.embeddings',
        baseUrl: 'http://127.0.0.1:1',
        model: 'text-embedding',
        apiKey: 'k'
      })
    ).toThrow(ProviderHttpError);
    try {
      createProviderModelClient({
        protocol: 'openai.embeddings',
        baseUrl: 'http://127.0.0.1:1',
        model: 'text-embedding',
        apiKey: 'k'
      });
    } catch (error) {
      expectPublicFailure(error, 'provider_unsupported_protocol', ['k']);
    }
  });

  it('rejects unknown protocol ids', () => {
    try {
      createProviderModelClient({
        protocol: 'made.up',
        baseUrl: 'http://127.0.0.1:1',
        model: 'm',
        apiKey: 'secret-key'
      });
    } catch (error) {
      expectPublicFailure(error, 'provider_unsupported_protocol', ['secret-key']);
    }
  });
});

describe('service loop over a real HTTP provider adapter', () => {
  it('runs submit → model → tool → model → succeeded through a mock provider', async () => {
    const mock = await mockServer((_request, response) => {
      const sawToolReply = mock.requests.length > 1;
      respondJson(
        response,
        sawToolReply
          ? { choices: [{ finish_reason: 'stop', message: { content: 'final: from-mock' } }] }
          : {
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_9',
                        type: 'function',
                        function: { name: 'test.echo', arguments: '{"text":"keeco"}' }
                      }
                    ]
                  }
                }
              ]
            }
      );
    });
    const store = new InMemoryRunStore();
    const model: ModelClient = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'mock-model',
      apiKey: 'sk-test'
    });
    const service = new AgentRunService({
      store,
      targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
      authority: 'adapter-test',
      scope: { tenantId: 't', workspaceId: 'w' },
      workerId: 'w1'
    });
    const submitted = await service.submit({
      idempotencyKey: 'adapter-e2e-0001',
      prompt: 'use the tool',
      tools: ['test.echo']
    });
    expect(submitted.outcome).toBe('created');
    await service.dispatchAll();
    const run = await store.getRun(runOf(submitted).id);
    expect(run?.status).toBe('succeeded');
    expect(run?.output).toBe('final: from-mock');
    expect(mock.requests).toHaveLength(2);
    const secondMessages = mock.requests[1]!.body!['messages'] as {
      role: string;
      tool_calls?: { function: { arguments: string } }[];
    }[];
    expect(secondMessages.some((message) => message.role === 'tool')).toBe(true);
    const assistant = secondMessages.find((message) => message.tool_calls?.length);
    expect(assistant?.tool_calls?.[0]?.function.arguments).toBe('{"text":"keeco"}');
  });

  it('runs the same loop from a database-shaped resolved binding fixture', async () => {
    const mock = await mockServer((_request, response) => {
      const sawToolReply = mock.requests.length > 1;
      respondJson(
        response,
        sawToolReply
          ? { choices: [{ finish_reason: 'stop', message: { content: 'bound: done' } }] }
          : {
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_db',
                        type: 'function',
                        function: { name: 'test.echo', arguments: '{"text":"from-db"}' }
                      }
                    ]
                  }
                }
              ]
            }
      );
    });
    const model = createProviderModelClient({
      protocol: 'openai.chat',
      baseUrl: mock.baseUrl,
      model: 'catalog-model',
      apiKey: 'resolved-at-boundary',
      modelId: 'model-1',
      routeId: 'route-1',
      tenantId: 't'
    });
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
      authority: 'binding-test',
      scope: { tenantId: 't', workspaceId: 'w' },
      workerId: 'w1'
    });
    const submitted = await service.submit({
      idempotencyKey: 'adapter-e2e-binding-0001',
      prompt: 'use the tool',
      tools: ['test.echo']
    });
    await service.dispatchAll();
    const run = await store.getRun(runOf(submitted).id);
    expect(run?.status).toBe('succeeded');
    expect(run?.output).toBe('bound: done');
    expect(JSON.stringify(mock.requests[0]!.body)).not.toContain('resolved-at-boundary');
  });
});

function respondSse(
  response: ServerResponse,
  frames: (string | { event: string; data: string })[]
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const frame of frames) {
    if (typeof frame === 'string') response.write(`data: ${frame}\n\n`);
    else response.write(`event: ${frame.event}\ndata: ${frame.data}\n\n`);
  }
  response.end();
}

describe('provider tool call identity', () => {
  it.each([
    ['no calls', []],
    ['missing name', [{ id: 'broken', function: { arguments: '{}' } }]],
    [
      'duplicate ID',
      [
        { id: 'dup', function: { name: 'read' } },
        { id: 'dup', function: { name: 'write' } }
      ]
    ]
  ] as const)(
    'rejects a tool completion with %s even when it includes text',
    async (_why, calls) => {
      const mock = await mockServer((_request, res) =>
        respondJson(res, {
          choices: [
            {
              message: { content: 'Starting work.', tool_calls: calls },
              finish_reason: 'tool_calls'
            }
          ],
          usage: { prompt_tokens: 4, completion_tokens: 7, total_tokens: 11 }
        })
      );
      const model = new OpenAIChatModelAdapter({ baseUrl: mock.baseUrl, model: 'm', apiKey: 'k' });
      await expect(
        model.generate({ transcript: [{ role: 'user', content: 'hi' }], tools: [] })
      ).rejects.toMatchObject({
        code: 'provider_invalid_response',
        usage: { totalTokens: 11 }
      });
    }
  );

  it.each([false, true])(
    'pairs an OpenAI call without an ID and preserves a late provider ID (stream=%s)',
    async (stream) => {
      const fn = { name: 'test_echo', arguments: '{}' };
      const mock = await mockServer((_request, res) => {
        if (!stream)
          return respondJson(res, {
            choices: [
              {
                message: { tool_calls: [{ function: fn }, { function: fn, id: 'upstream' }] },
                finish_reason: 'tool_calls'
              }
            ]
          });
        respondSse(
          res,
          [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 2, function: fn },
                      { index: 4, function: fn }
                    ]
                  }
                }
              ]
            },
            {
              choices: [
                {
                  delta: { tool_calls: [{ index: 4, id: 'upstream' }] },
                  finish_reason: 'tool_calls'
                }
              ]
            }
          ].map((frame) => JSON.stringify(frame))
        );
      });
      const model = new OpenAIChatModelAdapter({ baseUrl: mock.baseUrl, model: 'm', apiKey: 'k' });
      const result = await model.generate({
        transcript: [{ role: 'user', content: 'hi' }],
        tools: [{ id: 'test.echo' }],
        stream
      });
      expect(result.finishReason).toBe('tool_calls');
      expect(result.toolCalls).toEqual([
        { id: expect.stringMatching(/.+/), name: 'test.echo', arguments: '{}' },
        { id: 'upstream', name: 'test.echo', arguments: '{}' }
      ]);
      expect(result.toolCalls[0]!.id).not.toBe('upstream');
    }
  );

  it.each([false, true])(
    'retains distinct Anthropic calls when IDs are omitted (stream=%s)',
    async (stream) => {
      const call = { type: 'tool_use', name: 'read', input: { path: 'a' } };
      const mock = await mockServer((_request, res) => {
        if (!stream) return respondJson(res, { content: [call, call], stop_reason: 'tool_use' });
        respondSse(
          res,
          [
            ...[0, 1].flatMap((index) => [
              { type: 'content_block_start', index, content_block: call },
              { type: 'content_block_stop', index }
            ]),
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
            { type: 'message_stop' }
          ].map((frame) => JSON.stringify(frame))
        );
      });
      const model = new AnthropicMessagesModelAdapter({
        baseUrl: mock.baseUrl,
        model: 'm',
        apiKey: 'k'
      });
      const deltas: ModelStreamDelta[] = [];
      const result = await model.generate({
        transcript: [{ role: 'user', content: 'hi' }],
        tools: [],
        stream,
        streamToolDeclarations: true,
        onDelta: (delta) => deltas.push(delta)
      });
      expect(result.toolCalls).toEqual(
        [0, 1].map(() => ({
          id: expect.stringMatching(/.+/),
          name: 'read',
          arguments: '{"path":"a"}'
        }))
      );
      expect(new Set(result.toolCalls.map((call) => call.id)).size).toBe(2);
      expect(deltas.some((delta) => delta.toolCallComplete)).toBe(false);
    }
  );

  it('keeps separate Gemini calls with the same arguments across streamed parts', async () => {
    const part = { functionCall: { name: 'read', args: { path: 'a' } } };
    const identified = { functionCall: { ...part.functionCall, id: 'upstream' } };
    const mock = await mockServer((_request, res) =>
      respondSse(
        res,
        [
          { candidates: [{ content: { parts: [part, part, identified] } }] },
          { candidates: [{ content: { parts: [identified, part] }, finishReason: 'STOP' }] }
        ].map((frame) => JSON.stringify(frame))
      )
    );
    const model = new GeminiGenerateContentModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await model.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    const ids = result.toolCalls.map((call) => call.id);
    expect(ids).toHaveLength(4);
    expect(ids[2]).toBe('upstream');
    expect(new Set(ids).size).toBe(4);
    expect(deltas.flatMap((delta) => delta.toolCall?.id ?? [])).toEqual(ids);
  });
});

const MINTED_CALL_ID = /^[a-z]+_[0-9a-f-]{36}$/;
const WEATHER = { name: 'get_weather', arguments: '{"city":"Paris"}' };
const TIME = { name: 'get_time', arguments: '{"tz":"UTC"}' };
const withoutIds = (calls: readonly { name: string; arguments: string }[]) =>
  calls.map(({ name, arguments: args }) => ({ name, arguments: args }));
const chatFrame = (payload: unknown) => JSON.stringify(payload);
const eventFrame = (type: string, payload: Record<string, unknown>) => ({
  event: type,
  data: JSON.stringify({ type, ...payload })
});

type FixtureAdapter =
  OpenAIChatModelAdapter | AnthropicMessagesModelAdapter | OpenAIResponsesModelAdapter;
type FixtureProvider = [
  protocol: string,
  create: (options: ProviderModelOptions) => FixtureAdapter,
  plain: unknown,
  stream: (string | { event: string; data: string })[]
];

const RESPONSES_CALLS = {
  status: 'completed',
  output: [
    { type: 'function_call', name: WEATHER.name, arguments: WEATHER.arguments },
    { type: 'function_call', name: TIME.name, arguments: TIME.arguments }
  ]
};

/** Two parallel calls, neither carrying an id, in every language protocol and transport. */
const IDLESS_REPLIES: FixtureProvider[] = [
  [
    'openai.chat',
    (options) => new OpenAIChatModelAdapter(options),
    {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            content: null,
            tool_calls: [
              { type: 'function', function: { name: WEATHER.name, arguments: WEATHER.arguments } },
              { type: 'function', function: { name: TIME.name, arguments: TIME.arguments } }
            ]
          }
        }
      ]
    },
    [
      chatFrame({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, type: 'function', function: { name: WEATHER.name, arguments: '' } }
              ]
            }
          }
        ]
      }),
      chatFrame({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, type: 'function', function: { name: TIME.name, arguments: '' } }
              ]
            }
          }
        ]
      }),
      chatFrame({
        choices: [
          { delta: { tool_calls: [{ index: 0, function: { arguments: WEATHER.arguments } }] } }
        ]
      }),
      chatFrame({
        choices: [
          { delta: { tool_calls: [{ index: 1, function: { arguments: TIME.arguments } }] } }
        ]
      }),
      chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      '[DONE]'
    ]
  ],
  [
    'anthropic.messages',
    (options) => new AnthropicMessagesModelAdapter(options),
    {
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', name: WEATHER.name, input: { city: 'Paris' } },
        { type: 'tool_use', name: TIME.name, input: { tz: 'UTC' } }
      ]
    },
    [
      eventFrame('message_start', { message: { usage: { input_tokens: 8, output_tokens: 1 } } }),
      eventFrame('content_block_start', {
        index: 0,
        content_block: { type: 'tool_use', name: WEATHER.name, input: {} }
      }),
      eventFrame('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: WEATHER.arguments }
      }),
      eventFrame('content_block_stop', { index: 0 }),
      eventFrame('content_block_start', {
        index: 1,
        content_block: { type: 'tool_use', name: TIME.name, input: { tz: 'UTC' } }
      }),
      eventFrame('content_block_stop', { index: 1 }),
      eventFrame('message_delta', {
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 5 }
      }),
      eventFrame('message_stop', {})
    ]
  ],
  [
    'openai.responses',
    (options) => new OpenAIResponsesModelAdapter(options),
    RESPONSES_CALLS,
    [
      eventFrame('response.output_item.added', {
        output_index: 0,
        item: { type: 'function_call', name: WEATHER.name, arguments: '', status: 'in_progress' }
      }),
      eventFrame('response.function_call_arguments.delta', {
        output_index: 0,
        delta: WEATHER.arguments
      }),
      eventFrame('response.output_item.done', {
        output_index: 0,
        item: {
          type: 'function_call',
          name: WEATHER.name,
          arguments: WEATHER.arguments,
          status: 'completed'
        }
      }),
      eventFrame('response.output_item.added', {
        output_index: 1,
        item: { type: 'function_call', name: TIME.name, arguments: '', status: 'in_progress' }
      }),
      eventFrame('response.function_call_arguments.delta', {
        output_index: 1,
        delta: TIME.arguments
      }),
      eventFrame('response.output_item.done', {
        output_index: 1,
        item: {
          type: 'function_call',
          name: TIME.name,
          arguments: TIME.arguments,
          status: 'completed'
        }
      }),
      eventFrame('response.completed', { response: RESPONSES_CALLS })
    ]
  ]
];

describe('tool calls without a wire id', () => {
  const options = (baseUrl: string) => ({ baseUrl, model: 'm', apiKey: 'k' });
  const transcript = [{ role: 'user' as const, content: 'use the tools' }];
  const tools = [
    { id: WEATHER.name, description: 'Weather by city' },
    { id: TIME.name, description: 'Time by zone' }
  ];
  const governedTools = [
    {
      name: WEATHER.name,
      description: 'Weather by city',
      parameters: { type: 'object', properties: {} }
    },
    { name: TIME.name, description: 'Time by zone', parameters: { type: 'object', properties: {} } }
  ];
  const useTheTools = () =>
    createUserMessage({
      content: [{ type: 'text', text: 'use the tools' }],
      source: { kind: 'user' }
    });

  /** The tool-call blocks the governed stream settles, in order. */
  async function settledBlocks(client: ModelClient) {
    const adapter = new GovernedLlmAdapter({ route: { name: 'fixture' } }, () => client);
    const blocks: { id: string; name: string; arguments: string }[] = [];
    for await (const chunk of adapter.stream({
      provider: 'route',
      model: 'm',
      messages: [useTheTools()],
      tools: governedTools
    }))
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') blocks.push(chunk.block);
    return blocks;
  }

  it.each(IDLESS_REPLIES)(
    '%s keeps parallel non-streamed calls that arrive without ids',
    async (_protocol, create, plain) => {
      const mock = await mockServer((_request, response) => respondJson(response, plain));
      const { toolCalls, finishReason } = await create(options(mock.baseUrl)).generate({
        transcript,
        tools
      });
      expect(withoutIds(toolCalls)).toEqual([WEATHER, TIME]);
      expect(finishReason).toBe('tool_calls');
      for (const { id } of toolCalls) expect(id).toMatch(MINTED_CALL_ID);
      expect(new Set(toolCalls.map((call) => call.id)).size).toBe(2);
    }
  );

  it.each(IDLESS_REPLIES)(
    '%s executes parallel streamed calls that arrive without ids',
    async (_protocol, create, _plain, stream) => {
      const mock = await mockServer((_request, response) => respondSse(response, stream));
      const provider = create(options(mock.baseUrl));
      const deltas: ModelStreamDelta[] = [];
      const { toolCalls, finishReason } = await provider.generate({
        transcript,
        tools,
        stream: true,
        onDelta: (delta) => deltas.push(delta)
      });
      expect(withoutIds(toolCalls)).toEqual([WEATHER, TIME]);
      expect(finishReason).toBe('tool_calls');
      // A streamed identity is always the one the settled call keeps.
      for (const { toolCall } of deltas)
        if (toolCall?.id) expect(toolCalls[toolCall.index]?.id).toBe(toolCall.id);

      const blocks = await settledBlocks(provider);
      expect(withoutIds(blocks)).toEqual([WEATHER, TIME]);
      const ids = [...toolCalls, ...blocks].map((call) => call.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) expect(id).toMatch(MINTED_CALL_ID);
    }
  );

  it('keeps the id of a streamed call whose continuation chunks repeat an empty id', async () => {
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_9',
                    type: 'function',
                    function: { name: WEATHER.name, arguments: '' }
                  }
                ]
              }
            }
          ]
        }),
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: '', function: { name: '', arguments: WEATHER.arguments } }
                ]
              }
            }
          ]
        }),
        chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        '[DONE]'
      ])
    );
    const provider = new OpenAIChatModelAdapter(options(mock.baseUrl));
    const deltas: ModelStreamDelta[] = [];
    const { toolCalls } = await provider.generate({
      transcript,
      tools,
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(toolCalls).toEqual([{ id: 'call_9', ...WEATHER }]);
    expect(deltas.flatMap((delta) => delta.toolCall ?? [])).toEqual([
      { index: 0, id: 'call_9', name: WEATHER.name, arguments: '' },
      { index: 0, id: 'call_9', name: WEATHER.name, arguments: WEATHER.arguments }
    ]);
  });

  it('adopts the id the server sends on a later chunk of a streamed call', async () => {
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, type: 'function', function: { name: WEATHER.name, arguments: '' } }
                ]
              }
            }
          ]
        }),
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_late', function: { arguments: WEATHER.arguments } }
                ]
              }
            }
          ]
        }),
        chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        '[DONE]'
      ])
    );
    const provider = new OpenAIChatModelAdapter(options(mock.baseUrl));
    const { toolCalls } = await provider.generate({ transcript, tools, stream: true });
    expect(toolCalls).toEqual([{ id: 'call_late', ...WEATHER }]);
    expect(await settledBlocks(provider)).toEqual([
      { type: 'tool-call', id: 'call_late', ...WEATHER }
    ]);
  });

  it('never reuses a minted id across responses, adapter instances or transports', async () => {
    const [, create, plain, stream] = IDLESS_REPLIES[0]!;
    const mock = await mockServer((request, response) =>
      request.body?.['stream'] ? respondSse(response, stream) : respondJson(response, plain)
    );
    // A second instance stands in for a restarted process.
    const adapters = [create(options(mock.baseUrl)), create(options(mock.baseUrl))];
    const ids: string[] = [];
    for (const provider of adapters)
      for (const streaming of [false, true]) {
        const { toolCalls } = await provider.generate({
          transcript,
          tools,
          ...(streaming ? { stream: true } : {})
        });
        ids.push(...toolCalls.map((call) => call.id));
      }
    // Two calls per response, streamed or not.
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(MINTED_CALL_ID);
  });

  it('runs the service loop when the provider sends no tool call ids', async () => {
    const mock = await mockServer((_request, response) => {
      const sawToolReply = mock.requests.length > 1;
      respondJson(
        response,
        sawToolReply
          ? { choices: [{ finish_reason: 'stop', message: { content: 'final: no-ids' } }] }
          : {
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        type: 'function',
                        function: { name: 'test.echo', arguments: '{"text":"keeco"}' }
                      }
                    ]
                  }
                }
              ]
            }
      );
    });
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      targets: [
        new LocalTrustedTarget(
          new OpenAIChatModelAdapter({
            baseUrl: mock.baseUrl,
            model: 'mock-model',
            apiKey: 'sk-test'
          }),
          builtinTestCapabilities()
        )
      ],
      authority: 'adapter-test',
      scope: { tenantId: 't', workspaceId: 'w' },
      workerId: 'w1'
    });
    const submitted = await service.submit({
      idempotencyKey: 'adapter-e2e-no-call-ids',
      prompt: 'use the tool',
      tools: ['test.echo']
    });
    expect(submitted.outcome).toBe('created');
    await service.dispatchAll();
    const run = await store.getRun(runOf(submitted).id);
    expect(run?.status).toBe('succeeded');
    expect(run?.output).toBe('final: no-ids');
    const messages = mock.requests[1]!.body!['messages'] as {
      role: string;
      tool_calls?: { id: string }[];
      tool_call_id?: string;
      content?: unknown;
    }[];
    const assistant = messages.find((message) => message.tool_calls?.length);
    expect(assistant?.tool_calls?.[0]?.id).toMatch(MINTED_CALL_ID);
    expect(
      messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)
    ).toEqual([assistant?.tool_calls?.[0]?.id]);
  });

  describe('through protocol translation', () => {
    // A route whose protocol differs from its provider's: the gateway port speaks the
    // upstream protocol to the mock server and translates the reply back.
    function throughTranslation(baseUrl: string, upstream: string): ProviderModelOptions {
      return {
        baseUrl,
        model: 'm',
        apiKey: 'k',
        dispatch: async (native) => {
          const sent = translateProtocolRequest(native, upstream, 'upstream-model');
          const response = await fetch(`${baseUrl}/upstream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...sent.headers },
            body: JSON.stringify(sent.body),
            ...(native.signal ? { signal: native.signal } : {})
          });
          return translateProtocolResult(
            {
              status: response.status,
              headers: Object.fromEntries(response.headers),
              body: response.body!
            },
            upstream,
            native,
            'm'
          );
        }
      };
    }
    const repliesOf = (protocol: string) => IDLESS_REPLIES.find(([name]) => name === protocol)!;
    /** Route protocol → provider protocol, for every pair that translates a call id. */
    const translatedRoutes: [route: string, provider: string][] = [
      ['openai.chat', 'anthropic.messages'],
      ['openai.chat', 'openai.responses'],
      ['anthropic.messages', 'openai.chat'],
      ['openai.responses', 'openai.chat']
    ];
    /** Every tool call and tool result id a provider request carries, tagged by which. */
    function idsReaching(protocol: string, body: Record<string, unknown>): string[] {
      if (protocol === 'openai.responses')
        return (body['input'] as { type: string; call_id?: string }[]).flatMap((item) =>
          item.type === 'function_call'
            ? [`call ${item.call_id}`]
            : item.type === 'function_call_output'
              ? [`result ${item.call_id}`]
              : []
        );
      const messages = body['messages'] as {
        role: string;
        content: unknown;
        tool_calls?: { id: string }[];
        tool_call_id?: string;
      }[];
      if (protocol === 'anthropic.messages')
        return messages.flatMap((message) =>
          (message.content as { type: string; id?: string; tool_use_id?: string }[]).flatMap(
            (part) =>
              part.type === 'tool_use'
                ? [`call ${part.id}`]
                : part.type === 'tool_result'
                  ? [`result ${part.tool_use_id}`]
                  : []
          )
        );
      return messages.flatMap((message) => [
        ...(message.tool_calls ?? []).map((call) => `call ${call.id}`),
        ...(message.role === 'tool' ? [`result ${message.tool_call_id}`] : [])
      ]);
    }

    it.each(translatedRoutes)(
      'mints ids for non-streamed calls without ids on the %s → %s route',
      async (route, provider) => {
        const [, create] = repliesOf(route);
        const [, , plain] = repliesOf(provider);
        const mock = await mockServer((_request, response) => respondJson(response, plain));
        const translated = create(throughTranslation(mock.baseUrl, provider));
        const { toolCalls, finishReason } = await translated.generate({ transcript, tools });
        expect(withoutIds(toolCalls)).toEqual([WEATHER, TIME]);
        expect(finishReason).toBe('tool_calls');
        for (const { id } of toolCalls) expect(id).toMatch(MINTED_CALL_ID);
        expect(new Set(toolCalls.map((call) => call.id)).size).toBe(2);

        // Replayed with their results, the minted ids reach the provider in pairs.
        await translated.generate({
          transcript: [
            ...transcript,
            { role: 'assistant', content: '', toolCalls },
            ...toolCalls.map((call) => ({
              role: 'tool' as const,
              content: 'done',
              toolCallId: call.id,
              toolName: call.name
            }))
          ],
          tools
        });
        expect(idsReaching(provider, mock.requests[1]!.body!)).toEqual([
          ...toolCalls.map((call) => `call ${call.id}`),
          ...toolCalls.map((call) => `result ${call.id}`)
        ]);
      }
    );

    it.each(translatedRoutes)(
      'mints ids for streamed calls without ids on the %s → %s route',
      async (route, provider) => {
        const [, create] = repliesOf(route);
        const [, , , stream] = repliesOf(provider);
        const mock = await mockServer((_request, response) => respondSse(response, stream));
        const translated = create(throughTranslation(mock.baseUrl, provider));
        const deltas: ModelStreamDelta[] = [];
        const { toolCalls, finishReason } = await translated.generate({
          transcript,
          tools,
          stream: true,
          onDelta: (delta) => deltas.push(delta)
        });
        expect(withoutIds(toolCalls)).toEqual([WEATHER, TIME]);
        expect(finishReason).toBe('tool_calls');
        // A streamed identity is always the one the settled call keeps.
        for (const { toolCall } of deltas)
          if (toolCall?.id) expect(toolCalls[toolCall.index]?.id).toBe(toolCall.id);

        const blocks = await settledBlocks(translated);
        expect(withoutIds(blocks)).toEqual([WEATHER, TIME]);
        const ids = [...toolCalls, ...blocks].map((call) => call.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of ids) expect(id).toMatch(MINTED_CALL_ID);
      }
    );
  });
});

describe('tool calls that repeat an earlier wire id', () => {
  const options = (baseUrl: string) => ({ baseUrl, model: 'm', apiKey: 'k' });
  const tools = [
    { id: WEATHER.name, description: 'Weather by city' },
    { id: TIME.name, description: 'Time by zone' }
  ];
  const governedTools = [
    {
      name: WEATHER.name,
      description: 'Weather by city',
      parameters: { type: 'object', properties: {} }
    },
    { name: TIME.name, description: 'Time by zone', parameters: { type: 'object', properties: {} } }
  ];
  /** The id a compatible server sends again on a later response. */
  const AGAIN = 'call_again';
  const EARLIER = { name: WEATHER.name, arguments: '{"city":"Oslo"}' };
  const transcript: DriverTranscriptEntry[] = [
    { role: 'user', content: 'use the tools' },
    { role: 'assistant', content: '', toolCalls: [{ id: AGAIN, ...EARLIER }] },
    { role: 'tool', toolCallId: AGAIN, toolName: WEATHER.name, content: 'Oslo: 5C' }
  ];
  const RESPONSES_CALL = {
    status: 'completed',
    output: [{ type: 'function_call', call_id: AGAIN, ...WEATHER }]
  };
  /** One call arriving under an id an earlier call already used, per protocol and transport. */
  const REPEATED_REPLIES: FixtureProvider[] = [
    [
      'openai.chat',
      (options) => new OpenAIChatModelAdapter(options),
      {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [{ id: AGAIN, type: 'function', function: WEATHER }]
            }
          }
        ]
      },
      [
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: AGAIN,
                    type: 'function',
                    function: { name: WEATHER.name, arguments: '' }
                  }
                ]
              }
            }
          ]
        }),
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: AGAIN, function: { arguments: WEATHER.arguments } }]
              }
            }
          ]
        }),
        chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        '[DONE]'
      ]
    ],
    [
      'anthropic.messages',
      (options) => new AnthropicMessagesModelAdapter(options),
      {
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: AGAIN, name: WEATHER.name, input: { city: 'Paris' } }]
      },
      [
        eventFrame('message_start', { message: { usage: { input_tokens: 8, output_tokens: 1 } } }),
        eventFrame('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: AGAIN, name: WEATHER.name, input: {} }
        }),
        eventFrame('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: WEATHER.arguments }
        }),
        eventFrame('content_block_stop', { index: 0 }),
        eventFrame('message_delta', {
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 5 }
        }),
        eventFrame('message_stop', {})
      ]
    ],
    [
      'openai.responses',
      (options) => new OpenAIResponsesModelAdapter(options),
      RESPONSES_CALL,
      [
        eventFrame('response.output_item.added', {
          output_index: 0,
          item: {
            type: 'function_call',
            call_id: AGAIN,
            ...WEATHER,
            arguments: '',
            status: 'in_progress'
          }
        }),
        eventFrame('response.function_call_arguments.delta', {
          output_index: 0,
          delta: WEATHER.arguments
        }),
        eventFrame('response.output_item.done', {
          output_index: 0,
          item: { type: 'function_call', call_id: AGAIN, ...WEATHER, status: 'completed' }
        }),
        eventFrame('response.completed', { response: RESPONSES_CALL })
      ]
    ]
  ];

  /** The exchange already in the conversation, as the governed loop replays it. */
  const earlierExchange = () => [
    createUserMessage({
      content: [{ type: 'text', text: 'use the tools' }],
      source: { kind: 'user' }
    }),
    createAssistantMessage({
      source: { provider: 'route', model: 'm' },
      content: [{ type: 'tool-call', id: ToolCallId(AGAIN), ...EARLIER }]
    }),
    createToolResultMessage({
      callId: ToolCallId(AGAIN),
      content: [{ type: 'text', text: 'Oslo: 5C' }],
      isError: false
    })
  ];

  /** Every tool-call id the governed stream shows: its deltas and its settled block. */
  async function governedIds(client: ModelClient) {
    const adapter = new GovernedLlmAdapter({ route: { name: 'fixture' } }, () => client);
    const ids: string[] = [];
    for await (const chunk of adapter.stream({
      provider: 'route',
      model: 'm',
      messages: earlierExchange(),
      tools: governedTools
    }))
      if (chunk.type === 'tool-call-delta') ids.push(chunk.id);
      else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
        ids.push(chunk.block.id);
    return ids;
  }

  /** Ids the stream announced for the call, from declarations and completions alike. */
  const announcedIds = (deltas: readonly ModelStreamDelta[]) =>
    deltas.flatMap((delta) =>
      [delta.toolCall?.id, delta.toolCallComplete?.id].filter((id) => id !== undefined)
    );

  it.each(REPEATED_REPLIES)(
    '%s replaces a non-streamed call id that an earlier call already used',
    async (_protocol, create, plain) => {
      const mock = await mockServer((_request, response) => respondJson(response, plain));
      const { toolCalls } = await create(options(mock.baseUrl)).generate({ transcript, tools });
      expect(toolCalls).toHaveLength(1);
      expect(withoutIds(toolCalls)).toEqual([WEATHER]);
      expect(toolCalls[0]!.id).toMatch(MINTED_CALL_ID);
    }
  );

  it.each(REPEATED_REPLIES)(
    '%s replaces a streamed call id that an earlier call already used, in every delta and the settled block',
    async (_protocol, create, _plain, stream) => {
      const mock = await mockServer((_request, response) => respondSse(response, stream));
      const provider = create(options(mock.baseUrl));
      const deltas: ModelStreamDelta[] = [];
      const { toolCalls } = await provider.generate({
        transcript,
        tools,
        stream: true,
        onDelta: (delta) => deltas.push(delta)
      });
      expect(toolCalls).toHaveLength(1);
      expect(withoutIds(toolCalls)).toEqual([WEATHER]);
      const id = toolCalls[0]!.id;
      expect(id).toMatch(MINTED_CALL_ID);
      // Continuation chunks repeat the wire id; none of them may claim a second new one.
      const announced = announcedIds(deltas);
      expect(announced.length).toBeGreaterThan(0);
      expect(new Set(announced)).toEqual(new Set([id]));

      const governed = await governedIds(provider);
      expect(governed.length).toBeGreaterThan(0);
      expect(new Set(governed)).toEqual(new Set([governed[0]]));
      expect(governed[0]).toMatch(MINTED_CALL_ID);
    }
  );

  it('keeps a wire id that no earlier call used', async () => {
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_fresh',
                    type: 'function',
                    function: { name: WEATHER.name, arguments: '' }
                  }
                ]
              }
            }
          ]
        }),
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_fresh', function: { arguments: WEATHER.arguments } }
                ]
              }
            }
          ]
        }),
        chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        '[DONE]'
      ])
    );
    const provider = new OpenAIChatModelAdapter(options(mock.baseUrl));
    const { toolCalls } = await provider.generate({ transcript, tools, stream: true });
    expect(toolCalls).toEqual([{ id: 'call_fresh', ...WEATHER }]);
    // Each of the two deltas, then the settled block.
    expect(await governedIds(provider)).toEqual(['call_fresh', 'call_fresh', 'call_fresh']);
  });

  it('counts an id the conversation only replays as a tool result', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, REPEATED_REPLIES[0]![2])
    );
    const { toolCalls } = await new OpenAIChatModelAdapter(options(mock.baseUrl)).generate({
      // Version 1 rows pair a result with the assistant entry that precedes it.
      transcript: [
        { role: 'user', content: 'use the tools' },
        { role: 'assistant', content: '', toolName: WEATHER.name },
        { role: 'tool', toolCallId: AGAIN, toolName: WEATHER.name, content: 'Oslo: 5C' }
      ],
      tools
    });
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.id).toMatch(MINTED_CALL_ID);
  });

  it.each([
    ['openai.chat', 'anthropic.messages'],
    ['openai.chat', 'openai.responses'],
    ['anthropic.messages', 'openai.chat'],
    ['openai.responses', 'openai.chat']
  ])('replaces a repeated wire id on the %s → %s translated route', async (route, provider) => {
    const [, create] = REPEATED_REPLIES.find(([name]) => name === route)!;
    const [, , reply] = REPEATED_REPLIES.find(([name]) => name === provider)!;
    const mock = await mockServer((_request, response) => respondJson(response, reply));
    // Translation hands the provider's wire id to the route adapter, which replaces it.
    const translated = create({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k',
      dispatch: async (native) => {
        const sent = translateProtocolRequest(native, provider, 'upstream-model');
        const response = await fetch(`${mock.baseUrl}/upstream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...sent.headers },
          body: JSON.stringify(sent.body)
        });
        return translateProtocolResult(
          {
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: response.body!
          },
          provider,
          native,
          'm'
        );
      }
    });
    const { toolCalls } = await translated.generate({ transcript, tools });
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.id).toMatch(MINTED_CALL_ID);
  });

  it('still refuses a response that repeats an id within itself', async () => {
    const call = (index: number, arguments_: string) => ({
      index,
      id: 'call_twice',
      type: 'function',
      function: { name: WEATHER.name, arguments: arguments_ }
    });
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        chatFrame({ choices: [{ delta: { tool_calls: [call(0, '')] } }] }),
        chatFrame({ choices: [{ delta: { tool_calls: [call(1, '')] } }] }),
        chatFrame({
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: WEATHER.arguments } }] } }
          ]
        }),
        chatFrame({
          choices: [
            { delta: { tool_calls: [{ index: 1, function: { arguments: TIME.arguments } }] } }
          ]
        }),
        chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        '[DONE]'
      ])
    );
    const provider = new OpenAIChatModelAdapter(options(mock.baseUrl));
    await expect(governedIds(provider)).rejects.toMatchObject({
      code: 'provider_invalid_response'
    });
  });
});

describe('native run loop over the OpenAI chat adapter', () => {
  const chat = (baseUrl: string) =>
    new OpenAIChatModelAdapter({ baseUrl, model: 'chat-test', apiKey: 'k' });
  const callFrames = (id: string | undefined, args: { city: string }) => [
    chatFrame({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                ...(id === undefined ? {} : { id }),
                type: 'function',
                function: { name: 'test_weather', arguments: '' }
              }
            ]
          }
        }
      ]
    }),
    chatFrame({
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }
        }
      ]
    }),
    chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    '[DONE]'
  ];
  const answerFrames = () => [
    chatFrame({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }),
    '[DONE]'
  ];
  /** Calls replayed to the provider, each paired with the result sent back under its id. */
  const replayedCalls = (request: CapturedRequest) => {
    const messages = request.body!['messages'] as {
      role: string;
      content?: unknown;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
      tool_call_id?: string;
    }[];
    return messages.flatMap((message) =>
      (message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
        result: messages.find((reply) => reply.role === 'tool' && reply.tool_call_id === call.id)
          ?.content
      }))
    );
  };

  async function startChatRun(baseUrl: string, runId: string) {
    const provider = chat(baseUrl);
    const table = new FixtureSessionTable();
    const ledger = new MemoryRunLedger({ table });
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'openai-loop' });
    const unexpected = async (): Promise<never> => {
      throw new Error('unexpected approval request');
    };
    const orchestrator = new AgentRunOrchestrator({
      bootstrap,
      ledger,
      approvals: {
        port: {
          recordPendingApproval: unexpected,
          awaitApproval: unexpected,
          decideApproval: unexpected,
          listApprovals: async () => [],
          cancelPendingApprovals: async () => 0
        },
        policy: async () => ({ kind: 'allow' })
      }
    });
    const close = async () => {
      for (const id of orchestrator.bridgedRunIds()) await orchestrator.release(id);
      await orchestrator.dispose().then(
        () => undefined,
        () => undefined
      );
      await bootstrap.close();
    };
    const weather = vi.fn(async (args: { city: string }) => `${args.city}: 18C`);
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        publicationId: 'openai-loop',
        ownerId: 'openai-loop',
        entries: [{ id: 'persistence', name: 'persistence' }],
        moduleResolver: fixtureResolver(
          new Map([['persistence', createMemoryPersistencePlugin('persistence', [], table)]])
        )
      });
      bootstrap.registerGovernedRoutes({
        routes: { openai: { name: 'OpenAI-compatible fixture route' } },
        clientFor: () => ({ id: 'openai', generate: (request) => provider.generate(request) }),
        resolveInvocation: async (input) => {
          const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
          return bound ? invocationFor(bound, input.callId) : null;
        }
      });
      generation.internalContext().tools.register({
        name: 'test.weather',
        description: 'Weather by city',
        sideEffect: 'none',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          additionalProperties: false
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }]
        },
        execute: weather
      });
      ledger.seedRun(runId);
      const selected = await orchestrator.selectOrCreate({
        ownership: {
          tenantId: 'tenant-openai',
          conversationId: `conv-${runId}`,
          runId,
          runtimeSessionId: `sess-${runId}`,
          publicationId: 'openai-loop',
          generationId: 'gen-openai',
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'openai', model: 'chat-test' },
        resume: false
      });
      if (selected.path !== 'bridge') throw new Error('expected bridge');
      return {
        close,
        /** The arguments of every tool execution, in order. */
        toolCalls: () => weather.mock.calls.map(([args]) => args),
        /** Delivers one input, waits for the loop, and reports how each turn ended. */
        async turns() {
          await orchestrator.deliver(runId, 'initial', 'use the tools');
          await selected.run.whenIdle();
          return selected.run.agent.session
            .workingEvents()
            .flatMap((event) => (event.type === 'turn/end' ? [event.data.reason.kind] : []));
        }
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  it.each([
    ['an omitted id', undefined],
    ['an empty id', '']
  ])('executes a streamed tool call that arrives with %s', async (_label, id) => {
    const mock = await mockServer((_request, response) =>
      respondSse(
        response,
        mock.requests.length === 1 ? callFrames(id, { city: 'Paris' }) : answerFrames()
      )
    );
    const loop = await startChatRun(mock.baseUrl, 'run-chat-single');
    try {
      expect(await loop.turns()).toEqual(['completed']);
      expect(loop.toolCalls()).toEqual([{ city: 'Paris' }]);
      expect(mock.requests).toHaveLength(2);
      // The next request replays the call and its result under the same minted id.
      expect(replayedCalls(mock.requests[1]!)).toEqual([
        {
          id: expect.stringMatching(MINTED_CALL_ID),
          name: 'test_weather',
          arguments: '{"city":"Paris"}',
          result: 'Paris: 18C'
        }
      ]);
    } finally {
      await loop.close();
    }
  });

  it.each([
    ['different', { city: 'Paris' }, { city: 'Rome' }],
    ['identical', { city: 'Paris' }, { city: 'Paris' }]
  ])(
    'executes id-less tool calls in each of two consecutive steps with %s arguments',
    async (_label, first, second) => {
      const mock = await mockServer((_request, response) => {
        const step = mock.requests.length;
        respondSse(
          response,
          step === 1
            ? callFrames(undefined, first)
            : step === 2
              ? callFrames(undefined, second)
              : answerFrames()
        );
      });
      const loop = await startChatRun(mock.baseUrl, 'run-chat-steps');
      try {
        expect(await loop.turns()).toEqual(['completed']);
        expect(loop.toolCalls()).toEqual([first, second]);
        const replay = replayedCalls(mock.requests[2]!);
        expect(replay).toEqual([
          {
            id: expect.stringMatching(MINTED_CALL_ID),
            name: 'test_weather',
            arguments: JSON.stringify(first),
            result: `${first.city}: 18C`
          },
          {
            id: expect.stringMatching(MINTED_CALL_ID),
            name: 'test_weather',
            arguments: JSON.stringify(second),
            result: `${second.city}: 18C`
          }
        ]);
        expect(replay[0]!.id).not.toBe(replay[1]!.id);
      } finally {
        await loop.close();
      }
    }
  );

  it.each([
    ['different', { city: 'Paris' }, { city: 'Rome' }],
    ['identical', { city: 'Paris' }, { city: 'Paris' }]
  ])(
    'executes a tool call whose wire id repeats an earlier step, with %s arguments',
    async (_label, first, second) => {
      const mock = await mockServer((_request, response) => {
        const step = mock.requests.length;
        respondSse(
          response,
          step === 1
            ? callFrames('call_again', first)
            : step === 2
              ? callFrames('call_again', second)
              : answerFrames()
        );
      });
      const loop = await startChatRun(mock.baseUrl, 'run-chat-repeated-id');
      try {
        expect(await loop.turns()).toEqual(['completed']);
        // The ledger keys a dispatch by call id for the whole run. Under the repeated
        // id the second step would fail on it, or silently reuse the first result.
        expect(loop.toolCalls()).toEqual([first, second]);
        expect(replayedCalls(mock.requests[2]!)).toEqual([
          {
            id: 'call_again',
            name: 'test_weather',
            arguments: JSON.stringify(first),
            result: `${first.city}: 18C`
          },
          {
            id: expect.stringMatching(MINTED_CALL_ID),
            name: 'test_weather',
            arguments: JSON.stringify(second),
            result: `${second.city}: 18C`
          }
        ]);
      } finally {
        await loop.close();
      }
    }
  );

  it('executes every step of a server that numbers its calls from zero on every response', async () => {
    const steps = [
      [{ city: 'Paris' }, { city: 'Rome' }],
      [{ city: 'Oslo' }, { city: 'Tokyo' }]
    ];
    const frames = (cities: { city: string }[]) => [
      ...cities.flatMap((city, index) => [
        chatFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index,
                    id: `call_${index}`,
                    type: 'function',
                    function: { name: 'test_weather', arguments: '' }
                  }
                ]
              }
            }
          ]
        }),
        chatFrame({
          choices: [
            { delta: { tool_calls: [{ index, function: { arguments: JSON.stringify(city) } }] } }
          ]
        })
      ]),
      chatFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      '[DONE]'
    ];
    const mock = await mockServer((_request, response) => {
      const step = mock.requests.length;
      respondSse(response, step <= steps.length ? frames(steps[step - 1]!) : answerFrames());
    });
    const loop = await startChatRun(mock.baseUrl, 'run-chat-renumbered');
    try {
      expect(await loop.turns()).toEqual(['completed']);
      expect(loop.toolCalls()).toEqual([
        { city: 'Paris' },
        { city: 'Rome' },
        { city: 'Oslo' },
        { city: 'Tokyo' }
      ]);
      const replay = replayedCalls(mock.requests[2]!);
      expect(replay.map(({ name, arguments: args, result }) => ({ name, args, result }))).toEqual([
        { name: 'test_weather', args: '{"city":"Paris"}', result: 'Paris: 18C' },
        { name: 'test_weather', args: '{"city":"Rome"}', result: 'Rome: 18C' },
        { name: 'test_weather', args: '{"city":"Oslo"}', result: 'Oslo: 18C' },
        { name: 'test_weather', args: '{"city":"Tokyo"}', result: 'Tokyo: 18C' }
      ]);
      // The first step keeps the server's ids; the second gets ids of its own.
      expect(replay.slice(0, 2).map(({ id }) => id)).toEqual(['call_0', 'call_1']);
      expect(new Set(replay.map(({ id }) => id)).size).toBe(4);
    } finally {
      await loop.close();
    }
  });

  it('replays the ids the server sent verbatim', async () => {
    const mock = await mockServer((_request, response) =>
      respondSse(
        response,
        mock.requests.length === 1
          ? callFrames('call_first', { city: 'Paris' })
          : mock.requests.length === 2
            ? callFrames('call_second', { city: 'Rome' })
            : answerFrames()
      )
    );
    const loop = await startChatRun(mock.baseUrl, 'run-chat-server-ids');
    try {
      expect(await loop.turns()).toEqual(['completed']);
      expect(loop.toolCalls()).toEqual([{ city: 'Paris' }, { city: 'Rome' }]);
      expect(replayedCalls(mock.requests[2]!)).toEqual([
        {
          id: 'call_first',
          name: 'test_weather',
          arguments: '{"city":"Paris"}',
          result: 'Paris: 18C'
        },
        {
          id: 'call_second',
          name: 'test_weather',
          arguments: '{"city":"Rome"}',
          result: 'Rome: 18C'
        }
      ]);
    } finally {
      await loop.close();
    }
  });
});

describe('streaming SSE per protocol', () => {
  it.each([
    'completed',
    'wrong-item',
    'wrong-arguments',
    'unfinished',
    'missing-prefix',
    'no-opt-in'
  ])(
    'recognizes only an explicit, matching Responses function item completion (%s)',
    async (variant) => {
      const index = variant === 'missing-prefix' ? 1 : 0;
      const item = {
        type: 'function_call',
        id: 'item',
        call_id: 'call',
        name: 'catalog_search',
        arguments: '{}',
        status: 'completed'
      };
      const events = [
        {
          type: 'response.output_item.added',
          output_index: index,
          item: { ...item, status: 'in_progress', arguments: '' }
        },
        {
          type: 'response.function_call_arguments.delta',
          output_index: index,
          item_id: 'item',
          delta: '{}'
        },
        {
          type: 'response.function_call_arguments.done',
          output_index: index,
          item_id: 'item',
          arguments: '{}'
        },
        {
          type: 'response.output_item.done',
          output_index: index,
          item: {
            ...item,
            id: variant === 'wrong-item' ? 'other' : item.id,
            arguments: variant === 'wrong-arguments' ? '{"x":1}' : item.arguments,
            status: variant === 'unfinished' ? 'incomplete' : item.status
          }
        },
        { type: 'response.completed', response: { status: 'completed', output: [item] } }
      ];
      const mock = await mockServer((_req, res) =>
        respondSse(
          res,
          events.map((event) => JSON.stringify(event))
        )
      );
      const adapter = new OpenAIResponsesModelAdapter({
        baseUrl: mock.baseUrl,
        model: 'm',
        apiKey: 'k'
      });
      const deltas: ModelStreamDelta[] = [];
      const result = await adapter.generate({
        transcript: [{ role: 'user', content: 'hi' }],
        tools: [{ id: 'catalog.search' }],
        stream: true,
        streamToolDeclarations: variant !== 'no-opt-in',
        onDelta: (delta) => deltas.push(delta)
      });
      expect(result.toolCalls).toMatchObject([{ name: 'catalog.search' }]);
      expect(deltas.some((delta) => delta.toolCall?.name === 'catalog.search')).toBe(true);
      expect(deltas.flatMap((delta) => delta.toolCallComplete ?? [])).toEqual(
        variant === 'completed'
          ? [{ index: 0, id: 'call', name: 'catalog.search', arguments: '{}' }]
          : []
      );
    }
  );

  it('keeps a completed item provisional when the enclosing response is incomplete', async () => {
    const item = {
      type: 'function_call',
      id: 'item',
      call_id: 'call',
      name: 'lookup',
      arguments: '{}',
      status: 'completed'
    };
    const events = [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, status: 'in_progress', arguments: '' }
      },
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'tool_stream_interrupted' },
          output: [item]
        }
      }
    ];
    const mock = await mockServer((_request, res) =>
      respondSse(
        res,
        events.map((event) => JSON.stringify(event))
      )
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    await expect(
      adapter.generate({
        transcript: [{ role: 'user', content: 'hi' }],
        tools: [],
        stream: true,
        streamToolDeclarations: true,
        onDelta: (delta) => deltas.push(delta)
      })
    ).rejects.toMatchObject({ code: 'provider_stream_interrupted' });
    expect(deltas.filter((delta) => delta.toolCallComplete)).toHaveLength(1);
  });

  it('delivers a named final-answer fragment while a data-only Messages stream is still open', async () => {
    let finish: (() => void) | undefined;
    const mock = await mockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const write = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      write({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'final', name: 'agent.finish', input: {} }
      });
      write({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"summary":"第一段' }
      });
      finish = () => {
        write({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '第二段"}' }
        });
        write({ type: 'message_delta', delta: { stop_reason: 'tool_use' } });
        write({ type: 'message_stop' });
        res.end();
      };
    });
    const model = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const completed = model.generate({
      transcript: [{ role: 'user', content: 'test' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    try {
      await expect
        .poll(() => deltas.map((delta) => delta.toolCall))
        .toEqual([
          { index: 0, id: 'final', name: 'agent.finish' },
          { index: 0, id: 'final', arguments: '{"summary":"第一段' }
        ]);
    } finally {
      finish?.();
      await completed;
    }
    expect((await completed).toolCalls[0]?.arguments).toBe('{"summary":"第一段第二段"}');
  });

  it('assembles Anthropic deltas, tool_use input_json and merged usage', async () => {
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        {
          event: 'message_start',
          data: '{"type":"message_start","message":{"usage":{"input_tokens":8,"output_tokens":1,"cache_read_input_tokens":20,"cache_creation_input_tokens":2}}}'
        },
        {
          event: 'content_block_start',
          data: '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}'
        },
        {
          event: 'content_block_delta',
          data: '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hel"}}'
        },
        {
          event: 'content_block_delta',
          data: '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}'
        },
        {
          event: 'content_block_start',
          data: '{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_9","name":"test.echo","input":{}}}'
        },
        {
          event: 'content_block_delta',
          data: '{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"text\\":\\"hi\\"}"}}'
        },
        {
          event: 'message_delta',
          data: '{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}'
        }
      ])
    );
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(mock.requests[0]!.body?.['stream']).toBe(true);
    expect(deltas.map((delta) => delta.text).filter(Boolean)).toEqual(['hel', 'lo']);
    expect(result).toMatchObject({
      content: 'hello',
      toolCalls: [{ id: 'tu_9', name: 'test.echo', arguments: '{"text":"hi"}' }],
      finishReason: 'tool_calls',
      // input_tokens from message_start must survive the message_delta frame
      usage: {
        promptTokens: 30,
        completionTokens: 5,
        totalTokens: 35,
        cacheReadTokens: 20,
        cacheWriteTokens: 2
      }
    });
  });

  async function streamAnthropicBytes(bytes: Uint8Array, deltas: ModelStreamDelta[]) {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      }
    });
    const remote = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    try {
      const adapter = new AnthropicMessagesModelAdapter({
        baseUrl: 'https://provider.invalid/api/anthropic',
        model: 'glm',
        modelOutputCapacity: 8192,
        apiKey: 'fixture'
      });
      return await adapter.generate({
        transcript: [{ role: 'user', content: '制作 PPT' }],
        tools: [{ id: 'office.use' }],
        stream: true,
        onDelta: (delta) => deltas.push(delta)
      });
    } finally {
      remote.mockRestore();
    }
  }

  function anthropicOfficeStream() {
    const text = '正在制作演示文稿 📊，缺失值标记为 \uFFFD。';
    const args = JSON.stringify({
      operation: 'create',
      arguments: { title: '季度汇报', format: 'pptx' }
    });
    const frames = [
      eventFrame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      eventFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
      eventFrame('content_block_stop', { index: 0 }),
      eventFrame('content_block_start', {
        index: 1,
        content_block: { type: 'tool_use', id: 'tu_ppt', name: 'office.use', input: {} }
      }),
      eventFrame('content_block_delta', {
        index: 1,
        delta: { type: 'input_json_delta', partial_json: args }
      }),
      eventFrame('content_block_stop', { index: 1 }),
      eventFrame('message_delta', { delta: { stop_reason: 'tool_use' } }),
      eventFrame('message_stop', {})
    ];
    const bytes = Buffer.from(frames.map(({ data }) => `data: ${data}\n\n`).join(''));
    return { bytes, text, args };
  }

  it('keeps Office arguments out of Anthropic text split inside UTF-8 characters', async () => {
    const { bytes, text, args } = anthropicOfficeStream();
    const deltas: ModelStreamDelta[] = [];
    const result = await streamAnthropicBytes(bytes, deltas);
    expect(deltas.map((delta) => delta.text).join('')).toBe(text);
    expect(deltas.map((delta) => delta.toolCall?.arguments).join('')).toBe(args);
    expect(result.content).toBe(text);
    expect(result.toolCalls).toEqual([{ id: 'tu_ppt', name: 'office.use', arguments: args }]);
  });

  it('assembles Gemini streamGenerateContent chunks with usage', async () => {
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        '{"candidates":[{"content":{"parts":[{"text":"hel"}],"role":"model"},"index":0}]}',
        '{"candidates":[{"content":{"parts":[{"text":"lo"}],"role":"model"},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2,"totalTokenCount":6}}'
      ])
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'gemini-test',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(mock.requests[0]!.url).toBe('/v1beta/models/gemini-test:streamGenerateContent?alt=sse');
    expect(deltas.map((delta) => delta.text).filter(Boolean)).toEqual(['hel', 'lo']);
    expect(result).toMatchObject({
      content: 'hello',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 }
    });
  });

  describe('Gemini function call ids', () => {
    interface Call {
      part: { functionCall: { name: string; args: object } };
      name: string;
      arguments: string;
    }
    const weather: Call = {
      part: { functionCall: { name: 'get_weather', args: { city: 'Paris' } } },
      name: 'get_weather',
      arguments: '{"city":"Paris"}'
    };
    const time: Call = {
      part: { functionCall: { name: 'get_time', args: { tz: 'UTC' } } },
      name: 'get_time',
      arguments: '{"tz":"UTC"}'
    };
    const frame = (parts: Call['part'][], last = false) =>
      JSON.stringify({
        candidates: [
          {
            content: { parts, role: 'model' },
            ...(last ? { finishReason: 'STOP' } : {}),
            index: 0
          }
        ],
        ...(last
          ? {
              usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 }
            }
          : {})
      });

    // With no provider ID, each function-call part is a separate invocation.
    const withoutIds = (calls: { name: string; arguments: string }[]) =>
      calls.map(({ name, arguments: args }) => ({ name, arguments: args }));
    it.each([
      { label: 'parallel calls in separate frames', groups: [[weather], [time]] },
      { label: 'parallel calls in one frame', groups: [[weather, time]] },
      { label: 'two identical calls in one frame', groups: [[weather, weather]] },
      { label: 'two identical calls in separate frames', groups: [[weather], [weather]] },
      { label: 'a single call', groups: [[weather]] }
    ])('gives $label distinct ids within the response', async ({ groups }) => {
      const frames = groups.map((calls, index) =>
        frame(
          calls.map((call) => call.part),
          index === groups.length - 1
        )
      );
      const mock = await mockServer((_request, response) => respondSse(response, frames));
      const gemini = new GeminiGenerateContentModelAdapter({
        baseUrl: mock.baseUrl,
        model: 'gemini-test',
        apiKey: 'k'
      });
      const calls = withoutIds(groups.flat());
      const deltas: ModelStreamDelta[] = [];
      const { toolCalls, finishReason } = await gemini.generate({
        transcript: [{ role: 'user', content: 'use the tools' }],
        tools: [{ id: 'get_weather' }, { id: 'get_time' }],
        stream: true,
        onDelta: (delta) => deltas.push(delta)
      });
      expect(withoutIds(toolCalls)).toEqual(calls);
      expect(finishReason).toBe('tool_calls');
      expect(deltas.flatMap((delta) => (delta.toolCall ? [delta.toolCall] : []))).toEqual(
        toolCalls.map((call, index) => ({ index, ...call }))
      );

      // The governed stream keys its blocks by call id, so a repeat fails the whole turn.
      const governed = new GovernedLlmAdapter({ gemini: { name: 'gemini' } }, () => ({
        id: 'gemini',
        generate: (request) => gemini.generate(request)
      }));
      const blocks = [];
      for await (const chunk of governed.stream({
        provider: 'gemini',
        model: 'gemini-test',
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: 'use the tools' }],
            source: { kind: 'user' }
          })
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Weather by city',
            parameters: { type: 'object', properties: {} }
          },
          {
            name: 'get_time',
            description: 'Time by zone',
            parameters: { type: 'object', properties: {} }
          }
        ]
      }))
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
          blocks.push(chunk.block);
      expect(withoutIds(blocks)).toEqual(calls);
      const ids = [...toolCalls, ...blocks].map((call) => call.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('never reuses a call id across responses, adapter instances or transports', async () => {
      const plain = JSON.parse(frame([weather.part, time.part], true));
      const mock = await mockServer((request, response) =>
        request.url?.includes('alt=sse')
          ? respondSse(response, [frame([weather.part], true)])
          : respondJson(response, plain)
      );
      const options = { baseUrl: mock.baseUrl, model: 'gemini-test', apiKey: 'k' };
      // A second instance stands in for a restarted process.
      const adapters = [
        new GeminiGenerateContentModelAdapter(options),
        new GeminiGenerateContentModelAdapter(options)
      ];
      const ids: string[] = [];
      for (const gemini of adapters) {
        for (const stream of [false, true]) {
          const { toolCalls } = await gemini.generate({
            transcript: [{ role: 'user', content: 'use the tools' }],
            tools: [{ id: 'get_weather' }, { id: 'get_time' }],
            ...(stream ? { stream: true } : {})
          });
          ids.push(...toolCalls.map((call) => call.id));
        }
      }
      // One call per streamed response, two per plain response.
      expect(ids).toHaveLength(6);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids)
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });
  });

  it('keeps Gemini stream chunks that repeat the text already received', async () => {
    // Gemini streams deltas: a repeated token starts with the text so far.
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        '{"candidates":[{"content":{"parts":[{"text":"恭喜"}],"role":"model"},"index":0}]}',
        '{"candidates":[{"content":{"parts":[{"text":"恭喜"}],"role":"model"},"index":0}]}',
        '{"candidates":[{"content":{"parts":[{"text":"！"}],"role":"model"},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":3,"totalTokenCount":7}}'
      ])
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'gemini-test',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(deltas.map((delta) => delta.text).filter(Boolean)).toEqual(['恭喜', '恭喜', '！']);
    expect(result).toMatchObject({ content: '恭喜恭喜！', toolCalls: [], finishReason: 'stop' });
  });

  it('assembles OpenAI Responses deltas and the completed payload', async () => {
    const mock = await mockServer((_request, response) =>
      respondSse(response, [
        {
          event: 'response.output_text.delta',
          data: '{"type":"response.output_text.delta","delta":"hel"}'
        },
        {
          event: 'response.output_text.delta',
          data: '{"type":"response.output_text.delta","delta":"lo"}'
        },
        {
          event: 'response.completed',
          data: '{"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hello"}]},{"type":"function_call","call_id":"call_7","name":"test.echo","arguments":"{\\"text\\":\\"x\\"}"}],"usage":{"input_tokens":2,"output_tokens":3,"total_tokens":5}}}'
        }
      ])
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    const deltas: ModelStreamDelta[] = [];
    const result = await adapter.generate({
      transcript: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    });
    expect(mock.requests[0]!.body?.['stream']).toBe(true);
    expect(deltas.map((delta) => delta.text).filter(Boolean)).toEqual(['hel', 'lo']);
    expect(result).toMatchObject({
      content: 'hello',
      toolCalls: [{ id: 'call_7', name: 'test.echo', arguments: '{"text":"x"}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 }
    });
  });
});

describe('truncation and refusal per protocol', () => {
  it('rejects Anthropic stop_reason=max_tokens as truncated with usage', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        stop_reason: 'max_tokens',
        content: [{ type: 'text', text: 'partial anthropic answer' }],
        usage: { input_tokens: 5, output_tokens: 8192 }
      })
    );
    const adapter = new AnthropicMessagesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected truncated failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_truncated', ['partial anthropic answer']);
        expect((error as ProviderHttpError).usage).toEqual({
          promptTokens: 5,
          completionTokens: 8192,
          totalTokens: 8197
        });
      }
    );
  });

  it('rejects Gemini finishReason=MAX_TOKENS as truncated with usage', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        candidates: [
          { finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'gemini chunk' }] } }
        ],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 100, totalTokenCount: 103 }
      })
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected truncated failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_truncated', ['gemini chunk']);
        expect((error as ProviderHttpError).usage).toEqual({
          promptTokens: 3,
          completionTokens: 100,
          totalTokens: 103
        });
      }
    );
  });

  it('rejects Responses incomplete max_output_tokens as truncated', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'cut off text' }] }],
        usage: { input_tokens: 2, output_tokens: 50, total_tokens: 52 }
      })
    );
    const adapter = new OpenAIResponsesModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected truncated failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_truncated', ['cut off text']);
        expect((error as ProviderHttpError).usage).toEqual({
          promptTokens: 2,
          completionTokens: 50,
          totalTokens: 52
        });
      }
    );
  });

  it('rejects OpenAI finish_reason=content_filter as refused with usage', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        choices: [{ finish_reason: 'content_filter', message: { content: 'filtered body' } }],
        usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 }
      })
    );
    const adapter = new OpenAIChatModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected refused failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_refused', ['filtered body']);
        expect((error as ProviderHttpError).usage).toEqual({
          promptTokens: 4,
          completionTokens: 6,
          totalTokens: 10
        });
      }
    );
  });

  it('rejects Gemini finishReason=SAFETY as refused', async () => {
    const mock = await mockServer((_request, response) =>
      respondJson(response, {
        candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: 'unsafe body' }] } }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 }
      })
    );
    const adapter = new GeminiGenerateContentModelAdapter({
      baseUrl: mock.baseUrl,
      model: 'm',
      apiKey: 'k'
    });
    await adapter.generate({ transcript: [{ role: 'user', content: 'x' }], tools: [] }).then(
      () => {
        throw new Error('expected refused failure');
      },
      (error: unknown) => {
        expectPublicFailure(error, 'provider_refused', ['unsafe body']);
      }
    );
  });
});

describe('parameter profiles at the serialized provider boundary', () => {
  it.each([
    ['openai.chat', 'reasoning_effort'],
    ['openai.responses', 'reasoning.effort'],
    ['anthropic.messages', 'output_config.effort'],
    ['gemini.generate_content', 'generationConfig.thinkingConfig.thinkingLevel'],
    ['ark.chat', 'thinking.type']
  ])(
    'sends body, header and query settings for %s while preserving authentication',
    async (protocol, path) => {
      const mock = await mockServer((_request, response) =>
        respondJson(response, {
          choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
          content: [{ type: 'text', text: 'done' }],
          stop_reason: 'end_turn',
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'done' }] } }]
        })
      );
      const profile: ModelParameterProfile = {
        revision: 'wire-1',
        controls: [
          {
            id: 'reasoning.effort',
            label: 'Reasoning',
            widget: 'select',
            default: 'high',
            options: [{ value: 'high', label: 'High' }],
            bindings: [
              { target: 'body', path: path! },
              { target: 'header', path: 'X-Model-Tier' },
              { target: 'query', path: 'service_tier' }
            ]
          }
        ]
      };
      const client = createProviderModelClient({
        protocol: protocol!,
        baseUrl: mock.baseUrl,
        model: 'sealed-model',
        apiKey: 'fixture-key',
        parameters: { protocol: protocol!, profile, selections: {} }
      });
      await client.generate({
        transcript: [{ role: 'user', content: 'preserve this prompt' }],
        tools: []
      });
      expect(mock.requests).toHaveLength(1);
      const request = mock.requests[0]!;
      let value: unknown = request.body;
      for (const part of path!.split('.')) value = (value as Record<string, unknown>)[part];
      expect(value).toBe('high');
      expect(request.headers['x-model-tier']).toBe('high');
      expect(request.url).toContain('service_tier=high');
      const auth =
        protocol === 'anthropic.messages'
          ? 'x-api-key'
          : protocol === 'gemini.generate_content'
            ? 'x-goog-api-key'
            : 'authorization';
      expect(request.headers[auth]).toBe(
        auth === 'authorization' ? 'Bearer fixture-key' : 'fixture-key'
      );
      expect(JSON.stringify(request.body)).toContain('preserve this prompt');
    }
  );
});

it('rechecks the local provider send fence after the inference reservation awaits', async () => {
  const transport = await mockServer((_request, response) =>
    respondJson(response, { error: { code: 'unexpected_send' } }, 503)
  );
  const adapter = new OpenAIChatModelAdapter({
    baseUrl: transport.baseUrl,
    model: 'm',
    apiKey: 'isolated-key'
  });
  let allowed = true,
    entered = 0;
  await expect(
    adapter.generate({
      transcript: [{ role: 'user', content: 'private text' }],
      tools: [],
      beforeDispatch: async () => {
        if (!allowed) throw new Error('files_read_denied');
      },
      beforeInferenceDispatch: async () => {
        entered++;
        await Promise.resolve();
        allowed = false;
      }
    })
  ).rejects.toThrow('files_read_denied');
  expect(entered).toBe(1);
  expect(transport.requests).toHaveLength(0);
});

it('does not retry a local provider transmission after file permission is revoked', async () => {
  let allowed = true,
    entered = 0;
  const transport = await mockServer((_request, response) => {
    allowed = false;
    respondJson(
      response,
      { error: { code: '1210', message: 'max_tokens参数非法：限制数值范围[1,131072]' } },
      400
    );
  });
  const adapter = new OpenAIChatModelAdapter({
    baseUrl: transport.baseUrl,
    model: 'm',
    apiKey: 'isolated-key',
    requestedOutputTokens: 256000
  });
  await expect(
    adapter.generate({
      transcript: [{ role: 'user', content: 'private text' }],
      tools: [],
      beforeDispatch: async () => {
        if (!allowed) throw new Error('files_read_denied');
      },
      beforeInferenceDispatch: async () => {
        entered++;
      }
    })
  ).rejects.toThrow('files_read_denied');
  expect(entered).toBe(1);
  expect(transport.requests).toHaveLength(1);
});
