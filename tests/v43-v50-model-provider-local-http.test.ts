/**
 * V43/V45–V50 verification cases: model provider adapter behavior against a
 * LOCAL HTTP/SSE fixture (handoff §21.3; §27 R11 item 8: 模型本地 HTTP/SSE
 * 夹具覆盖实时流、usage、tool calls、取消、绑定/鉴权). WRITTEN, NOT RUN —
 * the unified verification phase executes these.
 *
 * What is real here: the OpenAIChatModelAdapter under test is the production
 * adapter — real fetch, real SSE framing, real abort/timeout signal plumbing,
 * real bearer authentication — and the peer is a genuine node:http server on
 * loopback speaking the OpenAI Chat Completions wire shape with REAL inter-
 * chunk timers. No request is stubbed at the adapter boundary.
 *
 * - V43: the factory maps protocol → adapter per binding; a replaced binding
 *   yields a fresh client (registration/replacement semantics).
 * - V45: LIVE streaming — deltas arrive on the server's write schedule (wall
 *   time between first and last delta), text/reasoning/tool-call fragments
 *   map with ids, concatenated arguments and order intact, usage and the
 *   wire binding (path, bearer key, body.model/stream/stream_options/tools)
 *   are all asserted from the server's recorded request. A non-stream JSON
 *   control runs through the same adapter.
 * - V46: multimodal input is detected and EXPLICITLY refused for translation
 *   (provider_native_required) — images are never silently dropped, and the
 *   native plan carries no fallback retry.
 * - V47: a hard transport cut rejects with the tokens burned before the cut
 *   attached EXACTLY once and exactly ONE request on the wire (不盲重发,
 *   不重复收费); an early [DONE] after finish_reason=length settles
 *   provider_truncated with usage counted once (15, never 30).
 * - V48: a wrong bearer key is a TERMINAL 401 (one request, no Echo/worker
 *   bypass), and the factory fails closed for unknown and non-language
 *   protocols.
 * - V49: credential rotation — the old adapter gets a terminal 401, a fresh
 *   adapter with the new credential succeeds, the wire saw old-then-new, and
 *   no error message carries key material.
 * - V50: caller abort reaches the TRANSPORT — provider_cancelled, one
 *   request, and the server observed the client closing the socket before
 *   the response finished (server-side cancellation evidence).
 *
 * V44 (ctx.llm 权限/配额/计费) is carried by the governed llm.stream probe in
 * tests/v35-v60-tools-models-context-agent.test.ts and the
 * model-gateway metering suites; the mapping ledger records the pointer.
 */
import { describe, expect, it } from 'vitest';
import {
  AnthropicMessagesModelAdapter,
  OpenAIChatModelAdapter,
  ProviderHttpError,
  createProviderModelClient,
  inspectRequest,
  planProtocolExecution
} from '@keeco/agent-runtime';
import type { ModelGenerateRequest, ModelStreamDelta } from '@keeco/agent-runtime';
import { startModelHttpFixture, untilModel } from './fixtures/model-http/server.js';
import type {
  ModelFixtureBehavior,
  ModelFixtureFrame,
  ModelHttpFixture
} from './fixtures/model-http/server.js';

const FIXTURE_MODEL = 'fixture-model';

function adapterFor(
  fixture: ModelHttpFixture,
  apiKey: string,
  overrides: { timeoutMs?: number } = {}
): OpenAIChatModelAdapter {
  return new OpenAIChatModelAdapter({
    baseUrl: fixture.baseUrl,
    model: FIXTURE_MODEL,
    apiKey,
    ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs })
  });
}

function generateRequest(
  overrides: {
    stream?: boolean;
    onDelta?: (delta: ModelStreamDelta) => void;
    signal?: AbortSignal;
  } = {}
): ModelGenerateRequest {
  return {
    transcript: [{ role: 'user', content: 'What is the weather in Berlin?' }],
    tools: [
      {
        id: 'get_weather',
        description: 'Look up the current weather for a city',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          additionalProperties: false
        }
      }
    ],
    instructions: ['You are a fixture-guided assistant.'],
    ...(overrides.stream === undefined ? {} : { stream: overrides.stream }),
    ...(overrides.onDelta === undefined ? {} : { onDelta: overrides.onDelta }),
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal })
  };
}

const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => null,
    (error: unknown) => error
  );

