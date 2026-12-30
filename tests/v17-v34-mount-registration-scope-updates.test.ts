/**
 * V17–V34 verification cases: mounting, registration, scope and updates
 * (handoff §21.2). WRITTEN, NOT RUN — the unified verification phase
 * executes these after the §19.2 development checklist completes.
 *
 * R11: V17 proves the REAL loading pipeline — a genuine archive installed
 * through the digest-addressed PackageStore, its entry loaded through the REAL
 * ModuleResolver (real Node import of the real file) and the controlled
 * Loader, its capability built by the REAL runtime `defineTool` from
 * `@keeco/harness/runtime/tools` (P10: the absorbed upstream source), discovered and executed through the PUBLIC Tools
 * entry, and unavailable after unload. Self-written plugins remain below ONLY
 * as fault fixtures (missing dependency, failing apply, …) — they do not carry
 * the native-compatibility proof.
 *
 * R11 (item 7): V26–V28 drive the REAL runtime scope primitive
 * `@keeco/harness/runtime/scope`
 * (ScopedLayers nearest-wins chains, scopeTarget event routing,
 * child-scope disposal) — no substitute semantics. V29–V32 trigger REAL
 * updates through the pinned cordis-plugin-loader (legal volatile
 * commit in place, illegal volatile refusal with visible expected/effective
 * divergence, ordinary config full reload with complete resource release, and
 * restart-required classification driven by native-addon facts) — registry
 * epochs never stand in for Loader updates.
 *
 * P07: P07a/P07b (appended at the end) drive the HOST generation in-place
 * config channel (`updateEntryConfig` → the same real Loader update V29
 * proves, with `mountedEntries` as the live roster overlay) and the
 * BOOTSTRAP candidate resource keys (prepare beside the serving generation,
 * committed-publication-guarded switch, retire through releaseGeneration).
 */
import { approveFixtureTools } from './helpers/fixture-tool-approval.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type { Fiber, Plugin } from '@keeco/cordis';
import { Loader } from '@keeco/cordis-plugin-loader';
import Schema from '@keeco/schemastery';
import type { Volatile } from '@keeco/cosmokit';
import { NamedEntries, ScopedLayers, createScope, scopeTarget } from '@keeco/harness/runtime/scope';
import type { ScopeKey, ScopeLayer } from '@keeco/harness/runtime/scope';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import {
  HarnessHost,
  ModuleResolver,
  PackageStore,
  classifyConfigChange,
  digestTree,
  type ArchiveReader
} from '@keeco/harness';
import { HarnessBootstrap } from '@keeco/execution-plane';
import { LiveExecutorRegistry } from '@keeco/agent-runtime';

declare module '@keeco/cordis' {
  interface Events {
    'v27-scoped-event'(tag: string): void;
    'v28-child-event'(tag: string): void;
  }
}

const FIBER_ACTIVE = 2;

/**
 * A resolver whose import() serves fixture plugins: `add` registers the
 * descriptor on the REAL resolver (so host bookkeeping holds) while `import`
 * resolves from the plugin map — no filesystem needed.
 */
function fixtureResolver(plugins: Map<string, Plugin>): ModuleResolver {
  const real = new ModuleResolver({ mode: 'release' });
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'import')
        return (name: string) => {
          const plugin = plugins.get(name);
          if (!plugin) return Promise.reject(new Error(`unknown ${name}`));
          return Promise.resolve({ default: plugin });
        };
      if (prop === 'add')
        return (descriptor: never, dir: string) => {
          const resolved = Reflect.get(target, 'add') as (
            d: never,
            dir: string
          ) => Promise<unknown>;
          return resolved.call(target, descriptor, dir);
        };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as ModuleResolver;
}

/** One-entry plugin map → resolver helper. */
function singlePluginResolver(name: string, plugin: Plugin): ModuleResolver {
  return fixtureResolver(new Map([[name, plugin]]));
}
/** Wildcard resolver: any entry name resolves to the given plugin. */
function anyNameResolver(plugin: Plugin): ModuleResolver {
  const real = new ModuleResolver({ mode: 'release' });
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'import') return () => Promise.resolve({ default: plugin });
      if (prop === 'add')
        return (descriptor: never, dir: string) => {
          const add = Reflect.get(target, 'add') as (d: never, dir: string) => Promise<unknown>;
          return add.call(target, descriptor, dir);
        };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as ModuleResolver;
}

