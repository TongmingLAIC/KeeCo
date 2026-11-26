import { bundledCatalogDisplay } from '@keeco/plugins/catalog/client';
import { dataProductIdentity } from '@keeco/plugins/data/client/productIdentity';
import type { ProductTagKind } from '@keeco/components/basic/ProductTags';
import type { PluginDisplayDocument } from './display';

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

export function isLinkeeDataPlugin({
  product
}: {
  product: Pick<PluginDisplayDocument['product'], 'sourceNamespace' | 'packageKey'>;
}) {
  return dataProductIdentity(product);
}

export function displayProductTags({ product }: Pick<PluginDisplayDocument, 'product'>) {
  const linkee =
    isLinkeeDataPlugin({ product }) ||
    (product.sourceNamespace === 'bundled' && !!linkeeHostProduct(product.packageKey));
  return pluginProductTags(product.distributionSource === 'bundled', linkee);
}
