import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { catalogAssetKind, catalogSearchTool } from '@keeco/contracts';

export const modelId = 'harness-storage-fixture';
const answer = 'HARNESS_STORAGE_COMPLETE';
const steps = 30;
const toolId = (step) => 'index_' + String(step).padStart(2, '0');

// Synthetic usage exercises accounting without deriving billed tokens from host timings or IDs.
export function usageAt(step, growing) {
  const prior = step - 1;
  const prompt = step ? 4096 + 64 * prior + (growing ? 4 * prior * step : 0) : 128;
  const completion = step && step < steps ? 32 + (growing ? 8 * step : 0) : 8;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 0 }
  };
}

export function reply(stream, step, message, usage) {
  const base = { id: 'storage_' + step, model: modelId };
  const finish = message.tool_calls ? 'tool_calls' : 'stop';
  if (!stream)
    return Response.json({
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: finish }],
      usage
    });
  const frames = [
    { choices: [{ index: 0, delta: message, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    { choices: [], usage }
  ];
  return new Response(
    frames
      .map(
        (frame) =>
          'data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', ...frame }) + '\n\n'
      )
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }
  );
}

export function resourceSearches({
  kind,
  kinds = kind ? [kind] : catalogAssetKind.options,
  ...args
}) {
  return kinds.map((domain) => [catalogSearchTool(domain), args]);
}

export function toolRound(body, step, calls, requests) {
  const tool_calls = requests.map(([name, args], index) => {
    const wire = name.replaceAll('.', '_');
    assert(
      body.tools.some((tool) => tool.function.name === wire),
      'Missing definition: ' + name
    );
    const id = 'step_' + step + '_' + index;
    calls.push({ id, name, step });
    return {
      ...(body.stream ? { index } : {}),
      id,
      type: 'function',
      function: { name: wire, arguments: JSON.stringify(args) }
    };
  });
  return reply(
    body.stream,
    step,
    { role: 'assistant', content: '', tool_calls },
    usageAt(step, false)
  );
}

// Parallel results need not be recorded in the order of the model's calls.
export function roundResults(body, calls) {
  return calls
    .filter((call) => call.step === calls.at(-1).step)
    .map(({ id }) => {
      const result = body.messages.findLast((m) => m.role === 'tool' && m.tool_call_id === id);
      assert(result, 'Missing receipt: ' + id);
      return JSON.parse(result.content.split('Receipt callId:')[0]);
    });
}

export function createScriptedInference({ growing = false, delayMs = 60 } = {}) {
  assert(Number.isSafeInteger(delayMs) && delayMs >= 0);
  const requests = new Map();
  return {
    modelId,
    protocol: 'openai.chat',
    contextLength: 131072,
    maxOutputTokens: 4096,
    // A numeric search term can match fragments of randomly generated catalog IDs.
    prompt: 'Read twenty-nine pages of the current run receipt index, then report ' + answer + '.',
    answer,
    async request(body, signal, identity) {
      if (!identity?.purpose)
        return Response.json(
          { error: { message: 'Missing fixture request purpose' } },
          { status: 400 }
        );
      if (identity.purpose !== 'model')
        return reply(
          body.stream,
          0,
          { role: 'assistant', content: 'Receipt index' },
          usageAt(0, false)
        );
      const digests = requests.get(identity.runId) ?? [];
      const step = digests.length + 1;
      if (
        !identity.runId ||
        step > steps ||
        !body.tools?.some((tool) => tool.function?.name === 'agent_result')
      )
        return Response.json(
          { error: { message: 'Unexpected fixture run, step or tool surface' } },
          { status: 400 }
        );
      digests.push(createHash('sha256').update(JSON.stringify(body)).digest('hex'));
      requests.set(identity.runId, digests);
      const message = { role: 'assistant', content: answer };
      if (step < steps) {
        // The index excludes index calls. Two-digit offsets keep every empty tool receipt the same size.
        message.content = 'x'.repeat(growing ? 32 * step : 32);
        message.tool_calls = [
          {
            ...(body.stream ? { index: 0 } : {}),
            id: toolId(step),
            type: 'function',
            function: {
              name: 'agent_result',
              arguments: JSON.stringify({ part: 'index', offset: step + 9, limit: 1 })
            }
          }
        ];
      }
      await delay(delayMs, undefined, { signal });
      return reply(body.stream, step, message, usageAt(step, growing));
    },
    verify({ turns, tools, providerCalls }) {
      assert.equal(turns.length, 1);
      assert.equal(turns[0].status, 'succeeded');
      assert.equal(turns[0].final.trim(), answer);
      const main = providerCalls.filter((call) => call.purpose === 'model');
      assert.equal(main.length, steps);
      const requestDigests = requests.get(turns[0].runId);
      assert.equal(requestDigests?.length, steps);
      assert.equal(tools.length, steps - 1);
      assert.equal(new Set(main.map((call) => call.callId)).size, steps);
      assert.equal(new Set(main.map((call) => call.attemptId)).size, steps);
      let inputTokens = 0;
      let outputTokens = 0;
      for (const [i, call] of main.entries()) {
        assert.equal(call.runId, turns[0].runId);
        assert(call.callId && call.attemptId);
        assert.equal(call.status, 200);
        const usage = usageAt(i + 1, growing);
        assert.equal(call.usage?.input, usage.prompt_tokens);
        assert.equal(call.usage?.output, usage.completion_tokens);
        assert.equal(call.usage?.total, usage.total_tokens);
        inputTokens += usage.prompt_tokens;
        outputTokens += usage.completion_tokens;
        if (i === 0) continue;
        const tool = tools[i - 1];
        assert.equal(tool.callId, 'tool:' + toolId(i));
        assert.equal(tool.name, 'agent.result');
        assert.equal(tool.part, 'index');
        assert.equal(tool.offset, i + 9);
        assert.equal(tool.ok, true);
        assert.equal(call.toolMessages.at(-1)?.callId, toolId(i));
      }
      return {
        synthetic: true,
        growing,
        delayMs,
        steps,
        requestDigests,
        toolCalls: tools.length,
        inputTokens,
        outputTokens
      };
    },
    async close() {
      requests.clear();
    }
  };
}
