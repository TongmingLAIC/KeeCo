/**
 * R07.1/R07.2/R07.5: the harness package store's full-graph closure,
 * immutable content identity, and native addon classification.
 *
 * buildClosure must resolve the COMPLETE dependency graph over installed
 * content — never silently completing an edge from environment node_modules;
 * pinClosure/readClosure make content non-reclaimable and detect tampering;
 * ModuleResolver classifies native addons (OS/arch/ABI) and restart
 * requirements without fabricating them. WRITTEN, NOT RUN — the unified
 * verification phase executes these.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ModuleResolver,
  PackageStore,
  buildClosure,
  type ArchiveReader,
  type InstalledContent
} from '@keeco/harness';

const workdirs: string[] = [];
afterAll(async () => {
  for (const dir of workdirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-closure-'));
  workdirs.push(dir);
  return dir;
}

function reader(files: readonly { path: string; bytes: string }[]): ArchiveReader {
  return {
    entries: (async function* () {
      for (const file of files)
        yield {
          path: file.path,
          kind: 'file' as const,
          size: Buffer.byteLength(file.bytes),
          bytes: Buffer.from(file.bytes)
        };
    })()
  };
}

async function installPackage(
  store: PackageStore,
  name: string,
  version: string,
  dependencies: Readonly<Record<string, string>>,
  extraFiles: readonly { path: string; bytes: string }[] = []
): Promise<InstalledContent> {
  return store.install(
    {
      name,
      version,
      source: 'builtin',
      approval: {
        kind: 'builtin',
        approvedBy: 'closure-test',
        approvedAt: new Date().toISOString()
      },
      dependencies
    },
    reader([
      {
        path: 'package.json',
        bytes: JSON.stringify({ name, version, type: 'module', main: 'index.js', dependencies })
      },
      { path: 'index.js', bytes: `export const name = ${JSON.stringify(name)};\n` },
      ...extraFiles
    ])
  );
}

describe('buildClosure (full dependency graph)', () => {
  it('walks the full transitive chain from installed content manifests', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', { '@keeco/beta': '1.0.0' });
    await installPackage(store, '@keeco/beta', '1.0.0', { '@keeco/gamma': '1.0.0' });
    const gamma = await installPackage(store, '@keeco/gamma', '1.0.0', {});
    const closure = await buildClosure(store, [alpha.descriptor]);
    expect(closure.map((pkg) => pkg.name)).toEqual(['@keeco/alpha', '@keeco/beta', '@keeco/gamma']);
    expect(closure[2]!.contentDigest).toBe(gamma.descriptor.contentDigest);
  });

  it('refuses a transitive dependency that is neither bundled nor installed — never ambient node_modules', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', {
      '@keeco/absent': '1.0.0'
    });
    await expect(buildClosure(store, [alpha.descriptor])).rejects.toThrow(
      /@keeco\/absent@1\.0\.0 of @keeco\/alpha is neither bundled in its tree nor installed/
    );
  });

  it('refuses a version-range edge the dependency lock never pre-resolved', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', { tiny: '^1.0.0' });
    await expect(buildClosure(store, [alpha.descriptor])).rejects.toThrow(
      /tiny@\^1\.0\.0 .* pre-resolve/
    );
  });

  it('refuses one package required at two identities in a single closure', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', { '@keeco/beta': '1.0.0' });
    const gamma = await installPackage(store, '@keeco/gamma', '1.0.0', { '@keeco/beta': '2.0.0' });
    await installPackage(store, '@keeco/beta', '1.0.0', {});
    await installPackage(store, '@keeco/beta', '2.0.0', {});
    await expect(buildClosure(store, [alpha.descriptor, gamma.descriptor])).rejects.toThrow(
      /@keeco\/beta is required at two identities/
    );
  });

  it('keeps a dependency bundled inside the package tree OUT of the graph closure', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', { tiny: '1.0.0' }, [
      {
        path: 'node_modules/tiny/package.json',
        bytes: '{"name":"tiny","version":"1.0.0","type":"module","main":"index.js"}'
      },
      { path: 'node_modules/tiny/index.js', bytes: 'export const tiny = true;\n' }
    ]);
    const closure = await buildClosure(store, [alpha.descriptor]);
    expect(closure.map((pkg) => pkg.name)).toEqual(['@keeco/alpha']);
  });

  it('refuses a host peer reaching the graph at two versions — a second kernel instance never joins', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const a = await installPackage(store, 'pkg-a', '1.0.0', { '@keeco/cordis': '0.1.0' });
    const b = await installPackage(store, 'pkg-b', '1.0.0', { '@keeco/cordis': '0.0.9' });
    await installPackage(store, '@keeco/cordis', '0.0.9', {});
    await installPackage(store, '@keeco/cordis', '0.1.0', {});
    // The same-name dual-identity guard fires while walking — the peer never
    // becomes visible in any candidate closure (the host-peer invariant the
    // single-kernel-instance contract requires).
    await expect(buildClosure(store, [a.descriptor, b.descriptor])).rejects.toThrow(
      /@keeco\/cordis is required at two identities/
    );
  });
});

describe('PackageStore content identity', () => {
  it('pinClosure makes content non-reclaimable; readClosure detects digest tampering', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', {});
    const beta = await installPackage(store, '@keeco/beta', '1.0.0', {});
    await store.pinClosure('pub-1', [alpha.descriptor]);
    const descriptors = await store.readClosure('pub-1');
    expect(descriptors.map((pkg) => pkg.name)).toEqual(['@keeco/alpha']);

    // Sweep must retain the pinned tree and reclaim only unreferenced ones.
    const first = await store.sweep();
    expect(first.retained).toContain(store.contentDir(alpha.descriptor));
    expect(first.removed).toContain(store.contentDir(beta.descriptor));

    // Tampering with the sealed manifest identity refuses on read-back.
    const manifestPath = join(store.contentDir(alpha.descriptor), 'keeco-package.json');
    // The on-disk sealed manifest is tampered through a MUTABLE view — the
    // descriptor type is honestly read-only in code, and this write goes
    // around it on purpose (that is the attack under test).
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      [key: string]: unknown;
      contentDigest: string;
    };
    manifest.contentDigest = '0'.repeat(64);
    await writeFile(manifestPath, JSON.stringify(manifest, undefined, 2));
    await expect(store.readClosure('pub-1')).rejects.toThrow(
      /content digest mismatch for @keeco\/alpha/
    );

    // Releasing the publication makes its content sweepable in turn.
    await store.releasePublication('pub-1');
    const second = await store.sweep();
    expect(second.removed).toContain(store.contentDir(alpha.descriptor));
  });

  it('fails loud when one (name, version) holds two content digests', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    // Two digest directories for one (name, version) is a corrupt state, so it
    // cannot be produced through install(); the layout must come from
    // contentDir() to match production encoding.
    await mkdir(
      store.contentDir({ name: '@keeco/alpha', version: '1.0.0', contentDigest: 'a'.repeat(64) }),
      { recursive: true }
    );
    await mkdir(
      store.contentDir({ name: '@keeco/alpha', version: '1.0.0', contentDigest: 'b'.repeat(64) }),
      { recursive: true }
    );
    await expect(store.findContentDir('@keeco/alpha', '1.0.0')).rejects.toThrow(
      /multiple content digests/
    );
  });
});

describe('ModuleResolver native addon classification (R07.5)', () => {
  async function packageDir(name: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-resolver-'));
    workdirs.push(dir);
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js' })
    );
    await writeFile(join(dir, 'index.js'), 'export const loaded = true;\n');
    return dir;
  }

  const base = {
    source: 'builtin' as const,
    dependencies: {}
  };

  it('refuses a native addon built for another OS/arch even with a matching ABI', async () => {
    const resolver = new ModuleResolver({
      mode: 'release',
      expectedPlatform: 'linux-x64',
      expectedAbi: '137'
    });
    const dir = await packageDir('@keeco/native');
    await expect(
      resolver.add(
        {
          ...base,
          name: '@keeco/native',
          version: '1.0.0',
          contentDigest: 'a'.repeat(64),
          nativeAddon: { os: 'darwin', arch: 'arm64', abi: '137' }
        },
        dir
      )
    ).rejects.toThrow(/native addon @keeco\/native built for darwin-arm64, running on linux-x64/);
  });

  it('refuses a native addon built for another Node ABI even on the right platform', async () => {
    const resolver = new ModuleResolver({
      mode: 'release',
      expectedPlatform: 'darwin-arm64',
      expectedAbi: '137'
    });
    const dir = await packageDir('@keeco/native');
    await expect(
      resolver.add(
        {
          ...base,
          name: '@keeco/native',
          version: '1.0.0',
          contentDigest: 'a'.repeat(64),
          nativeAddon: { os: 'darwin', arch: 'arm64', abi: '115' }
        },
        dir
      )
    ).rejects.toThrow(/built for Node ABI 115, running on ABI 137/);
  });

  it('classifies restart requirements only from real native addon facts', async () => {
    const resolver = new ModuleResolver({
      mode: 'release',
      expectedPlatform: 'darwin-arm64',
      expectedAbi: '137'
    });
    const nativeDir = await packageDir('@keeco/native');
    const plainDir = await packageDir('@keeco/plain');
    const native = await resolver.add(
      {
        ...base,
        name: '@keeco/native',
        version: '1.0.0',
        contentDigest: 'a'.repeat(64),
        nativeAddon: { os: 'darwin', arch: 'arm64', abi: '137' }
      },
      nativeDir
    );
    const plain = await resolver.add(
      { ...base, name: '@keeco/plain', version: '1.0.0', contentDigest: 'b'.repeat(64) },
      plainDir
    );
    expect(native.restartRequired).toBe(true);
    expect(plain.restartRequired).toBe(false);
    expect(resolver.restartRequiredModules()).toEqual(['@keeco/native']);
  });

  it('refuses a host peer at a version other than the required exact one', async () => {
    const resolver = new ModuleResolver({ mode: 'release' });
    const dir = await packageDir('@keeco/cordis');
    await expect(
      resolver.add(
        { ...base, name: '@keeco/cordis', version: '0.0.9', contentDigest: 'c'.repeat(64) },
        dir
      )
    ).rejects.toThrow(/host peer @keeco\/cordis@0\.0\.9 does not match required/);
  });

  it('refuses a dev-sourced package in release mode and allows it in development', async () => {
    const dir = await packageDir('@keeco/dev-tool');
    const descriptor = {
      name: '@keeco/dev-tool',
      version: '1.0.0',
      source: 'local-dev' as const,
      dependencies: {},
      contentDigest: 'd'.repeat(64)
    };
    await expect(new ModuleResolver({ mode: 'release' }).add(descriptor, dir)).rejects.toThrow(
      /cannot load in release mode/
    );
    const dev = new ModuleResolver({ mode: 'development' });
    const resolved = await dev.add(descriptor, dir);
    expect(resolved.devOnly).toBe(true);
  });
});

it('retains content used by a live generation after its publication is removed', async () => {
  const store = new PackageStore(await workdir());
  const content = await installPackage(store, 'live-content', '1.0.0', {});
  const release = await store.retain([content.descriptor]);
  expect((await store.sweep()).retained).toContain(content.directory);
  await release();
  expect((await store.sweep()).removed).toContain(content.directory);
});

it('recovers package maintenance ownership after a process dies while holding its lock', async () => {
  const root = await workdir();
  const store = new PackageStore(root);
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('locked');
    setInterval(() => {}, 1000);
  `,
      join(root, '.maintenance.sqlite')
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  try {
    await once(child.stdout!, 'data');
    let finished = false;
    const sweep = store.sweep().then((value) => {
      finished = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(finished).toBe(false);
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
    expect(await sweep).toMatchObject({ removed: [] });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

describe('PackageStore.extract path validation', () => {
  const baseDescriptor = (name: string) => ({
    name,
    version: '1.0.0',
    source: 'builtin' as const,
    approval: {
      kind: 'builtin' as const,
      approvedBy: 'extract-security-test',
      approvedAt: new Date().toISOString()
    },
    dependencies: {}
  });

  it('rejects unnormalized duplicate paths that would shadow-overwrite earlier entries', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    await expect(
      store.install(
        baseDescriptor('@keeco/dup-dot'),
        reader([
          { path: 'index.js', bytes: 'export const safe = true;\n' },
          { path: './index.js', bytes: 'export const pwned = true;\n' }
        ])
      )
    ).rejects.toThrow(/archive path/i);
    await expect(
      store.install(
        baseDescriptor('@keeco/dup-slash'),
        reader([
          { path: 'lib/a.js', bytes: 'export const a = 1;\n' },
          { path: 'lib//a.js', bytes: 'export const a = 2;\n' }
        ])
      )
    ).rejects.toThrow(/archive path/i);
    await expect(
      store.install(
        baseDescriptor('@keeco/dup-inner-dot'),
        reader([
          { path: 'lib/a.js', bytes: 'export const a = 1;\n' },
          { path: 'lib/./a.js', bytes: 'export const a = 2;\n' }
        ])
      )
    ).rejects.toThrow(/archive path/i);
  });

  it('rejects content-manifest replacement via unnormalized or case-variant paths', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    await expect(
      store.install(
        baseDescriptor('@keeco/manifest-dot'),
        reader([
          { path: 'index.js', bytes: 'export default 1;\n' },
          { path: './keeco-package.json', bytes: '{"spoofed":true}\n' }
        ])
      )
    ).rejects.toThrow(/archive path|content manifest/i);
    await expect(
      store.install(
        baseDescriptor('@keeco/manifest-case'),
        reader([
          { path: 'index.js', bytes: 'export default 1;\n' },
          { path: 'KEECO-PACKAGE.JSON', bytes: '{"spoofed":true}\n' }
        ])
      )
    ).rejects.toThrow(/content manifest/i);
  });

  it('rejects case-insensitive duplicate paths, backslashes, drive prefixes, NUL bytes, and root-dot', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    await expect(
      store.install(
        baseDescriptor('@keeco/case-collision'),
        reader([
          { path: 'index.js', bytes: 'export const a = 1;\n' },
          { path: 'Index.js', bytes: 'export const b = 2;\n' }
        ])
      )
    ).rejects.toThrow(/duplicate archive path/i);

    for (const badPath of ['a\\..\\outside.js', 'C:evil.js', 'bad\0.js', '.', 'lib/']) {
      await expect(
        store.install(
          baseDescriptor('@keeco/bad-path'),
          reader([{ path: badPath, bytes: 'export {};\n' }])
        )
      ).rejects.toThrow(/archive path/i);
    }
  });

  it('allows valid filenames starting with double dots inside the install root', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const installed = await store.install(
      baseDescriptor('@keeco/double-dot-file'),
      reader([
        { path: 'index.js', bytes: 'export const ok = true;\n' },
        { path: '..meta.json', bytes: '{"ok":true}\n' }
      ])
    );
    expect(await store.hasContent(installed.descriptor)).toBe(true);
    expect(await readFile(join(installed.directory, '..meta.json'), 'utf8')).toBe('{"ok":true}\n');
  });
});

describe('PackageStore path boundary validation', () => {
  it('refuses dot-segment, empty, and NUL publication IDs without deleting the store root', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', {});
    await store.pinClosure('pub-valid', [alpha.descriptor]);

    for (const badId of ['', '.', '..', 'pub\0evil']) {
      expect(() => store.publicationDir(badId)).toThrow(/invalid package store/i);
      await expect(store.releasePublication(badId)).rejects.toThrow(/invalid package store/i);
      await expect(store.pinClosure(badId, [alpha.descriptor])).rejects.toThrow(
        /invalid package store/i
      );
      await expect(store.readClosure(badId)).rejects.toThrow(/invalid package store/i);
    }

    expect(await store.hasContent(alpha.descriptor)).toBe(true);
    expect(await store.readClosure('pub-valid')).toHaveLength(1);
  });

  it('refuses traversal or dot-segment name, version, and contentDigest in contentDir, findContentDir, and install', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));

    for (const badVersion of [
      '',
      '.',
      '..',
      '../escape',
      '1.0.0/../../escape',
      'a\\b',
      'C:1.0.0',
      '1.0\0'
    ]) {
      expect(() =>
        store.contentDir({
          name: '@keeco/alpha',
          version: badVersion,
          contentDigest: 'a'.repeat(64)
        })
      ).toThrow(/invalid package store/i);
      await expect(store.findContentDir('@keeco/alpha', badVersion)).rejects.toThrow(
        /invalid package store/i
      );
    }

    for (const badDigest of [
      '',
      '.',
      '..',
      '../../../../out',
      'a/b',
      'a\\b',
      'C:deadbeef',
      'ab\0cd'
    ]) {
      expect(() =>
        store.contentDir({
          name: '@keeco/alpha',
          version: '1.0.0',
          contentDigest: badDigest
        })
      ).toThrow(/invalid package store/i);
    }

    for (const badName of ['', '.', '..', 'pkg\0bad']) {
      expect(() =>
        store.contentDir({
          name: badName,
          version: '1.0.0',
          contentDigest: 'a'.repeat(64)
        })
      ).toThrow(/invalid package store/i);
    }

    await expect(installPackage(store, '@keeco/evil', '../../../escaped', {})).rejects.toThrow(
      /invalid package store/i
    );
    await expect(readFile(join(root, 'escaped', 'index.js'), 'utf8')).rejects.toThrow();
  });

  it('refuses traversal dependency names in hasNestedDependency while allowing valid nested packages', async () => {
    const root = await workdir();
    const store = new PackageStore(join(root, 'store'));
    const alpha = await installPackage(store, '@keeco/alpha', '1.0.0', {}, [
      {
        path: 'node_modules/@keeco/nested/package.json',
        bytes: JSON.stringify({ name: '@keeco/nested', version: '1.0.0' })
      }
    ]);

    expect(await store.hasNestedDependency(alpha.descriptor, '@keeco/nested')).toBe(true);
    for (const badDep of ['', '.', '..', '../package', '@keeco/nested/../../..', 'a\\b', 'a\0b']) {
      expect(await store.hasNestedDependency(alpha.descriptor, badDep)).toBe(false);
    }
  });
});
