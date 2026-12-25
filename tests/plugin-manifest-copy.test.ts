import { globSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASSET_I18N_NAMESPACE,
  documentAssetLocalization,
  localizedAssetField,
  releasePluginDocumentDeclarations,
  type PluginDocumentationFile,
  type SessionCommandDefinition
} from '@keeco/contracts';
import { importManifestPackage } from '@keeco/imports';
import { readHostBundle } from '@keeco/plugins/composition';
import { sessionCommandDefinitions } from '@keeco/plugins/session-commands';
import { moduleCatalog } from '@keeco/plugins/composition/catalog-metadata';
import { linkeeMemOffer } from '@keeco/plugins/memory/host/offer';
import { shippedSessionCommand } from '../apps/api/src/session-command-plugins.js';
import {
  bundledPluginMetadata,
  bundledProductKey
} from '../apps/api/src/bundled-plugin-metadata.js';
import {
  bundledPluginEnglish,
  bundledPluginTag
} from '../apps/api/src/bundled-plugin-translations.js';
import { standardPluginCatalogEntry } from '../apps/api/src/standard-plugin-catalog-entry.js';

const example = 'examples/cordis/data-tools';

describe('catalog copy declared in keeco.yaml', () => {
  it('keeps no separate catalog metadata file beside the manifests', () => {
    expect(globSync('packages/plugins/src/**/catalog-metadata.json')).toEqual([]);
  });

  it('reads modules the platform mounts without a Bundle from their own manifests', () => {
    for (const key of [
      'browser',
      'coding',
      'knowledge',
      'speech',
      'websearch',
      'credentials',
      'automation',
      'connections-auth-oauth-pkce',
      'a2a'
    ]) {
      const copy = bundledPluginMetadata.get(key);
      expect(copy?.name, key).toMatch(/\S/);
      expect(copy?.summary, key).toMatch(/\S/);
      expect(copy?.tags.length, key).toBeGreaterThan(0);
      expect(
        bundledPluginEnglish[key]?.every((text) => /\S/.test(text)),
        key
      ).toBe(true);
    }
  });

  it('prefers the English tag a manifest declares over the shared vocabulary', () => {
    expect(bundledPluginTag('permission-control', 0, '权限')).toBe('Permissions');
    expect(bundledPluginTag('desktop-reminders', 1, '待办')).toBe('To-dos');
    // An entry without a manifest still falls back to the shared vocabulary.
    expect(bundledPluginTag('an-entry-without-a-manifest', 0, '执行')).toBe('Execution');
    expect(bundledPluginTag('an-entry-without-a-manifest', 0, '自定义')).toBe('自定义');
  });

  it('declares the services of the host and of the execution core in the platform manifest', async () => {
    for (const key of [
      'sandbox',
      'budget',
      'identity',
      'personal-local-storage',
      'app-store-external-containers'
    ]) {
      expect(bundledPluginMetadata.get(key)?.name, key).toMatch(/\S/);
      expect(bundledPluginEnglish[key]?.[0], key).toMatch(/^[A-Za-z]/);
    }
    expect(bundledPluginTag('sandbox', 0, '执行')).toBe('Execution');
    expect(moduleCatalog.get('harness.core.system-prompt')?.english?.[0]).toBe(
      'Context and instructions'
    );
    expect(moduleCatalog.get('text-tools')?.name).toBe('文本规范化');
    // The KeeCoMem entry presents LinkeeMem's own manifest, not a second copy of it.
    expect(bundledPluginMetadata.get('memory')?.name).toBe('灵玑众忆');
    // No copy of a shipped entry stays behind in a hand-written table of the API.
    for (const [file, table] of [
      ['apps/api/src/bundled-plugin-metadata.ts', 'const infrastructure'],
      ['apps/api/src/bundled-plugin-translations.ts', "'plugin-resources': ["],
      ['apps/api/src/cordis-plugin-catalog.ts', 'const coreNames']
    ] as const)
      expect(await readFile(file, 'utf8'), file).not.toContain(table);
  });

  it('resolves the catalog key of the native agent tools entry', () => {
    expect(bundledProductKey('keeco-native-agent-tools')).toBe('native-tools');
    expect(bundledPluginMetadata.get('native-tools')?.name).toBe('原生工具');
  });

  it('publishes the DataMind tools as grouped actions with display copy in both languages', async () => {
    const bundle = await readHostBundle('data');
    const entry = standardPluginCatalogEntry(bundle.supply, [bundle]);
    expect(entry.publicActions).toHaveLength(42);
    for (const action of entry.publicActions ?? []) {
      expect(action.translations?.['zh-CN']?.title, action.id).toMatch(/\S/);
      expect(action.translations?.en?.title, action.id).toMatch(/[A-Za-z]/);
    }
    const groups = entry.capabilityGroups ?? [];
    expect(groups.map((group) => group.id)).toEqual([
      'ingest',
      'read',
      'table',
      'versions',
      'collections'
    ]);
    expect(groups.flatMap((group) => group.capabilities).sort()).toEqual(
      (entry.publicActions ?? []).map((action) => action.id).sort()
    );
  });

  it('presents only the guides a shipped manifest declares, from the shipped release', async () => {
    const bundle = await readHostBundle('data');
    const paths = (files: PluginDocumentationFile[] | undefined) =>
      files?.map((file) => `${file.language}:${file.path}`);
    expect(paths(standardPluginCatalogEntry(bundle.supply, [bundle]).documentationFiles)).toEqual([
      'zh:docs/overview.md',
      'en:en/docs/overview.md'
    ]);
    const calendar = await readHostBundle('calendar');
    expect(
      standardPluginCatalogEntry(calendar.supply, [calendar]).documentationFiles
    ).toBeUndefined();
    expect(
      standardPluginCatalogEntry({ ...bundle.supply, digest: 'sha256:' + 'a'.repeat(64) }, [bundle])
        .documentationFiles
    ).toBeUndefined();
  });
});

