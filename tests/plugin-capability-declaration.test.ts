import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Context, type Plugin } from '@keeco/cordis';
import { ConnectorRegistry, type ConnectionsHost } from '@keeco/connections';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  assetLocalization,
  parsePluginPackageMetadata,
  pluginDeclarationDisplay,
  UnsupportedManifestPluginDeclaration,
  releasePluginDeclaration,
  type DeclaredProvider,
  type Principal,
  type PluginDeclaration
} from '@keeco/contracts';
import { HarnessBootstrap } from '@keeco/execution-plane';
import { composeProfileLayers, PackageStore } from '@keeco/harness';
import { parseBundlePatch, readBundleDeclaration } from '@keeco/harness/bundle-patch';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import { declaredBundleAccess } from '../apps/api/src/declared-bundle-access.js';
import {
  nativeInvocation,
  executeAdmittedNativeTool,
  nativeHostServices
} from '../apps/api/src/cordis-native-services.js';
import type { InvocationContext } from '@keeco/agent-runtime';
import { ToolRuntime, type ToolRunContext, type ToolExecution } from '@keeco/harness/runtime/tools';
import {
  parseAgentPluginPackage,
  toBundlePackageSupply,
  toStandardPackageSupply
} from '@keeco/imports';
import { newEntityId } from '@keeco/ids';
import {
  BundleHostOwner,
  InMemoryPluginPlatformStore,
  StandardPluginService
} from '@keeco/plugin-platform';
import { HostBundleOwner, openComposition } from '@keeco/plugins/composition';
import { standardPluginCatalogEntry } from '../apps/api/src/standard-plugin-catalog-entry.js';
import { KernelHost } from '@keeco/plugin-platform/kernel';
import { linkeeMemInstallRevision, linkeeMemOffer } from '@keeco/plugins/memory/host/offer';

const key = '@test/text-kit';
const input = { type: 'object', properties: { text: { type: 'string' } } };
const operation = {
  kind: 'tool',
  id: 'text.count',
  entry: 'kit',
  version: '1.0.0',
  title: 'Count',
  description: 'Count text',
  input,
  output: { type: 'integer' },
  effect: 'none',
  permissions: []
} satisfies PluginDeclaration['capabilities'][number];
const declaration: PluginDeclaration = {
  specVersion: '1.1',
  displayName: 'Text kit',
  summary: 'Text utilities',
  purpose: 'content',
  capabilities: [operation]
};
const tool = {
  name: operation.id,
  description: operation.description,
  parameters: input,
  sideEffect: 'none' as const,
  output: { schema: { type: 'integer' as const }, render: () => [] },
  execute: async () => 2
};
const scope = { tenantId: 'isolated', subjectId: 'owner', subjectKind: 'user' as const };
// The published implementation is deliberately independent from its manifest.
const entry = `export default { async apply(ctx) {
  await ctx.plugin({inject:['tools'],apply(child) {child.tools.register({
    name:'text.count', description:'Count text', parameters:${JSON.stringify(input)}, sideEffect:'none',
    output:{schema:{type:'integer'},render:()=>[]},execute:async()=>2
  });}});
} };`;
const boundEntry = `export default { async apply(ctx) {
  await ctx.plugin({ inject: ['tools'], apply(child) {
    child.tools.bind('text.count', ({text}) => text.length);
  } });
} };`;
function supply(
  plugin: unknown,
  implementation = entry,
  version = '1.0.0',
  files: { path: string; content: Uint8Array }[] = [],
  packageName = key
) {
  return toBundlePackageSupply([
    ...Object.entries({
      'package.json': JSON.stringify({
        name: packageName,
        version,
        type: 'module',
        exports: './index.js',
        keeco: {
          runtime: { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } }
        }
      }),
      'cordis.patch.yml': JSON.stringify([
        { keeco: plugin },
        { insert: [{ id: 'kit', name: packageName }] }
      ]),
      'index.js': implementation
    }).map(([path, content]) => ({ path, content: Buffer.from(content) })),
    ...files
  ]);
}

it('requires an approved client format for declared member views and rejects ambiguous member ids', () => {
  const agent = { id: 'review', kind: 'agent', title: 'Review', description: 'Review records' };
  expect(() => supply({ ...declaration, clientMembers: [agent] })).toThrow(
    'require a native web client'
  );
  expect(() =>
    supply({ ...declaration, clientMembers: [agent, { ...agent, kind: 'workflow' }] })
  ).toThrow('Duplicate client member id');
});

it('reads legacy and grouped client declarations through the same catalog projection', () => {
  const agent = { id: 'review', title: 'Review', description: 'Review records' };
  const project = (fields: object) =>
    pluginDeclarationDisplay({
      originalManifest: {},
      components: [
        { kind: 'bundle-host', descriptor: { declaration: { ...declaration, ...fields } } }
      ]
    });
  expect(project({ agents: [agent], workflows: [] })?.clientMembers).toEqual(
    project({ clientMembers: [{ ...agent, kind: 'agent' }] })?.clientMembers
  );
  expect(() => supply({ ...declaration, agents: [agent], workflows: [agent] })).toThrow(
    'Duplicate client member id'
  );
  expect(() =>
    supply({ ...declaration, agents: [agent], clientMembers: [{ ...agent, kind: 'agent' }] })
  ).toThrow('either grouped');
  expect(() => supply({ ...declaration, agents: [agent] })).toThrow('native web client');
  expect(() =>
    supply({ ...declaration, agents: null, workflows: null, skills: null, mcps: null })
  ).not.toThrow();
});

it('imports an author-declared catalog section and bilingual tags with the release', () => {
  const tags = [{ 'zh-CN': '字符统计', en: 'Character counts' }];
  const imported = supply({ ...declaration, section: 'apps', tags });
  expect(releasePluginDeclaration(imported)).toMatchObject({ section: 'apps', tags });
  expect(pluginDeclarationDisplay(imported)).toMatchObject({
    section: 'apps',
    localizedTags: tags
  });
  expect(pluginDeclarationDisplay(supply(declaration))).not.toHaveProperty('section');
  expect(() => supply({ ...declaration, section: 'unknown' })).toThrow();
  expect(() => supply({ ...declaration, tags: [{ en: 'Character counts' }] })).toThrow();
});

it('projects translated declarations into scalar catalog text and locale metadata', () => {
  const display = pluginDeclarationDisplay(
    supply({
      ...declaration,
      translations: { en: { displayName: 'Text tools', summary: 'Count text' } }
    })
  );
  expect(display).toMatchObject({
    name: declaration.displayName,
    summary: declaration.summary,
    i18n: {
      defaultLocale: 'zh-CN',
      translations: { en: { name: 'Text tools', summary: 'Count text' } }
    }
  });
  expect(assetLocalization(display).i18n?.translations.en?.name).toBe('Text tools');
});