describe('V43 — adapter 注册替换（协议→适配器工厂）', () => {
  it('each binding builds the protocol-correct adapter; a replaced binding yields a fresh client', () => {
    const binding = (protocol: string) => ({
      baseUrl: 'http://127.0.0.1:9',
      model: 'fixture-model',
      apiKey: 'fixture-key',
      protocol,
      id: `client:${protocol}`
    });
    const chat = createProviderModelClient(binding('openai.chat'));
    expect(chat).toBeInstanceOf(OpenAIChatModelAdapter);
    expect(chat.id).toBe('client:openai.chat');
    // 替换: the next binding produces a NEW client instance — no process-wide
    // registration survives a swap, so a stale adapter can never keep serving.
    const replacement = createProviderModelClient(binding('openai.chat'));
    expect(replacement).not.toBe(chat);
    expect(replacement.id).toBe('client:openai.chat');
    const ark = createProviderModelClient(binding('ark.chat'));
    expect(ark).toBeInstanceOf(OpenAIChatModelAdapter);
    expect(ark).not.toBe(chat);
    const claude = createProviderModelClient(binding('anthropic.messages'));
    expect(claude).toBeInstanceOf(AnthropicMessagesModelAdapter);
    expect(claude.id).toBe('client:anthropic.messages');
  });
});

describe('V45 — 模型生成正文/工具调用/流式片段（本地 HTTP/SSE 夹具）', () => {
  it('live SSE delivers deltas on the server write schedule with ids, arguments, order and usage mapped; binding on the wire is asserted', async () => {
    const fixture = await startModelHttpFixture({
      apiKey: 'v45-live-key',
      behavior: {
        kind: 'stream',
        frames: [
          { type: 'reasoning', text: 'Pondering ' },
          { type: 'text', text: 'Hello' },
          { type: 'text', text: ' world' },
          { type: 'toolCall', index: 0, id: 'call_w1', name: 'get_weather', arguments: '{"city":' },
          { type: 'toolCall', index: 0, arguments: '"Berlin"}' },
          { type: 'finish', reason: 'tool_calls' },
          { type: 'usage', promptTokens: 11, completionTokens: 7, totalTokens: 18 }
        ],
        interChunkDelayMs: 30,
        end: 'done'
      } satisfies ModelFixtureBehavior
    });
    try {
      const adapter = adapterFor(fixture, 'v45-live-key');
      const deltas: ModelStreamDelta[] = [];
      const times: number[] = [];
      const turn = await adapter.generate(
        generateRequest({
          stream: true,
          onDelta: (delta) => {
            deltas.push(delta);
            times.push(performance.now());
          }
        })
      );
      // 实时流: five deltas spread over the server's real write schedule — a
      // buffered-at-end fake would land them in one instant.
      expect(deltas.length).toBe(5);
      const span = times[times.length - 1]! - times[0]!;
      expect(span).toBeGreaterThanOrEqual(4 * 30 - 20);
      // 片段映射: reasoning, then text, then tool-call fragments per index.
      expect(deltas[0]).toEqual({ reasoning: 'Pondering ' });
      expect(deltas[1]).toEqual({ text: 'Hello' });
      expect(deltas[2]).toEqual({ text: ' world' });
      expect(deltas[3]).toEqual({
        toolCall: { index: 0, id: 'call_w1', name: 'get_weather', arguments: '{"city":' }
      });
      expect(deltas[4]).toEqual({
        toolCall: { index: 0, id: 'call_w1', name: 'get_weather', arguments: '"Berlin"}' }
      });
      // 最终结果正确映射: assembled content/reasoning, the tool call's id,
      // concatenated argument fragments and order, finish reason and usage.
      expect(turn.content).toBe('Hello world');
      expect(turn.reasoning).toBe('Pondering ');
      expect(turn.toolCalls).toEqual([
        { id: 'call_w1', name: 'get_weather', arguments: '{"city":"Berlin"}' }
      ]);
      expect(turn.finishReason).toBe('tool_calls');
      expect(turn.usage).toEqual({ promptTokens: 11, completionTokens: 7, totalTokens: 18 });
      // 绑定/鉴权: the server recorded the exact binding the adapter sent.
      expect(fixture.requests.length).toBe(1);
      const seen = fixture.requests[0]!;
      expect(seen.method).toBe('POST');
      expect(seen.path).toBe('/v1/chat/completions');
      expect(seen.authorization).toBe('Bearer v45-live-key');
      expect(seen.body['model']).toBe(FIXTURE_MODEL);
      expect(seen.body['stream']).toBe(true);
      expect(
        (seen.body['stream_options'] as { include_usage?: boolean } | undefined)?.include_usage
      ).toBe(true);
      expect(JSON.stringify(seen.body['tools'])).toContain('get_weather');
      const messages = seen.body['messages'] as { role: string; content: string }[];
      expect(messages[0]?.role).toBe('system');
      expect(messages[0]?.content).toContain('fixture-guided');
      expect(messages.some((m) => m.role === 'user' && m.content.includes('Berlin'))).toBe(true);

      // Non-stream control through the SAME adapter: one JSON turn, no deltas.
      fixture.setBehavior({
        kind: 'json',
        content: 'Hello world',
        finishReason: 'stop',
        usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 }
      } satisfies ModelFixtureBehavior);
      let jsonDeltas = 0;
      const jsonTurn = await adapter.generate(
        generateRequest({ onDelta: () => (jsonDeltas += 1) })
      );
      expect(jsonDeltas).toBe(0);
      expect(jsonTurn).toMatchObject({
        content: 'Hello world',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 }
      });
      expect(fixture.requests.length).toBe(2);
      expect(fixture.requests[1]!.body['stream']).toBe(false);
      expect(fixture.requests[1]!.body['stream_options']).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });
});

