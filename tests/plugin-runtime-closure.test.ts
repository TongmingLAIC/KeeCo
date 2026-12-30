import { mkdtemp, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { PackageStore } from '../packages/harness/src/packages.js';
import { preparePackageRuntime } from '../packages/harness/src/package-runtime.js';
import { runPackageProcess } from '../packages/harness/src/package-process.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-runtime-closure-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = new PackageStore(join(directory, 'content'));
  const install = async (
    manifest: Record<string, unknown>,
    files: Record<string, string>,
    dependencies: Record<string, string> = {}
  ) => {
    const all = { 'package.json': JSON.stringify(manifest), ...files };
    return store.install(
      {
        name: String(manifest['name']),
        version: String(manifest['version']),
        source: 'builtin',
        dependencies
      },
      {
        entries: (async function* () {
          for (const [path, content] of Object.entries(all))
            yield {
              path,
              kind: 'file' as const,
              size: Buffer.byteLength(content),
              bytes: Buffer.from(content)
            };
        })()
      }
    );
  };
  return { directory, store, install };
}

it('runs ESM through a real fixed dependency graph outside workspace node_modules and shares the host kernel', async () => {
  const f = await fixture();
  await f.install(
    {
      name: 'dependency',
      version: '1.0.0',
      type: 'module',
      exports: { './double': './double.js' }
    },
    { 'double.js': 'export const double = n => n * 2;' }
  );
  const root = await f.install(
    {
      name: 'plugin',
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
      dependencies: { dependency: '1.0.0' },
      peerDependencies: { '@keeco/cordis': '0.1.0' }
    },
    {
      'index.js':
        "import { double } from 'dependency/double'; import { Context } from '@keeco/cordis'; export { Context }; export const result = double(21);"
    },
    { dependency: '1.0.0' }
  );
  const runtime = await preparePackageRuntime({
    store: f.store,
    roots: [root.descriptor],
    runtimeRoot: join(f.directory, 'runtime'),
    hostPeers: [{ name: '@keeco/cordis', version: '0.1.0', directory: resolve('packages/cordis') }]
  });
  cleanup.push(() => runtime.dispose());
  const loaded = (await runtime.resolver.import('plugin')) as { result: number; Context: unknown };
  expect(loaded.result).toBe(42);
  // A real Node process avoids Vitest's separate transformed module graph.
  await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { Context } from '@keeco/cordis';
    const loaded = await import(${JSON.stringify(pathToFileURL(join(runtime.directory, 'node_modules/plugin/index.js')).href)});
    assert.equal(loaded.Context, Context);
    assert.equal(loaded.result, 42);
  `
    ],
    { cwd: resolve('.'), timeout: 10_000 }
  );
  expect(await runtime.resolver.canResolve('dependency/double')).toBe(true);
  expect(await runtime.resolver.canResolve('dependency/private')).toBe(false);
  await runtime.dispose();
  await expect(access(runtime.directory)).rejects.toThrow();
  expect(await f.store.hasContent(root.descriptor)).toBe(true);
});

it('refuses missing peers instead of finding them in the operator environment', async () => {
  const f = await fixture();
  const root = await f.install(
    { name: 'missing-peer', version: '1.0.0', peerDependencies: { react: '*' } },
    {}
  );
  await expect(
    preparePackageRuntime({
      store: f.store,
      roots: [root.descriptor],
      runtimeRoot: join(f.directory, 'runtime'),
      hostPeers: []
    })
  ).rejects.toThrow('运行时对等依赖 react');
});

it('accepts configuration-only Bundles without fabricating a module entry', async () => {
  const f = await fixture();
  const root = await f.install(
    {
      name: 'configuration',
      version: '1.0.0',
      keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } } }
    },
    { 'cordis.patch.yml': '[]' }
  );
  const runtime = await preparePackageRuntime({
    store: f.store,
    roots: [root.descriptor],
    runtimeRoot: join(f.directory, 'runtime'),
    hostPeers: []
  });
  cleanup.push(() => runtime.dispose());
  expect(await runtime.resolver.canResolve('configuration')).toBe(false);
});

it('bounds subprocess output and waits for cancellation cleanup', async () => {
  const f = await fixture();
  await expect(
    runPackageProcess(
      process.execPath,
      ['-e', "process.stdout.write('x'.repeat(10000)); setInterval(()=>{}, 1000)"],
      { cwd: f.directory, maxBytes: 100 }
    )
  ).rejects.toThrow('输出超出上限');
  const controller = new AbortController();
  const pending = runPackageProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    cwd: f.directory,
    signal: controller.signal
  });
  controller.abort();
  await expect(pending).rejects.toThrow('已取消');
});