describe('session commands', () => {
  const definition = (id: string) => sessionCommandDefinitions.find((item) => item.id === id)!;
  /** A revision sealed with the given presentation of the command definition. */
  const stored = (
    id: string,
    presentation: Partial<SessionCommandDefinition>,
    action?: SessionCommandDefinition['action']
  ) => ({
    packageKey: `keeco-command-${id}`,
    digest: 'sha256:' + 'a'.repeat(64),
    originalManifest: {
      name: `keeco-command-${id}`,
      description: 'sealed with an earlier release'
    },
    components: [
      {
        id: presentation.plugin ?? definition(id).plugin,
        kind: 'session-command' as const,
        name: id,
        assetPaths: ['plugin.json'],
        descriptor: {
          definition: {
            ...definition(id),
            action: action ?? definition(id).action,
            ...presentation
          }
        }
      }
    ]
  });

  it('reads the catalog copy of a command from its keeco.yaml, not from its menu text', () => {
    const revision = stored('plan', {});
    const command = shippedSessionCommand(revision)!;
    expect(command.description).toMatch(/^让智能体先调查、再给方案/);
    expect(localizedAssetField(command, 'description', 'en')).toMatch(
      /^Have the agent investigate/
    );
    const entry = standardPluginCatalogEntry(revision, []);
    expect(localizedAssetField(entry, 'summary', 'zh-CN')).toBe(command.description);
    expect(localizedAssetField(entry, 'summary', 'en')).toMatch(/^Have the agent investigate/);
    expect(entry.localizedTags).toEqual({
      'zh-CN': ['任务模式', '方案'],
      en: ['Task modes', 'Planning']
    });
    // The one-line text of the input menu stays with the definition and its sealed digest.
    expect(definition('plan').description).toBe('调查并整理实施方案，等待你审阅');
  });

  it('keeps recognizing a stored command sealed with another presentation, not another behavior', () => {
    // The release that was installed before the text and the module name of /goal changed.
    expect(
      shippedSessionCommand(
        stored('goal', {
          description: '设置预算，持续实施并验证结果',
          plugin: '@keeco/plugins/builtin/command-goal'
        })
      )
    ).toBeDefined();
    expect(
      shippedSessionCommand(stored('goal', {}, { type: 'task-mode', mode: 'plan' }))
    ).toBeUndefined();
    expect(shippedSessionCommand({ ...stored('goal', {}), components: [] })).toBeUndefined();
  });
});