describe('V46 — 不支持的多模态输入明确拒绝', () => {
  it('image-bearing requests refuse translation (provider_native_required); the native plan keeps them intact with no fallback retry', () => {
    const withImage = {
      model: 'fixture-model',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
          ]
        }
      ]
    };
    const inspection = inspectRequest(withImage);
    expect(inspection.modalities).toContain('image');
    expect(inspection.nativeRequired).toBe(true);
    // The chat→messages edge translates text, but this request must stay
    // native: translating would DROP the image, so it refuses explicitly —
    // never a silent text-only downgrade.
    let refusal: unknown;
    try {
      planProtocolExecution({
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'anthropic.messages',
        body: withImage
      });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ProviderHttpError);
    expect((refusal as ProviderHttpError).code).toBe('provider_native_required');
    // The refusal is about the MODALITY, not the edge: text-only still
    // translates on the same pair.
    const textPlan = planProtocolExecution({
      ingressProtocol: 'openai.chat',
      upstreamProtocol: 'anthropic.messages',
      body: { messages: [{ role: 'user', content: 'plain text' }] }
    });
    expect(textPlan.mode).toBe('translated');
    // Same-protocol keeps the multimodal body native and whole, with NO
    // fallback protocol queue — a failed native call never retries another.
    const nativePlan = planProtocolExecution({
      ingressProtocol: 'openai.chat',
      upstreamProtocol: 'openai.chat',
      body: withImage
    });
    expect(nativePlan.mode).toBe('native');
    expect(nativePlan.fallbackProtocols).toEqual([]);
  });
});

