import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { SessionPluginSelection } from '@keeco/contracts';

import type { CatalogCommand } from '@keeco/shared/pluginUI/catalogDetail';

const providers = discoverContributions<Record<string, CatalogCommand>>(
  'catalog.command',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.command.ts',
    { eager: true, import: 'default' }
  )
);

const commands = uniqueEntries(
  'catalog.command',
  providers.flatMap((provider) => Object.entries(provider))
);

// An imported package can share a name with a bundled command.
export function catalogCommand(product?: { sourceNamespace: string; packageKey: string }) {
  return product?.sourceNamespace === 'bundled' ? commands.get(product.packageKey) : undefined;
}

export function isCommandSelection(selection?: SessionPluginSelection) {
  return !!selection && 'cordis' in selection && !!catalogCommand(selection.cordis);
}
