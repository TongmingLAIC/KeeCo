import { createElement } from 'react';
import { canAccessCommunityMarkets } from '@keeco/contracts';
import type { CatalogCommunity } from '@keeco/shared/pluginUI/catalogCommunity';
import { CommunityAuthorization } from '../CommunityAuthorization';
import { CommunityAccount } from '../CommunityAccount';
import { CommunityPluginDirectory } from '../CommunityDirectory';
import { useCommunityConnection, useCommunityTime } from '../connection';

export default {
  value: {
    packageKey: '@keeco/plugins/linkee-community',
    queryKey: ['linkee-community'],
    Directory: CommunityPluginDirectory,
    Account: CommunityAccount,
    useStatus(enabled, mode) {
      const query = useCommunityConnection(enabled, mode);
      return { data: query.data, refetch: query.refetch };
    },
    useConnection(enabled, mode) {
      const { data, isError, isLoading, refetch } = useCommunityConnection(enabled, mode);
      const now = useCommunityTime();
      return {
        enabled: !!data?.enabled,
        canBrowse: !isError && canAccessCommunityMarkets(data, now),
        needsAccount: !!data?.enabled && !data.account,
        isError,
        isLoading,
        refetch,
        authorization: data?.enabled
          ? createElement(CommunityAuthorization, {
              key: JSON.stringify([data.attribution, data.account?.id, data.settingsUrl]),
              status: data,
              now,
              reload: refetch
            })
          : null
      };
    }
  } satisfies CatalogCommunity
};
