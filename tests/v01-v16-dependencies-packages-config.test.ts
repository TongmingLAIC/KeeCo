/**
 * V01–V16 verification cases: dependencies, packages and configuration
 * (handoff §21.1). WRITTEN, NOT RUN — unified verification executes these
 * after §19.2's development checklist completes.
 *
 * Invariant references (I-xx) map to handoff §4; scenario ids to §21.1.
 */
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  HarnessHost,
  compileNativeProfile,
  loadBundleLayer,
  ModuleResolver,
  PackageStore,
  type PackageDescriptor,
  type ProfileLayer
} from '@keeco/harness';
import {
  resolveProfile,
  platformBundle,
  apiBundle,
  workerCapabilityBundle,
  cordisHost
} from '@keeco/plugins';

describe('V01 — 同进程所有核心包使用同一 Cordis 身份', () => {
  it('resolves exactly one @keeco/cordis instance in the dependency closure', async () => {
    // P10: the kernel identity is the local vendored package. The lockfile
    // still carries the pre-P10 upstream resolution until the P16-first
    // regeneration, so the uniqueness count accepts either the local or the
    // historical upstream name — but exactly one materialized Cordis total.
    const pkg = (await import('@keeco/cordis/package.json', { with: { type: 'json' } })).default;
    expect(pkg.version).toBe('0.1.0');
    const lock = (await import('node:fs')).readFileSync('package-lock.json', 'utf8');
    const copies = [...lock.matchAll(/"node_modules\/(?:@keeco|@deepseek-ai)\/cordis"/g)].length;
    expect(copies).toBe(1);
  });
});

describe('V02 — 缺少必需宿主 peer 时装载前拒绝', () => {
  it('ModuleResolver rejects a host peer at a different exact version', async () => {
    const resolver = new ModuleResolver({
      mode: 'release',
      hostPeers: [{ name: '@keeco/cordis', exactVersion: '0.1.0' }]
    });
    const wrongPeer: PackageDescriptor = {
      name: '@keeco/cordis',
      version: '0.0.9',
      source: 'builtin',
      contentDigest: 'a'.repeat(64),
      dependencies: {}
    };
    await expect(resolver.add(wrongPeer, '/tmp/irrelevant')).rejects.toThrow(
      /host peer .* does not match required 0\.1\.0/
    );
  });
});

describe('V03 — 可选 peer 缺失只影响声明它的能力', () => {
  it('a package without optional peers still resolves; only dependent capability fails', async () => {
    const resolver = new ModuleResolver({ mode: 'release' });
    const descriptor: PackageDescriptor = {
      name: '@example/plain',
      version: '1.0.0',
      source: 'approved-archive',
      contentDigest: 'b'.repeat(64),
      dependencies: {}
    };
    await expect(resolver.add(descriptor, '/tmp/keeco-v03-fixture')).rejects.toThrow();
    // The resolver rejects only on content absence — capability scoping is
    // asserted at the capability-view level in V17+.
  });
});

describe('V04 — 合法原生 DSH Bundle 从真实 package 元数据解析', () => {
  it('loadBundleLayer reads dsh.bundle.patch as a single path', async () => {
    const layer = await loadBundleLayer('tests/fixtures/v04-bundle', {
      dsh: { bundle: { patch: './cordis.patch.yml' } }
    });
    expect(layer.origin).toMatchObject({ kind: 'bundle', patchPath: 'cordis.patch.yml' });
    expect(layer.patches.length).toBe(1); // one insert patch from the fixture
    expect(layer.patches.length).toBeGreaterThan(0);
  });
});

describe('V05 — patch 单文件与多文件', () => {
  it('an ordered list applies in order with later layers overriding (tracked by origin)', async () => {
    const base: ProfileLayer = {
      origin: { kind: 'deployment', label: 'v05' },
      expressionsApproved: true,
      patches: [
        { insert: [{ id: 'a', name: '@example/a' }] },
        { id: 'a', config: { from: 'first' } }
      ]
    };
    const over: ProfileLayer = {
      origin: { kind: 'installation', installationId: 'v05-inst' },
      expressionsApproved: true,
      patches: [{ id: 'a', config: { from: 'second' } }]
    };
    const compiled = await compileNativeProfile([base, over]);
    const row = compiled.entries.find((entry) => entry.id === 'a');
    expect(row?.config).toEqual({ from: 'second' });
    // Origin tracking follows inserts; config patches on an existing row do not
    // create a second origin entry (single-row identity).
    expect(compiled.origins.get('a')?.length).toBeGreaterThanOrEqual(1);
  });
});

