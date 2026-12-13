/**
 * R07.4: archive-backed recovery of published compositions.
 *
 * Covers the static closure condition's building blocks — the archive
 * codec, the package strip, the closure walk, and PublishedCodeRecovery's
 * stage/import loop — with synthetic packages and an in-memory artifact
 * source, so the proofs never depend on passing current-source plugin
 * objects. WRITTEN, NOT RUN — the unified verification phase
 * executes these.
 *
 * Refusal semantics under test (缺包/不兼容必须拒绝，不能用当前版本替代):
 * digest tamper, record drift, missing first-party closure pin, ambient
 * version mismatch, legacy raw-file pins, manifest identity drift, and
 * duplicate package pins at two digests.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PackageStore } from '@keeco/harness';
import {
  PublishedCodeRecovery,
  buildCodeArchive,
  decodeCodeArchive,
  digestCodeBytes,
  firstPartyClosure,
  packageNameOf,
  isCodeArchive,
  stripCodeArchivePackage,
  type ArchivedCodeSource,
  type CompositionArtifactPin
} from '@keeco/plugins';

const ARCHIVE_HEADER = 'keeco-trusted-code/v1\0';
const workdirs: string[] = [];
afterAll(async () => {
  for (const dir of workdirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-recovery-'));
  workdirs.push(dir);
  return dir;
}

/** In-memory retained-bytes source; open() re-hashes exactly what it holds. */
class MemoryArtifactSource implements ArchivedCodeSource {
  private readonly blobs = new Map<string, Buffer>();

  put(bytes: Buffer): { artifactId: string; digest: string } {
    const artifactId = `art-${this.blobs.size + 1}`;
    this.blobs.set(artifactId, bytes);
    return { artifactId, digest: digestCodeBytes(bytes) };
  }

  async open(
    _tenantId: string,
    artifactId: string
  ): Promise<{
    record: { digest: string | null; sizeBytes: number };
    stream: AsyncIterable<Uint8Array>;
  }> {
    const bytes = this.blobs.get(artifactId);
    if (!bytes) throw new Error(`unknown artifact ${artifactId}`);
    return {
      record: { digest: digestCodeBytes(bytes), sizeBytes: bytes.byteLength },
      stream: (async function* () {
        yield bytes;
      })()
    };
  }
}

/** Same source, but the metadata record claims a drifted digest. */
class DriftingRecordSource extends MemoryArtifactSource {
  override async open(...args: Parameters<MemoryArtifactSource['open']>) {
    const opened = await super.open(...args);
    return {
      record: { digest: `sha256:${'f'.repeat(64)}`, sizeBytes: opened.record.sizeBytes },
      stream: opened.stream
    };
  }
}

/** Same source, but the record carries no precomputed digest (plain blob store). */
class NullDigestSource extends MemoryArtifactSource {
  override async open(...args: Parameters<MemoryArtifactSource['open']>) {
    const opened = await super.open(...args);
    return { record: { digest: null, sizeBytes: opened.record.sizeBytes }, stream: opened.stream };
  }
}

/** A synthetic compiled package tree under a fake repo root. */
interface FakePackageSpec {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly entry?: string;
  readonly exports?: Readonly<Record<string, unknown>>;
  readonly files?: Readonly<Record<string, string>>;
}

async function buildPackageArchive(
  root: string,
  spec: FakePackageSpec
): Promise<{ bytes: Buffer; digest: string }> {
  const dir = `packages/${spec.name.replace('@keeco/', '')}`;
  const manifest = {
    name: spec.name,
    version: spec.version,
    type: 'module',
    main: 'dist/index.js',
    ...(spec.exports ? { exports: spec.exports } : {}),
    ...(spec.dependencies ? { dependencies: spec.dependencies } : {})
  };
  await mkdir(join(root, dir, 'dist'), { recursive: true });
  await writeFile(join(root, dir, 'package.json'), JSON.stringify(manifest, undefined, 2));
  await writeFile(
    join(root, dir, 'dist', 'index.js'),
    spec.entry ?? `export const name = ${JSON.stringify(spec.name)};\n`
  );
  const paths = [`${dir}/package.json`, `${dir}/dist/index.js`];
  for (const [path, content] of Object.entries(spec.files ?? {})) {
    const file = join(root, dir, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, content);
    paths.push(`${dir}/${path}`);
  }
  const bytes = await buildCodeArchive(root, paths);
  return { bytes, digest: digestCodeBytes(bytes) };
}

