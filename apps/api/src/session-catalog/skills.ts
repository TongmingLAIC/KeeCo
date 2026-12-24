import type { SessionSkillCatalog } from '@keeco/plugins/composition/libraries/catalog/skill-providers';
import { localizedAssetField } from '@keeco/contracts';
import type { SessionStandardProduct } from '../session-product-catalog.js';
import type { CatalogRow } from '../session-catalog.js';
import {
  sessionSkillItems,
  skillSearchItem,
  uninstalledSkillItems
} from '../session-skill-search.js';

export function skillItems(
  catalog: SessionSkillCatalog,
  unavailable: (source: string) => void,
  products?: readonly SessionStandardProduct[],
  id?: string,
  searching = false
) {
  for (const source of catalog.unavailable) unavailable('skills.' + source);
  if (id) {
    const items = catalog.data.flatMap((entry) => {
      const item = skillSearchItem(entry);
      if (item.id !== id) return [];
      const { source } = entry;
      const publisher =
        source.kind === 'published'
          ? source.publisher
          : 'publisher' in source
            ? localizedAssetField(source.publisher, 'name')
            : undefined;
      const version = entry.versions[0]?.label;
      item.detail = {
        distribution: source.kind,
        ...(publisher ? { publisher } : {}),
        ...(version ? { version } : {}),
        ...(entry.invocationName && item.status === 'ready'
          ? { invocationName: entry.invocationName }
          : {})
      };
      return [item];
    });
    items.push(...(catalog.unavailableItems ?? []).filter((item) => item.id === id));
    if (!items.length && products)
      items.push(...uninstalledSkillItems(products, catalog).filter((item) => item.id === id));
    return items;
  }
  const entries: CatalogRow[] = sessionSkillItems(catalog);
  if (searching) {
    for (const [index, entry] of catalog.data.entries()) {
      const item = entries[index]!;
      if (item.status === 'ready' && entry.invocationName)
        item.contracts = [{ operation: entry.invocationName }];
    }
  }
  if (products) entries.push(...uninstalledSkillItems(products, catalog));
  return entries;
}
