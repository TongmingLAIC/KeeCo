import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { CatalogCommunity } from '@keeco/shared/pluginUI/catalogCommunity';

const community = optionalContribution<CatalogCommunity>(
  'catalog.community',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.community.ts',
    { eager: true, import: 'default' }
  )
);

export const communityPackage = community?.packageKey;
export const communityQueryKey = community?.queryKey;
export const CommunityPluginDirectory = community?.Directory;
export const useCommunityConnection = community?.useConnection ?? (() => undefined);