/** An importable host package the ambient symlink points at. */
async function buildHostPackage(
  root: string,
  name: string,
  version: string,
  exportLine: string
): Promise<string> {
  const dir = join(root, 'host', name.replace('@', '').replaceAll('/', '-'));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name, version, type: 'module', main: 'index.js' })
  );
  await writeFile(join(dir, 'index.js'), exportLine);
  return dir;
}

interface RecoveryFixture {
  readonly root: string;
  readonly source: MemoryArtifactSource;
  readonly pins: CompositionArtifactPin[];
  readonly store: PackageStore;
  readonly recoveryRoot: string;
}

async function recoveryFixture(
  specs: readonly FakePackageSpec[],
  source = new MemoryArtifactSource()
): Promise<RecoveryFixture> {
  const root = await workdir();
  const pins: CompositionArtifactPin[] = [];
  for (const spec of specs) {
    const { bytes, digest } = await buildPackageArchive(root, spec);
    const { artifactId } = source.put(bytes);
    pins.push({
      name: spec.name,
      version: spec.version,
      digest,
      tenantId: 'tenant-test',
      artifactId
    });
  }
  return {
    root,
    source,
    pins,
    store: new PackageStore(join(root, 'store')),
    recoveryRoot: join(root, 'recovery')
  };
}

const PUBLICATION = `sha256:${'1'.repeat(64)}`;

function recovery(
  fixture: RecoveryFixture,
  extra?: {
    pins?: CompositionArtifactPin[];
    resolveHostPackage?: (name: string) => Promise<string>;
  }
): PublishedCodeRecovery {
  return new PublishedCodeRecovery({
    source: fixture.source,
    packageStore: fixture.store,
    pins: extra?.pins ?? fixture.pins,
    publicationId: PUBLICATION,
    recoveryRoot: fixture.recoveryRoot,
    ...(extra?.resolveHostPackage ? { resolveHostPackage: extra.resolveHostPackage } : {})
  });
}

describe('decodeCodeArchive', () => {
  it('round-trips the deterministic archive format', async () => {
    const root = await workdir();
    await mkdir(join(root, 'packages/a/dist'), { recursive: true });
    await writeFile(join(root, 'packages/a/package.json'), '{"name":"@keeco/a"}');
    await writeFile(join(root, 'packages/a/dist/index.js'), 'export {};\n');
    const bytes = await buildCodeArchive(root, [
      'packages/a/package.json',
      'packages/a/dist/index.js'
    ]);
    expect(isCodeArchive(bytes)).toBe(true);
    const files = decodeCodeArchive(bytes);
    expect(files.map((file) => file.path)).toEqual([
      'packages/a/dist/index.js',
      'packages/a/package.json'
    ]);
    expect(files[1]!.bytes.toString()).toBe('{"name":"@keeco/a"}');
  });

  it('refuses a missing header, truncation, malformed lengths, reordering, path escapes, and empty bodies', () => {
    expect(() => decodeCodeArchive(Buffer.from('not-an-archive'))).toThrow(/header is missing/);
    expect(() => decodeCodeArchive(Buffer.concat([Buffer.from(ARCHIVE_HEADER)]))).toThrow(
      /archive is empty/
    );
    expect(() =>
      decodeCodeArchive(Buffer.concat([Buffer.from(ARCHIVE_HEADER), Buffer.from('a/b.js\0')]))
    ).toThrow(/truncated/);
    expect(() =>
      decodeCodeArchive(Buffer.concat([Buffer.from(ARCHIVE_HEADER), Buffer.from('a.js\0x\0')]))
    ).toThrow(/invalid length/);
    expect(() =>
      decodeCodeArchive(
        Buffer.concat([
          Buffer.from(ARCHIVE_HEADER),
          Buffer.from('b.js\u00001\u0000X'),
          Buffer.from('a.js\u00001\u0000Y')
        ])
      )
    ).toThrow(/out of order/);
    expect(() =>
      decodeCodeArchive(
        Buffer.concat([Buffer.from(ARCHIVE_HEADER), Buffer.from('../esc.js\u00001\u0000X')])
      )
    ).toThrow(/escapes its root/);
    // A length that overruns the buffer is truncation, not a short read.
    expect(() =>
      decodeCodeArchive(
        Buffer.concat([Buffer.from(ARCHIVE_HEADER), Buffer.from('a.js\u000010\u0000ab')])
      )
    ).toThrow(/exceeds its bytes/);
  });
});