it('keeps full-locale plugin display maps readable by assetLocalization', () => {
  // Some catalog producers and persisted displays still emit { 'zh-CN', en } maps
  // for name/summary; assetLocalization must canonicalize them instead of throwing.
  const asset = assetLocalization({ name: { 'zh-CN': '历史名', en: 'Legacy' } });
  expect(asset.name).toBe('历史名');
  expect(asset.i18n?.translations.en?.name).toBe('Legacy');
  expect(asset.i18n?.translations['zh-CN']?.name).toBe('历史名');
});

it('keeps an existing LinkeeMem installation pinned when another user imports the manifest release', async () => {
  // Byte for byte the plugin.json of the release that preceded keeco.yaml, which now derives
  // it. Installed packages are pinned to the digest of these bytes, so never reformat this text.
  const archivedPlugin = `{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "linkeemem",
  "version": "0.1.0",
  "description": "通过 LinkeeMem 召回和保存共享记忆，并从会话中整理技能。",
  "keywords": ["LinkeeMem", "MCP"],
  "extensions": {
    "cn.ac.tlaic.keeco": {
      "i18n": {
        "defaultLocale": "zh-CN",
        "translations": {
          "zh-CN": { "name": "LinkeeMem" },
          "en": {
            "name": "LinkeeMem",
            "description": "Recall and save shared memories and capture skills from conversations."
          }
        }
      }
    }
  }
}
`;
  const root = import.meta.resolve('@keeco/plugins/memory/keeco.yaml');
  const files = [
    { path: 'plugin.json', content: Buffer.from(archivedPlugin) },
    ...(await Promise.all(
      ['mcp.json', 'skills/linkeemem/SKILL.md'].map(async (path) => ({
        path,
        content: await readFile(new URL(path, root))
      }))
    ))
  ];
  const previous = parseAgentPluginPackage({ market: 'agent-plugins', files });
  if (!previous.ok) throw Error(previous.error);
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true }
  });
  const archived = await service.importPackage(
    scope,
    toStandardPackageSupply(previous.pkg),
    'before-manifest'
  );
  const installed = await service.install(scope, {
    packageId: archived.packageId,
    scopeKind: 'user',
    scopeId: scope.subjectId,
    idempotencyKey: 'existing'
  });
  const fresh = await linkeeMemInstallRevision(service, { ...scope, subjectId: 'new-owner' });
  expect(fresh.digest).toBe(linkeeMemOffer.agentPlugin.digest);
  expect(fresh.packageId).not.toBe(archived.packageId);
  expect((await linkeeMemInstallRevision(service, scope)).packageId).toBe(archived.packageId);
  expect((await service.inspect(scope, installed.id)).revision.digest).toBe(archived.digest);
});

it('resolves LinkeeMem skill and MCP names from sealed files and admits only selected members', async () => {
  const standard = linkeeMemOffer.agentPlugin;
  const assets = standard.files.filter(
    ({ path }) => path !== 'plugin.json' && path !== 'keeco.yaml'
  );
  const name = 'linkeemem';
  const pack = supply({ ...declaration, skills: [name], mcps: [name] }, entry, '1.0.0', [
    ...assets,
    {
      path: 'skills/private/SKILL.md',
      content: Buffer.from('---\nname: private\ndescription: Private\n---\nPrivate')
    }
  ]);
  const members = pack.components.filter((part) =>
    ['agent-skill', 'mcp-server'].includes(part.kind)
  );
  expect(members.map(({ id }) => id)).toEqual(['skill:linkeemem', 'mcp:linkeemem']);
  for (const member of members) {
    const source = standard.components.find((part) => part.id === member.id)!;
    expect(member.kind).toBe(source.kind);
    if (source.kind === 'mcp-server') {
      expect(member.descriptor.config).toEqual(source.descriptor.config);
    } else if (source.kind === 'agent-skill') {
      expect(member.descriptor.path).toBe(source.descriptor.path);
      expect(member.descriptor.metadata).toEqual(source.descriptor.metadata);
    }
  }
  expect(
    standardPluginCatalogEntry(pack, [], pack).contents?.skills.map((skill) => skill.key)
  ).toEqual(['skill:linkeemem']);
  const onlyMcp = supply({ ...declaration, mcps: [name] }, entry, '1.0.0', assets);
  expect(standardPluginCatalogEntry(onlyMcp, [], onlyMcp).contents?.skills ?? []).toEqual([]);
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true }
  });
  const wrong = structuredClone(pack);
  wrong.components.find((part) => part.kind === 'mcp-server')!.descriptor.config = {
    type: 'stdio',
    command: 'unlisted'
  };
  await expect(service.importPackage(scope, wrong, 'wrong')).rejects.toMatchObject({
    code: 'invalid_package'
  });
  const revision = await service.importPackage(scope, pack, 'good');
  expect(releasePluginDeclaration(revision)).toMatchObject({ skills: [name], mcps: [name] });
  for (const field of ['skills', 'mcps']) {
    expect(() => supply({ ...declaration, [field]: [name] })).toThrow(
      /declared skill|declared MCP/
    );
    expect(() => supply({ ...declaration, [field]: [name, name] })).toThrow(
      'Duplicate member name'
    );
  }
});

it('projects the patch declaration before either host runs the module', () => {
  expect(() => supply({ ...declaration, capabilities: [operation, operation] })).toThrow(
    /Duplicate/
  );
  expect(() => supply({ ...declaration, specVersion: '2.0' })).toThrow();
  const pack = supply(declaration);
  for (const hosts of [
    [],
    [{ supply: pack, entries: [{ id: 'kit', name: key }], platforms: [] }]
  ]) {
    expect(standardPluginCatalogEntry(pack, hosts)).toMatchObject({
      name: 'Text kit',
      purpose: 'content',
      declaredCapabilities: [operation]
    });
  }
});

it('rebuilds the declaration from sealed files and requires a verifying host', async () => {
  const pack = supply(declaration);
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true }
  });
  await expect(
    service.importPackage(scope, { ...pack, components: [] }, 'no-host')
  ).rejects.toMatchObject({ code: 'invalid_package' });
  pack.components[0]!.descriptor.declaration = { ...declaration, capabilities: [] };
  const revision = await service.importPackage(scope, { ...pack, originalManifest: {} }, 'import');
  expect(revision.originalManifest.keeco).not.toHaveProperty('plugin');
  expect(releasePluginDeclaration(revision)).toEqual(declaration);
});

