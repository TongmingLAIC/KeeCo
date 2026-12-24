import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { systemApplications, systemCatalog } from '@keeco/plugins/composition/system-ui';
import { personalLocalProfile } from '@keeco/plugins/composition';
import {
  hostRosters,
  mobileProfile,
  readHostBundle,
  shippedDeclaration,
  supportsHostPlatform
} from '@keeco/plugins/composition/portable';
import { systemFactories as desktopSystemFactories } from '../apps/api/src/desktop-system-factories.generated.js';
import { systemFactories as desktopFileFactories } from '../apps/api/src/desktop-file-factories.generated.js';
import { systemFactories as mobileFactories } from '../apps/mobile/host/system-factories.generated.js';
import {
  HOSTS,
  admits,
  hostRoster,
  readShippedPlugins,
  renderViolation,
  runPluginPlatformCheck
} from '../scripts/check-plugin-platforms.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

async function pluginFixture(
  directory: string,
  spec: string,
  files = ['keeco.yaml', 'plugin.package.json']
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-system-plugin-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'packages/plugins/src/modules', directory);
  await mkdir(path, { recursive: true });
  for (const file of files)
    await writeFile(
      join(path, file),
      file === 'keeco.yaml'
        ? `kind: Plugin\nmetadata: { name: notes }\nspec:\n  ${spec}\n`
        : JSON.stringify({ keeco: { runtime: { bundle: { entry: './notes' } } } })
    );
  return root;
}

it.each(['android', 'ios', 'macos', 'windows', 'linux'])(
  'discovers a system plugin for %s from its root declaration',
  async (platform) => {
    const directory = `system/${platform}/notes`;
    const root = await pluginFixture(directory, `platforms: [${platform}]`);
    expect(await readShippedPlugins(root)).toMatchObject([
      {
        name: 'notes',
        platforms: [platform],
        packageFile: `packages/plugins/src/modules/${directory}/plugin.package.json`
      }
    ]);
  }
);

it.each([
  '{}',
  'platforms: []',
  'platforms: android',
  'platforms: [ios]',
  'platforms: [web]',
  'platforms: [android, ios]',
  'platforms: [android, android]',
  'contains: { plugins: [child] }\n---\nkind: Plugin\nmetadata: { name: child }\nspec: { platforms: [android] }',
  'platforms: [android'
])('rejects an invalid system declaration during lint and bundling (%s)', async (spec) => {
  const root = await pluginFixture('system/android/notes', spec);
  const { violations } = await runPluginPlatformCheck(root);
  expect(violations).toContainEqual(
    expect.objectContaining({
      rule: 'system-platform',
      file: 'packages/plugins/src/modules/system/android/notes/keeco.yaml'
    })
  );
  await expect(readShippedPlugins(root)).rejects.toThrow('system-platform');
});

it.each(['system', 'system/android', 'system/web/notes', 'system/android/extra/notes'])(
  'rejects a misplaced system plugin in %s',
  async (directory) => {
    const root = await pluginFixture(directory, 'platforms: [android]');
    await expect(readShippedPlugins(root)).rejects.toThrow('system-layout');
  }
);

it.each(['keeco.yaml', 'plugin.package.json'])(
  'rejects a system plugin containing only %s',
  async (file) => {
    const root = await pluginFixture('system/android/notes', 'platforms: [android]', [file]);
    await expect(readShippedPlugins(root)).rejects.toThrow('system-layout');
  }
);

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

it('starts each shipped system plugin disabled and registers exactly its declared runtime', async () => {
  const mobile: string[] = [];
  const desktopFiles: string[] = [];
  const desktopNative: string[] = [];
  const catalog: string[] = [];
  for (const plugin of await readShippedPlugins(repoRoot)) {
    if (!plugin.packageFile.startsWith('packages/plugins/src/modules/system/')) continue;
    const name = plugin.name as Parameters<typeof readHostBundle>[0];
    catalog.push(name);
    const { entries, supply } = await readHostBundle(name);
    const phone = ['ios', 'android'].includes(plugin.platforms![0]!);
    const profile = phone ? mobileProfile : personalLocalProfile;
    expect(
      profile.filter((row) => row.name === supply.packageKey),
      name
    ).toEqual([{ id: entries[0]!.id, name: supply.packageKey, disabled: true }]);
    if (phone) mobile.push(name);
    else if (
      shippedDeclaration(name).capabilities.some(
        (op) =>
          op.id === 'local.paths.search' || op.permissions.some((p) => p.resourceType === 'files')
      )
    )
      desktopFiles.push(name);
    else if (name !== 'calendar') desktopNative.push(name);
  }
  expect([...systemApplications, ...systemCatalog].sort()).toEqual(catalog.sort());
  expect(Object.keys(mobileFactories).sort()).toEqual(mobile.sort());
  expect(Object.keys(desktopSystemFactories).sort()).toEqual(desktopNative.sort());
  expect(Object.keys(desktopFileFactories).sort()).toEqual(desktopFiles.sort());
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
