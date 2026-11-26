import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  assetI18nSchema,
  assetLocalization,
  assetSearchText,
  localizedAsset,
  localizedAssetField,
  mergeAssetLocalization,
  migrateToolDisplay,
  normalizeAssetI18n
} from '../packages/contracts/src/asset-localization.js';

const asset = {
  name: 'file-tools',
  description: 'Standard description',
  i18n: {
    defaultLocale: 'zh-CN',
    translations: {
      'zh-CN': { name: '文件工具', description: '中文说明' },
      en: { name: 'File tools' },
      'en-GB': { name: 'British file tools', description: '   ' },
      ja: { name: '' }
    }
  }
};
describe('unified asset i18n', () => {
  it('falls back per field: client locale, configured locale, scalar source', () => {
    expect(localizedAsset(asset, 'en-US')).toMatchObject({
      name: 'File tools',
      description: '中文说明'
    });
    expect(localizedAsset(asset, 'en-GB')).toMatchObject({
      name: 'British file tools',
      description: '中文说明'
    });
    expect(localizedAsset(asset, 'ja')).toMatchObject({
      name: '文件工具',
      description: '中文说明'
    });
    expect(
      localizedAsset({ ...asset, i18n: { ...asset.i18n, defaultLocale: 'de' } }, 'ja')
    ).toMatchObject({ name: 'file-tools', description: 'Standard description' });
    expect(localizedAsset({ name: 'standard-only', description: 'source' }, 'fr')).toMatchObject({
      name: 'standard-only',
      description: 'source'
    });
  });
  it('does not arbitrarily select an unrelated available language', () => {
    expect(
      localizedAsset(
        { ...asset, i18n: { defaultLocale: 'fr', translations: { ja: { name: '日本語' } } } },
        'de'
      ).name
    ).toBe('file-tools');
  });
  it('preserves base fields and other translations while editing or clearing one translation', () => {
    const merged = mergeAssetLocalization(asset, {
      i18n: { defaultLocale: 'zh-CN', translations: { en: { name: '' } } }
    });
    expect(merged.name).toBe('file-tools');
    expect(merged.i18n?.translations['zh-CN']?.name).toBe('文件工具');
    expect(localizedAsset(merged, 'en').name).toBe('文件工具');
    expect(asset.i18n.translations.en.name).toBe('File tools');
    expect(mergeAssetLocalization(asset, { description: 'New source' }).i18n).toEqual(asset.i18n);
  });
  it('normalizes actual old records once without rewriting identity', () => {
    const converted = assetLocalization({
      name: { zh: '文件工具', en: 'File tools' },
      description: 'Base'
    });
    expect(converted.name).toBe('文件工具');
    expect(converted.i18n?.translations.en?.name).toBe('File tools');
    expect(assetLocalization(converted)).toEqual(converted);
  });
  it('searches translations and source while keeping protocol names unchanged', () => {
    expect(assetSearchText(asset)).toContain('file-tools');
    expect(assetSearchText(asset)).toContain('文件工具');
    expect(localizedAsset(asset, 'en').name).toBe('File tools');
    expect(asset.name).toBe('file-tools');
  });
  it('applies the same fallback to tool presentation', () => {
    const tool = migrateToolDisplay({
      provider: { zh: '文件', en: 'Files' },
      operation: { zh: '读取', en: 'Read' }
    });
    expect(typeof tool.provider).toBe('string');
    expect(localizedAssetField(tool, 'provider', 'en-US')).toBe('Files');
    expect(localizedAssetField(tool, 'operation', 'fr')).toBe('读取');
  });
  it('exports a tool-compatible JSON Schema', () => {
    expect(z.toJSONSchema(assetI18nSchema).type).toBe('object');
  });
  it('validates a serializable translation dictionary and canonicalizes language tags', () => {
    expect(
      normalizeAssetI18n({
        defaultLocale: 'zh-cn',
        translations: { 'en-us': { name: 'Files' } }
      })
    ).toEqual({ defaultLocale: 'zh-CN', translations: { 'en-US': { name: 'Files' } } });
    expect(() =>
      assetI18nSchema.parse({ defaultLocale: 'en', translations: { en: { name: 1 } } })
    ).toThrow();
  });
  it('retains fields across canonical aliases of the same locale', () => {
    expect(
      normalizeAssetI18n({
        defaultLocale: 'en_US',
        translations: {
          en_US: { name: 'Files', summary: 'Earlier summary' },
          'en-us': { description: 'Documents', summary: 'Edited summary' }
        }
      })
    ).toEqual({
      defaultLocale: 'en-US',
      translations: {
        'en-US': { name: 'Files', description: 'Documents', summary: 'Edited summary' }
      }
    });
  });
});