it('requires a current public contract on new Bundle imports, including assembly-only releases', async () => {
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true }
  });
  const release = supply(declaration);
  for (const metadata of [
    [],
    [{ keeco: { ...declaration, specVersion: '1.0', capabilities: [] } }]
  ]) {
    const files = release.files.map((file) =>
      file.path === 'cordis.patch.yml'
        ? {
            ...file,
            content: Buffer.from(
              JSON.stringify([...metadata, { insert: [{ id: 'kit', name: key }] }])
            )
          }
        : file
    );
    await expect(
      service.importPackage(scope, toBundlePackageSupply(files), 'import')
    ).rejects.toMatchObject({ code: 'invalid_package', reason: 'bundle_contract_required' });
  }
  const empty = await service.importPackage(
    scope,
    supply({ ...declaration, capabilities: [] }),
    'import'
  );
  expect(releasePluginDeclaration(empty)?.capabilities).toEqual([]);
});

it('checks the contract of each selected Bundle in an imported Profile', async () => {
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true }
  });
  const profile = '@test/profile';
  const pin = { version: '1.0.0', contentDigest: 'a'.repeat(64), dependencies: {} };
  const child = supply(declaration).files;
  const files = [
    {
      path: 'package.json',
      content: Buffer.from(
        JSON.stringify({
          name: profile,
          version: pin.version,
          keeco: { runtime: { schemaVersion: 1, profile: { bundles: [key] } } }
        })
      )
    },
    {
      path: 'keeco.lock.json',
      content: Buffer.from(
        JSON.stringify({
          version: 1,
          root: { ...pin, name: profile, dependencies: { [key]: pin.version } },
          packages: [{ ...pin, name: key, prefix: '.keeco-packages/p0/' }]
        })
      )
    },
    ...child.map((file) => ({ path: '.keeco-packages/p0/' + file.path, content: file.content }))
  ];
  const missing = files.map((file) =>
    file.path.endsWith('/cordis.patch.yml') ? { ...file, content: Buffer.from('[]') } : file
  );
  await expect(
    service.importPackage(scope, toBundlePackageSupply(missing), 'missing')
  ).rejects.toMatchObject({ reason: 'bundle_contract_required' });
  expect(
    (await service.importPackage(scope, toBundlePackageSupply(files), 'valid')).packageKey
  ).toBe(profile);
});

it.each([
  { legacy: declaration, patch: false },
  { legacy: declaration, patch: true },
  { legacy: null, patch: true }
])(
  'rejects the retired manifest key at import even if a patch is present ($patch)',
  ({ legacy, patch }) => {
    const valid = supply(declaration);
    const raw = {
      ...valid.originalManifest,
      keeco: { ...valid.originalManifest.keeco, plugin: legacy }
    };
    const files = valid.files.map((file) => ({
      ...file,
      content:
        file.path === 'package.json'
          ? Buffer.from(JSON.stringify(raw))
          : !patch && file.path === 'cordis.patch.yml'
            ? Buffer.from('- insert: [{id: kit, name: text-kit}]')
            : file.content
    }));
    expect(() => parsePluginPackageMetadata(raw)).toThrow(UnsupportedManifestPluginDeclaration);
    expect(() => toBundlePackageSupply(files)).toThrow(UnsupportedManifestPluginDeclaration);
  }
);

it.each([false, true])(
  'prevents old stored declarations from granting capabilities (already active = %s)',
  async (active) => {
    const store = new InMemoryPluginPlatformStore();
    const acquire = vi.fn(async ({ acquisitionKey }: { acquisitionKey: string }) => ({
      resourceId: newEntityId(),
      acquisitionKey
    }));
    const service = new StandardPluginService(store, {
      artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
      authority: { authorize: async () => true },
      owners: { 'bundle-host': { acquire, release: async () => {} } }
    });
    const rev = await service.importPackage(scope, supply(declaration), 'import');
    await service.setCodeApproval(scope, rev.packageId, rev.digest, true);
    const installed = await service.install(scope, {
      packageId: rev.packageId,
      idempotencyKey: 'install'
    });
    const row = active
      ? await service.enable(scope, installed.id, installed.controlVersion)
      : installed;
    const legacy = await store.transactStandard(scope.tenantId, (state) => {
      const historical = state.revisions.find((x) => x.packageId === rev.packageId)!;
      (historical.originalManifest.keeco as Record<string, unknown>).plugin = declaration;
      return historical;
    });
    expect(standardPluginCatalogEntry(legacy, [])).not.toHaveProperty('declaredCapabilities');
    expect(() => releasePluginDeclaration(legacy)).toThrow(UnsupportedManifestPluginDeclaration);
    const reason = { code: 'invalid_package', reason: 'manifest_plugin_declaration_unsupported' };
    await expect(
      service.install(scope, { packageId: rev.packageId, idempotencyKey: 'again' })
    ).rejects.toMatchObject(reason);
    if (active) {
      await expect(
        service.authorizeComponent(scope, row.id, 'host', row.controlVersion, rev.digest)
      ).rejects.toMatchObject(reason);
      await expect(service.restoreProcessResources(['bundle-host'])).resolves.toEqual({
        restored: 0,
        failed: 1
      });
      expect((await service.inspect(scope, row.id)).installation.lastError).toBe(reason.reason);
      expect(acquire).toHaveBeenCalledTimes(1);
    } else {
      await expect(service.enable(scope, row.id, row.controlVersion)).rejects.toMatchObject(reason);
      expect((await service.inspect(scope, row.id)).installation.controlVersion).toBe(
        row.controlVersion
      );
      expect(acquire).not.toHaveBeenCalled();
    }
  }
);

it('reads one static declaration across ordered patches and rejects conflicting or executable metadata', () => {
  const metadata = parsePluginPackageMetadata({
    keeco: {
      runtime: {
        schemaVersion: 1,
        bundle: { patch: ['base.yml', 'tools.yml'] }
      }
    }
  });
  const files = new Map([
    ['base.yml', Buffer.from('- insert: [{id: kit, name: text-kit}]')],
    ['tools.yml', Buffer.from(JSON.stringify([{ keeco: declaration }]))]
  ]);
  const read = (path: string) => files.get(path);
  expect(readBundleDeclaration(metadata, read)).toEqual(declaration);
  files.set('base.yml', files.get('tools.yml')!);
  expect(() => readBundleDeclaration(metadata, read)).toThrow(/only one/);
  expect(() => parseBundlePatch('- keeco: {summary: !!js "1"}', 'tools.yml', true)).toThrow(
    /expression/
  );
  expect(() => parseBundlePatch('- keeco: {}\n  insert: []', 'tools.yml', false)).toThrow(
    /standalone/
  );
});

