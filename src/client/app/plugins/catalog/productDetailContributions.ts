import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type {
  ProductDisplayContribution,
  ProductDisplayProvider
} from '@keeco/shared/pluginUI/catalogDetail';

const providers = discoverContributions<ProductDisplayProvider>(
  'catalog.productDisplay',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.productDisplay.ts',
    { eager: true, import: 'default' }
  )
);
export function catalogProductDisplay(
  product: Parameters<ProductDisplayProvider>[0]
): ProductDisplayContribution {
  for (const provide of providers) {
    const display = provide(product);
    if (display) return display;
  }
  return {};
}
