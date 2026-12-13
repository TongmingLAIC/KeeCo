import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  hostRosters,
  readHostBundle,
  supportsHostPlatform
} from '@keeco/plugins/composition/portable';
import {
  HOSTS,
  admits,
  hostRoster,
  readShippedPlugins,
  renderViolation,
  runPluginPlatformCheck
} from '../scripts/check-plugin-platforms.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

it('reads each shipped manifest the way hosts admit its bundle', async () => {
  const plugins = await readShippedPlugins(repoRoot);
  expect(plugins.length).toBeGreaterThan(0);
  for (const plugin of plugins) {
    const bundle = await readHostBundle(plugin.name as Parameters<typeof readHostBundle>[0]);
    for (const system of ['windows', 'macos', 'linux', 'ios', 'android', 'web'])
      expect(admits(plugin, system), plugin.name + ' on ' + system).toBe(
        supportsHostPlatform(bundle, system)
      );
  }
});

it('derives each host roster from the manifests it admits', async () => {
  const plugins = await readShippedPlugins(repoRoot);
  for (const host of HOSTS)
    expect([...hostRosters[host.key]], host.key).toEqual(hostRoster(plugins, host));
});

it('reports a host without the generated roster, and a runtime family and mobile entry the manifest does not declare', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-platforms-'));
  const files = {
    'packages/plugins/src/modules/notes/keeco.yaml':
      'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: { name: notes }\nspec:\n  platforms: [macos, web]\n',
    'packages/plugins/src/modules/notes/plugin.package.json': JSON.stringify({
      exports: { './notes': {}, './notes/mobile': {} },
      keeco: { runtime: { bundle: { entry: './notes', platforms: ['desktop', 'mobile'] } } }
    }),
    'apps/mobile/host/trusted-plugin-registry.ts': 'const mobileEntries = { notes };\n',
    'apps/api/src/web/plugin-platform.ts':
      'const kinds = {} satisfies Record<(typeof hostRosters.web)[number], string>;\n'
  };
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    const result = await runPluginPlatformCheck(root);
    const rules = result.violations
      .filter((violation) => violation.rule !== 'stale-known')
      .map((violation) => renderViolation(violation).replace(/: [^:]*$/, ''));
    expect(rules.sort()).toEqual([
      'apps/api/src/personal/applications.ts:0: host-roster',
      'apps/mobile/host/trusted-plugin-registry.ts:0: host-roster',
      'packages/plugins/src/modules/notes/plugin.package.json:0: mobile-entry',
      'packages/plugins/src/modules/notes/plugin.package.json:1: runtime-family'
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