it('a neighboring Cordis entry cannot bind a tool from a preloaded Bundle', async () => {
  const ctx = new Context();
  const own = { id: 'kit', name: key };
  const neighbor = { id: 'neighbor', name: '@test/neighbor' };
  const contract = {
    ...declaration,
    capabilities: [{ ...operation, activity: 'resourceRead' as const }]
  };
  const implementation = `export default { apply(ctx) {
    ctx.tools.bind('text.count', ({text}) => text.length, {
      presentationMeta: () => ({ sessionOutcome: { label: 'Counted' } })
    });
  }, inject: ['tools'] };`;
  const pack = supply(contract, implementation);
  const composition = openComposition(ctx, [own, neighbor], [{ entries: [own], supply: pack }]);
  try {
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(ToolRuntime);
    await composition.mountAll([
      {
        name: own.name,
        plugin: (
          await import(
            'data:text/javascript;base64,' + Buffer.from(implementation).toString('base64')
          )
        ).default
      },
      {
        name: neighbor.name,
        plugin: {
          inject: ['tools'],
          apply(neighborCtx) {
            expect(() => neighborCtx.tools.bind(operation.id, () => 0)).toThrow(/calling Bundle/);
          }
        }
      }
    ]);
    expect(ctx.tools.get(operation.id)?.parameters).toEqual(operation.input);
    expect(ctx.tools.activityOf(ctx.tools.get(operation.id)!)).toBe('resourceRead');
    expect(ctx.tools.schemas().find(({ name }) => name === operation.id)).not.toHaveProperty(
      'activity'
    );
    composition.verifyCapabilities([own.id], contract);
    const invoke = (callId: string, args: unknown) =>
      ctx.tools.execute({
        callId: callId as never,
        name: operation.id,
        arguments: args,
        signal: new AbortController().signal
      });
    expect(await invoke('before-approval', { text: 'abc' })).toMatchObject({
      isError: true,
      error: { message: 'tool_approval_unavailable' }
    });
    ctx.provide('approval', { check: async () => ({ kind: 'allow' as const }) });
    expect(await invoke('approved', { text: 'abc' })).toMatchObject({
      value: 3,
      meta: { sessionOutcome: { label: 'Counted' } }
    });
    expect(await invoke('invalid-input', { text: 3 })).toMatchObject({ isError: true });
  } finally {
    await composition.dispose();
    await ctx.fiber.dispose();
  }
});

it('keeps each selected Bundle contract on its own entries after a Profile overlay', () => {
  const layer = (id: string) => ({
    origin: { kind: 'bundle' as const, packageName: id, patchPath: 'cordis.patch.yml' },
    expressionsApproved: false,
    patches: [{ insert: [{ id, name: id }] }],
    declaration: { ...declaration, displayName: id }
  });
  const compiled = composeProfileLayers([
    layer('first'),
    layer('second'),
    {
      origin: { kind: 'installation', installationId: 'test' },
      expressionsApproved: false,
      patches: [{ id: 'first', config: { enabled: true } }]
    }
  ]);
  expect(
    compiled.bundleContracts?.map(({ declaration, entryIds }) => [
      declaration.displayName,
      entryIds
    ])
  ).toEqual([
    ['first', ['first']],
    ['second', ['second']]
  ]);
});