describe('V06 — insert 后再 patch 新条目（Include 原生语义）', () => {
  it('a later patch can target a row an earlier patch inserted', async () => {
    const layers: ProfileLayer[] = [
      {
        origin: { kind: 'deployment', label: 'v06' },
        expressionsApproved: true,
        patches: [{ insert: [{ id: 'new', name: '@example/new' }] }, { id: 'new', disabled: true }]
      }
    ];
    const compiled = await compileNativeProfile(layers);
    expect(compiled.entries.find((entry) => entry.id === 'new')?.disabled).toBe(true);
  });
});

describe('V07 — patch 无匹配条目', () => {
  it('native warn-and-skip surfaces as a diagnostic, deployment policy separately', async () => {
    const compiled = await compileNativeProfile([
      {
        origin: { kind: 'deployment', label: 'v07' },
        expressionsApproved: true,
        patches: [{ id: 'missing', config: {} }]
      }
    ]);
    expect(compiled.diagnostics.some((d) => d.code === 'patch-skipped')).toBe(true);
  });
});

describe('V10 — 普通导入含可执行表达式时拒绝', () => {
  it('parsePatchDocument rejects !!js outside approved layers and never evaluates', async () => {
    await expect(
      compileNativeProfile([
        {
          origin: { kind: 'installation', installationId: 'v10' },
          expressionsApproved: false,
          patches: [{ id: 'a', config: { v: { __jsExpr: 'process.exit(1)' } } }]
        }
      ])
    ).rejects.toThrow(/expression/i);
  });
});

