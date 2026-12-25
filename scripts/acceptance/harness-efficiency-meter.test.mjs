import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { reconcileAttempts, usageFromWire } from './harness-efficiency-usage.mjs';
import { ProviderHttpError } from '@keeco/model-adapters';
import { createModelProviderFetch } from '@keeco/model-gateway';
import {
  openIsolatedInference,
  measureInferenceConnection
} from './harness-efficiency-provider.mjs';
import { observeLocalInference, summarizeInference } from './harness-efficiency-meter.mjs';

const config = {
  protocol: 'openai.chat',
  modelId: 'sample',
  baseUrl: 'https://example.invalid/v1',
  contextLength: 32768,
  maxOutputTokens: 4096,
  requestLimit: 3,
  spendLimitMicros: 500000,
  pricing: { currency: 'USD', inputPer1k: '0.001', outputPer1k: '0.002' }
};

test('requires explicit isolated settings and never returns the upstream credential', async () => {
  const read = (text) => openIsolatedInference(Readable.from([Buffer.from(text)]));
  const open = (settings) => read(JSON.stringify({ settings, apiKey: 'secret-test-key' }));
  await assert.rejects(openIsolatedInference(), /stdin/);
  await assert.rejects(openIsolatedInference({ isTTY: true }), /stdin/);
  await assert.rejects(read(JSON.stringify({ settings: config })), /apiKey/);
  await assert.rejects(read('secret-test-key'), { message: 'Invalid isolated inference input' });
  await assert.rejects(read('a'.repeat(65537)), /Invalid isolated inference input/);
  for (const override of [
    { baseUrl: 'https://example.invalid/?key=secret-test-key' },
    { protocol: 'unknown' },
    { requestLimit: 0 },
    { pricing: {} },
    { spendLimitMicros: 0 },
    { apiKey: 'secret-test-key' }
  ])
    await assert.rejects(open({ ...config, ...override }), /Invalid isolated inference/);
  const upstream = await open(config);
  assert.ok(!JSON.stringify(upstream).includes('secret-test-key'));
  await assert.rejects(
    upstream.request({ model: 'sample', max_tokens: 1 }, new AbortController().signal, {}),
    /acceptance_unverified_attempt/
  );
  await upstream.close();
});

test('compares physical views per run, excludes auxiliary calls and never stores content', async (t) => {
  let identity;
  const meter = await observeLocalInference(
    {
      protocol: config.protocol,
      async request(_body, _signal, ids) {
        assert.equal(ids, identity);
        return Response.json({
          choices: [{ message: { content: 'private-output' } }],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 15 }
          }
        });
      }
    },
    { identify: () => identity }
  );
  t.after(() => meter.close());
  const system = { role: 'system', content: '你是运行记录压缩器' };
  const message = { role: 'user', content: 'private-input' };
  const body = { model: 'a', messages: [system, message], tools: [] };
  const send = async (runId, purpose = 'model') => {
    identity = {
      runId,
      purpose,
      callId: 'call',
      attemptId: String(meter.calls.length),
      private: 'private-meta'
    };
    const response = await fetch(meter.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + meter.apiKey },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, 200);
    await response.text();
    return meter.calls.at(-1);
  };
  assert.equal((await send('a')).continuity.kind, 'first');
  assert.equal((await send('b')).continuity.kind, 'first');
  message.content = 'changed';
  assert.equal((await send('a', 'session-title')).continuity, undefined);
  assert.deepEqual((await send('a')).continuity, {
    kind: 'rewritten',
    reason: 'messages',
    index: 0
  });
  body.messages.push({ role: 'assistant', content: 'answer' });
  assert.equal((await send('a')).continuity.kind, 'continued');
  body.tools.push({ type: 'function', function: { name: 'read', description: 'private-tool' } });
  message.content = 'another-change';
  assert.deepEqual((await send('a')).continuity, {
    kind: 'rewritten',
    reason: 'tools',
    index: 0,
    additional: [{ reason: 'messages', index: 0 }]
  });
  system.content = 'changed-system';
  assert.equal((await send('a')).continuity.reason, 'system');
  body.model = 'b';
  assert.equal((await send('a')).continuity.reason, 'route');
  assert.equal(meter.calls[0].purpose, 'model');
  assert.ok(meter.calls[0].firstByteMs >= 0);
  assert.ok(!/private-|你是运行记录压缩器/.test(JSON.stringify(meter.calls)));
  assert.equal(summarizeInference(meter.calls).uncachedInputTokens, 40);
});

