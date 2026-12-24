import type { ComponentType, ReactElement } from 'react';
import { discoverContributions, uniqueEntries } from './discovery';

export type CatalogMarketRoute = (
  location: { pathname: string },
  params: URLSearchParams
) => ReactElement | null;
export interface CatalogManagementRoute {
  key: string;
  href: string;
}

export interface CatalogNativeFallback {
  path: string;
  section: string;
  View: ComponentType;
}

const fallbacks = discoverContributions<CatalogNativeFallback>(
  'catalog.nativeFallback',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.nativeFallback.ts',
    { eager: true, import: 'default' }
  )
);
const paths = uniqueEntries(
  'catalog.nativeFallback',
  fallbacks.map(({ path, View }) => [path, View])
);
const sections = uniqueEntries(
  'catalog.nativeFallback',
  fallbacks.map(({ section, View }) => [section, View])
);

export function catalogNativeFallback(path: string, section: string | null) {
  return paths.get(path) ?? (section ? sections.get(section) : undefined);
}
