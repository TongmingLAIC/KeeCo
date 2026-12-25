import { coreFilePermissions } from '../apps/api/src/core-file-permissions.js';
import { globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments, stringify } from 'yaml';
import { compileGraphPlan } from '@keeco/agent-runtime/graph';
import { isGraphAgentSpec } from '@keeco/plugins/agents';
import { Context } from '@keeco/cordis';
import {
  ASSET_I18N_NAMESPACE,
  documentAssetLocalization,
  localizedAsset,
  localizedAssetField,
  localizedAssetTags,
  parsePluginPackageMetadata,
  pluginAccountPermission,
  pluginDeclarationDisplay,
  pluginDeclarationSchema,
  releasePluginDeclaration
} from '@keeco/contracts';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import { ToolRuntime } from '@keeco/harness/runtime/tools';
import { newEntityId } from '@keeco/ids';
import {
  PLUGIN_SCHEMA,
  assembleManifestPackage,
  bindManifestDependencies,
  importManifestPackage,
  parseAgentPluginPackage,
  toBundlePackageSupply,
  toStandardPackageSupply
} from '@keeco/imports';
import { generatedManifestPatch } from '@keeco/imports/manifest-assembly';
import {
  openComposition,
  readHostBundle,
  shippedDeclaration,
  shippedPermissionDefinitions
} from '@keeco/plugins/composition';
import { shippedSessionToolPermissions } from '@keeco/plugins/composition/resource-permissions';
import { linkeeMemOffer } from '@keeco/plugins/memory/host/offer';
import { standardPluginCatalogEntry } from '../apps/api/src/standard-plugin-catalog-entry.js';

const dataDir = 'examples/cordis/data-tools';
const feishuDir = 'docs/integration/examples/feishu';
const read = (dir: string, path: string) => ({ path, content: readFileSync(join(dir, path)) });
const file = (path: string, value: string | object) => ({
  path,
  content: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))
});
const nativeFiles = () =>
  ['keeco.yaml', 'package.json', 'index.js'].map((path) => read(dataDir, path));
function feishuFiles() {
  return [
    'keeco.yaml',
    'agents/calendar-assistant.json',
    'workflows/morning-agenda.json',
    'skills/agenda-brief/SKILL.md',
    'skills/extract-action-items/SKILL.md',
    'mcp.json'
  ].map((path) => read(feishuDir, path));
}

