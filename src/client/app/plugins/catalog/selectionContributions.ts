import { discoverContributions, composeContributionHooks } from '@keeco/shared/pluginUI/discovery';
import type { CatalogSelectionProvider } from '@keeco/shared/pluginUI/catalogSelection';

const providers = discoverContributions<CatalogSelectionProvider>(
  'catalog.selection',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.selection.ts',
    { eager: true, import: 'default' }
  )
);

export const useCatalogSelectionOptions = composeContributionHooks(
  providers.flatMap(({ useOptions }) => (useOptions ? [useOptions] : []))
);

export const catalogSelectionEditor: Required<CatalogSelectionProvider>['editor'] = (...args) => {
  for (const provider of providers) {
    const editor = provider.editor?.(...args);
    if (editor != null) return editor;
  }
  return null;
};
