import {
  bundleEntryCatalog,
  bundleEntryPackages,
  moduleCatalog,
  type CatalogCopy
} from '@keeco/plugins/composition/catalog-metadata';
import { bundledContentDisplay } from '@keeco/plugins/composition/content-display';

// A few entry ids predate their catalog key. Every other key is the entry id without its keeco- prefix.
const keyByEntryId: Readonly<Record<string, string>> = {
  'keeco-account-identity': 'identity',
  'keeco-creation': 'keeco-creation',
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

/** The package a bundled product comes from. Its other components carry this key. */
export const bundledProductPackages: ReadonlyMap<string, string> = new Map(
  [...bundleEntryPackages].map(([entryId, packageKey]) => [bundledProductKey(entryId), packageKey])
);

const publicCopy = ({ name, summary, tags, at }: CatalogCopy) => ({ name, summary, tags, at });
/** Catalog copy comes only from keeco.yaml. Shipped Bundles are indexed by entry id
 * and read from their sealed manifest; every other entry is indexed by the catalog key
 * its document is named after. */
export const bundledPluginMetadata = new Map([
  ...[...moduleCatalog].map(([key, copy]) => [key, publicCopy(copy)] as const),
  ...[...bundleEntryCatalog].map(
    ([entryId, copy]) => [bundledProductKey(entryId), publicCopy(copy)] as const
  ),
  ...bundledContentDisplay
]);