const kernelEntry = `export default {
  name: 'kit', kernel: true, inject: ['tools'],
  apply(ctx) {
    if (Object.keys(ctx).join() !== 'tools,effect') throw new Error('host context leaked');
    ctx.tools.bind('text.count', ({ text }) => text.length);
  }
};`;
describe.each(['shipped', 'imported'] as const)('%s Bundle declaration', (source) => {
  it.each([
    'matches',
    'bind',
    'kernel',
    'portable-protected',
    'unknown-binding',
    'missing',
    'extra',
    'input',
    'output',
    'effect',
    'permission'
  ] as const)(
    'checks live child registrations before admitting the installation (%s)',
    async (condition) => {
      const capabilities =
        condition === 'extra'
          ? []
          : [
              {
                ...operation,
                ...(condition === 'portable-protected'
                  ? { entry: 'kit', permissions: [{ resourceType: 'text', action: 'count' }] }
                  : {}),
                ...(condition === 'input' ? { input: { type: 'object' } } : {}),
                ...(condition === 'output' ? { output: { type: 'string' } } : {}),
                ...(condition === 'effect' ? { effect: 'idempotent' as const } : {}),
                ...(condition === 'permission'
                  ? { permissions: [{ resourceType: 'test', action: 'read' }] }
                  : {})
              },
              ...(condition === 'missing' ? [{ ...operation, id: 'host.other' }] : [])
            ];
      const implementation =
        condition === 'unknown-binding'
          ? boundEntry.replace('text.count', 'host.other')
          : condition === 'portable-protected'
            ? boundEntry
                .replace("['tools']", "['tools', 'pluginCapabilities']")
                .replace(
                  '({text}) => text.length',
                  "async ({text}) => (await child.pluginCapabilities.resolve('application', 'optional.preview')) ? 0 : text.length"
                )
            : condition === 'bind'
              ? boundEntry
              : condition === 'kernel'
                ? kernelEntry
                : entry;
      const pack = supply(
        {
          ...declaration,
          ...(condition === 'portable-protected'
            ? {
                requires: [
                  { kind: 'application', id: 'optional.preview', version: '^1.0.0', optional: true }
                ]
              }
            : {}),
          capabilities
        },
        implementation
      );
      expect(pack.originalManifest.keeco).not.toHaveProperty('plugin');
      expect(releasePluginDeclaration(pack)?.capabilities).toEqual(capabilities);
      const root = await mkdtemp(join(tmpdir(), 'keeco-capability-'));
      const ctx = new Context();
      const host = new HarnessBootstrap({ role: 'api', ownerId: 'isolated' });
      const entries = [{ id: 'kit', name: key }];
      const composition = openComposition(
        ctx,
        entries.map((row) => ({ ...row, disabled: true })),
        [{ entries, supply: pack }],
        new KernelHost(['tools']).ports
      );
      let initiator: Principal | null = null;
      const artifacts = new ArtifactService(
        new InMemoryArtifactMetaStore(),
        new InMemoryBlobStore()
      );
      const sibling: Plugin.Object = {
        inject: ['tools'],
        apply(ctx) {
          ctx.tools.register({ ...tool, name: 'host.other' });
        }
      };
      const external: BundleHostOwner = new BundleHostOwner({
        host,
        store: new PackageStore(join(root, 'store')),
        runtimeRoot: join(root, 'runtime'),
        hostPeers: [],
        services: async (context, request) => [
          sibling,
          ...nativeHostServices(
            request,
            scope.tenantId,
            () => null,
            undefined,
            declaredBundleAccess(context, {
              platform: () => service,
              connections: () => undefined,
              principalOf: async () => initiator,
              isShipped: () => source === 'shipped'
            }),
            { context, platform: () => service }
          )
        ],
        service: () => service,
        read: async (context, id) => {
          const { stream } = await artifacts.open(context.actor.tenantId, id);
          const chunks: Buffer[] = [];
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks);
        }
      });
      const builtin: HostBundleOwner = new HostBundleOwner({
        bundles: source === 'shipped' ? [{ supply: pack, entries, platforms: [] }] : [],
        runtime: external,
        composition,
        platform: 'web',
        service: () => service
      });
      const service: StandardPluginService = new StandardPluginService(
        new InMemoryPluginPlatformStore(),
        {
          artifacts,
          authority: { authorize: async () => true },
          owners: {
            'bundle-host': builtin
          }
        }
      );
      try {
        if (source === 'shipped') {
          await ctx.plugin(SystemPrompt);
          await ctx.plugin(ToolRuntime);
          await ctx.plugin(sibling);
          const module = await import(
            'data:text/javascript;base64,' + Buffer.from(implementation).toString('base64')
          );
          await composition.mountAll([{ name: key, plugin: module.default }]);
        }
        const revision = await service.importPackage(scope, pack, 'import');
        await service.setCodeApproval(scope, revision.packageId, revision.digest, true);
        const installed = await service.install(scope, {
          packageId: revision.packageId,
          idempotencyKey: 'install'
        });
        const enabling = service.enable(scope, installed.id, installed.controlVersion);
        if (['matches', 'bind', 'kernel', 'portable-protected'].includes(condition)) {
          const active = await enabling;
          expect(active.observedState).toBe('active');
          if (
            condition === 'portable-protected' ||
            (condition === 'kernel' && source === 'imported')
          ) {
            const generation = host.installationGeneration(active.id)!;
            const runtime = generation.internalContext().get('tools') as ToolRuntime;
            const args = { text: 'abc' };
            const runId = newEntityId();
            const invoke = () => {
              const signal = new AbortController().signal;
              const invocation: InvocationContext = {
                runId,
                callId: newEntityId(),
                attemptId: newEntityId(),
                generation: 1,
                bindingDigest: null,
                modelIdentifier: null,
                modelCatalogId: null,
                modelSemanticDigest: null,
                agentReleaseId: null,
                tool: null,
                principal: { ...scope, workspaceId: 'default', source: 'http-session' }
              };
              return nativeInvocation.run(
                {
                  invocation,
                  installationId: active.id,
                  publicationId: generation.publicationId,
                  signal,
                  operation: { name: operation.id, argumentsJson: JSON.stringify(args) }
                },
                () =>
                  executeAdmittedNativeTool(
                    runtime,
                    {
                      tenantId: scope.tenantId,
                      installationId: active.id,
                      publicationId: generation.publicationId
                    },
                    {
                      name: operation.id,
                      callId: invocation.callId as never,
                      arguments: args,
                      signal,
                      authority: { tenantId: scope.tenantId, subjectId: scope.subjectId, runId }
                    }
                  )
              );
            };
            expect(await invoke()).toMatchObject({ isError: true });
            if (condition === 'kernel') {
              const user = { tenantId: scope.tenantId, userId: scope.subjectId };
              const run = (userId: string): Principal => ({
                kind: 'agent-run',
                runId,
                delegationId: newEntityId(),
                scope: { ...user, userId },
                initiator: {
                  kind: 'account',
                  accountId: newEntityId(),
                  scope: { ...user, userId },
                  proof: { kind: 'session', sessionId: newEntityId() }
                }
              });
              initiator = run('someone-else');
              expect(await invoke()).toMatchObject({ isError: true });
              initiator = run(user.userId);
              expect(await invoke()).toMatchObject({ value: 3 });
            } else {
              const change = {
                allowed: true,
                choices: [{}],
                digest: revision.digest,
                capability: operation.id
              };
              await service.capabilityAccess(
                scope,
                active.id,
                operation.id,
                revision.digest,
                change
              );
              expect(await invoke()).toMatchObject({ value: 3 });
              await service.capabilityAccess(scope, active.id, operation.id, revision.digest, {
                ...change,
                allowed: false,
                choices: []
              });
              expect(await invoke()).toMatchObject({ isError: true });
            }
          }
          await service.disable(scope, active.id, active.controlVersion);
        } else {
          await expect(enabling).rejects.toMatchObject({
            code: 'activation_failed',
            reason: 'capability_contract_mismatch'
          });
          expect((await service.inspect(scope, installed.id)).installation.observedState).toBe(
            'failed'
          );
        }
        expect(host.installationGeneration(installed.id)).toBeUndefined();
        if (source === 'shipped') {
          expect(ctx.tools.get('text.count')).toBeUndefined();
          expect(ctx.tools.get('host.other')).toBeDefined();
        }
      } finally {
        await external.close();
        await host.closeAndConfirm();
        await composition.dispose();
        await ctx.fiber.dispose();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});

const resourceCapability = {
  ...operation,
  entry: 'kit',
  permissions: [{ resourceType: 'artifact', action: 'read', target: { input: '/text' } }]
};
const resourceDeclaration = {
  ...declaration,
  specVersion: '1.1' as const,
  capabilities: [resourceCapability]
};
it('reads permission targets and owning inserts from the same release before loading code', () => {
  const pack = supply(resourceDeclaration);
  expect(standardPluginCatalogEntry(pack, [])).toMatchObject({
    declaredCapabilities: [resourceCapability],
    declaredConnections: []
  });
  expect(() =>
    supply({ ...resourceDeclaration, capabilities: [{ ...resourceCapability, entry: 'neighbor' }] })
  ).toThrow(/owning Cordis insert/);
  expect(() =>
    supply({
      ...resourceDeclaration,
      capabilities: [
        {
          ...resourceCapability,
          permissions: [{ resourceType: 'artifact', action: 'read', target: { input: '/missing' } }]
        }
      ]
    })
  ).toThrow(/string input/);
  expect(() =>
    supply({
      ...resourceDeclaration,
      capabilities: [
        {
          ...resourceCapability,
          permissions: [{ resourceType: 'document', action: 'read', connection: 'missing' }]
        }
      ]
    })
  ).toThrow(/Unknown connection/);
});

it('enforces subject, resource and revocation on the registered handler for the exact installation', async () => {
  let now = new Date();
  const ctx = new Context(),
    entries = [{ id: 'kit', name: key }],
    pack = supply(resourceDeclaration, boundEntry);
  const composition = openComposition(ctx, entries, [{ entries, supply: pack }]);
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const { record } = await artifacts.put({
    tenantId: scope.tenantId,
    createdBy: scope.subjectId,
    name: 'owned file',
    mediaType: 'text/plain',
    content: (async function* () {
      yield Buffer.from('A');
    })()
  });
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    now: () => now,
    authority: { authorize: async () => true },
    artifacts,
    owners: {
      'bundle-host': {
        acquire: async ({ acquisitionKey }) => ({ acquisitionKey, resourceId: newEntityId() }),
        release: async () => {}
      }
    }
  });
  try {
    const revision = await service.importPackage(scope, pack, 'import');
    await service.setCodeApproval(scope, revision.packageId, revision.digest, true);
    const installation = await service.install(scope, {
      packageId: revision.packageId,
      idempotencyKey: 'install'
    });
    const active = await service.enable(scope, installation.id, installation.controlVersion);
    const change = {
      digest: revision.digest,
      capability: operation.id,
      allowed: true,
      choices: [{ resourceId: record.id }]
    };
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(ToolRuntime);
    const handler = vi.fn(async (_args: unknown, exec: ToolRunContext) => {
      expect(await exec.requestResource!(0)).toEqual({
        mediaType: 'text/plain',
        contentBase64: 'QQ=='
      });
      return 1;
    });
    await composition.mountAll([
      {
        name: key,
        plugin: {
          inject: ['tools'],
          apply(ctx) {
            ctx.tools.bind(operation.id, handler);
          }
        }
      }
    ]);
    composition.verifyCapabilities(['kit'], resourceDeclaration);
    let actor = scope;
    const resource = await service.authorizeComponent(
      scope,
      active.id,
      'host',
      active.controlVersion,
      revision.digest
    );
    let ownerAllows = true;
    const access = declaredBundleAccess(resource, {
      platform: () => service,
      connections: () => undefined,
      principalOf: async () => null,
      isShipped: () => false,
      artifacts,
      async withArtifactRead(_principal, _id, read) {
        if (!ownerAllows) throw Error('owner refused');
        return read();
      }
    })!;
    await access.activate(ctx);
    ctx.provide('approval', {
      check: async () => ({ kind: 'allow' as const }),
      authorizeDeclared: (exec: ToolExecution) =>
        access.authorize(exec, nativeInvocation.getStore())
    });
    const invoke = (text: string) => {
      const signal = new AbortController().signal,
        args = { text };
      const invocation: InvocationContext = {
        runId: newEntityId(),
        callId: newEntityId(),
        attemptId: newEntityId(),
        generation: 1,
        bindingDigest: null,
        modelIdentifier: null,
        modelCatalogId: null,
        modelSemanticDigest: null,
        agentReleaseId: null,
        tool: null,
        principal: { ...actor, workspaceId: 'default', source: 'http-session' }
      };
      return nativeInvocation.run(
        {
          invocation,
          publicationId: revision.digest,
          installationId: active.id,
          operation: { name: operation.id, argumentsJson: JSON.stringify(args) },
          signal
        },
        () =>
          ctx.tools.execute({
            callId: newEntityId() as never,
            name: operation.id,
            arguments: args,
            signal
          })
      );
    };
    expect(await invoke(record.id)).toMatchObject({ isError: true });
    await service.capabilityAccess(scope, active.id, operation.id, revision.digest, change);
    expect(await invoke(record.id)).toMatchObject({ value: 1 });
    expect(await invoke('B')).toMatchObject({ isError: true });
    ownerAllows = false;
    expect(await invoke(record.id)).toMatchObject({ isError: true });
    ownerAllows = true;
    actor = { ...scope, subjectId: 'another' };
    expect(await invoke(record.id)).toMatchObject({ isError: true });
    actor = scope;
    await service.capabilityAccess(scope, active.id, operation.id, revision.digest, {
      ...change,
      allowed: false,
      choices: []
    });
    expect(await invoke(record.id)).toMatchObject({ isError: true });
    const expiresAt = new Date(now.getTime() + 60_000).toISOString();
    await service.capabilityAccess(scope, active.id, operation.id, revision.digest, {
      ...change,
      expiresAt
    });
    now = new Date(expiresAt);
    expect(await service.capabilityAccess(scope, active.id, operation.id, revision.digest)).toEqual(
      {
        allowed: false,
        choices: [],
        expiresAt
      }
    );
    expect(await invoke(record.id)).toMatchObject({ isError: true });
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    await composition.dispose();
    await ctx.fiber.dispose();
  }
});

