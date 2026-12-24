import { assetTagLists, tagListForLanguage, type AssetI18n } from '@keeco/contracts';
import {
  bundleEntryCatalog,
  moduleCatalog,
  type CatalogCopy
} from '@keeco/plugins/composition/catalog-metadata';
import { bundledContentDisplay } from '@keeco/plugins/composition/content-display';
import tags, { type CatalogTags } from '@keeco/plugins/composition/bindings/catalog.tags';
import { bundledProductKey } from './bundled-plugin-metadata.js';
const vocabulary: Record<string, string> = Object.create(null);
for (const terms of tags as readonly CatalogTags[]) {
  for (const [tag, translation] of Object.entries(terms)) {
    if (Object.hasOwn(vocabulary, tag) && vocabulary[tag] !== translation)
      throw new Error('Conflicting catalog tag translation: ' + tag);
    vocabulary[tag] = translation;
  }
}
export const bundledPluginTagEnglish = Object.freeze(vocabulary);
const tagLists = new Map<string, readonly string[]>([
  ...declared(moduleCatalog).map(([id, copy]) => [id, copy.englishTags!] as const),
  ...declared(bundleEntryCatalog, bundledProductKey).map(
    ([id, copy]) => [id, copy.englishTags!] as const
  ),
  ...[...bundledContentDisplay].flatMap(([key, display]) => {
    const lists = assetTagLists(display.i18n as AssetI18n | undefined);
    const labels = lists ? tagListForLanguage(lists, 'en') : [];
    return labels.length ? [[key, labels] as const] : [];
  })
]);
/** An entry's own English tag when its manifest declares one, else the shared vocabulary. */
export function bundledPluginTag(key: string, index: number, tag: string) {
  return tagLists.get(key)?.[index] ?? bundledPluginTagEnglish[tag] ?? tag;
}
function translated(copies: ReadonlyMap<string, CatalogCopy>, key = (id: string) => id) {
  return Object.fromEntries(
    [...copies].flatMap(([id, copy]) => (copy.english ? [[key(id), copy.english]] : []))
  );
}
function declared(copies: ReadonlyMap<string, CatalogCopy>, key = (id: string) => id) {
  return [...copies]
    .filter(([, copy]) => copy.englishTags?.length)
    .map(([id, copy]) => [key(id), copy] as const);
}
export const bundledPluginEnglish: Readonly<Record<string, readonly [string, string]>> = {
  ...translated(moduleCatalog),
  ...translated(bundleEntryCatalog, bundledProductKey),
  ...Object.fromEntries([...bundledContentDisplay].map(([key, display]) => [key, display.english]))
};
