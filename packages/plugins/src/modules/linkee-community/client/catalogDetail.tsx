import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { CommunityHome } from './CommunityHome';

export const communityCatalogDetail: CatalogDetailProvider = ({ pkg, management }) => {
  if ((pkg.hostKey ?? pkg.builtin) === 'linkee-community')
    return {
      accountLayout: true,
      ...(management ? { body: <CommunityHome /> } : { accounts: <CommunityHome /> })
    };
};