it('checks required native service and session registrations on the owning insert', async () => {
  const ctx = new Context(),
    entries = [{ name: key, id: 'kit' }];
  const declared = {
    ...declaration,
    specVersion: '1.1' as const,
    capabilities: [
      {
        kind: 'service' as const,
        id: 'reader.get',
        entry: 'kit',
        service: 'reader',
        operation: 'get',
        version: '1.0.0',
        title: 'Get',
        description: 'Get',
        permissions: []
      },
      {
        kind: 'session' as const,
        id: 'reader.session',
        entry: 'kit',
        version: '1.0.0',
        title: 'Read',
        description: 'Read',
        permissions: []
      }
    ]
  };
  const composition = openComposition(ctx, entries, [{ entries, supply: supply(declared) }]);
  try {
    await composition.mountAll([
      {
        name: key,
        plugin: {
          provide: ['reader'],
          apply(ctx) {
            ctx.provide('reader' as never, { get: () => true });
          },
          session: { capabilities: ['reader.session'], plugin: { apply() {} } }
        }
      }
    ]);
    expect(() => composition.verifyCapabilities(['kit'], declared)).not.toThrow();
    const missing = {
      ...declared,
      capabilities: [{ ...declared.capabilities[0]!, operation: 'missing' }]
    };
    expect(() => composition.verifyCapabilities(['kit'], missing)).toThrow(/Missing owned/);
  } finally {
    await composition.dispose();
    await ctx.fiber.dispose();
  }
});

