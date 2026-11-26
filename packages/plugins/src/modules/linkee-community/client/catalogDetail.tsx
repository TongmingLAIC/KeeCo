import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { CommunityHome } from '@keeco/plugins/linkee-community/client';

export const communityCatalogDetail: CatalogDetailProvider = ({ pkg }) => {
  if ((pkg.hostKey ?? pkg.builtin) === 'linkee-community')
    return { accountLayout: true, body: <CommunityHome /> };
};
