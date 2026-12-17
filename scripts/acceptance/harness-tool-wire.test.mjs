import assert from 'node:assert/strict';
import { test } from 'node:test';
import { experiment } from './harness-tool-call.mjs';
import { verifyFragments, verifyWire } from './harness-tool-wire.mjs';

test('both arms preserve their declared tools and load history through each native adapter', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () =>
    assert.fail('Network access in protocol check')
  );
  const plan = experiment();
  const report = await verifyWire(plan);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(report.digest, plan.digest);
  assert.equal(report.scores, null);
  assert.equal(report.modelRequests, 0);
  assert.equal(report.toolExecutions, 0);
  const count = plan.trials.length / 2;
  const expected = Object.fromEntries(
    ['openai.chat', 'openai.responses', 'anthropic.messages', 'gemini.generate_content'].map(
      (protocol) => [protocol, { native: count, indirect: count }]
    )
  );
  assert.deepEqual(report.checked, { json: expected, stream: expected });
  for (const mode of Object.values(report.bodyBytes)) {
    assert.deepEqual(Object.keys(mode), Object.keys(expected));
    for (const { native, indirect } of Object.values(mode)) assert(native > 0 && indirect > 0);
  }
});

test('a complete terminal call cannot conceal a corrupted argument delta', () => {
  const call = { id: 'c', name: 'tools.call', arguments: '{"name":"read","args":{"n":1}}' };
  const parts = [{ ...call, arguments: '{"name":"read","args":{' }, { arguments: '"n":2}}' }];
  assert.throws(() => verifyFragments('openai.responses', parts, call), assert.AssertionError);
});

test('the protocol check rejects a broken load pairing or substituted parameter schema', async () => {
  const { trials } = experiment();
  const load = trials.find((t) => t.arm === 'indirect');
  load.request.transcript[2].toolCallId = 'other_call';
  await assert.rejects(verifyWire({ trials: [load] }), assert.AssertionError);
  const native = trials.find((t) => t.arm === 'native');
  native.request.tools[0].inputSchema = { type: 'string' };
  await assert.rejects(verifyWire({ trials: [native] }), assert.AssertionError);
});
