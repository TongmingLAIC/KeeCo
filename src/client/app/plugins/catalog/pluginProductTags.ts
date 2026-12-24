import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import { bundledCatalogDisplay } from '@keeco/shared/pluginUI/catalogDisplay';
import type { ProductTagKind } from '@keeco/components/basic/ProductTags';
import type { PluginDisplayDocument } from './display';

type Product = Pick<PluginDisplayDocument['product'], 'sourceNamespace' | 'packageKey'>;
const providers = discoverContributions<(product: Product) => boolean>(
  'catalog.productTag',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.productTag.ts',
    { eager: true, import: 'default' }
  )
);

export function linkeeHostProduct(hostKey: string | undefined) {
  const name = bundledCatalogDisplay(hostKey)?.featuredName;
  return name ? { name } : undefined;
}

export function pluginProductTags(official: boolean, linkee: boolean): ProductTagKind[] {
  const tags: ProductTagKind[] = [];
  if (linkee) tags.push('linkee');
  if (official) tags.push('official');
  return tags;
}

export function hasLinkeeTag({ product }: { product: Product }) {
  return providers.some((matches) => matches(product));
}

export function displayProductTags({ product }: Pick<PluginDisplayDocument, 'product'>) {
  const linkee =
    hasLinkeeTag({ product }) ||
    (product.sourceNamespace === 'bundled' && !!linkeeHostProduct(product.packageKey));
  return pluginProductTags(product.distributionSource === 'bundled', linkee);
}