describe('LinkeeMem', () => {
  it('derives its distribution from keeco.yaml alone', () => {
    // The package authors no plugin.json; the Agent Plugins manifest is generated from keeco.yaml.
    expect(globSync('packages/plugins/src/modules/memory/plugin.json')).toEqual([]);
    const offer = linkeeMemOffer.agentPlugin;
    expect(offer.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(['keeco.yaml', 'plugin.json', 'mcp.json', 'skills/linkeemem/SKILL.md'])
    );
    const manifest = documentAssetLocalization(offer.originalManifest);
    expect(localizedAssetField(manifest, 'name', 'zh-CN')).toBe('灵玑众忆');
    expect(localizedAssetField(manifest, 'name', 'en')).toBe('LinkeeMem');
    expect(offer.originalManifest.description).toMatch(/^灵玑众忆为智能体提供跨会话的共享记忆。/);
    expect(localizedAssetField(manifest, 'description', 'en')).toMatch(/^LinkeeMem gives agents/);
    const entry = standardPluginCatalogEntry(offer, [], offer);
    expect(localizedAssetField(entry, 'summary', 'zh-CN')).toBe(offer.originalManifest.description);
    expect(localizedAssetField(entry, 'summary', 'en')).toMatch(/^LinkeeMem gives agents/);
  });
});

describe('guides a manifest presents by path', () => {
  const file = (path: string, content: string | Buffer) => ({
    path,
    content: Buffer.isBuffer(content) ? content : Buffer.from(content)
  });
  const read = async (path: string) => file(path, await readFile(join(example, path)));
  async function sources(documentation: string) {
    const manifest = (await readFile(join(example, 'keeco.yaml'), 'utf8')).replace(
      '\nspec:\n',
      `\n${documentation}\nspec:\n`
    );
    return [file('keeco.yaml', manifest), await read('package.json'), await read('index.js')];
  }
  const declared =
    '  documentation:\n    - path: docs/overview.md\n      title: 使用说明\n      i18n:\n        en:\n          title: Guide';

  it('refuses a declared document the package does not ship', async () => {
    const missing = await sources(declared);
    expect(() => importManifestPackage(missing)).toThrow(
      /metadata\.documentation: missing package file docs\/overview\.md/
    );
    const otherType = await sources('  documentation:\n    - path: docs/overview.txt');
    expect(() => importManifestPackage(otherType)).toThrow(/expected a Markdown or JSON document/);
  });

  it('reads the declared paths from the sealed files, with the English variant under en/', async () => {
    const { supply } = importManifestPackage([
      ...(await sources(declared)),
      file('docs/overview.md', '# 使用说明\n\n正文。\n'),
      file('en/docs/overview.md', '# Guide\n\nBody.\n')
    ]);
    expect(releasePluginDocumentDeclarations(supply).root).toMatchObject([
      { path: 'docs/overview.md', title: '使用说明' }
    ]);
    expect(
      (
        supply.originalManifest.extensions?.[ASSET_I18N_NAMESPACE] as {
          documentation?: { root: unknown[] };
        }
      )?.documentation?.root
    ).toHaveLength(1);
    expect(standardPluginCatalogEntry(supply, [], supply).documentationFiles).toMatchObject([
      {
        path: 'docs/overview.md',
        documentPath: 'docs/overview.md',
        language: 'zh',
        title: '使用说明',
        content: '# 使用说明\n\n正文。\n'
      },
      {
        path: 'en/docs/overview.md',
        documentPath: 'docs/overview.md',
        language: 'en',
        title: 'Guide',
        content: '# Guide\n\nBody.\n'
      }
    ]);
    expect(
      standardPluginCatalogEntry({ ...supply, digest: 'sha256:' + 'b'.repeat(64) }, [])
        .documentationFiles
    ).toBeUndefined();
  });
});