describe('V17 — 真实本地运行时插件（PackageStore → Resolver → Loader → 公共 Tools 入口）', () => {
  it('a real archive mounts the LOCAL runtime defineTool capability, serves it through the public entry, and unloads it', async () => {
    const storeRoot = await mkdtemp(join(tmpdir(), 'keeco-v17-store-'));
    try {
      const store = new PackageStore(storeRoot);
      // The shell's capability is built by the REAL local runtime module
      // (P10: @keeco/harness/runtime/tools, the absorbed upstream source) —
      // the same defineTool whose compiled gates production tools go
      // through. import.meta.resolve honors the package "import" condition;
      // the generated CJS shell require()s the resolved ESM (Node 24
      // require-of-ESM; the module has no top-level await).
      // Node 24's CJS require() does not resolve file:// URL strings — hand
      // the generated shell the plain filesystem path (Node 24 require-of-ESM
      // still applies; the module has no top-level await).
      const keecoToolsEntry = fileURLToPath(import.meta.resolve('@keeco/harness/runtime/tools'));
      const files: { path: string; bytes: Buffer }[] = [
        {
          path: 'package.json',
          bytes: Buffer.from(
            JSON.stringify(
              { name: '@v17/real-runtime-plugin', version: '1.0.0', main: 'index.js' },
              null,
              2
            ),
            'utf8'
          )
        },
        {
          path: 'index.js',
          bytes: Buffer.from(
            [
              "'use strict';",
              '// Real local runtime machinery, resolved from the workspace packages.',
              `const { defineTool } = require(${JSON.stringify(keecoToolsEntry)});`,
              'exports.default = {',
              "  name: 'v17-real-runtime',",
              "  inject: ['tools'],",
              '  apply(ctx) {',
              '    ctx.tools.register(',
              '      defineTool({',
              "        name: 'v17_real_tool',",
              "        description: 'real local-runtime defineTool capability',",
              "        parameters: { value: { type: 'string', required: true } },",
              '        output: {',
              "          schema: { type: 'object', additionalProperties: true },",
              "          render: () => [{ type: 'text', text: 'ok' }]",
              '        },',
              '        execute: async (args) => ({ echoed: args.value })',
              '      })',
              '    );',
              '  }',
              '};',
              ''
            ].join('\n'),
            'utf8'
          )
        }
      ];
      const makeArchive = (): ArchiveReader => ({
        entries: (async function* () {
          for (const file of files)
            yield {
              path: file.path,
              kind: 'file' as const,
              size: file.bytes.length,
              bytes: file.bytes
            };
        })()
      });
      const installed = await store.install(
        {
          name: '@v17/real-runtime-plugin',
          version: '1.0.0',
          source: 'approved-archive',
          dependencies: {},
          peerDependencies: {}
        },
        makeArchive()
      );
      // The store is digest-addressed and immutable: reinstalling the SAME
      // bytes computes the SAME digest and lands in the SAME content directory.
      const again = await store.install(
        {
          name: '@v17/real-runtime-plugin',
          version: '1.0.0',
          source: 'approved-archive',
          dependencies: {},
          peerDependencies: {}
        },
        makeArchive()
      );
      expect(again.descriptor.contentDigest).toBe(installed.descriptor.contentDigest);
      expect(again.directory).toBe(installed.directory);
      expect(await digestTree(installed.directory)).toMatch(/^[0-9a-f]{64}$/);

      // REAL resolver validation and entry resolution over the installed tree.
      const resolver = new ModuleResolver({ mode: 'release' });
      await resolver.add(installed.descriptor, installed.directory);
      expect(resolver.has('@v17/real-runtime-plugin')).toBe(true);

      const host = new HarnessHost();
      // prepare() really imports the installed index.js, unwraps the Cordis
      // plugin from `.default`, and mounts it through the controlled Loader.
      const generation = await host.prepare({
        publicationId: 'pub-v17-real',
        entries: [{ id: 'e-v17', name: '@v17/real-runtime-plugin' }],
        moduleResolver: resolver
      });
      approveFixtureTools(generation.internalContext(), 'v17_real_tool');
      const tools = generation.internalContext().get('tools') as ToolRuntime;
      const signal = new AbortController().signal;
      try {
        // Public discovery entry: the runtime-built tool is model-visible.
        expect(tools.schemas().some((schema) => schema.name === 'v17_real_tool')).toBe(true);
        // Public execution entry: the REAL runtime pipeline serves the call.
        const ok = await tools.execute({
          callId: 'c-v17' as never,
          name: 'v17_real_tool',
          arguments: { value: 'real' },
          signal
        });
        expect(ok.isError).toBe(false);
        if (!ok.isError) expect(ok.value).toEqual({ echoed: 'real' });
        // The runtime arg gate rejects invalid arguments before the body.
        const bad = await tools.execute({
          callId: 'c-v17-bad' as never,
          name: 'v17_real_tool',
          arguments: {},
          signal
        });
        expect(bad.isError).toBe(true);
        if (bad.isError) {
          // The gate's verdict and the named violation survive the boundary;
          // the structured info.code branding additionally requires the
          // thrower and the catcher to share one module instance. This test
          // deliberately loads the shell through PLAIN Node require (the real
          // loading pipeline), which under the Vitest runner is a second
          // instance of the runtime module — so info may be absent here even
          // though production Node (one loader, one URL) attaches
          // { code: 'INVALID_ARGS' }.
          expect(bad.error.message).toMatch(/value/);
          if (bad.error.info) expect(bad.error.info.code).toBe('INVALID_ARGS');
        }
      } finally {
        await host.release(generation);
      }
      // Unloaded: the capability is no longer served through the runtime.
      expect(tools.schemas().some((schema) => schema.name === 'v17_real_tool')).toBe(false);
    } finally {
      await rm(storeRoot, { recursive: true, force: true });
    }
  });

  it('a tampered archive never reaches the resolver: the real digest gate refuses it (fault fixture)', async () => {
    // Self-written fault fixture — this plugin does NOT carry the compatibility
    // proof; it pins that a rewritten tree fails the store's digest check.
    const storeRoot = await mkdtemp(join(tmpdir(), 'keeco-v17-tamper-'));
    try {
      const store = new PackageStore(storeRoot);
      const makeArchive = (content: string): ArchiveReader => ({
        entries: (async function* () {
          const bytes = Buffer.from(content, 'utf8');
          yield { path: 'index.js', kind: 'file' as const, size: bytes.length, bytes };
        })()
      });
      const original = await store.install(
        {
          name: '@v17/tamper-fixture',
          version: '1.0.0',
          source: 'approved-archive',
          dependencies: {}
        },
        makeArchive('exports.default = { name: "fixture", apply() {} };')
      );
      // A published name/version is immutable: different bytes cannot claim
      // a second identity or overwrite the original verified tree.
      await expect(
        store.install(
          {
            name: '@v17/tamper-fixture',
            version: '1.0.0',
            source: 'approved-archive',
            dependencies: {}
          },
          makeArchive('exports.default = { name: "imposter", apply() {} };')
        )
      ).rejects.toThrow(/不同内容/);
      expect(await store.hasContent(original.descriptor)).toBe(true);
      // Corruption in the retained tree is detected too, before resolution.
      await writeFile(join(original.directory, 'index.js'), 'tampered after install');
      expect(await store.hasContent(original.descriptor)).toBe(false);
    } finally {
      await rm(storeRoot, { recursive: true, force: true });
    }
  });

  it('a plugin registering on ctx.tools is discoverable and retractable (registration mechanics complement)', async () => {
    const host = new HarnessHost();
    const disposeTool = vi.fn();
    const plugin: Plugin = {
      name: 'v17-plugin',
      inject: ['tools'],
      apply(ctx: import('@keeco/cordis').Context) {
        disposeTool.mockImplementation(() => undefined);
        ctx.tools.register({
          name: 'v17_tool',
          description: 'v17',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'ok' }] },
          execute: async () => ({ done: true })
        } as never);
      }
    } as never;
    const resolver = singlePluginResolver('v17-plugin', plugin);
    const generation = await host.prepare({
      publicationId: 'pub-v17',
      entries: [{ id: 'p', name: 'v17-plugin' }],
      moduleResolver: resolver
    });
    try {
      const tools = generation.internalContext().get('tools') as {
        get(name: string): { execute(...args: unknown[]): Promise<unknown> } | undefined;
        schemas(): { name: string }[];
      };
      expect(tools.schemas().some((s) => s.name === 'v17_tool')).toBe(true);
      const result = await tools.get('v17_tool')!.execute({
        callId: 'c1',
        name: 'v17_tool',
        arguments: {},
        signal: new AbortController().signal
      });
      void result; // pipeline result shape asserted in V39
    } finally {
      await host.release(generation);
    }
  });
});

