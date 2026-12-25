import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { pluginClientRoots, toPosixPath } = require('../lib/plugin-client-roots.cjs');
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const baseline = require('../style-token-baseline.json').files;

test('relative keys use forward slashes regardless of the platform separator', () => {
  assert.equal(
    toPosixPath('packages\\plugins\\src\\modules\\demo\\client'),
    'packages/plugins/src/modules/demo/client'
  );
  const platformRelative = relative('/', join('/', 'packages', 'plugins'));
  assert.equal(toPosixPath(platformRelative), 'packages/plugins');
});

test('plugin client roots are repository-relative POSIX paths', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'plugin-client-roots-'));
  try {
    const client = join(directory, 'packages/plugins/src/modules/demo/client');
    await mkdir(join(client, 'nested'), { recursive: true });
    await mkdir(join(directory, 'packages/plugins/src/modules/skipped/dist'), { recursive: true });
    assert.deepEqual(pluginClientRoots(directory), ['packages/plugins/src/modules/demo/client']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the real plugin roots line up with the style-token baseline keys', () => {
  const roots = pluginClientRoots(root);
  assert.ok(roots.length > 0, 'expected plugin client roots in this checkout');
  for (const entry of roots) assert.ok(!entry.includes('\\'), `${entry} uses a platform separator`);
  const matched = Object.keys(baseline).filter((file) =>
    roots.some((dir) => file.startsWith(`${dir}/`))
  );
  assert.ok(matched.length > 0, 'no baseline entry matches a plugin client root');
});
