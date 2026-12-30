import { runInNewContext } from 'node:vm';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  composeProfileLayers,
  compileNativeProfile,
  loadBundleLayer,
  loadPackageProfileLayers
} from '../packages/harness/src/profile.js';

const roots: string[] = [];
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-bundle-contract-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('native Bundle loading', () => {
  it('selects Profile bundles in declaration order and leaves other installed dependencies inactive', async () => {
    const root = await workspace();
    const packages = await Promise.all(
      ['profile', 'base', 'override', 'unselected'].map(async (name) => {
        const directory = join(root, name);
        await mkdir(directory);
        const runtime =
          name === 'profile'
            ? { schemaVersion: 1, profile: { bundles: ['base', 'override'] } }
            : { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } };
        await writeFile(
          join(directory, 'package.json'),
          JSON.stringify({ name, version: '1.0.0', keeco: { runtime } })
        );
        await writeFile(
          join(directory, 'cordis.patch.yml'),
          name === 'base'
            ? '- insert:\n  - { id: worker, name: base, config: { value: 1 } }'
            : name === 'override'
              ? '- { id: worker, config: { value: 2 } }'
              : '- insert:\n  - { id: unused, name: unselected }'
        );
        return {
          directory,
          descriptor: {
            name,
            version: '1.0.0',
            contentDigest: 'fixture',
            source: 'builtin' as const,
            dependencies: {}
          }
        };
      })
    );
    const layers = await loadPackageProfileLayers(packages[0]!, packages.toReversed());
    const compiled = await compileNativeProfile(layers);
    expect(compiled.entries).toEqual([{ id: 'worker', name: 'base', config: { value: 2 } }]);
    expect(compiled.origins.get('worker')).toEqual(layers.map((layer) => layer.origin));
    await expect(
      loadPackageProfileLayers(
        packages[0]!,
        packages.filter((p) => p.descriptor.name !== 'base')
      )
    ).rejects.toThrow(/不在固定的包依赖闭包内/);
  });

  it('enforces DSH Bundle platform constraints before mounting', async () => {
    const root = await workspace();
    await writeFile(join(root, 'cordis.patch.yml'), '[]');
    await expect(
      loadBundleLayer(
        root,
        { dsh: { bundle: { patch: 'cordis.patch.yml', platforms: ['win32'] } } },
        { hostPlatform: 'linux' }
      )
    ).rejects.toThrow(/不支持当前宿主平台/);
  });
  it.each([true, false])(
    'selects the same business plugin from an aggregate or standalone release (nested=%s)',
    async (nested) => {
      const root = await workspace();
      const name = '@keeco/plugins';
      const selection = name + '/feishu';
      const release = {
        name,
        version: '1.0.0',
        exports: { './feishu': './dist/plugin.mjs' },
        keeco: {
          runtime: { schemaVersion: 1, bundle: { entry: './feishu', patch: 'cordis.patch.yml' } }
        }
      };
      const profile = {
        name: 'profile',
        version: '1.0.0',
        keeco: { runtime: { schemaVersion: 1, profile: { bundles: [selection] } } }
      };
      const directory = join(root, 'plugins');
      const releaseDir = nested ? join(directory, 'releases', 'feishu') : directory;
      await mkdir(releaseDir, { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify(profile));
      if (nested)
        await writeFile(
          join(directory, 'package.json'),
          JSON.stringify({
            name,
            version: '0.1.0',
            exports: { './feishu/package.json': './releases/feishu/package.json' }
          })
        );
      await writeFile(join(releaseDir, 'package.json'), JSON.stringify(release));
      await writeFile(
        join(releaseDir, 'cordis.patch.yml'),
        '- insert:\n  - { id: feishu, name: "@keeco/plugins/feishu" }'
      );
      const descriptor = {
        dependencies: {},
        source: 'builtin' as const,
        contentDigest: 'fixture',
        version: '1.0.0'
      };
      const selected = {
        directory,
        descriptor: { ...descriptor, name, version: nested ? '0.1.0' : '1.0.0' }
      };
      const layers = await loadPackageProfileLayers(
        { directory: root, descriptor: { ...descriptor, name: 'profile' } },
        [selected]
      );
      expect(layers.map((layer) => layer.origin)).toEqual([
        { kind: 'bundle', packageName: selection, patchPath: 'cordis.patch.yml' }
      ]);
      expect((await compileNativeProfile(layers)).entries).toEqual([
        { id: 'feishu', name: selection }
      ]);
    }
  );
  it('loads ordered native metadata through the existing profile compiler', async () => {
    const root = await workspace();
    await writeFile(
      join(root, 'base.yml'),
      '- insert:\n    - id: search\n      name: example-search\n      config: { grants: [read] }\n'
    );
    await writeFile(join(root, 'local.yml'), '- id: search\n  config: { endpoint: local }\n');
    const layer = await loadBundleLayer(root, {
      name: 'example-search',
      keeco: { runtime: { schemaVersion: 1, bundle: { patch: ['base.yml', 'local.yml'] } } }
    });
    const compiled = await compileNativeProfile([layer]);
    expect(compiled.entries).toEqual([
      { id: 'search', name: 'example-search', config: { endpoint: 'local' } }
    ]);
    expect(layer.expressionsApproved).toBe(false);
  });

  it('does not execute or approve code simply because a market package declares a patch', async () => {
    const root = await workspace();
    await writeFile(
      join(root, 'patch.yml'),
      '- insert:\n    - id: unsafe\n      name: example\n      config: !!js process.env\n'
    );
    await expect(
      loadBundleLayer(root, { dsh: { bundle: { patch: 'patch.yml' } } })
    ).rejects.toThrow(/可执行配置表达式/);
  });

  it('refuses a patch symlink outside the sealed package', async () => {
    const root = await workspace();
    const pkg = join(root, 'package');
    await mkdir(pkg);
    await writeFile(join(root, 'outside.yml'), '[]');
    await symlink(join(root, 'outside.yml'), join(pkg, 'patch.yml'));
    await expect(loadBundleLayer(pkg, { dsh: { bundle: { patch: 'patch.yml' } } })).rejects.toThrow(
      /超出包根目录/
    );
  });

  it('diagnoses duplicate ids and unresolved modules in nested groups', async () => {
    const compiled = await compileNativeProfile(
      [
        {
          origin: { kind: 'deployment', label: 'nested' },
          expressionsApproved: false,
          patches: [
            {
              insert: [
                {
                  id: 'group',
                  name: 'group',
                  group: true,
                  config: [
                    { id: 'tool', name: 'missing' },
                    { id: 'tool', name: 'missing' }
                  ]
                }
              ]
            }
          ]
        }
      ],
      { resolveModule: (entry) => entry.name !== 'missing' }
    );
    expect(compiled.diagnostics.map((item) => item.code)).toContain('duplicate-id');
    expect(compiled.diagnostics.map((item) => item.code)).toContain('module-unresolvable');
  });
});

it('composes plain host-realm patches while refusing class instances and cycles', () => {
  const layers = runInNewContext(
    `[{ origin: { kind: 'deployment', label: 'native' }, expressionsApproved: false, patches: [{ insert: [{ id: 'native', name: 'example', config: { x: 1 } }] }] }]`
  );
  expect(composeProfileLayers(layers).entries[0]?.config).toEqual({ x: 1 });
  const custom = runInNewContext('new (class Config { x = 1 })()');
  layers[0].patches[0].insert[0].config = custom;
  expect(() => composeProfileLayers(layers)).toThrow('可序列化的普通值');
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  layers[0].patches[0].insert[0].config = cycle;
  expect(() => composeProfileLayers(layers)).toThrow('循环引用');
});