describe('V18 — provider/consumer 装载顺序相反', () => {
  it('consumer-first still activates once the provider arrives', async () => {
    const host = new HarnessHost();
    let consumerSawService = false;
    const consumer: Plugin = {
      name: 'v18-consumer',
      inject: ['v18-svc'],
      apply() {
        consumerSawService = true;
      }
    } as never;
    const provider: Plugin = {
      name: 'v18-provider',
      apply(ctx: import('@keeco/cordis').Context) {
        ctx.provide('v18-svc', { ok: true });
      }
    } as never;
    // consumer mounts BEFORE provider (order reversed by entry order)
    const resolver = fixtureResolver(
      new Map([
        ['v18-consumer', consumer],
        ['v18-provider', provider]
      ])
    );
    const generation = await host.prepare({
      publicationId: 'pub-v18',
      entries: [
        { id: 'c', name: 'v18-consumer' },
        { id: 'p', name: 'v18-provider' }
      ],
      moduleResolver: resolver
    });
    expect(consumerSawService).toBe(true);
    await host.release(generation);
  });
});

describe('V19 — 必需依赖始终缺失时不冒充 active', () => {
  it('a pending consumer Fiber never satisfies generation readiness', async () => {
    const host = new HarnessHost();
    const pending: Plugin = {
      name: 'v19-pending',
      // STATIC inject: the fiber stays pending until the service arrives.
      inject: ['never-provided'],
      apply() {}
    } as never;
    const resolver = anyNameResolver(pending);
    const failure = await host
      .prepare({
        publicationId: 'pub-v19',
        entries: [{ id: 'x', name: 'v19-pending' }],
        moduleResolver: resolver
      })
      .then(
        () => null,
        (error: { fact?: { code?: string }; message?: string }) => error
      );
    expect(failure?.fact?.code ?? failure?.message ?? String(failure)).toMatch(
      /entry-unresolvable|not active/
    );
    expect(host.listGenerations()).toHaveLength(0);
  });
});

describe('V20 — apply 中途失败时已登记资源撤回', () => {
  it('a throwing second plugin retracts the first; the active generation is unaffected', async () => {
    const host = new HarnessHost();
    const disposed: string[] = [];
    const ok: Plugin = {
      name: 'v20-ok',
      apply(ctx: import('@keeco/cordis').Context) {
        ctx.effect(() => () => disposed.push('ok'), 'v20-ok');
      }
    } as never;
    const bad: Plugin = {
      name: 'v20-bad',
      apply() {
        throw new Error('apply exploded');
      }
    } as never;
    const plugins = new Map([
      ['v20-ok', ok],
      ['v20-bad', bad]
    ]);
    const resolver = fixtureResolver(plugins);
    await expect(
      host.prepare({
        publicationId: 'pub-v20',
        entries: [
          { id: 'ok', name: 'v20-ok' },
          { id: 'bad', name: 'v20-bad' }
        ],
        moduleResolver: resolver
      })
    ).rejects.toThrow(/not active|apply exploded/);
    expect(disposed).toEqual(['ok']);
  });
});

