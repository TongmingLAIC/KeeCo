import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { ReadableStream } from 'node:stream/web';
import { createProviderModelClient, sanitizeOpenAiToolName } from '@keeco/model-adapters';
import { experiment, firstCallError } from './harness-tool-call.mjs';

const protocols = [
  'openai.chat',
  'openai.responses',
  'anthropic.messages',
  'gemini.generate_content'
];

function exchange(protocol, body, trial) {
  const { request, arm, tool, expected } = trial;
  const [prompt, assistant] = request.transcript;
  const indirect = arm === 'indirect';
  const spec = request.tools[0];
  const logical = indirect ? 'tools.call' : tool.name;
  const name = protocol === 'openai.chat' ? sanitizeOpenAiToolName(logical) : logical;
  const description = spec.description;
  const parameters = indirect ? spec.inputSchema : tool.parameters;
  const id = 'reply_1';
  const args = indirect ? { name: tool.name, args: expected } : expected;
  const fn = { name, arguments: JSON.stringify(args) };
  const load = assistant?.toolCalls[0].id;
  const names = { names: [tool.name] };
  const content = JSON.stringify({ loaded: [tool] });
  const history = (call, result) => (indirect ? [call, result] : []);

  switch (protocol) {
    case 'openai.chat':
      assert.deepEqual(body.tools, [
        { type: 'function', function: { name, description, parameters } }
      ]);
      assert.deepEqual(body.messages, [
        prompt,
        ...history(
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: load,
                type: 'function',
                function: { name: 'tools_load', arguments: JSON.stringify(names) }
              }
            ]
          },
          { role: 'tool', tool_call_id: load, content }
        )
      ]);
      return {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id, type: 'function', function: fn }]
            }
          }
        ]
      };
    case 'openai.responses':
      assert.deepEqual(body.tools, [{ type: 'function', name, description, parameters }]);
      assert.deepEqual(body.input, [
        { type: 'message', ...prompt },
        ...history(
          {
            type: 'function_call',
            call_id: load,
            name: 'tools.load',
            arguments: JSON.stringify(names)
          },
          { type: 'function_call_output', call_id: load, output: content }
        )
      ]);
      return { status: 'completed', output: [{ type: 'function_call', call_id: id, ...fn }] };
    case 'anthropic.messages':
      assert.deepEqual(body.tools, [{ name, description, input_schema: parameters }]);
      assert.deepEqual(body.messages, [
        prompt,
        ...history(
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: load, name: 'tools.load', input: names }]
          },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: load, content }] }
        )
      ]);
      return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: args }] };
    case 'gemini.generate_content':
      assert.deepEqual(body.tools, [{ functionDeclarations: [{ name, description, parameters }] }]);
      assert.deepEqual(body.contents, [
        { role: 'user', parts: [{ text: prompt.content }] },
        ...history(
          {
            role: 'model',
            parts: [{ functionCall: { id: load, name: 'tools.load', args: names } }]
          },
          {
            role: 'user',
            parts: [{ functionResponse: { id: load, name: 'tools.load', response: { content } } }]
          }
        )
      ]);
      return {
        candidates: [
          { finishReason: 'STOP', content: { parts: [{ functionCall: { id, name, args } }] } }
        ]
      };
    default:
      throw new Error('Unexpected protocol');
  }
}

function splitArguments(json) {
  const inner = json.indexOf('"args":{');
  const at = inner < 0 ? Math.floor(json.length / 2) : inner + 8;
  return [json.slice(0, at), json.slice(at)];
}