test('missing usage and missing buckets do not become zero-cost tokens', () => {
  const partial = summarizeInference([{ usage: { input: 2, output: 9 } }, { usage: null }]);
  assert.equal(partial.inputTokens, null);
  assert.equal(partial.outputTokens, null);
  assert.equal(partial.cacheReadTokens, null);
  assert.equal(partial.usageReports, 1);
});

test('relays only unbilled transient refusals and never retries or forwards exception text', async (t) => {
  const meter = await observeLocalInference({
    protocol: 'anthropic.messages',
    async request({ started }) {
      throw new ProviderHttpError(
        'provider_http_error',
        529,
        'private',
        started ? { input: 1 } : undefined,
        undefined,
        1200
      );
    }
  });
  t.after(() => meter.close());
  const send = (started) =>
    fetch(meter.baseUrl + '/messages', {
      method: 'POST',
      headers: { 'x-api-key': meter.apiKey },
      body: JSON.stringify({ messages: [], started })
    });
  const res = await send(false);
  assert.equal(res.status, 529);
  assert.equal(res.headers.get('retry-after'), '2');
  assert.equal(await res.text(), '');
  assert.equal((await send(true)).status, 502);
  assert.deepEqual(
    meter.calls.map((c) => c.status),
    [529, 'transport_error']
  );
});

test('observes stream bytes unchanged and separates local refusals from upstream sends', async (t) => {
  const frames = [
    {
      type: 'message_start',
      message: {
        usage: { input_tokens: 7, cache_read_input_tokens: 8, cache_creation_input_tokens: 1 }
      }
    },
    { type: 'message_delta', usage: { output_tokens: 5 } },
    { type: 'message_stop' }
  ]
    .map((part) => 'data: ' + JSON.stringify(part) + '\r\n\r\n')
    .join('');
  const meter = await observeLocalInference({
    protocol: 'anthropic.messages',
    async request(body) {
      if (body.reject) throw Object.assign(new Error(), { dispatched: false });
      return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
    }
  });
  t.after(() => meter.close());
  const local = createModelProviderFetch({ allowPrivate: true });
  const send = (reject) =>
    measureInferenceConnection(() =>
      local(meter.baseUrl + '/messages', {
        method: 'POST',
        headers: { 'x-api-key': meter.apiKey },
        body: JSON.stringify({ reject, messages: [] })
      })
    );
  assert.equal((await send(true)).status, 403);
  const response = await send(false);
  assert.equal(await new Response(response.body).text(), frames);
  assert.ok(Number.isFinite(response.connectMs));
  assert.equal(meter.refusals.length, 1);
  assert.equal(meter.calls.length, 1);
  assert.equal(meter.calls[0].usage.total, 21);
});