it('keeps standard plugin fields intact through installed component display', async () => {
  const { ASSET_I18N_NAMESPACE } = await import('../packages/contracts/src/asset-localization.js');
  const { standardPluginDisplay } = await import('../apps/api/src/standard-plugin-display.js');
  const manifest = {
    name: asset.name,
    description: asset.description,
    extensions: { [ASSET_I18N_NAMESPACE]: { i18n: asset.i18n } }
  };
  const revision = {
    owner: { kind: 'enterprise' as const, id: 'owner' },
    packageId: 'package',
    tenantId: 'owner',
    packageKey: asset.name,
    digest: `sha256:${'a'.repeat(64)}`,
    sequence: 1,
    originalVersion: '1.0.0',
    originalManifest: manifest,
    directories: [],
    components: [],
    assets: [],
    createdAt: '2026-10-24T00:00:00Z'
  };
  const release = standardPluginDisplay(revision);
  const withIcon = (path: string) =>
    standardPluginDisplay({
      ...revision,
      originalManifest: { ...manifest, icon: path },
      assets: [
        { path: 'logo.png', artifactId: 'packaged-logo', digest: revision.digest, sizeBytes: 100 }
      ]
    });
  expect(withIcon('./logo.png').display.product).toMatchObject({
    icon: '/api/v1/standard-plugins/packages/package/icons/packaged-logo'
  });
  expect(withIcon('https://example.org/track.png').display.product).not.toHaveProperty('icon');
  expect(withIcon('./logo.png').releaseDigest).toBe(release.releaseDigest);
  const product = release.display.product as typeof asset;
  expect(product.name).toBe('file-tools');
  expect(localizedAssetField(product, 'summary', 'en')).toBe('中文说明');

  expect(manifest.name).toBe('file-tools');
});

it('does not let unrelated extension contents or long valid standard descriptions invalidate a package', async () => {
  const { parseStandardManifest } =
    await import('../packages/imports/src/local-preview/standard/manifest.js');
  const { PLUGIN_SCHEMA } = await import('@keeco/imports');
  const parsed = parseStandardManifest(
    Buffer.from(
      JSON.stringify({
        $schema: PLUGIN_SCHEMA,
        name: 'valid-plugin',
        description: 'x'.repeat(9000),
        extensions: { 'org.example.opaque': { name: { unexpected: true }, i18n: 42 } },
        metadata: { nameZh: 42 }
      })
    )
  );
  expect(parsed.manifest.name).toBe('valid-plugin');
  expect(parsed.manifest.description).toHaveLength(9000);
});

it('carries one plugin dictionary to its skill without changing skill identity', async () => {
  const { ASSET_I18N_NAMESPACE, documentAssetLocalization } =
    await import('../packages/contracts/src/asset-localization.js');
  const { parseAgentPluginPackage, toStandardPackageSupply, PLUGIN_SCHEMA } =
    await import('@keeco/imports');
  const parsed = parseAgentPluginPackage({
    market: 'agent-plugins',
    files: [
      {
        path: 'plugin.json',
        content: Buffer.from(
          JSON.stringify({
            $schema: PLUGIN_SCHEMA,
            name: 'file-plugin',
            extensions: {
              [ASSET_I18N_NAMESPACE]: {
                i18n: {
                  defaultLocale: 'zh-CN',
                  translations: {
                    'zh-CN': {
                      'skills.read-files.name': '读取文件',
                      'skills.read-files.description': '中文说明'
                    },
                    en: { 'skills.read-files.name': 'Read files' }
                  }
                }
              }
            }
          })
        )
      },
      {
        path: 'skills/read-files/SKILL.md',
        content: Buffer.from(
          '---\nname: read-files\ndescription: Standard description\nmetadata:\n  unrelated: value\n---\nRead authorized files.'
        )
      }
    ]
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const component = toStandardPackageSupply(parsed.pkg).components.find(
    (item) => item.kind === 'agent-skill'
  )!;
  expect(component.name).toBe('read-files');
  expect(localizedAsset(component.descriptor.display as typeof asset, 'en')).toMatchObject({
    name: 'Read files',
    description: '中文说明'
  });
  expect(
    documentAssetLocalization({
      name: 'plain',
      description: 'standard',
      metadata: { nameZh: 'unrelated' }
    })
  ).toEqual({ name: 'plain', description: 'standard' });
});

it('keeps creator writes scalar and carries translations separately', async () => {
  const { agentCreatorInput } =
    await import('../packages/plugins/src/modules/authoring/agent-creator/src/input.js');
  const input = {
    name: 'report-agent',
    description: 'Analyze reports',
    instruction: 'Analyze the authorized report.',
    examples: [{ input: 'Report', expectation: 'Summary' }],
    i18n: asset.i18n
  };
  expect(agentCreatorInput.parse(input)).toMatchObject(input);
  expect(agentCreatorInput.safeParse({ ...input, name: { en: 'Report agent' } }).success).toBe(
    false
  );
  expect(z.toJSONSchema(agentCreatorInput).type).toBe('object');
});
