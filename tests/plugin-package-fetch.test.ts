import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create as createTar } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { PackageStore } from '../packages/harness/src/packages.js';
import { acquirePluginPackage } from '../packages/harness/src/package-fetch.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function fixture(tamper = false) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-package-fetch-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const manifests = [
    {
      name: 'example-root',
      version: '1.0.0',
      dependencies: { 'example-dep': '^2.0.0' },
      scripts: { install: `touch ${join(root, 'SHOULD_NOT_EXIST')}` },
      main: 'index.js'
    },
    { name: 'example-dep', version: '2.1.0', main: 'index.js' }
  ];
  const archives = new Map<string, Buffer>();
  for (const manifest of manifests) {
    const directory = join(root, manifest.name);
    await mkdir(join(directory, 'package'), { recursive: true });
    await writeFile(join(directory, 'package/package.json'), JSON.stringify(manifest));
    await writeFile(join(directory, 'package/index.js'), 'export const value = 42;\n');
    const chunks: Buffer[] = [];
    for await (const chunk of createTar({ cwd: directory, gzip: true }, ['package']))
      chunks.push(Buffer.from(chunk));
    archives.set(manifest.name, Buffer.concat(chunks));
  }
  let registry = '';
  const server = createServer((req, res) => {
    const name = (req.url ?? '').slice(1).replace('.tgz', '');
    const archive = archives.get(name);
    const manifest = manifests.find((entry) => entry.name === name);
    if (!archive || !manifest) {
      res.writeHead(404).end();
      return;
    }
    if (req.url?.endsWith('.tgz')) {
      res.end(archive);
      return;
    }
    const integrity = `sha512-${createHash('sha512')
      .update(tamper ? Buffer.from('incorrect') : archive)
      .digest('base64')}`;
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        versions: {
          [manifest.version]: {
            ...manifest,
            dist: { tarball: `${registry}${name}.tgz`, integrity }
          }
        }
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test registry did not bind');
  registry = `http://127.0.0.1:${address.port}/`;
  return {
    root,
    registry,
    options: {
      store: new PackageStore(join(root, 'content')),
      temporaryRoot: join(root, 'temporary'),
      registry,
      approval: {
        kind: 'approved-archive' as const,
        approvedBy: 'fixture',
        approvedAt: '2026-11-13T00:00:00Z'
      },
      authorizeUrl: (url: URL) => url.origin === new URL(registry).origin
    }
  };
}

describe('external plugin acquisition', () => {
  it('verifies registry bytes and seals a fixed dependency closure without running install scripts', async () => {
    const { root, registry, options } = await fixture();
    const result = await acquirePluginPackage(
      { name: 'example-root', version: '1.0.0', source: { type: 'npm', registry } },
      options
    );
    expect(
      result.packages.map((entry) => [entry.descriptor.name, entry.descriptor.version])
    ).toEqual([
      ['example-dep', '2.1.0'],
      ['example-root', '1.0.0']
    ]);
    expect(result.root.descriptor.dependencies).toEqual({ 'example-dep': '2.1.0' });
    expect(result.buildScripts).toEqual([
      { name: 'example-root', version: '1.0.0', scripts: ['install'] }
    ]);
    await expect(readFile(join(root, 'SHOULD_NOT_EXIST'))).rejects.toThrow();
    expect(await options.store.hasContent(result.root.descriptor)).toBe(true);
  });

  it('rejects tampered registry content before publishing it to the store', async () => {
    const { registry, options } = await fixture(true);
    await expect(
      acquirePluginPackage(
        { name: 'example-root', version: '1.0.0', source: { type: 'npm', registry } },
        options
      )
    ).rejects.toThrow('integrity');
    expect(await options.store.findDependencyContent('example-root', '1.0.0')).toBeUndefined();
  });

  it('enforces source authorization and cancellation before acquisition', async () => {
    const { registry, options } = await fixture();
    const input = {
      name: 'example-root',
      version: '1.0.0',
      source: { type: 'npm' as const, registry }
    };
    await expect(
      acquirePluginPackage(input, { ...options, authorizeUrl: () => false })
    ).rejects.toThrow('Package source is not authorized');
    const controller = new AbortController();
    controller.abort();
    await expect(
      acquirePluginPackage(input, { ...options, signal: controller.signal })
    ).rejects.toThrow();
  });
});
