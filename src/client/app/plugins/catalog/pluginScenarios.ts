import { bundledCatalogDisplay } from '@keeco/shared/pluginUI/catalogDisplay';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { PluginDisplayDocument } from './display';

/** Authored examples for mounted first-party capabilities. They are drafts, not execution grants. */
export function pluginScenarios(
  product: Pick<PluginDisplayDocument['product'], 'sourceNamespace' | 'packageKey'>
): string[] {
  if (product.sourceNamespace !== 'bundled') return [];
  return (bundledCatalogDisplay(product.packageKey)?.examples ?? []).map((text) =>
    interfaceCopy(typeof text === 'string' ? text : text.prompt)
  );
}