describe('versioned resource package assembly', () => {
  it('retains historical account tool IDs without giving them another permission or provider', () => {
    const jobs: string[] = [];
    for (const name of ['feishu', 'github', 'gitee', 'mail', 'tencent-meeting'] as const) {
      const declaration = shippedDeclaration(name);
      for (const cap of declaration.capabilities) {
        const provider = cap.permissions[0]?.connection;
        if (!provider) continue;
        expect(cap.kind).toBe('session');
        const current = pluginAccountPermission(declaration, provider, cap.id);
        const alias = 'connector.' + cap.id;
        expect(current?.capability).toBe(cap);
        expect(pluginAccountPermission(declaration, provider, alias)?.capability).toBe(cap);
        expect(pluginAccountPermission(declaration, 'another-provider', alias)).toBeUndefined();
        expect(Object.hasOwn(shippedSessionToolPermissions, cap.id)).toBe(false);
        if (current?.job) {
          expect(provider).toBe('feishu');
          expect(cap.effect, cap.id).toBe('none');
          jobs.push(cap.id);
        }
      }
    }
    expect(jobs.sort()).toEqual([
      'feishu-mcp.catalog-read',
      'feishu-mcp.im-v1-chat-search',
      'feishu-mcp.im-v1-message-get',
      'feishu-mcp.im-v1-message-list',
      'feishu-mcp.mail-v1-user-mailbox-message-get',
      'feishu-mcp.mail-v1-user-mailbox-message-list'
    ]);
    expect(
      pluginAccountPermission(
        shippedDeclaration('feishu'),
        'feishu',
        'feishu-mcp.task-v2-task-patch'
      )
    ).toMatchObject({ job: false, capability: { effect: 'external-unknown' } });
  });

  it('accepts older connector declarations but refuses to shadow an account operation', () => {
    const declaration = shippedDeclaration('mail');
    const account = pluginAccountPermission(declaration, 'mail', 'mail.list-inbox')!;
    const { dataClasses: _, ...operation } = account.capability;
    const old = {
      ...operation,
      id: 'old.inbox',
      kind: 'connector',
      connector: 'mail',
      operation: 'list-inbox'
    };
    const legacy = pluginDeclarationSchema.parse({
      ...declaration,
      capabilities: [old],
      capabilityGroups: undefined,
      publicActions: undefined
    });
    expect(pluginAccountPermission(legacy, 'mail', account.alias)?.id).toBe(old.id);
    expect(() =>
      pluginDeclarationSchema.parse({
        ...declaration,
        capabilities: [...declaration.capabilities, old]
      })
    ).toThrow(/Duplicate account operation alias/);
    expect(() =>
      pluginDeclarationSchema.parse({
        ...declaration,
        capabilities: [...declaration.capabilities, { ...operation, id: 'extra', job: true }]
      })
    ).toThrow(/Invalid account operation/);
  });

  it('seals operation and client requirements into executable releases and verifies them on reimport', () => {
    const manifest = parse(read(dataDir, 'keeco.yaml').content.toString());
    const operation = {
      kind: 'tool',
      id: 'reports.read',
      version: '^2.0.0',
      packageKey: '@keeco/plugins/reports'
    };
    const client = { id: '@examples/sidebar', version: '>=1.0.0 <2', optional: true };
    manifest.spec.requires = [operation];
    manifest.spec.client = { requires: [client] };
    const build = () =>
      importManifestPackage(
        [
          file('keeco.yaml', stringify(manifest)),
          file('package.json', {
            ...JSON.parse(read(dataDir, 'package.json').content.toString()),
            exports: { './client': './client.js' }
          }),
          read(dataDir, 'index.js'),
          file('client.js', 'export function apply() {}')
        ],
        [],
        { generateBundlePatch: true }
      ).supply;
    const release = build();
    expect(release.format).toBe('bundle');
    expect(releasePluginDeclaration(release)).toMatchObject({ requires: [operation] });
    expect(release.components.find((c) => c.kind === 'client-module')?.descriptor).toMatchObject({
      dependencies: [],
      requires: [client]
    });
    expect(importManifestPackage(release.files).supply.digest).toBe(release.digest);
    const packageClient = (settings: object) =>
      release.files.map((entry) => {
        if (entry.path !== 'package.json') return entry;
        const npm = JSON.parse(new TextDecoder().decode(entry.content));
        Object.assign(npm.keeco.runtime.client, settings);
        return file(entry.path, npm);
      });
    const mixed = importManifestPackage(packageClient({ inject: ['legacy'], immediately: false }));
    expect(
      mixed.supply.components.find((c) => c.kind === 'client-module')?.descriptor
    ).toMatchObject({ dependencies: ['legacy'], requires: [client], immediately: false });
    expect(() => importManifestPackage(packageClient({ requires: [] }))).toThrow(
      /client.requires conflicts/
    );
    manifest.spec.requires.push({ ...operation, optional: true });
    expect(build).toThrow(/Duplicate capability requirement/);
    manifest.spec.requires.pop();
    manifest.spec.client.requires.push(client);
    expect(build).toThrow(/Duplicate client module requirement/);
    manifest.spec.client.requires.pop();
    operation.version = 'latest';
    expect(build).toThrow(/invalid SemVer range/);
  });
  it('carries an operation activity from the authored manifest to the release contract', () => {
    const source = readFileSync(join(dataDir, 'keeco.yaml'), 'utf8');
    const withActivity = (activity: string) => [
      file(
        'keeco.yaml',
        source.replace(
          '    json.keys:\n      kind: tool',
          `    json.keys:\n      kind: tool\n      activity: ${activity}`
        )
      ),
      ...nativeFiles().filter(({ path }) => path !== 'keeco.yaml')
    ];
    const { supply } = importManifestPackage(withActivity('resourceRead'), [], {
      generateBundlePatch: true
    });
    expect(
      releasePluginDeclaration(supply)?.capabilities.find(({ id }) => id === 'json.keys')
    ).toMatchObject({ activity: 'resourceRead' });
    expect(() =>
      importManifestPackage(withActivity('unknown'), [], { generateBundlePatch: true })
    ).toThrow(/activity/);
  });
  it('assembles an Agent containing another Agent, a Plugin and a Skill from one keeco.yaml', () => {
    const base = { apiVersion: 'keeco.dev/v1alpha1' };
    const root = {
      ...base,
      kind: 'Agent',
      metadata: { name: 'office' },
      spec: {
        contains: { agents: ['calendar-assistant'] },
        uses: { agents: ['calendar-assistant'] }
      }
    };
    const agent = {
      ...base,
      kind: 'Agent',
      metadata: { name: 'calendar-assistant' },
      spec: {
        path: 'agents/calendar-assistant.json',
        contains: { plugins: ['notes'] },
        uses: { skills: ['agenda-brief'] }
      }
    };
    const plugin = {
      ...base,
      kind: 'Plugin',
      metadata: { name: 'notes' },
      spec: { contains: { skills: ['agenda-brief'] } }
    };
    const skill = {
      ...base,
      kind: 'Skill',
      metadata: { name: 'agenda-brief' },
      spec: { path: 'skills/agenda-brief/SKILL.md' }
    };
    const assembly = assembleManifestPackage([
      file('keeco.yaml', [skill, agent, root, plugin].map((doc) => stringify(doc)).join('---\n')),
      read(feishuDir, skill.spec.path),
      read(feishuDir, agent.spec.path)
    ]);
    expect(assembly.root).toBe('Agent/office');
    expect([...assembly.parts].map(([key, part]) => [key, part.owner])).toEqual([
      ['Agent/office', null],
      ['Agent/calendar-assistant', 'Agent/office'],
      ['Plugin/notes', 'Agent/calendar-assistant'],
      ['Skill/agenda-brief', 'Plugin/notes']
    ]);
    expect(assembly.parts.get('Agent/calendar-assistant')?.uses[0]?.target).toBe(
      'Skill/agenda-brief'
    );
  });

  it('binds qualified local and external members without crossing namespace boundaries', () => {
    const spec = {
      contains: { agents: { writer: {}, blue: { namespace: 'blue', name: 'writer' } } },
      dependencies: { tools: { package: 'tools', version: '1.0.0' } },
      uses: {
        agents: {
          writer: {},
          blue: { namespace: 'blue', name: 'writer' },
          tool: { dependency: 'tools', name: 'writer' },
          legacy: { dependency: 'tools', name: 'writer', namespace: 'default' }
        }
      }
    };
    const doc = (name: string, namespace: string, settings: object) =>
      stringify({
        apiVersion: 'keeco.dev/v1alpha1',
        kind: 'Agent',
        metadata: { name, namespace },
        spec: settings
      });
    const graph = { path: 'agents/calendar-assistant.json' };
    const assembly = assembleManifestPackage([
      file(
        'keeco.yaml',
        [doc('team', 'red', spec), doc('writer', 'blue', graph), doc('writer', 'red', graph)].join(
          '---\n'
        )
      ),
      read(feishuDir, graph.path)
    ]);
    const provider = {
      namespace: 'vendor',
      packageKey: 'tools',
      version: '1.0.0',
      installationId: newEntityId(),
      revisionDigest: 'sha256:' + 'a'.repeat(64),
      members: ['Agent/vendor/writer', 'Agent/writer']
    };
    const bind = (members: string[]) =>
      bindManifestDependencies(assembly, new Map([['tools', { ...provider, members }]]));
    const bound = bind(provider.members).get('Agent/red/team')!;
    expect([...bound].map(([alias, b]) => [alias, b.target])).toEqual([
      ['agents/writer', 'Agent/red/writer'],
      ['agents/blue', 'Agent/blue/writer'],
      ['agents/tool', 'Agent/vendor/writer'],
      ['agents/legacy', 'Agent/writer']
    ]);
    expect(() => bind(['Agent/writer', 'Agent/blue/writer'])).toThrow('Agent/vendor/writer');
  });

  it('installs a content Agent with its owned skill and retains the Agent root on reimport', () => {
    const spec = { path: 'skills/agenda-brief/SKILL.md' };
    const doc = (kind: string, name: string, spec: object) =>
      stringify({
        apiVersion: 'keeco.dev/v1alpha1',
        kind,
        metadata: { name },
        spec
      });
    const yaml = [
      doc('Agent', 'meeting', { contains: { skills: ['agenda-brief'] } }),
      doc('Skill', 'agenda-brief', spec)
    ].join('---\n');
    const result = importManifestPackage([file('keeco.yaml', yaml), read(feishuDir, spec.path)]);
    expect(result.rootKind).toBe('Agent');
    expect(result.supply.components.map((item) => item.id)).toEqual(['skill:agenda-brief']);
    const again = importManifestPackage(result.supply.files, result.supply.directories);
    expect([again.rootKind, again.supply.digest]).toEqual(['Agent', result.supply.digest]);
  });
  it('uses the root release version for both native and content targets', () => {
    const release = '2.3.4-beta.1+local';
    const native = nativeFiles();
    const document = parse(new TextDecoder().decode(native[0]!.content));
    document.metadata.version = release;
    const bundle = importManifestPackage([
      file('keeco.yaml', stringify(document)),
      ...native.slice(1)
    ]).supply;
    expect(bundle.format).toBe('bundle');
    expect(bundle.originalVersion).toBe(release);
    expect(importManifestPackage(bundle.files, bundle.directories).supply.digest).toBe(
      bundle.digest
    );
    const yaml =
      'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: {name: content, version: ' +
      release +
      '}\n';
    const content = importManifestPackage([
      file('keeco.yaml', yaml),
      file('package.json', { name: 'content', version: '0.0.1' })
    ]).supply;
    expect(content.format).toBe('agent-plugins');
    expect(content.originalVersion).toBe(release);
    expect(importManifestPackage(content.files, content.directories).supply.digest).toBe(
      content.digest
    );
  });
  it('indexes session mentions only for a boolean opt-in on the plugin', () => {
    const manifest = parse(readFileSync(join(dataDir, 'keeco.yaml'), 'utf8'));
    const build = (at?: unknown) =>
      importManifestPackage([
        file('keeco.yaml', stringify({ ...manifest, spec: { ...manifest.spec, at } })),
        ...nativeFiles().filter((item) => item.path !== 'keeco.yaml')
      ]).supply;
    for (const at of [undefined, false]) expect(build(at)).not.toHaveProperty('manifestIndex.at');
    const release = build(true);
    expect(importManifestPackage(release.files).supply).toHaveProperty('manifestIndex.at', true);
    expect(() => build('true')).toThrow();
  });

  it('carries explicit OS support into the sealed declaration and rejects ambiguous platforms', () => {
    const manifest = parse(readFileSync(join(dataDir, 'keeco.yaml'), 'utf8'));
    const assemble = (platforms: string[]) =>
      importManifestPackage([
        file('keeco.yaml', stringify({ ...manifest, spec: { ...manifest.spec, platforms } })),
        ...nativeFiles().filter((item) => item.path !== 'keeco.yaml')
      ]);
    const platforms = ['ios', 'android', 'windows', 'macos', 'linux', 'web'];
    expect(releasePluginDeclaration(assemble(platforms).supply)).toMatchObject({ platforms });
    for (const invalid of [['mobile'], ['desktop'], ['mac'], ['ios', 'ios'], []])
      expect(() => assemble(invalid)).toThrow();
  });

  it('keeps each icon with its resource and resolves packaged images in the selected revision', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><title>图标</title></svg>';
    const root = {
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Plugin',
      metadata: { name: 'agenda', icon: './assets/mark.svg' },
      spec: { contains: { skills: ['agenda-brief'], mcps: ['feishu-calendar'] } }
    };
    const skill = {
      apiVersion: root.apiVersion,
      kind: 'Skill',
      metadata: { name: 'agenda-brief', icon: svg },
      spec: { path: 'skills/agenda-brief/SKILL.md' }
    };
    const mcp = {
      apiVersion: root.apiVersion,
      kind: 'Mcp',
      metadata: { name: 'feishu-calendar', icon: 'https://cdn.example/icons/calendar?size=32' },
      spec: { path: 'mcp.json' }
    };
    const manifest = file(
      'keeco.yaml',
      [mcp, root, skill].map((doc) => stringify(doc)).join('---\n')
    );
    const files = [manifest, read(feishuDir, skill.spec.path), read(feishuDir, mcp.spec.path)];
    expect(() => assembleManifestPackage(files)).toThrow(
      /Plugin\/agenda.*metadata.icon.*assets\/mark.svg/
    );
    const { supply } = importManifestPackage([...files, file('assets/mark.svg', svg)]);
    expect(supply.files.find((f) => f.path === 'assets/mark.svg')?.mediaType).toBe('image/svg+xml');
    const catalog = standardPluginCatalogEntry(
      {
        ...supply,
        packageId: 'revision',
        assets: [
          {
            path: 'assets/mark.svg',
            artifactId: 'icon-artifact',
            digest: supply.digest,
            sizeBytes: svg.length
          }
        ]
      },
      []
    );
    expect(catalog).toMatchObject({
      icon: '/api/v1/standard-plugins/packages/revision/icons/icon-artifact',
      components: [
        {
          id: 'skill:agenda-brief',
          icon: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')
        },
        { id: 'mcp:feishu-calendar', icon: mcp.metadata.icon }
      ]
    });
    expect(importManifestPackage(supply.files).supply.digest).toBe(supply.digest);
  });

  it('keeps a standalone skill icon reachable after wrapping the directory', () => {
    const skill = {
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Skill',
      metadata: { name: 'agenda-brief', icon: './brief.svg' },
      spec: { path: 'SKILL.md' }
    };
    const { supply } = importManifestPackage([
      file('keeco.yaml', stringify(skill)),
      file('brief.svg', '<svg/>'),
      { ...read(feishuDir, 'skills/agenda-brief/SKILL.md'), path: 'SKILL.md' }
    ]);
    const icon = supply.files.find((f) => f.mediaType === 'image/svg+xml')!;
    expect(icon.path).toBe('skills/agenda-brief/brief.svg');
    const catalog = standardPluginCatalogEntry(
      {
        ...supply,
        packageId: 'revision',
        assets: [
          {
            path: icon.path,
            artifactId: 'brief',
            digest: icon.digest,
            sizeBytes: icon.content.length
          }
        ]
      },
      []
    );
    expect(catalog.icon).toBe('/api/v1/standard-plugins/packages/revision/icons/brief');
    expect(catalog.components).toMatchObject([{ id: 'skill:agenda-brief', icon: catalog.icon }]);
  });

  it('reimports a root-level skill inside a plugin without duplicating package descriptors or its compiled directory', () => {
    const root = {
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Plugin',
      metadata: { name: 'brief-kit' },
      spec: { contains: { skills: ['agenda-brief'] } }
    };
    const skill = {
      apiVersion: root.apiVersion,
      kind: 'Skill',
      metadata: { name: 'agenda-brief' },
      spec: { path: 'SKILL.md' }
    };
    const { supply } = importManifestPackage([
      file('keeco.yaml', [root, skill].map((doc) => stringify(doc)).join('---\n')),
      { ...read(feishuDir, 'skills/agenda-brief/SKILL.md'), path: 'SKILL.md' },
      file('references/meeting.md', 'Meeting notes')
    ]);
    expect(
      supply.files
        .filter((f) => f.path.startsWith('skills/'))
        .map((f) => f.path)
        .sort()
    ).toEqual(['skills/agenda-brief/SKILL.md', 'skills/agenda-brief/references/meeting.md']);
    expect(importManifestPackage(supply.files).supply.digest).toBe(supply.digest);
  });

  it('compiles a standalone MCP with a package-local config into a named session component', () => {
    const root = {
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Mcp',
      metadata: { name: 'feishu-calendar' },
      spec: { path: 'servers/calendar.json' }
    };
    const { supply } = importManifestPackage([
      file('keeco.yaml', stringify(root)),
      { ...read(feishuDir, 'mcp.json'), path: root.spec.path }
    ]);
    expect(supply.components).toMatchObject([{ id: 'mcp:feishu-calendar', kind: 'mcp-server' }]);
    expect(importManifestPackage(supply.files).supply.digest).toBe(supply.digest);
  });

  it('reimports compiled inline patches only when their entries match the authoring manifest', () => {
    const { supply } = importManifestPackage(nativeFiles());
    expect(importManifestPackage(supply.files).supply.digest).toBe(supply.digest);
    const patch = parsePluginPackageMetadata(supply.originalManifest).runtime!.bundle!.patch[0]!;
    const files = supply.files.map((entry) => {
      if (entry.path !== patch) return entry;
      const rows = JSON.parse(new TextDecoder().decode(entry.content));
      rows[1].insert[0].name = 'unexpected-module';
      return file(patch, rows);
    });
    expect(() => importManifestPackage(files)).toThrow('Generated Cordis patch differs');
  });

  it('generates the declared Bundle patch from source and requires it when importing a release', () => {
    const files = nativeFiles().map((entry) =>
      entry.path === 'package.json'
        ? file(entry.path, {
            ...JSON.parse(entry.content.toString('utf8')),
            files: ['keeco.yaml', 'index.js'],
            keeco: { runtime: { schemaVersion: 1, bundle: { patch: [generatedManifestPatch] } } }
          })
        : entry
    );
    expect(() => importManifestPackage(files)).toThrow(
      'Missing package file: ' + generatedManifestPatch
    );
    const { supply } = importManifestPackage(files, [], { generateBundlePatch: true });
    expect(parsePluginPackageMetadata(supply.originalManifest).runtime?.bundle?.patch).toEqual([
      generatedManifestPatch
    ]);
    expect(supply.originalManifest.files).toContain(generatedManifestPatch);
    expect(importManifestPackage(supply.files).supply.digest).toBe(supply.digest);
  });

  it('reimports every builtin release with its shipped identity, digest, permissions and entries', async () => {
    for (const path of globSync('packages/plugins/src/modules/**/plugin.package.json')) {
      const pkg = parsePluginPackageMetadata(JSON.parse(readFileSync(path, 'utf8')));
      const key = pkg.runtime!.bundle!.entry!.slice(2) as Parameters<typeof readHostBundle>[0];
      const shipped = await readHostBundle(key);
      const { supply } = importManifestPackage(shipped.supply.files, shipped.supply.directories);
      expect(supply.packageKey).toBe(pkg.packageKey);
      expect(parsePluginPackageMetadata(supply.originalManifest).runtime?.bundle?.patch).toEqual([
        generatedManifestPatch
      ]);
      expect(supply.digest).toBe(shipped.supply.digest);
      expect(supply.components).toEqual(shipped.supply.components);
      const assembly = assembleManifestPackage(supply.files);
      if (!('manifestIndex' in supply)) throw Error('Missing manifest index for ' + key);
      expect(shipped.supply.manifestIndex).toEqual(supply.manifestIndex);
      expect(assembly.resource.metadata.version).toBe(supply.originalVersion);
      expect(supply.files.find((f) => f.path === 'keeco.yaml')?.content).toEqual(
        new Uint8Array(readFileSync(join(dirname(path), 'keeco.yaml')))
      );
      expect(assembly.root).toBe(
        (path.includes('/external-agents/') ? 'Agent/keeco/' : 'Plugin/') + key
      );
      const { name, title, description, icon: iconPath } = assembly.resource.metadata;
      expect(assembly.parts.get(assembly.root)?.display).toMatchObject({
        name: title ?? name,
        description: description ?? ''
      });
      if (iconPath) {
        const icon = supply.files.find((file) => file.path === iconPath);
        expect(icon?.mediaType, key).toMatch(/^image\//);
        expect(standardPluginCatalogEntry(supply, [], supply).icon).toBe(
          'data:' + icon!.mediaType + ';base64,' + Buffer.from(icon!.content).toString('base64')
        );
      }
      expect(assembly.entries).toEqual(shipped.entries);
      const permissions = assembly.resource.spec.permissions;
      if (permissions) {
        const declaration = releasePluginDeclaration(supply);
        if (declaration?.specVersion !== '1.1') throw Error('Expected a Bundle 1.1 contract');
        expect(declaration.permissions).toEqual(
          Object.entries(permissions)
            .sort(([, a], [, b]) => Number(a.order) - Number(b.order))
            .map(([id, { order: _order, ...permission }]) => ({ id, ...permission }))
        );
      }
    }
  });

  it('imports the content in npm-distributed Agent Plugins without activating their host-owned code', () => {
    for (const path of [
      ...globSync('packages/plugins/src/modules/authoring/*/plugin.json'),
      'packages/bench-skillsbench/plugin.json'
    ]) {
      const dir = dirname(path);
      const assets = [
        'keeco.yaml',
        'icon.svg',
        'plugin.json',
        'package.json',
        ...globSync('skills/**/SKILL.md', { cwd: dir })
      ].map((file) => read(dir, file));
      const { supply } = importManifestPackage(assets);
      const name = JSON.parse(readFileSync(path, 'utf8')).name;
      expect(supply.format).toBe('agent-plugins');
      expect(supply.packageKey).toBe(name);
      expect(supply.components.map((c) => c.id)).toEqual(
        name === 'bench-skillsbench' ? [] : ['skill:' + name]
      );
      expect(importManifestPackage(supply.files).supply.digest).toBe(supply.digest);
    }
  });

  it('indexes native skills under the actual publishing entry and leaves their publication to the host', async () => {
    for (const [key, entry, skills] of [
      [
        'documents',
        'keeco-office',
        [
          'cross-document-review',
          'excel-table',
          'finished-check',
          'goal-decision-review',
          'official-doc',
          'report-pptx',
          'template-pptx',
          'theme-guide',
          'word-report',
          'work-report'
        ]
      ],
      [
        'meeting',
        'keeco-meeting',
        ['meeting-actions', 'meeting-issues', 'meeting-requirements', 'meeting-review']
      ]
    ] as const) {
      const { supply } = await readHostBundle(key);
      const native = supply.manifestIndex!.members.filter((m) => m.kind === 'Skill');
      expect(native.map((m) => m.name).sort(), key).toEqual(skills);
      expect(
        native.every((m) => m.hostEntry === entry && m.owner === supply.manifestIndex!.root)
      ).toBe(true);
      expect(supply.components.map((c) => c.kind)).toEqual(['bundle-host']);
      const invalid = supply.files.map((f) =>
        f.path === 'keeco.yaml'
          ? file(
              f.path,
              new TextDecoder()
                .decode(f.content)
                .replace('hostEntry: ' + entry, 'hostEntry: missing-entry')
            )
          : f
      );
      expect(() => assembleManifestPackage(invalid)).toThrow('unknown owned Cordis entry');
    }
  });

  it('publishes the file permissions on their original hosts', () => {
    expect(shippedPermissionDefinitions('desktop').files).toBeUndefined();
    const desktop = coreFilePermissions('desktop');
    const web = coreFilePermissions('web');
    expect(desktop?.find((permission) => permission.id === 'files.import')?.sideEffect).toBe(
      'external-unknown'
    );
    expect(web?.find((permission) => permission.id === 'files.list')?.sideEffect).toBe('none');
    expect(web?.some((permission) => permission.id === 'files.import')).toBe(false);
  });

  it('requires a native host for declared host permissions and rejects unknown platforms', () => {
    const source = {
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Plugin',
      metadata: { name: 'sample' },
      spec: {
        permissions: {
          'files.import': {
            resourceType: 'files',
            title: '导入附件',
            description: '导入所选附件',
            group: '文件',
            effect: 'external-unknown',
            hosts: ['desktop']
          }
        }
      }
    };
    expect(() => importManifestPackage([file('keeco.yaml', stringify(source))])).toThrow(
      'package.json'
    );
    source.spec.permissions['files.import'].hosts = ['unknown'];
    expect(() => assembleManifestPackage([file('keeco.yaml', stringify(source))])).toThrow('hosts');
  });

  it('reimports the shipped Feishu bundle with its original installation identity and complete authorization contract', async () => {
    const { supply: shipped } = await readHostBundle('feishu');
    const { supply } = importManifestPackage(shipped.files, shipped.directories);
    expect(supply.digest).toBe(shipped.digest);
    expect(supply.packageKey).toBe('@keeco/plugins/feishu');
    const declaration = releasePluginDeclaration(supply);
    if (declaration?.specVersion !== '1.1') throw Error('Expected the Feishu Bundle 1.1 contract');
    expect(supply.files.find((f) => f.path === 'icon.svg')?.mediaType).toBe('image/svg+xml');
    expect(standardPluginCatalogEntry(supply, [], supply).icon).toMatch(
      /^data:image\/svg\+xml;base64,/
    );
    const source = parseAllDocuments(
      read('packages/plugins/src/modules/feishu', 'keeco.yaml').content.toString()
    )
      .find((doc) => doc.get('kind') === 'Plugin' && doc.getIn(['metadata', 'name']) === 'feishu')!
      .toJS();
    expect(declaration.connections).toEqual([{ id: 'feishu', ...source.spec.connections.feishu }]);
    expect(declaration.capabilities.map(({ id }) => id).sort()).toEqual(
      Object.keys(source.spec.operations).sort()
    );
    expect((declaration.publicActions ?? []).map(({ id }) => id).sort()).toEqual(
      Object.keys(source.spec.publicActions).sort()
    );
    expect((declaration.capabilityGroups ?? []).map(({ id }) => id).sort()).toEqual(
      Object.keys(source.spec.operationGroups).sort()
    );
    expect(
      declaration.capabilities.find(
        (c) => c.id === 'feishu-application-calendar-write.update-event'
      )?.permissions
    ).toEqual([
      {
        resourceType: 'feishu.calendar-event',
        action: 'update-event',
        connection: 'feishu',
        identities: ['user'],
        scopeAlternatives: [['calendar:calendar.event:update'], ['calendar:calendar']]
      }
    ]);
  });
  it('assembles all five kinds and reproduces the original Feishu operation and permission contracts', () => {
    const assembly = assembleManifestPackage(feishuFiles());
    expect(assembly.root).toBe('Plugin/feishu');
    expect(assembly.parts.size).toBe(7);
    expect(assembly.parts.get('Skill/extract-action-items')?.owner).toBe('Plugin/meeting-notes');
    expect(assembly.parts.get('Agent/calendar-assistant')?.asset).toMatchObject({
      definition: { kind: 'Agent', metadata: { key: 'calendar-assistant' } }
    });
    expect(assembly.parts.get('Workflow/morning-agenda')?.asset).toMatchObject({
      definition: { kind: 'Workflow', metadata: { key: 'morning-agenda' } }
    });
    for (const { asset } of assembly.parts.values()) {
      if (!('definition' in asset) || !asset.definition) continue;
      const definition = asset.definition;
      if (asset.kind === 'Agent' && !isGraphAgentSpec(definition))
        throw Error('Expected the Feishu fixture to include a graph Agent');
      if (asset.kind === 'Workflow') expect(() => compileGraphPlan(asset.definition)).not.toThrow();
      else if (isGraphAgentSpec(definition))
        expect(() => compileGraphPlan(definition)).not.toThrow();
    }
    const [declaration, patch] = parse(readFileSync(join(feishuDir, 'cordis.patch.yaml'), 'utf8'));
    const asset = assembly.parts.get(assembly.root)!.asset;
    if (asset.kind !== 'Plugin') throw Error('Expected root Plugin');
    expect(asset.contract).toMatchObject({
      displayName: '飞书',
      summary: '让智能体用你的飞书账号查看和管理日程。',
      purpose: 'integrations',
      section: 'apps',
      tags: { en: ['Calendar', 'Scheduling'], 'zh-CN': ['日历', '日程管理'] }
    });
    expect(assembly.parts.get('Skill/agenda-brief')?.resource.metadata.tags).toEqual({
      'zh-CN': ['会前准备'],
      en: ['Meeting preparation']
    });
    expect(assembly.parts.get('Agent/calendar-assistant')?.resource.metadata.tags).toEqual({
      en: ['Calendar assistance'],
      'zh-CN': ['日程助手']
    });
    expect(assembly.parts.get('Plugin/meeting-notes')?.resource.metadata.tags).toEqual({
      en: ['Meeting notes'],
      'zh-CN': ['会议纪要']
    });
    // The old draft spelled out the empty property table on parameterless reads.
    // Both schemas reject any argument because additionalProperties is false.
    for (const operation of declaration.keeco.operations) {
      const input = operation.input;
      if (
        input?.type === 'object' &&
        input.additionalProperties === false &&
        input.properties &&
        Object.keys(input.properties).length === 0
      )
        delete input.properties;
    }
    expect(asset.contract.capabilities).toEqual(declaration.keeco.operations);
    expect(asset.contract.identities).toEqual(declaration.keeco.identities);
    expect(asset.contract.publicActions).toEqual(declaration.keeco.publicActions);
    expect(asset.contract.capabilityGroups).toEqual(
      declaration.keeco.operationGroups.map(
        ({ operations, ...group }: { operations: string[] }) => ({
          ...group,
          capabilities: operations
        })
      )
    );
    expect(assembly.entries).toEqual(patch.insert);
    const { supply } = importManifestPackage(feishuFiles());
    expect(supply.format).toBe('keeco-manifest');
    expect(supply.originalVersion).toBe('1.0.0');
    expect(supply.components).toHaveLength(7);
    expect(importManifestPackage(supply.files, supply.directories).supply.digest).toBe(
      supply.digest
    );
  });

  it('projects the owning plugin, skill and MCP into separate Agent Plugins catalog fields', () => {
    const root = {
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Plugin',
      metadata: {
        name: 'agenda',
        title: '日程插件',
        description: '整理日程。',
        references: [
          { label: 'GitHub', url: 'https://github.com/example/agenda' },
          'https://example.org/guide'
        ],
        tags: { en: ['Calendar'], 'zh-CN': ['日程', '会议'], ja: [] }
      },
      spec: { contains: { skills: ['agenda-brief'], mcps: ['feishu-calendar'] } }
    };
    const child = {
      apiVersion: root.apiVersion,
      kind: 'Skill',
      metadata: {
        name: 'agenda-brief',
        title: '会前简报',
        references: ['https://example.org/brief'],
        tags: { en: ['Preparation', 'Brief'] }
      },
      spec: { path: 'skills/agenda-brief/SKILL.md' }
    };
    const mcp = {
      apiVersion: root.apiVersion,
      kind: 'Mcp',
      metadata: {
        name: 'feishu-calendar',
        title: '日历服务',
        i18n: { en: { title: 'Calendar service' } },
        tags: { en: ['Lookup'], 'zh-CN': ['查询'] }
      },
      spec: { path: 'mcp.json' }
    };
    const files = [
      file('keeco.yaml', [root, child, mcp].map((doc) => stringify(doc)).join('---\n')),
      read(feishuDir, mcp.spec.path),
      read(feishuDir, child.spec.path),
      file('plugin.json', {
        $schema: PLUGIN_SCHEMA,
        name: 'agenda',
        extensions: {
          [ASSET_I18N_NAMESPACE]: {
            i18n: {
              defaultLocale: 'en',
              translations: {
                en: {
                  'tags.1': 'Old root tag',
                  'skills.agenda-brief.tags.1': 'Old skill tag',
                  help: 'Help'
                }
              }
            }
          }
        }
      })
    ];
    const { supply } = importManifestPackage(files);
    const catalog = documentAssetLocalization(supply.originalManifest);
    expect(localizedAsset(catalog, 'en')).toMatchObject({
      name: '日程插件',
      description: '整理日程。'
    });
    expect(catalog.i18n?.translations.en?.help).toBe('Help');
    expect(localizedAssetTags(catalog, 'en').map((tag) => tag.label)).toEqual(['Calendar']);
    expect(localizedAssetTags(catalog, 'zh-CN').map((tag) => tag.label)).toEqual(['日程', '会议']);
    expect(localizedAssetTags(catalog, 'ja')).toEqual([]);
    const descriptor = supply.components.find((c) => c.kind === 'agent-skill')?.descriptor;
    if (!descriptor || !('display' in descriptor)) throw Error('Expected skill catalog entry');
    const display = descriptor.display;
    expect(localizedAssetTags(display, 'en').map((tag) => tag.label)).toEqual([
      'Preparation',
      'Brief'
    ]);
    expect(documentAssetLocalization(display).i18n?.translations.en?.name).toBe('会前简报');
    expect(standardPluginCatalogEntry(supply, [])).toMatchObject({
      references: [root.metadata.references[0], { url: 'https://example.org/guide' }],
      localizedTags: { en: ['Calendar'], 'zh-CN': ['日程', '会议'], ja: [] },
      components: [
        {
          id: 'skill:agenda-brief',
          references: [{ url: 'https://example.org/brief' }],
          displayName: { en: '会前简报' },
          localizedTags: { en: ['Preparation', 'Brief'] }
        },
        {
          id: 'mcp:feishu-calendar',
          displayName: { en: 'Calendar service', 'zh-CN': '日历服务' },
          localizedTags: { en: ['Lookup'], 'zh-CN': ['查询'] }
        }
      ]
    });
  });

  it('applies per-field language fallback consistently in the preview and the native catalog', () => {
    const [yaml, ...files] = nativeFiles();
    const doc = parse(yaml!.content.toString());
    doc.metadata.i18n = {
      en: { title: 'JSON tools', description: 'Format JSON and list keys.' },
      'en-US': { title: 'JSON toolkit' }
    };
    doc.metadata.tags = { en: ['JSON'], 'en-US': [] };
    const pack = [file('keeco.yaml', stringify(doc)), ...files];
    const { parts, root } = assembleManifestPackage(pack);
    const display = parts.get(root)!.display;
    expect(localizedAsset(display, 'en-US')).toMatchObject({
      name: 'JSON toolkit',
      description: 'Format JSON and list keys.'
    });
    expect(localizedAssetTags(display, 'en-US')).toEqual([]);
    const { supply } = importManifestPackage(pack);
    expect(releasePluginDeclaration(supply)).toMatchObject({
      translations: {
        'en-US': { displayName: 'JSON toolkit', summary: 'Format JSON and list keys.' }
      }
    });
  });

  it('keeps a native patch package byte-identical while reading its skill tags', () => {
    const root = {
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Plugin',
      metadata: {
        name: 'agenda',
        icon: 'https://cdn.example/agenda.png',
        references: ['https://example.org/agenda']
      },
      spec: { contains: { skills: ['agenda-brief'] } }
    };
    const skill = {
      apiVersion: root.apiVersion,
      kind: 'Skill',
      metadata: { name: 'agenda-brief', tags: { briefing: { en: 'Preparation' } } },
      spec: { path: 'skills/agenda-brief/SKILL.md' }
    };
    const files = [
      file('keeco.yaml', stringify(root) + '---\n' + stringify(skill)),
      read(feishuDir, skill.spec.path),
      file('package.json', {
        name: 'agenda',
        version: '1.0.0',
        keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } } }
      }),
      file('cordis.patch.yml', [
        {
          keeco: {
            specVersion: '1.1',
            displayName: 'agenda',
            summary: 'agenda',
            purpose: 'other',
            skills: ['agenda-brief'],
            capabilities: []
          }
        }
      ])
    ];
    const { supply } = importManifestPackage(files);
    const native = toBundlePackageSupply(files);
    expect(supply.digest).toBe(native.digest);
    expect(supply.originalManifest).toEqual(native.originalManifest);
    expect(standardPluginCatalogEntry(supply, []).icon).toBe(root.metadata.icon);
    expect(standardPluginCatalogEntry(supply, []).references).toEqual([
      { url: root.metadata.references[0] }
    ]);
    expect(supply.components.find((c) => c.kind === 'agent-skill')?.descriptor).toMatchObject({
      display: { i18n: { translations: { en: { 'tags.0': 'Preparation' } } } }
    });
  });

  it('installs independent locale lists and keeps the native bilingual representation when possible', () => {
    const [yaml, ...files] = nativeFiles();
    const doc = parse(yaml!.content.toString());
    const build = (tags: Record<string, string[]>) => {
      doc.metadata.tags = tags;
      return importManifestPackage([file('keeco.yaml', stringify(doc)), ...files]).supply;
    };
    const bilingual = { en: ['Format', 'JSON'], 'zh-CN': ['格式化', '数据'] };
    expect(releasePluginDeclaration(build(bilingual))).toMatchObject({
      tags: [
        { en: 'Format', 'zh-CN': '格式化' },
        { en: 'JSON', 'zh-CN': '数据' }
      ]
    });
    for (const tags of [{ en: ['JSON'] }, { ...bilingual, en: ['JSON'], fr: ['Données'] }]) {
      const supply = build(tags);
      expect(pluginDeclarationDisplay(supply)?.localizedTags).toEqual(tags);
      expect(releasePluginDeclaration(supply)).not.toHaveProperty('tags');
    }
  });

  it('applies the native Cordis insert and override rows in source order', () => {
    const group = { id: 'calendar', name: 'group', group: true, config: [] };
    const base = { apiVersion: 'keeco.dev/v1alpha1', kind: 'Plugin', metadata: { name: 'agenda' } };
    const assemble = (patches: unknown) =>
      assembleManifestPackage([file('keeco.yaml', stringify({ ...base, spec: { patches } }))], {
        baseEntries: [group]
      });
    const entries = [
      { id: 'z', name: 'notes', config: { fields: ['title', 'when'] } },
      { id: 'a', name: 'group', group: true, config: [{ id: 'child', name: 'calendar' }] }
    ];
    const insert = { id: 'calendar', insert: entries };
    const override = { id: 'child', disabled: true };
    expect(assemble(insert).patches).toEqual([insert]);
    const result = assemble([insert, override]);
    expect(result.patches).toEqual([insert, override]);
    expect(result.entries[0]?.config).toEqual([
      entries[0],
      {
        ...entries[1],
        config: [{ id: 'child', name: 'calendar', disabled: true }]
      }
    ]);
    expect(() => assemble([override, insert])).toThrow('child');
    expect(() => assemble({ insert: [entries[0], entries[0]] })).toThrow('duplicate');
    const keyed = {
      load: { insert: { z: { order: 10, name: 'notes' }, a: { order: 20, name: 'calendar' } } }
    };
    expect(assemble(keyed).patches).toEqual([
      {
        insert: [
          { id: 'z', name: 'notes' },
          { id: 'a', name: 'calendar' }
        ]
      }
    ]);
  });

  it('binds independent Skill and Mcp references to the selected real LinkeeMem revision', () => {
    // keeco.yaml derives the plugin.json of the shipped distribution.
    const files = linkeeMemOffer.agentPlugin.files.map(({ path, content }) => ({
      path,
      content
    }));
    const parsed = parseAgentPluginPackage({ market: 'agent-plugins', files });
    if (!parsed.ok) throw Error(parsed.error);
    const legacy = toStandardPackageSupply(parsed.pkg);
    const { supply } = importManifestPackage(parsed.pkg.files, parsed.pkg.directories);
    expect(supply.digest).toBe(linkeeMemOffer.agentPlugin.digest);
    expect(supply.originalVersion).toBe(legacy.originalVersion);
    expect(supply.components.map((c) => c.id)).toEqual(legacy.components.map((c) => c.id));
    const provider = {
      packageKey: supply.packageKey,
      version: supply.originalVersion!,
      revisionDigest: supply.digest,
      installationId: newEntityId(),
      members: supply.components.map((c) => (c.kind === 'agent-skill' ? 'Skill/' : 'Mcp/') + c.name)
    };
    const assembly = assembleManifestPackage(feishuFiles());
    const bind = (selected: typeof provider) =>
      bindManifestDependencies(assembly, new Map([['linkeemem', selected]]));
    const uses = bind(provider).get('Agent/calendar-assistant')!;
    for (const [group, kind] of [
      ['skills', 'Skill'],
      ['mcps', 'Mcp']
    ])
      expect(uses.get(group + '/linkeemem')).toMatchObject({
        target: kind + '/linkeemem',
        installationId: provider.installationId,
        version: '0.1.0',
        revisionDigest: supply.digest
      });
    expect(uses.get('skills/agenda-brief')).toEqual({ target: 'Skill/agenda-brief' });
    expect(() => bind({ ...provider, version: '1.0.0' })).toThrow('dependencies.linkeemem');
    expect(() => bind({ ...provider, members: ['Skill/linkeemem'] })).toThrow('Mcp/linkeemem');
    expect(() => bind({ ...provider, revisionDigest: 'latest' })).toThrow('dependencies.linkeemem');
  });

  it('reports the actual invalid asset and rejects competing native patch sources', () => {
    const feishu = feishuFiles();
    expect(() => assembleManifestPackage(feishu.filter((f) => f.path !== 'mcp.json'))).toThrow(
      /Mcp\/feishu-calendar.*mcp.json/
    );
    expect(() =>
      assembleManifestPackage([
        ...feishu.filter((f) => !f.path.startsWith('agents/')),
        file('agents/calendar-assistant.json', {})
      ])
    ).toThrow('Agent/calendar-assistant');
    const native = nativeFiles();
    expect(() => assembleManifestPackage([...native, file('./keeco.yaml', '')])).toThrow(
      'Invalid package path'
    );
    const npm = JSON.parse(native[1]!.content.toString());
    expect(() =>
      assembleManifestPackage([
        native[0]!,
        file('package.json', { ...npm, dsh: { bundle: { patch: 'cordis.patch.yaml' } } })
      ])
    ).toThrow('one Cordis patch source');
  });

  it('resolves a package-local Schema pointer and reports references lost by extracting a fragment', () => {
    const files = nativeFiles();
    const resource = parse(files[0]!.content.toString());
    resource.spec.operations['json.format'].input = { $ref: 'schemas.json#/$defs/text' };
    const yaml = stringify(resource);
    const pack = (schema: object) => [
      file('keeco.yaml', yaml),
      ...files.slice(1),
      file('schemas.json', { $defs: { text: schema, other: { type: 'number' } } })
    ];
    const { supply } = importManifestPackage(pack({ type: 'string' }));
    expect(releasePluginDeclaration(supply)?.capabilities[0]?.input).toEqual({ type: 'string' });
    expect(() => assembleManifestPackage(pack({ $ref: '#/$defs/other' }))).toThrow(
      'cannot be resolved'
    );
  });

  it('carries developer and source from a plugin or skill manifest', () => {
    const assembly = assembleManifestPackage([
      file(
        'keeco.yaml',
        `apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: sample
  developer: Ada
  source: 工作室
  i18n:
    en:
      source: Studio
spec:
  contains:
    skills:
      - brief
---
apiVersion: keeco.dev/v1alpha1
kind: Skill
metadata:
  name: brief
  developer: Ada
  source: 工作室
spec:
  path: skills/brief/SKILL.md
`
      ),
      file('skills/brief/SKILL.md', '---\nname: brief\ndescription: Brief\n---\nWrite it.\n')
    ]);
    const pluginPart = assembly.parts.get('Plugin/sample');
    const skillPart = assembly.parts.get('Skill/brief');
    if (pluginPart?.asset.kind !== 'Plugin') throw Error('missing plugin');
    expect(pluginPart.asset.contract).toMatchObject({ developer: 'Ada', source: '工作室' });
    expect(skillPart?.resource.metadata).toMatchObject({ developer: 'Ada', source: '工作室' });
    expect(localizedAssetField(pluginPart.display, 'source', 'en')).toBe('Studio');
  });

  it('applies external DSH rows to the supplied base in order, leaving the original base intact', () => {
    const manifest =
      'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: {name: addon}\nspec: {}\n';
    const files = [
      file('keeco.yaml', manifest),
      file('package.json', {
        name: 'addon',
        version: '1.0.0',
        dsh: { bundle: { patch: 'cordis.patch.yml' } }
      }),
      file(
        'cordis.patch.yml',
        '- id: base\n  insert: [{id: helper, name: addon}]\n- id: helper\n  config: {answer: 42}\n'
      )
    ];
    const base = [{ id: 'base', name: 'group', group: true, config: [] }];
    expect(assembleManifestPackage(files, { baseEntries: base }).entries[0]?.config).toEqual([
      { id: 'helper', name: 'addon', config: { answer: 42 } }
    ]);
    expect(base[0]?.config).toEqual([]);
    expect(() => assembleManifestPackage(files)).toThrow('base not found');
  });

  it('materializes the existing data-tools module, verifies its registered contracts and dispatches a tool', async () => {
    const files = nativeFiles();
    const { entries } = assembleManifestPackage(files);
    const { supply } = importManifestPackage(files);
    expect(supply.digest).toBe(importManifestPackage([...files].reverse()).supply.digest);
    expect(supply.packageKey).toBe('@keeco/data-tools');
    expect(supply.files.map((f) => f.path)).toContain('keeco.yaml');
    const declaration = releasePluginDeclaration(supply)!;
    const ctx = new Context();
    const composition = openComposition(ctx, entries, [{ entries, supply }]);
    try {
      await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
      await ctx.plugin(ToolRuntime);
      const plugin = (await import(pathToFileURL(resolve(dataDir, 'index.js')).href)).default;
      await composition.mount({ name: '@keeco/data-tools', plugin });
      composition.verifyCapabilities(
        entries.map((e) => e.id),
        declaration
      );
      ctx.provide('approval', {
        check: async () => ({ kind: 'allow' as const }),
        request: async () => {
          throw Error('Unexpected interactive approval');
        }
      });
      const result = await ctx.tools.execute({
        name: 'json.keys',
        arguments: { text: '{"b":2,"a":1}' },
        callId: newEntityId() as never,
        signal: new AbortController().signal
      });
      expect(result.content).toEqual([{ type: 'text', text: '["a","b"]' }]);
    } finally {
      await composition.dispose();
      await ctx.fiber.dispose();
    }
  });
});
