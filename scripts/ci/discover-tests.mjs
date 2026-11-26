import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { writeJson } from './common.mjs';

// `vitest list --filesOnly` lists the whole project even when --shard is set.
// Apply the configured sequencer just as Vitest does before executing a run.
const require = createRequire(join(process.cwd(), 'package.json'));
const { createVitest } = await import(pathToFileURL(require.resolve('vitest/node')).href);
const queries = JSON.parse(process.argv[2]);
const entries = Object.entries(queries);
assert(entries.length > 0, 'Empty discovery batch');
const args = entries[0][1].filter((arg) => !arg.startsWith('--shard='));
for (const [, query] of entries)
  assert.deepEqual(
    query.filter((arg) => !arg.startsWith('--shard=')),
    args,
    'A discovery batch must use the same project and filters'
  );
const options = { watch: false };
const filters = [];
for (const arg of args) {
  if (arg.startsWith('--project=')) options.project = [arg.slice('--project='.length)];
  else if (!arg.startsWith('--')) filters.push(arg);
}
const vitest = await createVitest('test', options);
try {
  const specs = await vitest.globTestSpecifications(filters);
  const results = {};
  for (const [name, query] of entries) {
    const shard = query.find((arg) => arg.startsWith('--shard='));
    let selected = specs;
    if (shard) {
      const parts = shard.slice('--shard='.length).split('/').map(Number);
      const [index, count] = parts;
      assert(
        parts.length === 2 &&
          Number.isInteger(index) &&
          Number.isInteger(count) &&
          index > 0 &&
          index <= count &&
          count <= specs.length,
        `Invalid or empty shard: ${shard}`
      );
      // Use Vitest's real sequencer with the same resolved shard configuration
      // as a standalone run, reusing discovery but never a mutated file array.
      vitest.config.shard = { index, count };
      const sequencer = new vitest.config.sequence.sequencer(vitest);
      selected = await sequencer.shard([...specs]);
    } else {
      vitest.config.shard = undefined;
    }
    results[name] = selected.map((spec) => ({ file: spec.moduleId }));
  }
  writeJson(process.argv[3], results);
} finally {
  await vitest.close();
}
