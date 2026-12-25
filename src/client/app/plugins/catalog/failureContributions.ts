import { discoverContributions } from '@keeco/shared/pluginUI/discovery';

type CatalogFailure = (reason: string | null | undefined) => string | undefined;
const providers = discoverContributions<CatalogFailure>(
  'catalog.failure',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.failure.ts',
    { eager: true, import: 'default' }
  )
);

export function catalogFailure(reason: string | null | undefined) {
  for (const provide of providers) {
    const message = provide(reason);
    if (message) return message;
  }
}