it('imports every shipped public capability with the same owning insert as the shipped release', async () => {
  const hostOnlyEntries = new Map([
    ['permission-control', 'keeco-permission-control'],
    ['monitor', 'keeco-monitor-panel'],
    ['templates', 'keeco-templates'],
    ['system-one', 'keeco-system-one']
  ]);
  const { glob, readFile, readdir } = await import('node:fs/promises');
  const { readHostBundle } = await import('@keeco/plugins/composition');
  const bundles = await readdir('dist/plugins', { withFileTypes: true });
  const sourceBundles = [];
  for await (const path of glob('packages/plugins/src/modules/**/plugin.package.json')) {
    const manifest = parsePluginPackageMetadata(JSON.parse(await readFile(path, 'utf8')));
    sourceBundles.push(manifest.runtime!.bundle!.entry!.slice(2));
  }
  expect(sourceBundles).toContain('feishu');
  expect(
    bundles
      .filter((b) => b.isDirectory())
      .map((b) => b.name)
      .sort()
  ).toEqual(sourceBundles.sort());
  for (const key of bundles.filter((b) => b.isDirectory()).map((b) => b.name)) {
    const bundle = await readHostBundle(key as Parameters<typeof readHostBundle>[0]);
    const directory = join('dist/plugins', key);
    const files = [];
    for await (const item of glob('**/*', { cwd: directory, withFileTypes: true })) {
      if (!item.isFile()) continue;
      const path = relative(resolve(directory), join(item.parentPath, item.name)).replaceAll(
        '\\',
        '/'
      );
      files.push({ path, content: await readFile(join(directory, path)) });
    }
    const imported = toBundlePackageSupply(files);
    expect(imported.packageKey).toBe('@keeco/plugins/' + key);
    expect(imported.digest, key).toBe(bundle.supply.digest);
    expect(bundle.entries.map((entry) => entry.name)).toEqual([imported.packageKey]);
    expect(imported.files.some((file) => './' + file.path === imported.originalManifest.main)).toBe(
      true
    );
    if (key === 'whiteboard') expect(bundle.platforms).toEqual(['desktop']);
    const declaration = releasePluginDeclaration(imported);
    expect(declaration?.specVersion, key).toBe('1.1');
    if (declaration?.specVersion !== '1.1') throw Error(key);
    const entryIds = bundle.entries.map((e) => e.id);
    const hostOnly = hostOnlyEntries.get(key);
    if (hostOnly) {
      expect(entryIds, key).toEqual([hostOnly]);
      expect(declaration.capabilities, key).toEqual([]);
    } else if (key === 'model-routing')
      expect(declaration.capabilities.map((capability) => capability.id).sort()).toEqual([
        'model.embed',
        'model.media'
      ]);
    else expect(declaration.capabilities.length, key).toBeGreaterThan(0);
    expect(
      declaration.capabilities.every((c) => c.entry && entryIds.includes(c.entry)),
      key
    ).toBe(true);
    expect(standardPluginCatalogEntry(imported, []).declaredCapabilities, key).toEqual(
      standardPluginCatalogEntry(bundle.supply, [bundle]).declaredCapabilities
    );
    if (
      [
        'github',
        'gitee',
        'starmap',
        'linkee-community',
        'knowledge-subscription',
        'tencent-meeting'
      ].includes(key)
    ) {
      const catalog = standardPluginCatalogEntry(imported, []);
      const actions = catalog.publicActions ?? [];
      expect(catalog.capabilityGroups?.flatMap((group) => group.capabilities).sort(), key).toEqual(
        actions.map((action) => action.id).sort()
      );
      expect(
        actions.flatMap((action) => [action.id, ...(action.implementations ?? [])]).sort(),
        key
      ).toEqual(declaration.capabilities.map((cap) => cap.id).sort());
    }
    if (key === 'feishu') {
      const catalog = standardPluginCatalogEntry(imported, []);
      const bundled = standardPluginCatalogEntry(bundle.supply, [bundle]);
      expect(catalog.publicActions).toEqual(bundled.publicActions);
      expect(catalog.capabilityGroups).toEqual(bundled.capabilityGroups);
      expect(catalog.declaredCapabilities).toHaveLength(96);
      expect(catalog.publicActions).toHaveLength(74);
      expect(
        catalog.declaredCapabilities?.find((cap) => cap.id === 'feishu-bot.send-attachment')
      ).toMatchObject({
        effect: 'external-unknown',
        permissions: [
          {
            connection: 'feishu',
            identities: ['app'],
            scopeAlternatives: expect.arrayContaining([
              ['im:resource:upload', 'im:message:send_as_bot']
            ])
          }
        ]
      });
      expect(catalog.capabilityGroups?.flatMap((group) => group.capabilities).sort()).toEqual(
        catalog.publicActions!.map((action) => action.id).sort()
      );
      const calendars = catalog.publicActions!.filter((action) =>
        /^feishu-(application-)?calendar/.test(action.id)
      );
      expect(calendars.map((action) => action.title)).toEqual([
        '查看日历列表',
        '查看日程',
        '更新飞书日程',
        '删除飞书日程'
      ]);
      expect(
        calendars.flatMap((action) => [action.id, ...(action.implementations ?? [])])
      ).toHaveLength(6);
    }
  }
});

it('validates capability group references while allowing partial and absent presentation groups', () => {
  const group = { id: 'text', title: '文字', summary: '文本处理', capabilities: [operation.id] };
  expect(() => supply({ ...declaration, capabilityGroups: [group] })).not.toThrow();
  expect(() =>
    supply({ ...declaration, capabilityGroups: [{ ...group, capabilities: ['missing'] }] })
  ).toThrow(/Unknown grouped capability/);
  expect(() =>
    supply({ ...declaration, capabilityGroups: [group, { ...group, id: 'other' }] })
  ).toThrow(/Repeated grouped capability/);
});

it('only publishes declared business actions and rejects ambiguous or mismatched bindings', () => {
  const alternate = { ...operation, id: 'text.secondary' };
  const internal = {
    ...operation,
    kind: 'service',
    id: 'text.internal',
    service: 'text',
    operation: 'get'
  };
  const caps = [operation, alternate, internal];
  const action = {
    id: operation.id,
    implementations: [alternate.id],
    requirements: 'Choose a document.'
  };
  const release = { ...declaration, capabilities: caps, publicActions: [action] };
  const entry = standardPluginCatalogEntry(supply(release), []);
  expect(entry.publicActions).toEqual([
    { ...action, title: operation.title, description: operation.description }
  ]);
  expect(entry.declaredCapabilities).toHaveLength(3);
  expect(
    standardPluginCatalogEntry(supply({ ...release, publicActions: [] }), []).publicActions
  ).toEqual([]);
  expect(
    standardPluginCatalogEntry(
      supply({ ...declaration, capabilities: caps }),
      []
    ).publicActions?.map((a) => a.id)
  ).toEqual([operation.id, alternate.id]);
  expect(() => supply({ ...release, publicActions: [{ id: 'missing' }] })).toThrow(
    /Unknown public action/
  );
  expect(() => supply({ ...release, publicActions: [action, { id: alternate.id }] })).toThrow(
    /Repeated public action/
  );
  expect(() =>
    supply({ ...release, capabilities: [operation, { ...alternate, effect: 'external-unknown' }] })
  ).toThrow(/same declared effect/);
  expect(() =>
    supply({
      ...release,
      capabilityGroups: [
        { id: 'docs', title: 'Docs', summary: 'Documents', capabilities: [internal.id] }
      ]
    })
  ).toThrow(/must reference a public action/);
});