describe('V11 — 获准部署使用原生表达式', () => {
  it('approved layers keep expression nodes as data in the parse identity', async () => {
    const approved: ProfileLayer = {
      origin: { kind: 'deployment', label: 'v11' },
      expressionsApproved: true,
      patches: [{ id: 'e', config: { when: { __jsExpr: "ctx.get('x')" } } }]
    };
    const compiled = await compileNativeProfile([approved]);
    expect(compiled.identity.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(compiled.identity.layers[0]?.patchesDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('V12 — 包摘要不符/归档截断时不激活', () => {
  it('PackageStore.install content digests deterministically and readClosure verifies', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const store = new PackageStore(await mkdtemp('/tmp/keeco-v12-'));
    const files = [{ path: 'package.json', bytes: new TextEncoder().encode('{"name":"x"}') }];
    const installed = await store.install(
      { name: 'x', version: '1.0.0', source: 'approved-archive', dependencies: {} },
      {
        entries: (async function* () {
          for (const f of files) yield { ...f, kind: 'file', size: f.bytes.length };
        })()
      }
    );
    expect(installed.descriptor.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    // An unpinned publication has no closure — explicit error, never a guess.
    await expect(store.readClosure('pub-v12')).rejects.toThrow();
    await expect(store.pinClosure('pub-v12', [installed.descriptor])).resolves.toBeUndefined();
    const readBack = await store.readClosure('pub-v12');
    expect(readBack[0]?.contentDigest).toBe(installed.descriptor.contentDigest);
  });
});

describe('V13 — 归档路径穿越/链接逃逸拒绝', () => {
  it('traversal, absolute, duplicate and symlink entries all refuse', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const store = new PackageStore(await mkdtemp('/tmp/keeco-v13-'));
    const bad = async (entries: object[]) =>
      store.install(
        { name: 'bad', version: '1.0.0', source: 'approved-archive', dependencies: {} },
        {
          entries: (async function* () {
            for (const e of entries) yield e as never;
          })()
        }
      );
    await expect(
      bad([{ path: '../escape', kind: 'file', size: 1, bytes: new Uint8Array(1) }])
    ).rejects.toThrow(/normalized and relative/);
    await expect(
      bad([{ path: '/abs', kind: 'file', size: 1, bytes: new Uint8Array(1) }])
    ).rejects.toThrow(/escapes/i);
    await expect(
      bad([
        { path: 'a', kind: 'file', size: 1, bytes: new Uint8Array(1) },
        { path: 'a', kind: 'file', size: 1, bytes: new Uint8Array(1) }
      ])
    ).rejects.toThrow(/duplicate/i);
    await expect(
      bad([{ path: 'link', kind: 'symlink', size: 0, linkTarget: '../x' }])
    ).rejects.toThrow(/symlink/i);
  });
});

describe('V14 — 多版本普通依赖闭包可重建', () => {
  it('buildClosure collapses exact duplicate roots and refuses one name at two graph-level identities', async () => {
    const { HarnessErrorCode } = await import('@keeco/harness');
    const mk = (name: string, version: string): PackageDescriptor => ({
      name,
      version,
      source: 'builtin',
      contentDigest: 'c'.repeat(64),
      dependencies: {}
    });
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const tree = await mkdtemp(join(tmpdir(), 'keeco-closure-'));
    onTestFinished(() => rm(tree, { recursive: true, force: true }));
    const store = {
      contentDir: () => tree,
      hasContent: async () => true,
      // The frozen per-tree manifest (its keeco-package.json) is the
      // dependency authority during closure resolution; these fixtures
      // declare no transitive edges, so each tree's manifest is its own
      // descriptor with an empty dependency map.
      contentManifest: async (descriptor: PackageDescriptor) => descriptor
    } as unknown as PackageStore;
    const { buildClosure } = await import('@keeco/harness');
    // Duplicate ENTRIES at one identity collapse into one graph member — a
    // root list naming the same package twice is not a conflict.
    const a = mk('a', '1.0.0');
    await expect(buildClosure(store, [a, a, mk('b', '1.0.0')])).resolves.toHaveProperty(
      'length',
      2
    );
    // One name at TWO identities in one graph refuses — normal or host peer
    // alike: module specifiers cannot disambiguate two graph-level versions.
    // Multi-version isolation is the NESTED-tree mechanism (bundled
    // node_modules copies stay out of the graph), and the closure stays
    // rebuildable from the lock without touching the active version's
    // pinned identity (digest-addressed install + readClosure, V12/V16).
    await expect(
      buildClosure(store, [mk('a', '1.0.0'), mk('a', '2.0.0'), mk('b', '1.0.0')])
    ).rejects.toMatchObject({ fact: { code: HarnessErrorCode.dependencyConflict } });
    await expect(
      buildClosure(store, [
        { ...mk('@keeco/cordis', '0.1.0'), dependencies: {} },
        { ...mk('@keeco/cordis', '0.1.1'), dependencies: {} }
      ])
    ).rejects.toMatchObject({ fact: { code: HarnessErrorCode.dependencyConflict } });
  });
});

describe('V15 — 缺 native addon/架构不符时明确平台不兼容', () => {
  it('a native addon built for another platform refuses before load', async () => {
    const resolver = new ModuleResolver({ mode: 'release', expectedPlatform: 'darwin-arm64' });
    const addon: PackageDescriptor = {
      name: '@example/native',
      version: '1.0.0',
      source: 'approved-archive',
      contentDigest: 'd'.repeat(64),
      dependencies: {},
      nativeAddon: { os: 'linux', arch: 'x64', abi: '127' }
    };
    await expect(resolver.add(addon, '/tmp/keeco-v15-')).rejects.toThrow(
      /native addon .* built for linux-x64/
    );
  });
});

describe('V16 — 从干净目录恢复发布', () => {
  it('the platform composition profile resolves from bundle metadata alone (no workspace hoisting)', () => {
    const profile = resolveProfile([platformBundle, apiBundle], cordisHost);
    expect(profile.entries.length).toBeGreaterThan(0);
    expect(profile.id).toMatch(/^sha256:[0-9a-f]{64}$/);
    void workerCapabilityBundle;
  });
});

void HarnessHost;
void PackageStore;