describe('stripCodeArchivePackage', () => {
  const file = (path: string, bytes: string) => ({ path, bytes: Buffer.from(bytes) });

  it('re-roots one package prefix and reads its manifest', () => {
    const stripped = stripCodeArchivePackage([
      file('packages/a/package.json', '{"name":"@keeco/a","version":"1.0.0"}'),
      file('packages/a/dist/index.js', 'export {};')
    ]);
    expect(stripped.prefix).toBe('packages/a');
    expect(stripped.files.map((entry) => entry.path)).toEqual(['package.json', 'dist/index.js']);
    expect(stripped.manifest.name).toBe('@keeco/a');
  });

  it('refuses mixed prefixes, non-package trees, and missing manifests', () => {
    expect(() =>
      stripCodeArchivePackage([
        file('packages/a/package.json', '{}'),
        file('packages/b/package.json', '{}')
      ])
    ).toThrow(/exactly one package/);
    expect(() => stripCodeArchivePackage([file('apps/api/index.js', '')])).toThrow(
      /not package-rooted/
    );
    expect(() => stripCodeArchivePackage([file('packages/a/dist/index.js', '')])).toThrow(
      /no package\.json/
    );
  });

  it.each(['packages/development-runtime', 'packages/plugins/src/modules/authoring'])(
    'restores %s archives while refusing sibling packages',
    (group) => {
      const files = [
        file(
          `${group}/agent-creator/package.json`,
          '{"name":"@keeco/agent-creator","version":"0.1.0"}'
        ),
        file(`${group}/agent-creator/dist/index.js`, 'export {};')
      ];
      expect(stripCodeArchivePackage(files).prefix).toBe(`${group}/agent-creator`);
      expect(() =>
        stripCodeArchivePackage([
          ...files,
          file(`${group}/skill-creator/dist/index.js`, 'export {};')
        ])
      ).toThrow(/exactly one package/);
    }
  );
});

describe('firstPartyClosure', () => {
  it('pins nested builtin entrypoints to the owning package and its full closure', async () => {
    const root = await workdir();
    await buildPackageArchive(root, {
      name: '@keeco/plugins',
      version: '1.0.0',
      dependencies: { '@keeco/domain': '1.0.0' }
    });
    await buildPackageArchive(root, { name: '@keeco/domain', version: '1.0.0' });
    await mkdir(join(root, 'packages/plugins/src/modules/knowledge'), { recursive: true });
    await rename(
      join(root, 'packages/domain'),
      join(root, 'packages/plugins/src/modules/knowledge/engine')
    );
    expect(packageNameOf('@keeco/plugins/knowledge')).toBe('@keeco/plugins');
    const closure = await firstPartyClosure(root, [
      '@keeco/plugins/knowledge',
      '@keeco/plugins/skills'
    ]);
    expect(closure.map((code) => code.name).sort()).toEqual([
      '@keeco/domain',
      '@keeco/plugins/knowledge',
      '@keeco/plugins/skills'
    ]);
    expect(closure[0]!.digest).toBe(closure[1]!.digest);
  });
  it('walks the full transitive @keeco/* dependency chain from the byte archives', async () => {
    const root = await workdir();
    await buildPackageArchive(root, {
      name: '@keeco/alpha',
      version: '1.0.0',
      dependencies: { '@keeco/beta': '1.0.0', '@example/ambient': '1.0.0' }
    });
    await buildPackageArchive(root, {
      name: '@keeco/beta',
      version: '1.0.0',
      dependencies: { '@keeco/gamma': '1.0.0' }
    });
    await buildPackageArchive(root, { name: '@keeco/gamma', version: '1.0.0' });
    const closure = await firstPartyClosure(root, ['@keeco/alpha']);
    expect(closure.map((code) => code.name).sort()).toEqual([
      '@keeco/alpha',
      '@keeco/beta',
      '@keeco/gamma'
    ]);
    // The ambient edge never joins the first-party closure.
    expect(closure.some((code) => code.name === '@example/ambient')).toBe(false);
  });
});