it('retains an unchanged grant on upgrade and requires consent for new or widened operations', async () => {
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    authority: { authorize: async () => true },
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    owners: {
      'bundle-host': {
        acquire: async (c) => ({ acquisitionKey: c.acquisitionKey, resourceId: newEntityId() }),
        release: async () => {}
      }
    }
  });
  const publish = async (
    declaration: unknown,
    version: string,
    previousDigest: string | null = null
  ) => {
    const rev = await service.importPackage(
      scope,
      supply(declaration, boundEntry, version),
      version,
      previousDigest
    );
    await service.setCodeApproval(scope, rev.packageId, rev.digest, true);
    return rev;
  };
  const initial = await publish(resourceDeclaration, '1.0.0');
  const installed = await service.install(scope, {
    packageId: initial.packageId,
    idempotencyKey: 'install'
  });
  const first = await service.enable(scope, installed.id, installed.controlVersion);
  await service.capabilityAccess(scope, first.id, operation.id, initial.digest, {
    digest: initial.digest,
    capability: operation.id,
    choices: [{ resourceId: 'x' }],
    allowed: true
  });
  const write = {
    ...resourceCapability,
    id: 'text.write',
    effect: 'external-unknown',
    permissions: [{ resourceType: 'artifact', action: 'write', target: { input: '/text' } }]
  };
  const added = await publish(
    { ...resourceDeclaration, capabilities: [resourceCapability, write] },
    '1.1.0',
    initial.digest
  );
  const second = await service.upgrade(scope, first.id, first.controlVersion, added.packageId);
  expect(
    (await service.capabilityAccess(scope, second.id, operation.id, added.digest)).allowed
  ).toBe(true);
  expect((await service.capabilityAccess(scope, second.id, write.id, added.digest)).allowed).toBe(
    false
  );
  const widened = await publish(
    { ...resourceDeclaration, capabilities: [{ ...write, id: operation.id }] },
    '2.0.0',
    added.digest
  );
  await service.upgrade(scope, second.id, second.controlVersion, widened.packageId);
  expect(
    (await service.capabilityAccess(scope, second.id, operation.id, widened.digest)).allowed
  ).toBe(false);
});

it('renews a connection reference only for fresh calls after the same installation restarts', async () => {
  const provider = {
    id: 'documents',
    title: 'Documents',
    appTypes: ['personal'],
    clientTypes: ['public'],
    authMethods: ['oauth-pkce'],
    scopes: {},
    endpoints: { origins: ['https://example.test'] }
  } satisfies DeclaredProvider;
  const permissions = [
    {
      resourceType: 'document',
      action: 'read',
      connection: provider.id,
      target: { input: '/text' },
      request: { origin: provider.endpoints.origins[0], method: 'GET', path: '/{target.id}' }
    }
  ];
  const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
    authority: { authorize: async () => true },
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    owners: {
      'bundle-host': {
        acquire: async ({ acquisitionKey }) => ({ acquisitionKey, resourceId: newEntityId() }),
        release: async () => {}
      }
    }
  });
  const install = async (pack: ReturnType<typeof supply>) => {
    const revision = await service.importPackage(scope, pack, newEntityId());
    await service.setCodeApproval(scope, revision.packageId, revision.digest, true);
    const row = await service.install(scope, {
      packageId: revision.packageId,
      idempotencyKey: newEntityId()
    });
    return service.enable(scope, row.id, row.controlVersion);
  };
  const pack = supply({
    ...declaration,
    connections: [provider],
    capabilities: [
      { ...operation, kind: 'connector', connector: 'documents', operation: 'read', permissions }
    ]
  });
  const source = await install(pack);
  const reader = supply(
    {
      ...declaration,
      connections: [{ id: provider.id, providerRef: key + '#documents@1.0.0' }],
      capabilities: [{ ...operation, permissions }]
    },
    entry,
    '1.0.0',
    [],
    '@test/reader'
  );
  const consumer = await install(reader);
  const connectionId = newEntityId();
  await service.capabilityAccess(scope, consumer.id, operation.id, reader.digest, {
    capability: operation.id,
    digest: reader.digest,
    allowed: true,
    choices: [{ connectionId, resourceId: 'file' }]
  });
  const registry = new ConnectorRegistry();
  const register = () => registry.provider({ ...provider, hooks: {}, redirectPolicy: 'manual' });
  let withdraw = register();
  let subject = 'original';
  const bind = vi.fn(
    async (input: import('@keeco/agent-runtime').BindRunConnectionInput) => input.selection
  );
  const connections = {
    auth: {},
    registry,
    connector: registry.connector.bind(registry),
    invocation: {
      connectionScopeOf: (id: string) => ({ providerId: provider.id, connectorIds: [id] }),
      prepare: async () => ({ kind: 'ready', subject, selection: { kind: 'local', connectionId } }),
      invoke: async () => ({ output: 'ok' })
    }
  } as unknown as ConnectionsHost;
  const resource = await service.authorizeComponent(
    scope,
    consumer.id,
    'host',
    consumer.controlVersion,
    reader.digest
  );
  const owner = { tenantId: scope.tenantId, userId: scope.subjectId };
  const access = declaredBundleAccess(resource, {
    connections: () => connections,
    runStore: () => ({ getRunConnectionPin: async () => null, bindRunConnection: bind }),
    isShipped: () => true,
    platform: () => service,
    principalOf: async (runId) => ({
      kind: 'agent-run',
      runId,
      delegationId: newEntityId(),
      scope: owner,
      initiator: {
        kind: 'service',
        serviceAccountId: newEntityId(),
        scope: owner,
        proof: { kind: 'service', credentialId: newEntityId() }
      }
    })
  })!;
  const ctx = new Context();
  const call = () => {
    const signal = new AbortController().signal;
    const args = { text: 'file' };
    const invocation = {
      runId: newEntityId(),
      callId: newEntityId(),
      attemptId: newEntityId(),
      generation: 1,
      bindingDigest: 'sha256:' + 'a'.repeat(64),
      principal: { ...scope, workspaceId: 'default', source: 'http-session' }
    } as InvocationContext;
    return access.authorize({ name: operation.id, arguments: args, signal } as ToolExecution, {
      invocation,
      signal,
      installationId: consumer.id,
      publicationId: reader.digest,
      operation: { name: operation.id, argumentsJson: JSON.stringify(args) }
    });
  };
  try {
    await access.activate(ctx);
    const previous = await call();
    await expect(previous(0)).resolves.toBe('ok');
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({
          subject,
          scope: expect.objectContaining({ installationId: consumer.id })
        })
      })
    );
    subject = 'changed';
    await expect(previous(0)).rejects.toThrow('plugin_connection_changed');
    subject = 'original';
    const stopped = await service.disable(scope, source.id, source.controlVersion);
    withdraw();
    await expect(call()).rejects.toThrow();
    const active = await service.enable(scope, stopped.id, stopped.controlVersion);
    withdraw = registry.provider({
      ...provider,
      endpoints: { origins: ['https://other.test'] },
      hooks: {},
      redirectPolicy: 'manual'
    });
    await expect(call()).rejects.toThrow('plugin_provider_changed');
    withdraw();
    withdraw = register();
    await expect((await call())(0)).resolves.toBe('ok');
    await expect(previous(0)).rejects.toThrow();
    withdraw();
    withdraw = register();
    await expect(call()).rejects.toThrow('plugin_provider_changed');
    await service.revoke(scope, active.id, active.controlVersion, 'replace');
    await install(pack);
    await expect(call()).rejects.toThrow('plugin_provider_changed');
  } finally {
    withdraw();
    await ctx.fiber.dispose();
  }
});