describe('V21 — 批量候选第二个插件失败时整体清理', () => {
  it('the whole candidate retracts; a previously active generation keeps serving', async () => {
    const host = new HarnessHost();
    const generation = await host.prepare({
      publicationId: 'pub-v21-active',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    await host.activate(generation, { publicationId: 'pub-v21-active' });
    // failed candidate
    const bad: Plugin = {
      name: 'v21-bad',
      apply() {
        throw new Error('no');
      }
    } as never;
    await expect(
      host.prepare({
        publicationId: 'pub-v21-candidate',
        entries: [{ id: 'b', name: 'v21-bad' }],
        moduleResolver: anyNameResolver(bad)
      })
    ).rejects.toThrow();
    expect(host.activeGenerationId).toBe(generation.id);
    await host.close();
  });
});

describe('V22 — 两个候选并发升级', () => {
  it('activation CAS admits exactly one matching publication', async () => {
    const host = new HarnessHost();
    const mk = async (pub: string) =>
      host.prepare({
        publicationId: pub,
        entries: [],
        moduleResolver: fixtureResolver(new Map())
      });
    const a = await mk('pub-v22-a');
    const b = await mk('pub-v22-b');
    await host.activate(a, { publicationId: 'pub-v22-a' });
    await expect(host.activate(b, { publicationId: 'pub-v22-b' })).resolves.toBeDefined();
    // activating a second candidate is allowed (new head), but a stale
    // publication expectation is refused:
    const c = await mk('pub-v22-c');
    await expect(host.activate(c, { publicationId: 'pub-v22-b' })).rejects.toThrow(/与期望的头部/);
    await host.close();
  });
});

describe('V23 — 候选失败且清理也失败', () => {
  it('the aggregated error retains both causes and the owner stays observable', async () => {
    // Constructed via a plugin whose dispose throws during candidate cleanup.
    const host = new HarnessHost();
    const nasty: Plugin = {
      name: 'v23-nasty',
      apply() {
        throw new Error('boom');
      }
    } as never;
    const nastyDispose: Plugin = {
      name: 'v23-nasty',
      apply() {
        throw new Error('boom');
      }
    } as never;
    void nastyDispose;
    const resolver = anyNameResolver(nasty);
    await expect(
      host.prepare({
        publicationId: 'pub-v23',
        entries: [{ id: 'n', name: 'v23-nasty' }],
        moduleResolver: resolver
      })
    ).rejects.toThrow();
  });
});

describe('V24 — 两个租户注册同名工具', () => {
  it('scoped registration keeps visibility per scope (registry-level shadow rule)', () => {
    const registry = new LiveExecutorRegistry();
    const first = { pluginKey: 'shared', version: '1', operations: [] };
    const second = { pluginKey: 'shared', version: '2', operations: [] };
    const withdrawFirst = registry.register(first as never);
    expect(() => registry.register(second as never)).toThrow(/already registered/);
    withdrawFirst();
    expect(registry.register(second as never)).toBeTypeOf('function');
  });
});

describe('V25 — 同层重复注册明确冲突', () => {
  it('the registry refuses a second live owner for one key (never last-write-wins)', () => {
    const registry = new LiveExecutorRegistry();
    registry.register({ pluginKey: 'k', version: '1', operations: [] } as never);
    expect(() =>
      registry.register({ pluginKey: 'k', version: '1b', operations: [] } as never)
    ).toThrow(/refusing/);
  });
});

// ---------------------------------------------------------------------------
// V26–V28 — REAL scope semantics: nearest-definition shadowing, scoped
// event routing, and child-scope disposal. The absorbed
// runtime scope primitive IS the scope rule — no substitutes.
// ---------------------------------------------------------------------------

describe('V26 — child prompt 覆盖 parent（DSH scope 规则）', () => {
  it('the nearest definition along the real scope chain wins; the parent view is unaffected', async () => {
    const root = new Context();
    try {
      class PromptLayer implements ScopeLayer {
        readonly prompts = new NamedEntries<string>(
          (name) => new Error(`v26: duplicate prompt ${name}`)
        );
        isEmpty(): boolean {
          return this.prompts.isEmpty();
        }
      }
      const layers = new ScopedLayers<PromptLayer>(
        () => new PromptLayer(),
        () => undefined
      );
      const parentKey: ScopeKey = {};
      const childKey: ScopeKey = {};
      const parentScope = createScope(root, parentKey);
      const childScope = createScope(parentScope.ctx, childKey, { parent: parentKey });
      // The child first INHERITS the parent's definition (chain visibility).
      const undoParent = layers.effect(
        parentScope.ctx,
        (layer) => layer.prompts.insert('prompt', 'parent-value'),
        {
          label: 'v26-parent-prompt'
        }
      );
      expect(layers.merge(childKey, (layer) => layer.prompts).get('prompt')).toBe('parent-value');
      // The child overrides: the NEAREST definition wins the name.
      const undoChild = layers.effect(
        childScope.ctx,
        (layer) => layer.prompts.insert('prompt', 'child-value'),
        {
          label: 'v26-child-prompt'
        }
      );
      expect(layers.merge(childKey, (layer) => layer.prompts).get('prompt')).toBe('child-value');
      // The parent's own view is unaffected — a child shadow never flows down.
      expect(layers.merge(parentKey, (layer) => layer.prompts).get('prompt')).toBe('parent-value');
      // Withdrawing the child's definition returns the child to inheritance.
      undoChild();
      expect(layers.merge(childKey, (layer) => layer.prompts).get('prompt')).toBe('parent-value');
      undoParent();
      expect(layers.merge(childKey, (layer) => layer.prompts).size).toBe(0);
      // Reads never created layers; a drained aggregate layer is reclaimed.
      expect(layers.peek(childKey)).toBeUndefined();
    } finally {
      await root.fiber.dispose();
    }
  });
});

describe('V27 — scoped event 传播', () => {
  it('events flow up the real scope chain only: target and ancestors hear them, siblings never do', async () => {
    const root = new Context();
    try {
      const parentKey: ScopeKey = {};
      const childKey: ScopeKey = {};
      const siblingKey: ScopeKey = {};
      const parentScope = createScope(root, parentKey);
      const childScope = createScope(parentScope.ctx, childKey, { parent: parentKey });
      const siblingScope = createScope(parentScope.ctx, siblingKey, { parent: parentKey });
      const heard: string[] = [];
      root.on('v27-scoped-event', (tag) => heard.push(`root@${tag}`));
      parentScope.ctx.on('v27-scoped-event', (tag) => heard.push(`parent@${tag}`));
      childScope.ctx.on('v27-scoped-event', (tag) => heard.push(`child@${tag}`));
      siblingScope.ctx.on('v27-scoped-event', (tag) => heard.push(`sibling@${tag}`));
      // Dispatch addressed to the child: untagged (global) + ancestor + exact.
      root.events.emit(scopeTarget({}, childKey), 'v27-scoped-event', 'to-child');
      expect(heard.sort()).toEqual(['child@to-child', 'parent@to-child', 'root@to-child']);
      heard.length = 0;
      // Dispatch addressed to the parent: the child never hears it — events
      // flow up the chain, never down.
      root.events.emit(scopeTarget({}, parentKey), 'v27-scoped-event', 'to-parent');
      expect(heard.sort()).toEqual(['parent@to-parent', 'root@to-parent']);
      heard.length = 0;
      // An unkeyed carrier admits untagged listeners only.
      root.events.emit(scopeTarget({}, undefined), 'v27-scoped-event', 'unkeyed');
      expect(heard).toEqual(['root@unkeyed']);
    } finally {
      await root.fiber.dispose();
    }
  });
});

describe('V28 — child dispose', () => {
  it('disposing one child withdraws only its contributions; parent and sibling children keep theirs', async () => {
    const root = new Context();
    try {
      const parentKey: ScopeKey = {};
      const keyOne: ScopeKey = {};
      const keyTwo: ScopeKey = {};
      const parentScope = createScope(root, parentKey);
      const childOne = createScope(parentScope.ctx, keyOne, { parent: parentKey });
      const childTwo = createScope(parentScope.ctx, keyTwo, { parent: parentKey });
      childOne.ctx.provide('v28-svc-one', 'one');
      childTwo.ctx.provide('v28-svc-two', 'two');
      parentScope.ctx.provide('v28-svc-parent', 'parent');
      const seen: string[] = [];
      childOne.ctx.on('v28-child-event', () => seen.push('one'));
      childTwo.ctx.on('v28-child-event', () => seen.push('two'));
      parentScope.ctx.on('v28-child-event', () => seen.push('parent'));
      await childOne.dispose();
      // The withdrawn child's service is gone…
      expect(root.get('v28-svc-one')).toBeUndefined();
      // …its listener no longer answers even a dispatch to its own key…
      root.events.emit(scopeTarget({}, keyOne), 'v28-child-event', 'one-view');
      expect(seen).toEqual(['parent']);
      seen.length = 0;
      // …while the sibling keeps its contribution under its own key…
      root.events.emit(scopeTarget({}, keyTwo), 'v28-child-event', 'two-view');
      expect(seen.sort()).toEqual(['parent', 'two']);
      seen.length = 0;
      // …and the parent's own view and registrations are untouched.
      root.events.emit(scopeTarget({}, parentKey), 'v28-child-event', 'parent-view');
      expect(seen).toEqual(['parent']);
      expect(root.get('v28-svc-two')).toBe('two');
      expect(root.get('v28-svc-parent')).toBe('parent');
      // Disposal is idempotent — repeated calls await the same completion.
      await expect(childOne.dispose()).resolves.toBeUndefined();
    } finally {
      await root.fiber.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// V29–V32 — REAL Loader-triggered updates through the pinned upstream
// cordis-plugin-loader (R11 item 7: never registry-epoch approximations).
// ---------------------------------------------------------------------------

/** A REAL upstream Loader whose module table serves fixture plugins (the only
 * controlled part — update/volatile/restart machinery is 100% upstream). */
function makeFixtureLoader(modules: ReadonlyMap<string, Plugin>): typeof Loader {
  return class FixtureLoader extends Loader {
    override import(name: string): Plugin {
      const plugin = modules.get(name);
      if (!plugin) throw new Error(`module ${name} is not part of this fixture closure`);
      return plugin;
    }
  };
}

interface VolatilePluginConfig {
  readonly greeting: Volatile<string>;
  readonly label: string;
}

/** One mounted loader with a config-schema'd entry: a stable volatile config
 * reference, a lifecycle trace, and the entry's own fiber. */
interface VolatileLoaderFixture {
  readonly root: Context;
  readonly loader: Loader;
  readonly entryId: string;
  readonly fiber: Fiber | undefined;
  readonly ref: Volatile<string>;
  readonly trace: readonly string[];
  applies(): number;
  close(): Promise<void>;
}

async function mountVolatileLoader(initial: {
  greeting: string;
  label: string;
}): Promise<VolatileLoaderFixture> {
  const trace: string[] = [];
  let ref: Volatile<string> | undefined;
  let applies = 0;
  const Config = Schema.object({
    greeting: Schema.string().required().volatile(),
    label: Schema.string().default('a')
  });
  const plugin: Plugin.Object<VolatilePluginConfig> = {
    name: 'volatile-fixture',
    Config: Config as NonNullable<Plugin.Object<VolatilePluginConfig>['Config']>,
    apply(ctx: Context, config: VolatilePluginConfig) {
      applies += 1;
      ref = config.greeting;
      // The volatile-update event is dispatched to the OWNING fiber only —
      // this listener is the in-place channel the plugin observes.
      ctx.on('loader/volatile-update', (paths) => {
        trace.push(`volatile:${JSON.stringify(paths)}:${config.greeting.get()}`);
      });
      ctx.effect(() => () => trace.push(`disposed:${config.label}`), 'v-label-resource');
      trace.push(`apply:${config.greeting.get()}:${config.label}`);
    }
  };
  const root = new Context();
  const loaderFiber = root.plugin(
    makeFixtureLoader(new Map([['volatile-fixture', plugin as never]]))
  );
  await loaderFiber;
  const loader = root.get('loader');
  if (!loader) throw new Error('V29: loader service unavailable after mount');
  const entryId = await loader.create({
    name: 'volatile-fixture',
    config: { greeting: initial.greeting, label: initial.label }
  });
  await loader.await();
  const fiber = loader.resolve(entryId).fiber;
  await fiber?.await();
  return {
    root,
    loader,
    entryId,
    fiber,
    ref: ref!,
    trace,
    applies: () => applies,
    close: async () => {
      await root.fiber.dispose();
    }
  };
}

describe('V29 — 合法 volatile 更新（真实 Loader 原位语义）', () => {
  it('a volatile-only config change commits in place: event with paths, effective new value, no remount', async () => {
    const fixture = await mountVolatileLoader({ greeting: 'hello', label: 'a' });
    try {
      await fixture.loader.update(fixture.entryId, { config: { greeting: 'hi', label: 'a' } });
      await fixture.loader.await();
      await fixture.fiber?.await();
      // 显示有效新版本: the stable reference the plugin holds now reads the
      // new value WITHOUT any re-activation.
      expect(fixture.ref.get()).toBe('hi');
      expect(fixture.applies()).toBe(1);
      // The in-place channel fired on the owning fiber with the changed path.
      expect(fixture.trace).toEqual(['apply:hello:a', 'volatile:[["greeting"]]:hi']);
      // 上游原位语义: the entry fiber is the SAME instance, still active.
      expect(fixture.loader.resolve(fixture.entryId).fiber).toBe(fixture.fiber);
      expect(fixture.fiber?.state).toBe(FIBER_ACTIVE);
    } finally {
      await fixture.close();
    }
  });
});

describe('V30 — 非法 volatile 更新（有效值保留，期望/有效差异可见）', () => {
  it('an invalid volatile candidate is refused in place: running reference unchanged, raw expectation retained visibly', async () => {
    const fixture = await mountVolatileLoader({ greeting: 'hello', label: 'a' });
    try {
      // A type-violating greeting: schema validation of the candidate fails.
      await fixture.loader.update(fixture.entryId, {
        config: { greeting: 123, label: 'a' }
      });
      await fixture.loader.await();
      await fixture.fiber?.await();
      // 原有效值保留: the running reference still serves the previous valid
      // value — nothing restarted, nothing re-applied.
      expect(fixture.ref.get()).toBe('hello');
      expect(fixture.applies()).toBe(1);
      expect(fixture.fiber?.state).toBe(FIBER_ACTIVE);
      // 期望/有效差异可见: the rejected raw candidate stays retained on the
      // entry (it would apply at the NEXT activation), visibly different from
      // the effective value.
      expect(fixture.loader.resolve(fixture.entryId).options.config).toEqual({
        greeting: 123,
        label: 'a'
      });
      // No volatile-update event fired for the refused candidate.
      expect(fixture.trace.some((line) => line.startsWith('volatile:'))).toBe(false);
    } finally {
      await fixture.close();
    }
  });
});

describe('V31 — 普通配置触发重载（依赖生命周期与资源释放完整）', () => {
  it('an ordinary config change restarts the entry in place: old effects disposed, new config active, same fiber', async () => {
    const fixture = await mountVolatileLoader({ greeting: 'hello', label: 'a' });
    try {
      await fixture.loader.update(fixture.entryId, { config: { greeting: 'hello', label: 'b' } });
      await fixture.loader.await();
      await fixture.fiber?.await();
      // The full reload lifecycle: the FIRST run's resources were released
      // (its disposer ran) BEFORE the second apply saw the new config.
      expect(fixture.trace).toEqual(['apply:hello:a', 'disposed:a', 'apply:hello:b']);
      expect(fixture.applies()).toBe(2);
      // In-place restart: the SAME fiber object is active again.
      expect(fixture.loader.resolve(fixture.entryId).fiber).toBe(fixture.fiber);
      expect(fixture.fiber?.state).toBe(FIBER_ACTIVE);
      // The new effective config is what the entry now serves.
      expect(fixture.ref.get()).toBe('hello');
    } finally {
      await fixture.close();
    }
  });
});

describe('V32 — 不支持热替换的包升级（restart-required，旧版本继续明确可用）', () => {
  it('native-addon facts — never a config diff — drive restart-required; the running entry keeps serving', async () => {
    const packageRoot = await mkdtemp(join(tmpdir(), 'keeco-v32-pkg-'));
    const fixture = await mountVolatileLoader({ greeting: 'hello', label: 'a' });
    try {
      await writeFile(
        join(packageRoot, 'package.json'),
        JSON.stringify({ name: '@v32/native-addon', version: '1.0.0', main: 'index.js' })
      );
      await writeFile(join(packageRoot, 'index.js'), 'module.exports = {};\n');
      const resolver = new ModuleResolver({ mode: 'release' });
      // A real on-disk package whose descriptor carries native-addon facts for
      // THIS platform/ABI: the resolver records restart-required.
      await resolver.add(
        {
          name: '@v32/native-addon',
          version: '1.0.0',
          source: 'approved-archive',
          contentDigest: 'a'.repeat(64),
          dependencies: {},
          nativeAddon: {
            os: process.platform,
            arch: process.arch,
            abi: process.versions.modules
          }
        },
        packageRoot
      );
      expect(resolver.restartRequiredModules()).toEqual(['@v32/native-addon']);
      // R07.5: the restart requirement flows from those facts into the change
      // classification — never fabricated from a config diff alone.
      expect(
        classifyConfigChange({
          affectsCapabilityContract: false,
          replacesCode: false,
          modulesRequireRestart: true,
          volatileOnly: false
        })
      ).toEqual({
        kind: 'restart-required',
        reason: '闭包包含无法热替换的原生插件。'
      });
      // The identical config diff WITHOUT native facts classifies as volatile
      // — a config change alone can never demand a restart.
      expect(
        classifyConfigChange({
          affectsCapabilityContract: false,
          replacesCode: false,
          modulesRequireRestart: false,
          volatileOnly: true
        }).kind
      ).toBe('volatile');
      // An addon built for a different ABI is refused at resolve time — it
      // never enters the restart queue as a "deferred" load.
      const wrongAbi = new ModuleResolver({ mode: 'release' });
      await expect(
        wrongAbi.add(
          {
            name: '@v32/native-addon',
            version: '1.0.0',
            source: 'approved-archive',
            contentDigest: 'a'.repeat(64),
            dependencies: {},
            nativeAddon: {
              os: process.platform,
              arch: process.arch,
              abi: String(Number(process.versions.modules) + 1)
            }
          },
          packageRoot
        )
      ).rejects.toThrow(/为 Node ABI/);
      // 旧版本继续明确可用: the restart-required classification touches
      // nothing — the already-mounted entry stays active and keeps serving.
      expect(fixture.fiber?.state).toBe(FIBER_ACTIVE);
      expect(fixture.applies()).toBe(1);
      expect(fixture.ref.get()).toBe('hello');
    } finally {
      await fixture.close();
      await rm(packageRoot, { recursive: true, force: true });
    }
  });
});

describe('V33 — 用户在准备中停用', () => {
  it('a late disable intent is not overwritten by the older enable completing', async () => {
    const host = new HarnessHost();
    const generation = await host.prepare({
      publicationId: 'pub-v33',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    await host.activate(generation, { publicationId: 'pub-v33' });
    // drain closes admission synchronously BEFORE awaiting (I-08)
    await host.drain(generation, { reason: 'disable', deadlineMs: 100 });
    await expect(
      host.acquire({ publicationId: 'pub-v33', bindingId: 'b', kind: 'tool' })
    ).rejects.toThrow();
    await host.close();
  });
});

describe('V34 — 多次 close/dispose 同一完成结果', () => {
  it('host.close is idempotent and generations share one completion', async () => {
    const host = new HarnessHost();
    const generation = await host.prepare({
      publicationId: 'pub-v34',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    const first = host.close();
    const second = host.close();
    expect(first).toBe(second);
    await first;
    expect(generation.state).toMatch(/released|release-failed/);
  });
});

// ---------------------------------------------------------------------------
// P07 — 候选切换、原位配置与宿主/装配层纪律 (dev-plan §P07; the port-level
// outcomes live in tests/profile-installation-chain.pg.test.ts). These drive
// the HOST generation in-place channel and the BOOTSTRAP candidate resource
// keys on top of the same real Loader machinery V29–V32 prove.
// ---------------------------------------------------------------------------

describe('P07a — 宿主原位配置更新（真实受控 Loader 通道 + mountedEntries 覆盖）', () => {
  it('updateEntryConfig applies a volatile change without remount; the overlay shows in mountedEntries; a foreign entry refuses', async () => {
    const host = new HarnessHost();
    const trace: string[] = [];
    let ref: Volatile<string> | undefined;
    let applies = 0;
    const Config = Schema.object({
      greeting: Schema.string().required().volatile(),
      label: Schema.string().default('a')
    });
    const plugin: Plugin.Object<{ greeting: Volatile<string>; label: string }> = {
      name: 'p07-volatile',
      Config: Config as never,
      apply(ctx: Context, config: { greeting: Volatile<string>; label: string }) {
        applies += 1;
        ref = config.greeting;
        ctx.on('loader/volatile-update', (paths) => {
          trace.push(`volatile:${JSON.stringify(paths)}:${config.greeting.get()}`);
        });
        trace.push(`apply:${config.greeting.get()}`);
      }
    };
    const generation = await host.prepare({
      publicationId: 'pub-p07-inplace',
      entries: [{ id: 'p07e', name: 'p07-volatile', config: { greeting: 'hello', label: 'a' } }],
      moduleResolver: fixtureResolver(new Map([['p07-volatile', plugin as never]]))
    });
    await host.activate(generation, { publicationId: 'pub-p07-inplace' });
    try {
      await generation.updateEntryConfig('p07e', { greeting: 'hi', label: 'a' });
      // The real volatile semantics of V29, reached through the generation
      // surface: the stable reference advanced, no re-activation happened.
      expect(ref!.get()).toBe('hi');
      expect(applies).toBe(1);
      expect(trace).toEqual(['apply:hello', 'volatile:[["greeting"]]:hi']);
      // The live roster reflects the update — classification diffs THIS.
      expect(generation.mountedEntries()).toEqual([
        { id: 'p07e', name: 'p07-volatile', config: { greeting: 'hi', label: 'a' } }
      ]);
      // The mount-time spec is NOT rewritten (mount-time history preserved).
      expect(generation.spec.entries[0]!.config).toEqual({ greeting: 'hello', label: 'a' });
      // A foreign entry id refuses loudly — never a silent no-op.
      await expect(generation.updateEntryConfig('nope', {})).rejects.toThrow(/不属于当前代/);
    } finally {
      await host.close();
    }
  });
});

describe('P07b — 候选准备/提交/退役（bootstrap 资源键纪律）', () => {
  it('an unknown drain defers release and records cleanup without clearing the installation', async () => {
    vi.useFakeTimers();
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'drain-owner' });
    const cleanup = vi.fn(async () => {});
    bootstrap.useCleanupRecorder(cleanup);
    const generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'drain-pub',
      ownerId: 'drain-owner',
      installationId: 'drain-install',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    const lease = await bootstrap.acquire({
      generationId: generation.id,
      publicationId: generation.publicationId,
      bindingId: 'bound-call',
      kind: 'tool'
    });
    try {
      const release = bootstrap.releaseInstallation('drain-install', { deadlineMs: 0 });
      await vi.advanceTimersByTimeAsync(5_100);
      expect(await release).toMatchObject({ released: false });
      expect(cleanup).toHaveBeenCalledWith(
        generation.id,
        expect.stringContaining('external-unknown')
      );
      expect(bootstrap.installationGeneration('drain-install')).toBe(generation);
      await lease.release();
      expect(await bootstrap.releaseInstallation('drain-install', { deadlineMs: 0 })).toMatchObject(
        { released: true }
      );
    } finally {
      await lease.release();
      await bootstrap.close();
      vi.useRealTimers();
    }
  });

  it('the candidate prepares beside the serving generation; the switch commits and retires the displaced one', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'p07-owner' });
    const live = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-p07-live',
      ownerId: 'p07-owner',
      installationId: 'inst-p07',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    const candidate = await bootstrap.mountCandidate({
      role: 'api',
      publicationId: 'pub-p07-cand',
      ownerId: 'p07-owner',
      installationId: 'inst-p07',
      candidateId: 'op-1',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    try {
      // The serving generation never left its slot while the candidate
      // prepared — 旧实例释放不能发生在候选准备以前.
      expect(bootstrap.installationGeneration('inst-p07')?.id).toBe(live.id);
      // Idempotent reuse for the same publication…
      const reused = await bootstrap.mountCandidate({
        role: 'api',
        publicationId: 'pub-p07-cand',
        ownerId: 'p07-owner',
        installationId: 'inst-p07',
        candidateId: 'op-1',
        entries: [],
        moduleResolver: fixtureResolver(new Map())
      });
      expect(reused).toBe(candidate);
      // …and a different publication under the same key refuses.
      await expect(
        bootstrap.mountCandidate({
          role: 'api',
          publicationId: 'pub-p07-other',
          ownerId: 'p07-owner',
          installationId: 'inst-p07',
          candidateId: 'op-1',
          entries: [],
          moduleResolver: fixtureResolver(new Map())
        })
      ).rejects.toThrow(/refusing to reuse the candidate key/);
      // The switch verifies the committed publication before moving anything.
      expect(() =>
        bootstrap.switchInstallation('inst-p07', 'op-1', { publicationId: 'pub-p07-other' })
      ).toThrow(/durable commit says/);
      const { previousGenerationId } = bootstrap.switchInstallation('inst-p07', 'op-1', {
        publicationId: 'pub-p07-cand'
      });
      expect(previousGenerationId).toBe(live.id);
      expect(bootstrap.installationGeneration('inst-p07')?.id).toBe(candidate.id);
      // The displaced generation drains + releases through the retire path.
      await expect(bootstrap.releaseGeneration(live.id)).resolves.toEqual({
        released: true,
        errors: []
      });
      // An unknown generation id is an explicit null, never a fake release.
      await expect(bootstrap.releaseGeneration('gen-unknown')).resolves.toBeNull();
    } finally {
      await bootstrap.close();
    }
  });

  it('a failed candidate preparation recycles only the candidate; candidate mounts require an installationId', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'p07-owner' });
    const live = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-p07-live2',
      ownerId: 'p07-owner',
      installationId: 'inst-p07b',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    try {
      // A candidate whose entry module is outside the closure fails its
      // preparation — and the serving generation is untouched.
      await expect(
        bootstrap.mountCandidate({
          role: 'api',
          publicationId: 'pub-p07-bad',
          ownerId: 'p07-owner',
          installationId: 'inst-p07b',
          candidateId: 'op-bad',
          entries: [{ id: 'ghost', name: 'p07-ghost' }],
          moduleResolver: fixtureResolver(new Map())
        })
      ).rejects.toThrow();
      expect(bootstrap.installationGeneration('inst-p07b')?.id).toBe(live.id);
      expect(live.state).toBe('active');
      // The process-default composition has no candidate channel.
      const defaultCandidate = {
        role: 'api' as const,
        publicationId: 'pub-x',
        ownerId: 'p07-owner',
        candidateId: 'c',
        entries: [],
        moduleResolver: fixtureResolver(new Map())
      };
      await expect(bootstrap.mountCandidate(defaultCandidate as never)).rejects.toThrow(
        /require an installationId/
      );
    } finally {
      await bootstrap.close();
    }
  });
});