describe('PublishedCodeRecovery', () => {
  it('restores a builtin subpath from archived exports instead of the package root', async () => {
    const fixture = await recoveryFixture([
      {
        name: '@keeco/plugins',
        version: '1.0.0',
        entry: 'export const marker = "composition-root";',
        exports: {
          '.': './dist/index.js',
          './knowledge': './dist/modules/knowledge/index.js',
          './missing': './dist/modules/missing/index.js'
        },
        files: { 'dist/modules/knowledge/index.js': 'export const marker = "retained-knowledge";' }
      }
    ]);
    const loader = recovery(fixture);
    await loader.stage();
    expect((await loader.importModule('@keeco/plugins')).marker).toBe('composition-root');
    expect((await loader.importModule('@keeco/plugins/knowledge')).marker).toBe(
      'retained-knowledge'
    );
    await expect(loader.importModule('@keeco/plugins/private')).rejects.toThrow('does not export');
    await expect(loader.importModule('@keeco/plugins/missing')).rejects.toThrow('does not exist');
  });
  it('stages the pinned closure and imports real module bytes through the stage node_modules', async () => {
    const fixture = await recoveryFixture([
      {
        name: '@keeco/alpha',
        version: '1.0.0',
        dependencies: { '@keeco/beta': '1.0.0', '@example/host-lib': '1.2.3' },
        entry:
          "import { tag } from '@keeco/beta';\n" +
          "import { hostTag } from '@example/host-lib';\n" +
          'export const probe = `alpha/${tag}/${hostTag}`;\n'
      },
      { name: '@keeco/beta', version: '1.0.0', entry: "export const tag = 'staged-beta';\n" }
    ]);
    const hostDir = await buildHostPackage(
      fixture.root,
      '@example/host-lib',
      '1.2.3',
      "export const hostTag = 'host-1.2.3';\n"
    );
    const loader = recovery(fixture, {
      resolveHostPackage: async (name) => {
        if (name === '@example/host-lib') return hostDir;
        throw new Error(`unexpected host resolve: ${name}`);
      }
    });
    await loader.stage();
    expect(loader.isStaged('@keeco/alpha')).toBe(true);
    // Pin names with subpaths collapse to the staged package.
    expect(loader.isStaged('@keeco/alpha/sub')).toBe(true);
    expect(loader.pinOf('@keeco/beta')?.digest).toBe(
      fixture.pins.find((pin) => pin.name === '@keeco/beta')?.digest
    );
    const mod = (await loader.importModule('@keeco/alpha')) as { probe: string };
    // The @keeco/beta edge resolved to the STAGED pinned copy, and the
    // ambient edge to the host's single symlinked instance.
    expect(mod.probe).toBe('alpha/staged-beta/host-1.2.3');

    // A new process re-verifies the archive and rebuilds its own stage; it
    // therefore needs the same explicit ambient dependency resolver.
    const reuse = recovery(fixture, {
      resolveHostPackage: async (name) => {
        if (name === '@example/host-lib') return hostDir;
        throw new Error(`unexpected host resolve: ${name}`);
      }
    });
    await reuse.stage();
    const again = (await reuse.importModule('@keeco/alpha')) as { probe: string };
    expect(again.probe).toBe('alpha/staged-beta/host-1.2.3');

    // Only the stage of a process that has ended is removed by the next one.
    const [ended, live] = await readdir(fixture.recoveryRoot);
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    await writeFile(
      join(fixture.recoveryRoot, ended!, 'owner.json'),
      JSON.stringify({ host: hostname(), pid: gone })
    );
    await recovery(fixture, { resolveHostPackage: async () => hostDir }).stage();
    const stages = await readdir(fixture.recoveryRoot);
    expect(stages).toHaveLength(2);
    expect(stages).toContain(live);
    expect(stages).not.toContain(ended);
  });

  it('refuses digest tampering — a pin whose digest matches no truthful record', async () => {
    const fixture = await recoveryFixture([{ name: '@keeco/alpha', version: '1.0.0' }]);
    const tampered = recovery(fixture, {
      pins: fixture.pins.map((pin) => ({ ...pin, digest: `sha256:${'0'.repeat(64)}` }))
    });
    // The truthful record digest mismatches the tampered pin first.
    await expect(tampered.stage()).rejects.toThrow(/drifted/);
  });

  it('refuses when the artifact record itself drifted from the pin', async () => {
    const drifting = new DriftingRecordSource();
    const fixture = await recoveryFixture([{ name: '@keeco/alpha', version: '1.0.0' }], drifting);
    await expect(recovery(fixture).stage()).rejects.toThrow(/drifted/);
  });

  it('verifies the stream hash itself when the record carries no digest', async () => {
    const plain = new NullDigestSource();
    const fixture = await recoveryFixture([{ name: '@keeco/alpha', version: '1.0.0' }], plain);
    const mismatched = recovery(fixture, {
      pins: fixture.pins.map((pin) => ({ ...pin, digest: `sha256:${'7'.repeat(64)}` }))
    });
    await expect(mismatched.stage()).rejects.toThrow(/bytes changed/);
  });

  it('refuses a publication pinned without its first-party closure', async () => {
    const fixture = await recoveryFixture([
      { name: '@keeco/alpha', version: '1.0.0', dependencies: { '@keeco/beta': '1.0.0' } },
      { name: '@keeco/beta', version: '1.0.0' }
    ]);
    const incomplete = recovery(fixture, {
      pins: fixture.pins.filter((pin) => pin.name === '@keeco/alpha')
    });
    await expect(incomplete.stage()).rejects.toThrow(
      /missing pinned first-party package @keeco\/beta required by @keeco\/alpha/
    );
  });

  it('refuses an ambient dependency whose host instance drifted', async () => {
    const fixture = await recoveryFixture([
      {
        name: '@keeco/alpha',
        version: '1.0.0',
        dependencies: { '@example/host-lib': '1.2.3' }
      }
    ]);
    const hostDir = await buildHostPackage(
      fixture.root,
      '@example/host-lib',
      '2.0.0',
      'export const hostTag = 2;\n'
    );
    const loader = recovery(fixture, { resolveHostPackage: async () => hostDir });
    await expect(loader.stage()).rejects.toThrow(/host instance is incompatible/i);
  });

  it('imports an exact npm alias using the pinned host package identity', async () => {
    const fixture = await recoveryFixture([
      {
        name: '@keeco/alpha',
        version: '1.0.0',
        dependencies: { 'host-alias': 'npm:@example/host-lib@1.2.3' },
        entry: "export { tag } from 'host-alias';\n"
      }
    ]);
    const hostDir = await buildHostPackage(
      fixture.root,
      '@example/host-lib',
      '1.2.3',
      "export const tag = 'aliased';\n"
    );
    const loader = recovery(fixture, {
      resolveHostPackage: async (name) => {
        expect(name).toBe('host-alias');
        return hostDir;
      }
    });
    await loader.stage();
    expect((await loader.importModule('@keeco/alpha')).tag).toBe('aliased');
  });

  it.each([
    ['npm:@example/host-lib@^1.2.3', '@example/host-lib', '1.2.3', /requires exact versions/],
    ['npm:@example/host-lib@1.2.3', '@example/other', '1.2.3', /host instance is incompatible/i],
    ['npm:@example/host-lib@1.2.3', '@example/host-lib', '1.2.4', /host instance is incompatible/i]
  ])(
    'refuses incompatible npm alias %s with host %s@%s',
    async (declared, name, version, error) => {
      const fixture = await recoveryFixture([
        { name: '@keeco/alpha', version: '1.0.0', dependencies: { 'host-alias': declared } }
      ]);
      const hostDir = await buildHostPackage(fixture.root, name, version, 'export {};\n');
      await expect(
        recovery(fixture, { resolveHostPackage: async () => hostDir }).stage()
      ).rejects.toThrow(error);
    }
  );

  it.each([
    ['file:../../vendor/zod-3.25.76-keeco.1', '3.25.76', /host instance is incompatible/i],
    ['file:../../vendor/zod-3.25.76-keeco.1.tgz', '3.25.76', /host instance is incompatible/i],
    ['file:../../elsewhere/zod-3.25.76-keeco.1.tgz', '3.25.76-keeco.1', /requires exact versions/]
  ])(
    'refuses an unpinned vendored alias or host build (%s, %s)',
    async (declared, version, error) => {
      const fixture = await recoveryFixture([
        { name: '@keeco/alpha', version: '1.0.0', dependencies: { 'zod-a2ui': declared } }
      ]);
      const hostDir = await buildHostPackage(fixture.root, 'zod', version, 'export {};\n');
      await expect(
        recovery(fixture, { resolveHostPackage: async () => hostDir }).stage()
      ).rejects.toThrow(error);
    }
  );

  it('refuses a non-exact dependency version at manifest-facts time', async () => {
    const fixture = await recoveryFixture([
      {
        name: '@keeco/alpha',
        version: '1.0.0',
        dependencies: { '@example/host-lib': '^1.2.3' }
      }
    ]);
    const hostDir = await buildHostPackage(
      fixture.root,
      '@example/host-lib',
      '1.2.3',
      'export const hostTag = 1;\n'
    );
    const loader = recovery(fixture, { resolveHostPackage: async () => hostDir });
    await expect(loader.stage()).rejects.toThrow(/recovery closure requires exact versions/);
  });

  it('treats a legacy raw-file pin as verifiable but never mountable', async () => {
    const root = await workdir();
    const source = new MemoryArtifactSource();
    const raw = Buffer.from('export const monitorPlugin = () => undefined;\n');
    const { artifactId } = source.put(raw);
    const store = new PackageStore(join(root, 'store'));
    const fixture: RecoveryFixture = {
      root,
      source,
      pins: [
        {
          name: '@keeco/monitor',
          version: '0.1.0',
          digest: digestCodeBytes(raw),
          tenantId: 'tenant-test',
          artifactId
        }
      ],
      store,
      recoveryRoot: join(root, 'recovery')
    };
    const loader = recovery(fixture);
    // Staging classifies it honestly instead of failing half-way.
    await loader.stage();
    expect(loader.isStaged('@keeco/monitor')).toBe(false);
    await expect(loader.importModule('@keeco/monitor')).rejects.toThrow(
      /legacy raw-file pin .* re-stage the publication/
    );
  });

  it('never stages deployment bundle pins — they verify, they do not load', async () => {
    const fixture = await recoveryFixture([{ name: '@keeco/alpha', version: '1.0.0' }]);
    const bundlePin: CompositionArtifactPin = {
      name: '@keeco/foundation',
      version: '9.9.9',
      digest: `sha256:${'e'.repeat(64)}`,
      tenantId: 'tenant-test',
      artifactId: 'artifact-that-does-not-exist'
    };
    const loader = recovery(fixture, { pins: [...fixture.pins, bundlePin] });
    // The unreachable artifactId proves the loader never opened it.
    await loader.stage();
    expect(loader.isStaged('@keeco/foundation')).toBe(false);
    await expect(loader.importModule('@keeco/foundation')).rejects.toThrow(
      /not a staged first-party package/
    );
  });

  it('refuses a pin whose bytes hold a different package or version', async () => {
    const root = await workdir();
    const source = new MemoryArtifactSource();
    const { bytes, digest } = await buildPackageArchive(root, {
      name: '@keeco/beta',
      version: '1.0.0'
    });
    const { artifactId } = source.put(bytes);
    const store = new PackageStore(join(root, 'store'));
    const mismatchedName: CompositionArtifactPin = {
      name: '@keeco/alpha',
      version: '1.0.0',
      digest,
      tenantId: 'tenant-test',
      artifactId
    };
    await expect(
      new PublishedCodeRecovery({
        source,
        packageStore: store,
        pins: [mismatchedName],
        publicationId: PUBLICATION,
        recoveryRoot: join(root, 'recovery')
      }).stage()
    ).rejects.toThrow(/holds package @keeco\/beta, not @keeco\/alpha/);

    const mismatchedVersion: CompositionArtifactPin = {
      ...mismatchedName,
      name: '@keeco/beta',
      version: '2.0.0'
    };
    await expect(
      new PublishedCodeRecovery({
        source,
        packageStore: store,
        pins: [mismatchedVersion],
        publicationId: PUBLICATION,
        recoveryRoot: join(root, 'recovery-2')
      }).stage()
    ).rejects.toThrow(/the pin says 2\.0\.0/);
  });

  it('refuses one package pinned at two digests in a single publication', async () => {
    const fixture = await recoveryFixture([{ name: '@keeco/alpha', version: '1.0.0' }]);
    const [pin] = fixture.pins;
    const loader = recovery(fixture, {
      pins: [pin!, { ...pin!, digest: `sha256:${'d'.repeat(64)}` }]
    });
    await expect(loader.stage()).rejects.toThrow(/two digests/);
  });
});
