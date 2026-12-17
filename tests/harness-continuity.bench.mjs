import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runEfficiency } from '../scripts/acceptance/harness-efficiency-runner.mjs';
import { modelId, reply, usageAt } from './fixtures/harness-efficiency-fixture.mjs';

const output = process.argv[2];
assert(output, 'Pass an output directory');
const attachmentText =
  '测试文本'.repeat(700) + '\n批号 MICA-742，共 37 件。\n' + '测试文本'.repeat(600);
const plan = (completed) => ({
  steps: [
    { text: '读取附件', status: completed ? 'completed' : 'in_progress' },
    { text: '核实批号', status: completed ? 'completed' : 'pending' }
  ]
});
const names = ['tools.load', 'agent.plan', 'session.resource.read', 'agent.result', 'agent.plan'];

for (const enabled of [false, true]) {
  let step = 0;
  let resource;
  let resultBytes;
  let hit = false;
  const upstream = {
    modelId,
    protocol: 'openai.chat',
    contextLength: 131072,
    maxOutputTokens: 4096,
    async close() {},
    async request(body, signal, identity) {
      if (identity.purpose !== 'model')
        return reply(body.stream, 0, { role: 'assistant', content: 'read' }, usageAt(0, false));
      step++;
      assert(step <= 6);
      if (step === 1) {
        const prompt = JSON.stringify(body.messages);
        resource = {
          resourceId: prompt.match(/artifact:[\da-f-]+/i)?.[0],
          versionRef: prompt.match(/sha256:[a-f0-9]{64}/)?.[0]
        };
        assert(resource.resourceId && resource.versionRef);
      }
      const last = body.messages.findLast((m) => m.role === 'tool');
      if (step === 4) {
        assert.equal(last.tool_call_id, 'step_3');
        resultBytes = Buffer.byteLength(last.content);
        if (enabled) {
          assert(resultBytes <= 8192 && !last.content.includes('MICA-742'));
          assert.equal(JSON.parse(last.content).historicalEvidence.read.callId, 'tool:step_3');
        } else assert(resultBytes > 8192);
      }
      if (step === 5) hit = last.tool_call_id === 'step_4' && last.content.includes('MICA-742');
      const args = [
        { names: ['session.resource.read'] },
        plan(false),
        resource,
        { part: 'result', callId: 'step_3', offset: 2750, maxCharacters: 512 },
        plan(true)
      ];
      const message = { role: 'assistant', content: step < 6 ? '' : hit ? 'MICA-742，37' : 'MISS' };
      if (step < 6)
        message.tool_calls = [
          {
            ...(body.stream ? { index: 0 } : {}),
            id: 'step_' + step,
            type: 'function',
            function: {
              name: names[step - 1].replaceAll('.', '_'),
              arguments: JSON.stringify(args[step - 1])
            }
          }
        ];
      await delay(60, undefined, { signal });
      return reply(body.stream, step, message, usageAt(step, false));
    }
  };
  await runEfficiency({
    upstream,
    repeats: 1,
    sessionContinuityVersion: enabled ? 1 : undefined,
    output: join(output, enabled ? 'continuity.json' : 'legacy.json'),
    selectedTasks: [
      {
        id: 'core-readback',
        pollMs: 100,
        attachmentText,
        prompts: ['请制定两步计划，读取附件，用 agent.result 核对收据里的批号和件数。']
      }
    ],
    verify({ turns, tools, providerCalls, efficiency }) {
      assert.equal(turns[0].status, 'succeeded');
      assert.equal(turns[0].final.trim(), 'MICA-742，37');
      assert.deepEqual(
        tools.map((t) => t.name),
        names
      );
      assert(tools.every((t) => t.ok && t.dispatched));
      assert.equal(tools[2].sourceText, attachmentText);
      assert.equal(tools[3].sourceCallId, tools[2].callId);
      assert(tools[3].readbackContainsFixture);
      const main = providerCalls.filter((c) => c.purpose === 'model');
      assert.equal(main.length, 6);
      assert.equal(main[1].continuity.reason, 'tools');
      if (enabled) {
        assert.equal(main[1].continuity.additional, undefined);
        assert.equal(efficiency.budgetedReadbacks.partial, 1);
        assert(main.slice(2).every((c) => c.continuity.kind === 'continued'));
      }
      return {
        resultBytes,
        requestBytes: main.reduce((sum, c) => sum + c.anatomy.requestBytes, 0)
      };
    }
  });
}
