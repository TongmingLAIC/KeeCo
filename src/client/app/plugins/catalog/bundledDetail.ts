import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import { bundledCatalogWorkspaces } from '@keeco/shared/pluginUI/catalogWorkspaces';
import type {
  CatalogDetailContext,
  CatalogDetailContribution,
  CatalogDetailRegistration
} from '@keeco/shared/pluginUI/catalogDetail';
import { consoleCatalogDetail } from './ConsoleInstallations';

const details = discoverContributions<CatalogDetailRegistration>(
  'catalog.detail',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.detail.ts',
    { eager: true, import: 'default' }
  )
);

const providers: CatalogDetailRegistration[] = [
  { detail: consoleCatalogDetail },
  ...details,
  ...bundledCatalogWorkspaces
];
export function bundledCatalogDetail(context: CatalogDetailContext): CatalogDetailContribution {
  for (const { detail } of providers) {
    const result = detail(context);
    if (result) return result;
  }
  return {};
}

export function bundledCatalogOwnsLifecycle(
  pkg: Pick<CatalogDetailContext['pkg'], 'builtin'>
): boolean {
  return providers.some(({ ownsLifecycle }) => ownsLifecycle?.(pkg));
}
