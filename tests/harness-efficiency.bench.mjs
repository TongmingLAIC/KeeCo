import { summarizeBaseline } from './fixtures/harness-efficiency-baseline.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runEfficiency } from '../scripts/acceptance/harness-efficiency-runner.mjs';
import { createScriptedInference } from './fixtures/harness-efficiency-fixture.mjs';

const output = process.argv[2];
const repeats = Number(process.argv[3] ?? 3);
assert(
  output && Number.isInteger(repeats) && repeats > 0 && repeats <= 10,
  'Pass output directory and optional repeat count (1..10)'
);
for (const growing of [false, true]) {
  const name = growing ? 'growing' : 'fixed';
  const upstream = createScriptedInference({ growing });
  await runEfficiency({
    upstream,
    output: join(output, name + '.json'),
    repeats,
    verify: upstream.verify,
    selectedTasks: [0, 100].map((pollMs) => ({
      id: name + (pollMs ? '-poll' : '-terminal'),
      pollMs,
      prompts: [upstream.prompt],
      timeoutMs: 90000
    }))
  });
}
await summarizeBaseline(output);