test('only cancellation after the terminal event preserves the HTTP status', async (t) => {
  const meter = await observeLocalInference({
    protocol: 'anthropic.messages',
    async request({ terminal }) {
      const body = new globalThis.ReadableStream({
        start(controller) {
          const type = terminal ? 'message_stop' : 'message_start';
          controller.enqueue(
            new TextEncoder().encode('data: ' + JSON.stringify({ type }) + '\n\n')
          );
        }
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
  });
  t.after(() => meter.close());
  for (const terminal of [false, true]) {
    const response = await fetch(meter.baseUrl + '/messages', {
      method: 'POST',
      headers: { 'x-api-key': meter.apiKey },
      body: JSON.stringify({ terminal, messages: [] })
    });
    const reader = response.body.getReader();
    await reader.read();
    await reader.cancel();
    const record = meter.calls.at(-1);
    await t.waitFor(() => assert.notEqual(record.endedAt, undefined));
    assert.equal(record.status, terminal ? 200 : 'canceled');
  }
});

test('matches physical attempts by identity in either arrival order and separates missing pricing', () => {
  const usage = usageFromWire(
    {
      prompt_tokens: 10,
      completion_tokens: 7,
      prompt_tokens_details: { cached_tokens: 5 },
      completion_tokens_details: { reasoning_tokens: 3 }
    },
    'openai.chat'
  );
  const calls = Array.from({ length: 30 }, (_, i) => ({ requestId: 'req' + i, usage }));
  const ledger = calls
    .map(({ requestId }) => ({
      requestId,
      status: 'succeeded',
      currency: 'USD',
      costDecimal: '0.000000000001',
      usage: {
        promptTokens: 10,
        completionTokens: 7,
        totalTokens: 17,
        cacheReadTokens: 5,
        reasoningTokens: 3
      }
    }))
    .reverse();
  const compare = () => reconcileAttempts(calls, ledger, 'openai.chat');
  assert.equal(compare().ok, true);
  assert.equal(compare().matched, 30);
  assert.deepEqual(compare().costs, { USD: '0.000000000030' });
  ledger[0].costDecimal = null;
  assert.equal(compare().unpriced, 1);
  assert.equal(compare().costs, null);
  ledger[0].usage.cacheReadTokens = 2;
  assert.equal(compare().issues.cacheReadTokens, 1);
  ledger[1].errorCode = 'usage_unavailable';
  assert.equal(compare().unknownUsage, 1);
  ledger[2].requestId = ledger[3].requestId;
  assert.equal(compare().issues.duplicate_receipt, 1);
  assert.equal(compare().issues.missing_receipt, 1);
  assert.equal(compare().ok, false);
});

test('normalizes disjoint input and output buckets without double-counting reasoning or cache', () => {
  const check = (protocol, raw, detail) =>
    reconcileAttempts(
      [{ attemptId: 'test', usage: usageFromWire(raw, protocol) }],
      [{ requestId: 'test', status: 'succeeded', usage: detail }],
      protocol
    );
  assert.equal(
    check(
      'anthropic.messages',
      {
        input_tokens: 6,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 1,
        output_tokens: 4
      },
      {
        promptTokens: 10,
        completionTokens: 4,
        totalTokens: 14,
        cacheReadTokens: 3,
        cacheWriteTokens: 1
      }
    ).ok,
    true
  );
  assert.equal(
    check(
      'anthropic.messages',
      { input_tokens: 6, output_tokens: 4 },
      { promptTokens: 6, completionTokens: 4, totalTokens: 10 }
    ).unknownUsage,
    1
  );
  const reads = check(
    'anthropic.messages',
    { input_tokens: 6, cache_read_input_tokens: 3, output_tokens: 4 },
    { promptTokens: 9, completionTokens: 4, totalTokens: 13, cacheReadTokens: 3 }
  );
  assert.equal(reads.ok, true);
  assert.equal(reads.unknownDetails.cacheWriteTokens, 1);
  const gemini = {
    promptTokenCount: 10,
    candidatesTokenCount: 2,
    thoughtsTokenCount: 5,
    totalTokenCount: 17,
    cachedContentTokenCount: 2
  };
  const usage = {
    promptTokens: 10,
    completionTokens: 7,
    totalTokens: 17,
    cacheReadTokens: 2,
    reasoningTokens: 5
  };
  assert.equal(check('gemini.generate_content', gemini, usage).ok, true);
  assert.equal(
    check('gemini.generate_content', gemini, { ...usage, completionTokens: 2 }).issues
      .completionTokens,
    1
  );
});