describe('V47 — 模型流式中断与重试纪律', () => {
  it('a hard transport cut rejects with the burned usage attached exactly once and exactly ONE request — no blind resend', async () => {
    const fixture = await startModelHttpFixture({
      apiKey: 'v47-cut-key',
      behavior: {
        kind: 'stream',
        frames: [
          { type: 'text', text: 'partial ' },
          { type: 'text', text: 'answer' },
          { type: 'usage', promptTokens: 5, completionTokens: 5, totalTokens: 10 }
        ],
        interChunkDelayMs: 20,
        end: 'destroy'
      } satisfies ModelFixtureBehavior
    });
    try {
      const adapter = adapterFor(fixture, 'v47-cut-key', { timeoutMs: 5_000 });
      const failure = await failureOf(adapter.generate(generateRequest({ stream: true })));
      expect(failure).toBeInstanceOf(ProviderHttpError);
      const error = failure as ProviderHttpError;
      expect(error.code).toBe('provider_stream_interrupted');
      // 不重复收费: the tokens burned before the cut are reported, once.
      expect(error.usage).toMatchObject({ totalTokens: 10 });
      // 不盲重发: one transport attempt on the wire — no automatic retry and
      // no second output mixed into a turn.
      expect(fixture.requests.length).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it('an early [DONE] after finish_reason=length settles provider_truncated with usage counted once (15, never 30)', async () => {
    const fixture = await startModelHttpFixture({
      apiKey: 'v47-len-key',
      behavior: {
        kind: 'stream',
        frames: [
          { type: 'text', text: 'truncated partial' },
          { type: 'finish', reason: 'length' },
          { type: 'usage', promptTokens: 5, completionTokens: 10, totalTokens: 15 }
        ],
        interChunkDelayMs: 15,
        end: 'done'
      } satisfies ModelFixtureBehavior
    });
    try {
      const adapter = adapterFor(fixture, 'v47-len-key');
      const failure = await failureOf(adapter.generate(generateRequest({ stream: true })));
      expect(failure).toBeInstanceOf(ProviderHttpError);
      const error = failure as ProviderHttpError;
      expect(error.code).toBe('provider_truncated');
      // The usage frame is accounted EXACTLY once — a double-counting merge
      // would report 30.
      expect(error.usage).toEqual({ promptTokens: 5, completionTokens: 10, totalTokens: 15 });
      // 截断不重发: truncation is terminal; the adapter never re-issues the
      // request to "finish" the completion.
      expect(fixture.requests.length).toBe(1);
    } finally {
      await fixture.close();
    }
  });
});

describe('V48 — 缺凭据（不使用 Worker 身份或 Echo 绕过）', () => {
  it('a wrong bearer key is a terminal 401: one request, provider_http_error, no fallback answer', async () => {
    const fixture = await startModelHttpFixture({
      apiKey: 'v48-real-key',
      behavior: { kind: 'json', content: 'never reached' } satisfies ModelFixtureBehavior
    });
    try {
      const adapter = adapterFor(fixture, 'v48-wrong-key');
      const failure = await failureOf(adapter.generate(generateRequest()));
      expect(failure).toBeInstanceOf(ProviderHttpError);
      const error = failure as ProviderHttpError;
      expect(error.code).toBe('provider_authentication_failed');
      expect(error.status).toBe(401);
      // Terminal: exactly one request, no credential-probing retries and no
      // silent Echo/worker-identity substitute that would fabricate a reply.
      expect(fixture.requests.length).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it('the factory fails closed for unknown and non-language protocols — never an Echo substitute', () => {
    const base = { baseUrl: 'http://127.0.0.1:9', model: 'fixture-model', apiKey: 'k' };
    expect(() => createProviderModelClient({ ...base, protocol: 'made.up.protocol' })).toThrow(
      ProviderHttpError
    );
    expect(() => createProviderModelClient({ ...base, protocol: 'made.up.protocol' })).toThrow(
      '不支持的模型协议 made.up.protocol'
    );
    // A KNOWN protocol that is not a language ModelClient (embeddings) still
    // refuses — the catalog never silently degrades to a chat adapter.
    expect(() => createProviderModelClient({ ...base, protocol: 'openai.embeddings' })).toThrow(
      '不是语言模型客户端'
    );
  });
});

describe('V49 — provider 凭据轮换', () => {
  it('after rotation the old credential gets a terminal 401, the new one succeeds, and no key material leaks into errors', async () => {
    const fixture = await startModelHttpFixture({
      apiKey: 'v49-old-key',
      behavior: { kind: 'json', content: 'rotated ok' } satisfies ModelFixtureBehavior
    });
    try {
      const oldAdapter = adapterFor(fixture, 'v49-old-key');
      // Rotate: the provider now expects a different bearer key.
      fixture.setApiKey('v49-new-key');
      const oldFailure = await failureOf(oldAdapter.generate(generateRequest()));
      expect(oldFailure).toBeInstanceOf(ProviderHttpError);
      expect((oldFailure as ProviderHttpError).code).toBe('provider_authentication_failed');
      // 后续请求取合法新凭据: a fresh adapter built from the rotated
      // credential succeeds on the very next request.
      const newAdapter = adapterFor(fixture, 'v49-new-key');
      const turn = await newAdapter.generate(generateRequest());
      expect(turn.content).toBe('rotated ok');
      // The wire saw old-then-new credentials, in order.
      expect(fixture.requests.map((request) => request.authorization)).toEqual([
        'Bearer v49-old-key',
        'Bearer v49-new-key'
      ]);
      // 日志无泄露: the failure message carries no credential material.
      const message = (oldFailure as Error).message;
      expect(message).not.toContain('v49-old-key');
      expect(message).not.toContain('v49-new-key');
    } finally {
      await fixture.close();
    }
  });
});

describe('V50 — 取消模型请求（信号到达底层）', () => {
  it('caller abort settles provider_cancelled with one request and server-side socket-close evidence', async () => {
    const slowFrames: ModelFixtureFrame[] = [];
    for (let i = 0; i < 8; i++) slowFrames.push({ type: 'text', text: `chunk-${i} ` });
    const fixture = await startModelHttpFixture({
      apiKey: 'v50-abort-key',
      behavior: {
        kind: 'stream',
        frames: slowFrames,
        interChunkDelayMs: 120,
        end: 'done'
      } satisfies ModelFixtureBehavior
    });
    try {
      const adapter = adapterFor(fixture, 'v50-abort-key', { timeoutMs: 10_000 });
      const controller = new AbortController();
      let seen = 0;
      const failure = await failureOf(
        adapter.generate(
          generateRequest({
            stream: true,
            signal: controller.signal,
            onDelta: () => {
              seen += 1;
              if (seen === 2) controller.abort();
            }
          })
        )
      );
      // The rejection settles only after the in-flight transport gives up —
      // awaiting the promise IS waiting for the actual settle.
      expect(failure).toBeInstanceOf(ProviderHttpError);
      expect((failure as ProviderHttpError).code).toBe('provider_cancelled');
      expect(seen).toBeGreaterThanOrEqual(2);
      expect(fixture.requests.length).toBe(1);
      // 信号到达底层: the server observed the CLIENT closing the socket
      // before the response finished — the abort crossed the transport, it
      // was not swallowed inside the adapter.
      await untilModel(() => fixture.clientAborts() >= 1);
      expect(fixture.clientAborts()).toBeGreaterThanOrEqual(1);
    } finally {
      await fixture.close();
    }
  });
});
