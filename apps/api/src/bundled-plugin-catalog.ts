import type { AssetLocalization, PluginReference } from '@keeco/contracts';
import { assetLocalization } from '@keeco/contracts';
import type { LockedProfile } from '@keeco/plugins';
import { shippedBundleIcon, shippedBundleReferences } from '@keeco/plugins/composition';
import { bundledContentDisplay } from '@keeco/plugins/composition/content-display';
import { bundledPluginDocumentation } from './bundled-plugin-documentation.js';
import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { bundledPluginEnglish, bundledPluginTagEnglish } from './bundled-plugin-translations.js';

/** Process-owned Cordis capabilities visible in the market. These entries are
 * informational: installation and rollback remain owned by application
 * composition, so a tenant cannot unload identity, budgets or the run loop. */
export interface BundledPluginDocument {
  /** Runtime adapter metadata from the mounted plugin, not marketplace state. */
  sessionModule?: import('@keeco/plugins').SessionPluginDescription;
  schemaVersion: 'tlaic.plugin.display/v1' | 'keeco.plugin.display/v2' | 'keeco.plugin.display/v4';
  product: AssetLocalization & {
    sourceNamespace: 'bundled';
    packageKey: string;
    name: import('@keeco/contracts').AssetText;
    summary: import('@keeco/contracts').AssetText;
    documentation?: string;
    references?: PluginReference[];
    icon?: string;
    publisher: 'KeeCo';
    publisherOrigin: 'first-party';
    distributionSource: 'bundled';
    delivery: 'builtin-static';
    sceneTags: string[];
    contracts: string[];
  };
  release: null | {
    sourceNamespace: 'bundled';
    releaseId: string;
    releaseDigest: string;
    version: string;
    protocol: 'builtin';
    delivery: 'builtin-static';
    compatibility: Record<string, never>;
    permissionSummary: string[];
    publishedAt: string;
    catalogOnly: true;
  };
  context: {
    kind: 'enterprise';
    installation: 'installed' | 'not-installed';
    health: 'available' | 'unavailable';
  };
  actions: [];
}

const keyByEntryId: Readonly<Record<string, string>> = {
  'keeco-account-identity': 'identity',
  'keeco-agent-runs': 'agent-loop',
  'keeco-channel-wecom': 'wecom',
  'keeco-channel-wechat': 'wechat',
  'keeco-channel-dingtalk': 'dingtalk',
  'keeco-channel-telegram': 'telegram',
  'keeco-execution-binding': 'execution-binding',
  'keeco-gateway-governed-keys': 'governed-keys',
  'keeco-native-agent-tools': 'native-tools',
  'keeco-protocol-a2a': 'a2a',
  KeeCoMem: 'memory'
};

export function bundledProductKey(entryId: string) {
  return keyByEntryId[entryId] ?? entryId.replace(/^keeco-/, '');
}

/** Every row comes from the running Loader profile; metadata cannot invent installation state. */
export function bundledPluginCatalog(
  rows: readonly {
    id: string;
    name: string;
    active: boolean;
    session?: import('@keeco/plugins').SessionPluginDescription | undefined;
  }[],
  unavailableKeys: ReadonlySet<string> = new Set(),
  published: { profile: LockedProfile; createdAt: string; ready: boolean } | null = null
): BundledPluginDocument[] {
  const seen = new Set<string>();
  const apiEntries = new Set(published?.profile.deployment?.apiEntryIds ?? []);
  const pins = new Map(published?.profile.artifacts.map((pin) => [pin.name, pin]) ?? []);
  return rows.map((row) => {
    const key = bundledProductKey(row.id);
    if (seen.has(key)) throw new Error(`Duplicate market projection for ${key}`);
    seen.add(key);
    const display = bundledPluginMetadata.get(key) ?? {
      name: '未命名插件',
      summary: '',
      tags: []
    };
    const content = row.name === '@keeco/' + key ? bundledContentDisplay.get(key) : undefined;
    const icon = shippedBundleIcon(row.name) ?? content?.icon;
    const references = shippedBundleReferences(row.name) ?? content?.references;
    const pin = row.active && apiEntries.has(row.id) ? pins.get(row.name) : undefined;
    const readme = bundledPluginDocumentation(key)[0];
    return {
      ...(row.session ? { sessionModule: row.session } : {}),
      schemaVersion: 'keeco.plugin.display/v4',
      product: {
        sourceNamespace: 'bundled',
        packageKey: key,
        ...assetLocalization({
          name: display.name,
          summary: display.summary,
          i18n: bundledContentDisplay.get(key)?.i18n ?? {
            defaultLocale: 'zh-CN',
            translations: {
              'zh-CN': {
                name: display.name,
                summary: display.summary,
                ...Object.fromEntries(display.tags.map((tag, index) => [`sceneTags.${index}`, tag]))
              },
              ...(bundledPluginEnglish[key]
                ? {
                    en: {
                      name: bundledPluginEnglish[key][0],
                      summary: bundledPluginEnglish[key][1],
                      ...Object.fromEntries(
                        display.tags.map((tag, index) => [
                          `sceneTags.${index}`,
                          bundledPluginTagEnglish[tag] ?? tag
                        ])
                      )
                    }
                  }
                : { en: { name: 'Unnamed plugin', summary: '' } })
            }
          }
        }),
        ...(icon ? { icon } : {}),
        ...(references ? { references } : {}),
        ...(readme ? { documentation: readme.content } : {}),
        publisher: 'KeeCo',
        publisherOrigin: 'first-party',
        distributionSource: 'bundled',
        delivery: 'builtin-static',
        sceneTags: display.tags,
        contracts: ['cordis.service']
      },
      release:
        pin && published
          ? {
              sourceNamespace: 'bundled',
              releaseId: published.profile.publicationId,
              releaseDigest: pin.digest,
              version: pin.version,
              protocol: 'builtin',
              delivery: 'builtin-static',
              compatibility: {},
              permissionSummary: [],
              publishedAt: published.createdAt,
              catalogOnly: true
            }
          : null,
      context: {
        kind: 'enterprise',
        installation: row.active ? 'installed' : 'not-installed',
        health:
          row.active && !unavailableKeys.has(key) && (published?.ready ?? true)
            ? 'available'
            : 'unavailable'
      },
      actions: []
    };
  });
}