function frames(protocol, reply) {
  if (protocol === 'openai.chat') {
    const { id, type, function: fn } = reply.choices[0].message.tool_calls[0];
    const chunks = splitArguments(fn.arguments).map((part, i) => {
      const call =
        i === 0
          ? { index: 0, id, type, function: { name: fn.name, arguments: part } }
          : { index: 0, function: { arguments: part } };
      return { choices: [{ delta: { tool_calls: [call] } }] };
    });
    return [...chunks, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }];
  }
  if (protocol === 'openai.responses') {
    const item = { ...reply.output[0], id: 'item_1' };
    return [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      ...splitArguments(item.arguments).map((delta) => ({
        type: 'response.function_call_arguments.delta',
        output_index: 0,
        item_id: item.id,
        delta
      })),
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { ...item, status: 'completed' }
      },
      { type: 'response.completed', response: reply }
    ];
  }
  if (protocol === 'anthropic.messages') {
    const [block] = reply.content;
    return [
      { type: 'content_block_start', index: 0, content_block: { ...block, input: {} } },
      ...splitArguments(JSON.stringify(block.input)).map((part) => ({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: part }
      })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' }
    ];
  }
  return [reply];
}

function streamResponse(protocol, reply) {
  const body = new ReadableStream({
    start(controller) {
      for (const frame of frames(protocol, reply)) {
        const bytes = Buffer.from('data: ' + JSON.stringify(frame) + '\n\n');
        // Gemini sends a whole argument object per event. Only its transport splits.
        if (protocol === 'gemini.generate_content') {
          const at = bytes.lastIndexOf('"args":{') + 8;
          controller.enqueue(bytes.subarray(0, at));
          controller.enqueue(bytes.subarray(at));
        } else controller.enqueue(bytes);
      }
      controller.close();
    }
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

export function verifyFragments(protocol, fragments, call) {
  assert.equal(fragments[0]?.name, call.name);
  assert.equal(fragments[0]?.id, call.id);
  const parts = fragments.map((part) => part.arguments).filter(Boolean);
  assert.equal(parts.length, protocol === 'gemini.generate_content' ? 1 : 2);
  // Responses also includes the complete call in the terminal event.
  assert.equal(parts.join(''), call.arguments);
}

async function checkTrials(plan, stream) {
  const checked = {};
  const bodyBytes = {};
  for (const protocol of protocols) {
    const counts = { native: 0, indirect: 0 };
    const bytes = { native: 0, indirect: 0 };
    for (const trial of plan.trials) {
      let dispatched = false;
      const fragments = [];
      const client = createProviderModelClient({
        protocol,
        baseUrl: 'https://fixture.invalid',
        apiKey: 'fixture',
        model: 'fixture',
        modelOutputCapacity: 4096,
        async dispatch(native) {
          assert(!dispatched);
          dispatched = true;
          assert.equal(native.protocol, protocol);
          const encoded = JSON.stringify(native.body);
          bytes[trial.arm] += Buffer.byteLength(encoded);
          const body = JSON.parse(encoded);
          if (protocol !== 'gemini.generate_content') assert.equal(body.stream, stream);
          const reply = exchange(protocol, body, trial);
          return stream ? streamResponse(protocol, reply) : Response.json(reply);
        }
      });
      const turn = await client.generate({
        ...structuredClone(trial.request),
        stream,
        onDelta(delta) {
          if (delta.toolCall) fragments.push(delta.toolCall);
        }
      });
      assert(dispatched);
      assert.equal(turn.toolCalls.length, 1);
      assert.equal(firstCallError(trial, turn.toolCalls[0]), null, protocol + ' ' + trial.id);
      if (stream) verifyFragments(protocol, fragments, turn.toolCalls[0]);
      counts[trial.arm]++;
    }
    checked[protocol] = counts;
    bodyBytes[protocol] = bytes;
  }
  return { checked, bodyBytes };
}

export async function verifyWire(plan = experiment()) {
  assert(plan.trials.length);
  const json = await checkTrials(plan, false);
  const stream = await checkTrials(plan, true);
  return {
    digest: plan.digest,
    mode: 'in-memory protocol check',
    checked: { json: json.checked, stream: stream.checked },
    bodyBytes: { json: json.bodyBytes, stream: stream.bodyBytes },
    modelRequests: 0,
    toolExecutions: 0,
    scores: null
  };
}

if (import.meta.main) console.log(JSON.stringify(await verifyWire(), null, 2));
