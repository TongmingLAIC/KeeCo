import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { CommunityHome, CommunityMarkets } from './CommunityHome';

export const communityCatalogDetail: CatalogDetailProvider = ({ pkg, management }) => {
  if ((pkg.hostKey ?? pkg.builtin) === 'linkee-community')
    return {
      accountLayout: true,
      accounts: management ? undefined : <CommunityHome includeMarkets={false} />,
      body: management ? <CommunityHome /> : <CommunityMarkets />
    };
};
